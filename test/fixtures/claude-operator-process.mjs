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
const nativeLogin = plan.nativeLogin === true;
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
  let run, child, modelSelection, turn = 0;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId }));
    assert.equal(req.url, "/api/auth/websocket-ticket/rpc");
    res.end('{"ticket":"synthetic-ticket"}');
  });
  installBoundWebSocket(server, () => ({ onRequest(tag, command) {
    assert.equal(command.threadId, threadId);
    if (tag === "orchestration.getThreadProjection") {
      const completed = nativeLogin && run?.status === "completed";
      return { runs: run ? [run] : [],
        attempts: run ? [{ id: "attempt", runId: run.id, ...(completed && { completedAt: "done" }) }] : [],
        providerTurns: completed ? [{ id: "turn", runAttemptId: "attempt" }] : [] };
    }
    assert.equal(tag, "orchestration.dispatchCommand");
    if (command.type === "thread.model-selection.set") saveSelection(modelSelection = command.modelSelection);
    if (command.type === "message.dispatch") {
      if (plan.promptBytes) assert.equal(Buffer.byteLength(command.text), plan.promptBytes);
      assertStaged();
      note("native-running");
      turn++;
      run = { id: turn === 1 ? "owned-run" : "owned-run-" + turn,
        userMessageId: command.messageId, status: "running", modelSelection };
      native.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, 'claude-thread', ?, 'running', 'claudeAgent', 'provider-thread', NULL)")
        .run(run.id, turn);
      const environment = JSON.parse(readFileSync(settings)).providerInstances.claudeAgent.environment;
      const env = Object.fromEntries(environment.map(({ name, value }) => [name, value]));
      if (nativeLogin) {
        assert.equal(process.env.HOME, join(base, "claude-home"));
        assert.equal(env.CLAUDE_CONFIG_DIR, join(process.env.HOME, ".claude"));
        assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
        Object.assign(env, { HOME: process.env.HOME, FIXTURE_EVENTS: events,
          FIXTURE_SHAPE_FAILURE: String(plan.shapeFailure) });
      }
      child = spawn(process.execPath, ["./claude.mjs", "stream-json", String(turn)], { env, stdio: "ignore" });
      if (nativeLogin && turn === 1) child.once("close", code => {
        assert.equal(code, 0);
        Object.assign(run, { status: "completed", completedAt: "done" });
        native.prepare("UPDATE orchestration_v2_projection_runs SET status='completed', completed_at='done' WHERE run_id=?")
          .run(run.id);
      });
    }
    if (command.type === "run.interrupt") {
      assert.equal(command.runId, run.id);
      assert.equal(run.status, "running");
      note("native-interrupted");
      const markInterrupted = () => {
        if (nativeLogin) note("claude-exited");
        Object.assign(run, { status: "interrupted", completedAt: "done" });
      };
      if (child.exitCode !== null || child.signalCode !== null) markInterrupted();
      else {
        child.once("close", markInterrupted);
        child.kill("SIGTERM");
      }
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
