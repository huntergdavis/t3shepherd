import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const models = ["shepherd/worker", "opencode-go/fixture-model"];
export const routePath = "/attr/p/example/r/writer/prov/pi/v1";
export const shimTokenEnv = "T3SHEPHERD_PI_SHIM_TOKEN";
export const readinessError = "Pilot Pi fixture route was not ready";

export function runningPiRun(stateDbPath, threadId) {
  const db = new DatabaseSync(stateDbPath, { readOnly: true });
  try {
    const row = db.prepare(`
      SELECT run_id AS runId, status, completed_at AS completedAt, provider_instance_id AS instanceId
      FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1
    `).get(threadId);
    if (row?.status === "running" && row.completedAt === null && row.instanceId === "pilot-pi") return row.runId;
  } finally {
    db.close();
  }
}

export async function publish(file, value) {
  const pending = file + "." + randomUUID();
  const handle = await open(pending, "wx", 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(value)); }
    finally { await handle.close(); }
    await rename(pending, file);
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
}

export function receiptUrl(receipt, request) {
  if (!receipt || receipt.requestId !== request.requestId || receipt.threadId !== request.threadId ||
      receipt.runId !== request.runId || receipt.environmentId !== request.environmentId) return;
  const url = new URL(receipt.baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
      url.href !== url.origin + routePath) throw new Error("Expected the scoped loopback route");
  return url.href;
}

async function waitForRoute(profile, signal, sessionId) {
  const threadId = process.env.T3CODE_THREAD_ID;
  const { environmentId, stateDbPath, requireOpenCodeSession } = JSON.parse(await readFile(join(profile, "scope.json"), "utf8"));
  const runId = threadId && runningPiRun(stateDbPath, threadId);
  if (!runId || !environmentId) throw new Error("Expected a current fixture turn");
  const request = { requestId: randomUUID(), threadId, runId, environmentId, pid: process.pid, cli: process.argv[1] };
  signal?.throwIfAborted();
  if (requireOpenCodeSession) {
    if (typeof sessionId !== "string" || sessionId.length !== 36) throw new Error(readinessError);
    // Keep the session value out of the readiness and completion receipts.
    await publish(join(profile, "route-session.json"), { request, sessionId });
  }
  await publish(join(profile, "waiting.json"), request);
  const deadline = performance.now() + 12_000;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const contents = await readFile(join(profile, "ready.json"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    const url = contents && receiptUrl(JSON.parse(contents), request);
    if (url && performance.now() < deadline && runningPiRun(stateDbPath, threadId) === runId) {
      signal?.throwIfAborted();
      return url;
    }
    await delay(40, undefined, { signal });
  }
  throw new Error("Fixture readiness expired");
}

// This hook lives only in the disposable staged profile. Discovery just registers models.
export default async function registerColdStartFixture(pi) {
  const compat = join(process.env.PI_FIXTURE_PACKAGE, "../pi-ai/dist/compat.js");
  const { createAssistantMessageEventStream, openAICompletionsApi } = await import(pathToFileURL(compat).href);
  pi.registerProvider("gomodel", {
    api: "openai-completions",
    apiKey: "$" + shimTokenEnv,
    baseUrl: process.env.PI_FIXTURE_PENDING_BASE,
    models: models.map(id => ({
      id, name: id, type: "chat", input: ["text"], contextWindow: 8192, maxTokens: 256,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    streamSimple(model, context, options) {
      const result = createAssistantMessageEventStream();
      void (async () => {
        try {
          if (model.provider !== "gomodel" || !models.includes(model.id) || !options?.apiKey ||
              options.apiKey !== process.env[shimTokenEnv]) throw new Error("Expected the staged fixture model and ingress");
          const baseUrl = await waitForRoute(process.env.PI_CODING_AGENT_DIR, options.signal, options.sessionId);
          const stream = openAICompletionsApi().streamSimple({ ...model, baseUrl }, context, {
            ...options, maxTokens: Math.min(options.maxTokens ?? model.maxTokens, model.maxTokens),
          });
          for await (const event of stream) result.push(event);
        } catch {
          const reason = options?.signal?.aborted ? "aborted" : "error";
          result.push({ type: "error", reason, error: {
            role: "assistant", content: [], provider: model.provider, model: model.id, api: model.api,
            timestamp: Date.now(), stopReason: reason, errorMessage: readinessError,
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
