import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { VIRTUAL_MODELS } from "../lib/gomodel-contract.mjs";
import { pilotPiRequestBearer, publishPilotPiJson, samePilotPiRequest } from "../lib/gomodel-pi-lane-protocol.mjs";

const tokenName = "T3SHEPHERD_PI_SHIM_TOKEN";
const routeError = "Pilot Pi lane readiness refused";

function runningRun(dbPath, threadId) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 0 });
  try {
    const row = db.prepare(`
      SELECT run_id AS id, status, completed_at AS completedAt, provider_instance_id AS instanceId
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1
    `).get(threadId);
    if (row?.status === "running" && row.completedAt === null && row.instanceId === "pilot-pi") return row.id;
  } finally {
    db.close();
  }
}

async function readyRoute(profile, scope, signal, sessionId) {
  const { threadId, environmentId, stateDbPath, routePath } = scope;
  const runId = runningRun(stateDbPath, threadId);
  if (!runId || process.env.T3CODE_THREAD_ID !== threadId) throw new Error(routeError);
  const request = { threadId, environmentId, runId, requestId: randomUUID(), pid: process.pid, cli: process.argv[1] };
  signal?.throwIfAborted();
  if (scope.accountingSession === true) {
    await publishPilotPiJson(join(profile, "route-session.json"), { request, sessionId });
  }
  await publishPilotPiJson(join(profile, "waiting.json"), request);
  while (true) {
    signal?.throwIfAborted();
    const ready = await readFile(join(profile, "ready.json"), "utf8").then(JSON.parse, error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (samePilotPiRequest(ready, request) &&
        runningRun(stateDbPath, threadId) === runId) {
      const url = new URL(ready.baseUrl);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
          url.href !== url.origin + routePath) throw new Error(routeError);
      signal?.throwIfAborted();
      return { url: url.href, request };
    }
    await delay(40, undefined, { signal });
  }
}

export default async function registerPilotPiLane(pi) {
  const profile = process.env.PI_CODING_AGENT_DIR;
  const secret = process.env[tokenName];
  if (!profile || !secret) throw new Error(routeError);
  const scope = JSON.parse(await readFile(join(profile, "scope.json"), "utf8"));
  const { createAssistantMessageEventStream, openAICompletionsApi } = await import(pathToFileURL(scope.piAiCompat).href);
  pi.registerProvider("gomodel", {
    api: "openai-completions", apiKey: "$" + tokenName, baseUrl: "http://127.0.0.1:1",
    models: [{
      id: VIRTUAL_MODELS.worker, name: VIRTUAL_MODELS.worker, type: "chat", input: ["text"],
      contextWindow: Infinity,
      maxTokens: Infinity,
      ...(scope.accountingSession === true && { compat: {
        supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: "max_tokens",
      } }),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
    streamSimple(model, context, options) {
      const result = createAssistantMessageEventStream();
      void (async () => {
        try {
          if (model.provider !== "gomodel" || model.id !== VIRTUAL_MODELS.worker || options?.apiKey !== secret) {
            throw new Error(routeError);
          }
          const { url, request } = await readyRoute(profile, scope, options.signal, options.sessionId);
          const stream = openAICompletionsApi().streamSimple({ ...model, baseUrl: url }, context, {
            ...options, apiKey: pilotPiRequestBearer(secret, request),
            async onPayload(payload, selectedModel) {
              // Pi's simple API derives a token field from model metadata.
              // Leave the field absent unless a caller supplied a finite value.
              if (!Number.isFinite(options.maxTokens)) {
                delete payload.max_tokens;
                delete payload.max_completion_tokens;
              }
              return options.onPayload?.(payload, selectedModel);
            },
          });
          for await (const event of stream) result.push(event);
        } catch {
          const reason = options?.signal?.aborted ? "aborted" : "error";
          result.push({ type: "error", reason, error: {
            role: "assistant", content: [], provider: model.provider, model: model.id, api: model.api,
            timestamp: Date.now(), stopReason: reason, errorMessage: routeError,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          } });
        } finally {
          result.end();
        }
      })();
      return result;
    },
  });
}
