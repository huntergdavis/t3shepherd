import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { installBoundWebSocket } from "./bound-websocket.mjs";

const kind = basename(process.argv[1], ".mjs");
const plan = JSON.parse(readFileSync(new URL("./fixture.json", import.meta.url)));
const { base, marker, relayMarker, companion, companionBytes, events, settings, baseline, environmentId, threadId } = plan;
const note = event => appendFileSync(events, event + "\n");
const assertStaged = () => assert.notEqual(readFileSync(settings, "utf8"), baseline);

for (const path of [marker, relayMarker]) {
  assert.equal(existsSync(path), false);
  assert.equal(existsSync("/proc/1/root" + path), false);
}
note("custody-" + kind);
if (kind === "t3") {
  assert.equal(readFileSync(companion, "utf8"), companionBytes);
  assert.throws(() => writeFileSync(companion, "unexpected write"), { code: "EROFS" });
  note("readonly-companion");
}

if (kind === "gateway") {
  const config = JSON.parse(readFileSync("config.yaml"));
  const db = new DatabaseSync(config.storage.sqlite.path);
  db.exec(`CREATE TABLE usage (request_id, provider_id, endpoint, provider_name, model, user_path, labels,
    cache_type, input_tokens, output_tokens, total_tokens, raw_data)`);
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/auth/verify") return res.end('{"method":"master_key"}');
    if (req.url === "/admin/auth-keys") {
      for await (const _ of req) { /* drain */ }
      return res.writeHead(201).end(JSON.stringify({ allowed_models: ["anthropic/claude-sonnet-4-6"],
        passthrough_access: true, dashboard_access: false, value: "fixture-gateway" }));
    }
    assert.equal(req.headers.authorization, "Bearer fixture-gateway");
    const origin = config.providers.anthropic.base_url.replace(/\/v1$/, "");
    const reply = await fetch(origin + req.url.replace("/p/anthropic", ""), {
      method: "POST", duplex: "half", body: req,
      headers: { "x-api-key": config.providers.anthropic.api_key, "content-type": req.headers["content-type"],
        "anthropic-version": req.headers["anthropic-version"], "anthropic-beta": req.headers["anthropic-beta"] },
    }).catch(() => null);
    res.writeHead(reply?.status ?? 502).end();
  }).listen(Number(config.server.port), "127.0.0.1");
  process.on("SIGTERM", () => {
    assertStaged();
    note("gateway-stopped");
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
} else if (process.argv[2] === "auth") {
  console.log("synthetic-session");
} else {
  const native = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  const saveSelection = modelSelection => native.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = ?")
    .run(JSON.stringify({ modelSelection }));
  let run, child, modelSelection;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId }));
    assert.equal(req.url, "/api/auth/websocket-ticket/rpc");
    res.end('{"ticket":"synthetic-ticket"}');
  });
  installBoundWebSocket(server, () => ({ onRequest(tag, command) {
    assert.equal(command.threadId, threadId);
    if (tag === "orchestration.getThreadProjection") {
      return { runs: run ? [run] : [], attempts: run ? [{ id: "attempt", runId: run.id }] : [], providerTurns: [] };
    }
    assert.equal(tag, "orchestration.dispatchCommand");
    if (command.type === "thread.model-selection.set") saveSelection(modelSelection = command.modelSelection);
    if (command.type === "message.dispatch") {
      assertStaged();
      note("native-running");
      run = { id: "owned-run", status: "running", modelSelection };
      native.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('owned-run', 'claude-thread', 1, 'running', 'claudeAgent', 'provider-thread', NULL)");
      const environment = JSON.parse(readFileSync(settings)).providerInstances.claudeAgent.environment;
      const env = Object.fromEntries(environment.map(({ name, value }) => [name, value]));
      child = spawn(process.execPath, ["./claude.mjs", "stream-json"], { env, stdio: "ignore" });
    }
    if (command.type === "run.interrupt") {
      assert.equal(command.runId, run.id);
      assert.equal(run.status, "running");
      note("native-interrupted");
      child.once("close", () => Object.assign(run, { status: "interrupted", completedAt: "done" }));
      child.kill("SIGTERM");
    }
    return {};
  } }));
  process.on("SIGTERM", () => {
    assertStaged();
    assert.equal(run.status, "interrupted");
    note("native-stopped");
    process.exit(0);
  });
  server.listen(Number(process.argv[process.argv.indexOf("--port") + 1]), "127.0.0.1");
}
