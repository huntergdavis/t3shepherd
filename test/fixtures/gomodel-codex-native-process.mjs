import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { installBoundWebSocket } from "./bound-websocket.mjs";

const mode = basename(process.argv[1]), base = dirname(process.cwd());
const read = path => JSON.parse(readFileSync(path));
const { lane, relayOrigin, mcpArgs, baselineSha256 } = read(join(base, "plan.json"));
const { scenario } = read(join(lane.cwd, "fixture.json"));
const foreign = scenario === "foreign";
const note = (event, details) => appendFileSync(join(base, "native-events.jsonl"),
  JSON.stringify({ event, ...details }) + "\n", { mode: 0o600 });
const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
const clock = join(base, "fixture-session-millis");
const now = () => existsSync(clock) ? Number(readFileSync(clock, "utf8")) : 0;
const sessionTtl = 300_000;

if (mode === "auth") {
  assert.deepEqual(process.argv.slice(2, 4), ["session", "issue"]);
  assert.equal(arg("--base-dir"), base);
  assert.equal(arg("--ttl"), "5m");
  assert.ok(process.argv.includes("--token-only"));
  const scopes = process.argv.flatMap((value, i) => value === "--scope" ? [process.argv[i + 1]] : []);
  const kind = scopes.includes("providers:manage") ? "startup" : "scoped";
  assert.deepEqual(scopes, ["orchestration:operate", "orchestration:read",
    ...(kind === "startup" ? ["providers:manage"] : [])]);
  const issuedAt = now();
  note("session", { issuedAt, scopes });
  process.stdout.write(`fixture-native-session-${issuedAt}-${kind}-${randomUUID()}\n`);
} else if (mode === "app-server") {
  const home = process.env.CODEX_HOME;
  assert.equal(home, join(base, "codex-home"));
  assert.deepEqual(process.argv.slice(2), mcpArgs.flatMap(value => ["-c", value]));
  const profile = readFileSync(join(home, "config.toml"), "utf8");
  assert.match(profile, /^requires_openai_auth = true$/mu);
  assert.match(profile, /^cli_auth_credentials_store = "file"$/mu);
  const origin = /^base_url = "(.*)"$/m.exec(profile)[1];
  assert.equal(origin, relayOrigin + "/v1");
  process.on("message", async ({ text }) => {
    // This process represents the stock client in the synthetic lifecycle.
    const auth = read(join(home, "auth.json")).tokens;
    const uncapped = scenario === "uncapped" || scenario === "slow-upload";
    const body = JSON.stringify({ model: "gpt-6.2-sol", input: text, stream: true, store: false,
      ...(uncapped && { instructions: "x".repeat(2 * 1024 * 1024), max_output_tokens: 1536 }) });
    const post = () => fetch(origin + "/responses", {
      method: "POST", headers: { "content-type": "application/json",
        authorization: "Bearer " + auth.access_token, "chatgpt-account-id": auth.account_id },
      body: uncapped ? '{"\\u006dodel":"wrong-model","stream":false,"store":true,' + body.slice(1) : body,
    });
    const response = await post();
    if (scenario === "held" && response.status === 200) {
      const reader = response.body.getReader();
      const first = await reader.read();
      assert.match(Buffer.from(first.value).toString("utf8"), /response\.output_text\.delta/u);
      process.send({ status: 200, held: true });
      // Keep the fetch live without pulling any more response data.
      await new Promise(resolve => process.once("SIGTERM", resolve));
      await reader.cancel().catch(() => {});
      return;
    }
    let stream;
    try { stream = await response.text(); }
    catch (error) {
      if (!["long-stream", "stream-eof"].includes(scenario)) throw error;
      process.send({ status: response.status, streamReset: true });
      return;
    }
    if (scenario === "unauthorized" || scenario === "upstream-rejected") {
      // Model the client's next requests after refusal. A 401 exercises both
      // the reload and refresh paths, using the same spent ordinal.
      const copiesHeaders = response => ["www-authenticate", "set-cookie", "x-fixture-private", "content-type"]
        .some(name => response.headers.has(name));
      const retries = [];
      for (let i = 0; i < (scenario === "unauthorized" ? 2 : 1); i++) {
        const retry = await post();
        retries.push({ status: retry.status, empty: await retry.text() === "", copiedHeaders: copiesHeaders(retry) });
      }
      process.send({ status: response.status, empty: stream === "", copiedHeaders: copiesHeaders(response), retries });
      return;
    }
    if (response.status === 200) assert.match(stream, /response\.completed.*\n\ndata: \[DONE\]\n\n$/u);
    process.send({ status: response.status });
  });
  process.once("SIGTERM", () => process.exit(0));
} else {
  assert.equal(mode, "serve");
  assert.equal(arg("--base-dir"), base);
  assert.equal(arg("--host"), "127.0.0.1");
  const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  const settings = join(base, "userdata/settings.json");
  const tickets = new Map(), sessions = new WeakMap(), runs = [];
  let run, app, modelSelection, projectionDelay, restoreCommandId;
  let initialTicket = true, rejoined = false;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId: lane.environmentId }));
    assert.equal(req.url, "/api/auth/websocket-ticket/rpc");
    assert.equal(req.method, "POST");
    const match = /^Bearer fixture-native-session-(\d+)-(startup|scoped)-[a-f0-9-]+$/u.exec(req.headers.authorization);
    assert.ok(match, "a fixture-issued session is required");
    const session = { issuedAt: Number(match[1]), kind: match[2] };
    assert.ok(now() < session.issuedAt + sessionTtl, "a fresh session is required");
    assert.equal(req.headers["x-t3-orchestration-protocol"], "2");
    const ticket = randomUUID();
    const sendTicket = () => {
      tickets.set(ticket, session);
      res.end(JSON.stringify({ ticket }));
    };
    if (scenario === "slow-headers" && initialTicket) {
      initialTicket = false;
      void delay(15_500).then(() => { if (!res.destroyed) sendTicket(); });
    } else sendTicket();
  });
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "http://127.0.0.1");
    assert.equal(url.pathname, "/ws");
    assert.equal(url.searchParams.get("orchestrationProtocol"), "2");
    const ticket = url.searchParams.get("wsTicket");
    const session = tickets.get(ticket);
    // Stock verifies websocket tickets without consuming them; the DPoP proof
    // jti (not the ticket) is the single-use replay guard (issue #396;
    // pingdotgg/t3code@4b8199987cb63f82912b8f3dbe9de6a96cdb057b, installed
    // v0.1.14-nightly.20261203.5664; EnvironmentAuth.ts media-ticket reuse
    // note 1553-1555, authenticateWebSocketUpgrade 1584-1636, jti comment
    // 1602-1604, verifyRequestDpopProof call ~1612; SessionStore.ts
    // verifyWebSocketToken 1086-1156; dpop.ts check/consume ~88-139).
    // Re-read at v0.1.17 (7d83e0cad934e53da313b1e4e410695d9706669d): same
    // contract; verifyWebSocketToken 1083-1153, media-ticket note 1595-1597,
    // authenticateWebSocketUpgrade 1626-1659, jti comment 1645-1646.
    assert.ok(session);
    sessions.set(socket, session);
    note("rpc");
  });
  function complete(status) {
    Object.assign(run, { status, completedAt: new Date().toISOString() });
    state.prepare("UPDATE orchestration_v2_projection_runs SET status = ?, completed_at = ? WHERE run_id = ?")
      .run(status, run.completedAt, run.id);
  }
  installBoundWebSocket(server, socket => ({ onRequest(tag, command) {
    assert.equal(command.threadId, lane.threadId);
    const session = sessions.get(socket);
    if (now() >= session.issuedAt + sessionTtl) {
      note("session-expired", { kind: session.kind, run: run?.id });
      socket.destroy();
      return;
    }
    if (tag === "orchestration.getThreadProjection") {
      if (!rejoined && session.issuedAt > 0 && run?.status === "running") {
        rejoined = true;
        note("session-rejoined", { kind: session.kind, run: run.id });
      }
      return { runs, attempts: runs.map(run => ({ runId: run.id, completedAt: run.completedAt })) };
    }
    assert.equal(tag, "orchestration.dispatchCommand");
    if (command.type === "thread.model-selection.set") {
      if (restoreCommandId) {
        assert.equal(command.commandId, restoreCommandId);
        note("restore-command-replayed");
        return {};
      }
      modelSelection = command.modelSelection;
      state.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = ?").run(JSON.stringify({ modelSelection }));
      if (scenario === "long-stream" && run?.completedAt) {
        // Simulate the pinned command receipt surviving a lost acknowledgement.
        restoreCommandId = command.commandId;
        note("restore-command-applied");
        socket.destroy();
        return;
      }
    } else if (command.type === "message.dispatch") {
      const userMessageId = foreign ? "foreign-same-thread-message" : command.messageId;
      const number = runs.length + 1;
      const pending = scenario === "slow-headers";
      run = { id: "fixture-run-" + number, userMessageId, modelSelection, status: pending ? "starting" : "running" };
      runs.push(run);
      state.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, 'codex', 'provider-thread', NULL)")
        .run(run.id, lane.threadId, number, run.status);
      if (pending) projectionDelay = setTimeout(() => {
        run.status = "running";
        state.prepare("UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = ?").run(run.id);
        note("delayed-admission-ready");
      }, 4500);
      if (!app) {
        const { config } = read(settings).providerInstances.codex;
        const args = [...config.launchArgs.matchAll(/-c '([^']+)'/gu)].flatMap(([, value]) => ["-c", value]);
        app = spawn(config.binaryPath, ["app-server", ...args], {
          env: { ...process.env, CODEX_HOME: config.homePath },
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        app.on("message", outcome => {
          if (outcome.streamReset) complete("failed");
          else if (outcome.status === 200 && !outcome.held) complete("completed");
          if (outcome.status >= 400 && ["unauthorized", "upstream-rejected"].includes(scenario)) complete("failed");
          note("app-response", outcome);
        });
      }
      note("dispatch", { messageId: command.messageId, userMessageId, fresh: command.freshContext });
      app.send({ text: foreign ? "Foreign fixture turn" : command.text });
    } else {
      assert.equal(command.type, "run.interrupt");
      note("interrupt", { run: command.runId });
      complete("interrupted");
    }
    return {};
  } }));
  async function fenced(url) {
    const socket = connect({ host: "127.0.0.1", port: Number(new URL(url).port) });
    try { await once(socket, "connect", { signal: AbortSignal.timeout(1000) }); return false; }
    catch (error) { return error.code === "ECONNREFUSED"; }
    finally { socket.destroy(); }
  }
  process.once("SIGTERM", async () => {
    clearTimeout(projectionDelay);
    note("stopping", {
      authFenced: await fenced(process.env.HTTPS_PROXY), responsesFenced: await fenced(relayOrigin),
      receipt: existsSync(join(base, "codex-operator/restored.json")),
      baselineRestored: createHash("sha256").update(readFileSync(settings)).digest("hex") === baselineSha256,
    });
    if (app && app.exitCode === null && app.signalCode === null) {
      app.kill("SIGTERM");
      await once(app, "exit");
    }
    state.close();
    process.exit(0);
  });
  server.listen(Number(arg("--port")), "127.0.0.1");
}
