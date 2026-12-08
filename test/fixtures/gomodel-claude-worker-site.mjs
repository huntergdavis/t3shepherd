import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export async function bindWorker({ plan, config }) {
  const bridgeBearer = "synthetic-gateway-only";
  const headers = { authorization: "Bearer " + bridgeBearer, "anthropic-version": "2023-06-01",
    "content-type": "application/json" };
  const lane = plan.lane;
  let origin, native, gateway, active, requests = 0;
  const store = new DatabaseSync(join(config.base, "userdata/statev2.sqlite"));
  store.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, provider_instance_id TEXT,
      active_provider_thread_id TEXT, payload_json TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT,
      provider_instance_id TEXT, provider_thread_id TEXT, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, thread_id TEXT,
      provider_instance_id TEXT, provider_session_id TEXT, driver TEXT);
  `);
  store.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(lane.project, lane.cwd);
  store.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, 'pt', '{}', NULL, NULL)")
    .run(lane.thread, lane.project, lane.instance);
  store.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt', ?, ?, 'session', 'claudeAgent')")
    .run(lane.thread, lane.instance);

  async function startNative() {
    const child = spawn(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      child.on("spawn", () => process.send(child.pid));
      process.on("SIGTERM", () => child.kill("SIGTERM"));
      child.on("close", () => process.exit(0));
    `], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const [claude] = await once(child, "message");
    const closed = once(child, "close");
    return { t3: child.pid, claude, stop: async () => { child.kill("SIGTERM"); await closed; } };
  }
  return {
    bridgeBearer,
    async stagedProfile(url) {
      origin = url;
      return { driver: "claudeAgent", syntheticStaged: true };
    },
    async startStage() {
      native = await startNative();
      gateway = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      const gatewayClosed = once(gateway, "close");
      await once(gateway, "spawn");
      gateway.closed = gatewayClosed;
      return {
        environmentId: lane.environment,
        async project() {
          const runs = active ? [active.run] : [];
          if (active?.run.id === "run-3" && config.controlStatus === "competing") {
            runs.push({ id: "foreign", status: "running" });
          }
          return { runs, attempts: active ? [active.attempt] : [] };
        },
        async cancel(runId) {
          await appendFile(join(config.tmp, "staged-events"), "cancel " + runId + "\n");
          if (active?.run.id !== runId) throw new Error("wrong disposable run");
          const race = config.controlStatus === "race";
          active.run = { ...active.run, status: race ? "completed" : "interrupted", completedAt: "now" };
          if (race) throw new Error("synthetic run completed before interruption");
        },
        async processes() {
          return config.swapProcesses ?
            { t3: native.t3, claude: gateway.pid, gateway: native.claude } :
            { t3: native.t3, claude: native.claude, gateway: gateway.pid };
        },
        async exercise() {
          const turns = [];
          for (const ordinal of [1, 2]) {
            const runId = "run-" + ordinal;
            const attemptId = "attempt-" + ordinal;
            active = { run: { id: runId, status: "running", modelSelection: { instanceId: lane.instance, model: lane.model } },
              attempt: { id: attemptId, runId } };
            store.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 'running', ?, 'pt', NULL)")
              .run(runId, lane.thread, ordinal, lane.instance);
            const startedAt = Date.now();
            const path = "/v1/messages?beta=true";
            requests++;
            const response = await fetch(origin + path, { method: "POST", headers, body: JSON.stringify({
              stream: true, model: lane.model, max_tokens: 100_000,
              messages: [{ role: "user", content: "x".repeat(2 * 1024 * 1024 + 1) }],
            }) });
            const requestId = response.headers.get("request-id");
            if (response.status !== 200 || requestId !== "req-" + ordinal ||
                await response.text() !== "data: fixture\n\n") throw new Error("disposable bridge failed");
            const messageId = "msg-" + ordinal;
            const gatewayId = "gateway-" + ordinal;
            const create = ordinal === 1 ? 48 : null;
            const read = ordinal === 2 ? 48 : 0;
            turns.push({ runId, attemptId, itemId: "item-" + ordinal, sessionId: "session",
              providerTurnId: "turn-" + ordinal, wire: {
                path, upstreamPath: path, gatewayPath: "/p/anthropic" + path, status: 200, sse: true,
                deltaBeforeCompletion: true, stopEvents: 1, cleanEof: true, requestId, messageId,
                gatewayId, ingressId: "ingress-" + ordinal, upstreamId: "upstream-" + ordinal,
                prefixSha256: "a".repeat(64), startedAt, finishedAt: Date.now(), baseInput: 7, output: 3,
                create, read, create5m: null, create1h: null,
              }, native: { matches: 1, rowId: "row-" + ordinal, endpoint: "/p/anthropic/v1/messages",
                provider: "anthropic", scope: lane.scope, model: lane.model, messageId, gatewayId,
                baseInput: 7, output: 3, total: 10, create, read: read || null },
            });
            store.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = 'now' WHERE run_id = ?")
              .run(runId);
            active = undefined;
          }
          const status = ["completed", "failed", "interrupted"].includes(config.controlStatus)
            ? config.controlStatus : "running";
          active = { run: { id: config.controlStatus === "foreign" ? "foreign" : "run-3", status,
            ...(status === "running" ? {} : { completedAt: "now" }) } };
          return { controlRunId: "run-3", turns, upstreamAttempts: requests, nativeRows: turns.length,
            denials: plan.denials.map((target, index) => ({ target, status: index ? 400 : 401,
              code: "model_access_denied", upstreamAdded: 0, rowsAdded: 0 })) };
        },
      };
    },
    async stopStage() {
      if (gateway) gateway.kill("SIGTERM");
      await Promise.all([native?.stop(), gateway?.closed]);
      await appendFile(join(config.tmp, "staged-events"), "stop\n");
      store.close();
    },
    async traffic() { return [requests, requests]; },
    async startDirect() {
      const saved = JSON.parse(await readFile(join(config.base, "userdata/settings.json"), "utf8"));
      if (saved.providerInstances[lane.instance].syntheticStaged) throw new Error("disposable baseline missing");
      const direct = await startNative();
      const events = join(config.tmp, "direct-events");
      return {
        environmentId: lane.environment,
        async processes() {
          // The parent dispatcher refuses an incomplete process map.
          return config.refuseDirectProcess ? { t3: direct.t3 } : { t3: direct.t3, claude: direct.claude };
        },
        async verify() {
          if (config.refuseDirectProcess) await appendFile(events, "verify\n");
          await writeFile(config.settings, JSON.stringify({ ...saved, nativeDefault: true }));
        },
        async stop() {
          await direct.stop();
          if (config.refuseDirectProcess) await appendFile(events, "stop\n");
        },
      };
    },
  };
}
