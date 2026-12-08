import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, open, readFile, copyFile, realpath, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { NativePiT3StartupError } from "../scripts/gomodel-pi-native-t3.mjs";
import { submitDurableIntake } from "../scripts/gomodel-pi-durable-intake.mjs";
import { observeClaudeOpen, runClaudeOperator } from "../scripts/gomodel-claude-operator.mjs";
import { closeListener, listener, loopback } from "../scripts/gomodel-claude-site-binding.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const selection = { instanceId: "claudeAgent", model: "claude-sonnet-4-6" };
const direct = { ...selection, model: "direct-model" };

async function fixture(t, binaryPath = "/synthetic/claude", role = "vp-claude") {
  const base = mkdtempSync(join(tmpdir(), "claude-operator-"));
  mkdirSync(join(base, "project"));
  mkdirSync(join(base, "userdata"));
  const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  const registry = new DatabaseSync(join(base, "roles.sqlite"));
  t.after(() => { state.close(); registry.close(); rmSync(base, { recursive: true, force: true }); });
  const lane = { base, cwd: join(base, "project"), project: "t3shepherd",
    role, threadId: "claude-thread", environmentId: "private-claude" };
  state.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT, project_id TEXT, provider_instance_id TEXT, active_provider_thread_id TEXT,
      archived_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, provider_instance_id TEXT,
      provider_thread_id TEXT, completed_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT, thread_id TEXT, provider_instance_id TEXT, driver TEXT
    );
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('claude-thread', 't3shepherd', 'claudeAgent', 'provider-thread', NULL, NULL, '{}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('provider-thread', 'claude-thread', 'claudeAgent', 'claudeAgent');
  `);
  state.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(lane.project, lane.cwd);
  registry.exec(`
    CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT);
    INSERT INTO bindings VALUES ('private-claude', 't3shepherd', 'vp-claude', 'claude-thread', NULL);
    INSERT INTO bindings VALUES ('another-env', 't3shepherd', 'another-role', 'claude-thread', NULL);
  `);


  state.exec(`
    CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, run_id TEXT, provider_turn_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_turns (thread_id TEXT, provider_turn_id TEXT, run_attempt_id TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_turn_items VALUES ('claude-thread', 'owned-run', 'turn', '{"nativeItemRef":{"nativeId":"message:text:0"}}');
    INSERT INTO orchestration_v2_projection_provider_turns VALUES ('claude-thread', 'turn', 'attempt', '{"nativeTurnRef":{"nativeId":"uuid"}}');
  `);
  const saveSelection = modelSelection => state.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = ?")
    .run(JSON.stringify({ modelSelection }));
  saveSelection(direct);
  const settings = join(base, "userdata/settings.json");
  const baseline = Buffer.from(JSON.stringify({ providerInstances: {
    claudeAgent: { driver: "claudeAgent", enabled: true, config: { binaryPath }, environment: [] },
  } }, null, 2));
  await writeFile(settings, baseline, { mode: 0o600 });
  const work = join(base, "claude-operator");
  return { base, lane, state, settings, baseline, work, saveSelection };
}

async function exerciseOperator(t, drift, cancelAt, durable = false) {
  const nativeLogin = durable === "native-login";
  const marker = "synthetic-pass-through-marker-204";
  const { base, lane, state, settings, baseline, work, saveSelection } = await fixture(t, undefined,
    nativeLogin ? "vp-claude-persistent" : undefined);
  if (nativeLogin) {
    await mkdir(join(base, "claude-home/.claude"), { recursive: true, mode: 0o700 });
    const registry = new DatabaseSync(join(base, "roles.sqlite"));
    registry.prepare("UPDATE bindings SET role = ? WHERE environment_id = ?").run(lane.role, lane.environmentId);
    registry.close();
    saveSelection(selection);
  }
  const controller = new AbortController();
  t.after(() => controller.abort());
  const plan = { lane, artifacts: { claude: "/synthetic/claude" }, direct, baselineSha256: sha(baseline),
    maxOutput: 20, maxTokens: 4020, inputReserve: 4000,
    ...(durable ? { durableEnrollment: true } :
      { expires: new Date(Date.now() + 12000).toISOString(), prompt: "Synthetic request" }) };
  if (nativeLogin) Object.assign(plan, { credentialRoute: "native-login-pass-through", direct: selection,
    maxOutput: 1024, maxTokens: 66560, inputReserve: 65536 });
  const planPath = join(base, "plan.json");
  const planBytes = JSON.stringify(plan);
  const planSha = sha(planBytes);
  await writeFile(planPath, planBytes, { mode: 0o600 });
  let sent, nativeStopped = false, gatewayStopped = false, upstreamCalls = 0, gatewayStarts = 0, nativeStarts = 0;
  if (cancelAt === "gateway") controller.abort();
  const view = { runs: [], attempts: [], providerTurns: [] };
  const mutations = [];
  if (cancelAt === "foreign-run") view.runs.push({ id: "foreign-run", status: "running" });
  let send, turn = 0, upstreamCanceled = false;
  const operation = runClaudeOperator(plan, {
    planSha, signal: controller.signal, durable,
    checkArtifacts: async () => {}, verifyExited: async () => {},
    async verifyHost(phase) {
      if (cancelAt === "native" && phase === "native") {
        assert.notDeepEqual(await readFile(settings), baseline);
        controller.abort();
      }
    },
    findChild: async () => ({ pid: nativeLogin ? process.pid : 1 }), verifyChild: async () => true,
    async startNative() {
      nativeStarts++;
      if (cancelAt === "startup-failure") {
        throw new NativePiT3StartupError("inert diagnostic marker", "unverified", undefined, "environment discovery");
      }
      const profile = join(base, nativeLogin ? "claude-home/.claude" : "claude-routed");
      const env = Object.fromEntries(JSON.parse(await readFile(settings)).providerInstances.claudeAgent.environment
        .map(({ name, value }) => [name, value]));
      if (nativeLogin) assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
      else assert.match(env.CLAUDE_CODE_OAUTH_TOKEN, /^sk-ant-oat01-/);
      send = () => fetch(env.ANTHROPIC_BASE_URL + "/v1/messages?beta=true", {
        method: "POST", headers: { authorization: "Bearer " + (nativeLogin ? marker : env.CLAUDE_CODE_OAUTH_TOKEN),
          "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" },
        body: JSON.stringify({ model: selection.model, stream: true, max_tokens: 20, messages: [] }),
      });
      let lastMessage;
      return { environmentId: lane.environmentId, async stop() { nativeStopped = true; },
        processState: () => nativeStopped ? "exited" : "exit-not-observed",
        async rpc(method, command) {
          if (method.endsWith("getThreadProjection")) return view;
          mutations.push(command.type);
          if (command.type === "thread.model-selection.set") return saveSelection(command.modelSelection);
          if (command.type === "run.interrupt" && durable) {
            const run = view.runs.find(item => item.id === command.runId);
            assert.equal(run.userMessageId, lastMessage);
            Object.assign(run, { status: "interrupted", completedAt: "done" });
            return;
          }
          assert.equal(command.type, "message.dispatch");
          lastMessage = command.messageId;
          if (durable) assert.equal(command.text, "\0".repeat(48 * 1024));
          turn++;
          const suffix = turn === 1 ? "" : "-" + turn;
          const run = { id: "owned-run" + suffix, userMessageId: command.messageId,
            status: "running", modelSelection: selection };
          const attempt = { id: "attempt" + suffix, runId: run.id };
          const providerTurn = { id: "turn" + suffix, runAttemptId: attempt.id };
          const messageId = "message" + suffix;
          state.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, 'claude-thread', ?, 'running', 'claudeAgent', 'provider-thread', NULL)")
            .run(run.id, turn);
          if (turn > 1) {
            state.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES ('claude-thread', ?, ?, ?)")
              .run(run.id, providerTurn.id, JSON.stringify({ nativeItemRef: { nativeId: messageId + ":text:0" } }));
            state.prepare("INSERT INTO orchestration_v2_projection_provider_turns VALUES ('claude-thread', ?, ?, ?)")
              .run(providerTurn.id, attempt.id, JSON.stringify({ nativeTurnRef: { nativeId: "uuid" + suffix } }));
          }
          view.runs.push(run);
          view.attempts.push(attempt);
          sent = (async () => {
            const response = await send();
            if (durable && suffix === "-3") {
              await response.body?.cancel();
              return;
            }
            assert.equal(response.status, 200);
            await response.text();
            await mkdir(join(profile, "projects"), { recursive: true });
            await writeFile(join(profile, "projects/session.jsonl"), JSON.stringify({
              type: "assistant", requestId: response.headers.get("request-id"), message: { id: messageId },
              sessionId: "session", uuid: "uuid" + suffix,
            }) + "\n", { flag: "a" });
            Object.assign(run, { status: "completed", completedAt: "done" });
            state.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = 'done' WHERE run_id = ?")
              .run(run.id);
            attempt.completedAt = "done";
            view.providerTurns.push(providerTurn);
          })();
          void sent.catch(() => controller.abort());
        },
      };
    },
    async launchGateway(_plan, { tmp }, origin, key) {
      gatewayStarts++;
      const path = join(tmp, "usage.sqlite");
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE usage (request_id, provider_id, endpoint, provider_name, model, user_path, labels,
        cache_type, input_tokens, output_tokens, total_tokens, raw_data)`);
      const gateway = await listener(async (req, res) => {
        assert.equal(req.headers.authorization, "Bearer fixture-gateway");
        const reply = await fetch(origin + req.url.replace("/p/anthropic", ""), {
          method: "POST", duplex: "half", body: req,
          headers: { "x-api-key": key, "content-type": req.headers["content-type"],
            "anthropic-version": req.headers["anthropic-version"], "anthropic-beta": req.headers["anthropic-beta"] },
        });
        const body = await reply.text();
        if (durable && turn === 3) return res.writeHead(reply.status).end(body);
        assert.equal(reply.status, 200);
        db.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
          turn === 1 ? "row" : "row-" + turn, turn === 1 ? "message" : "message-" + turn, "/p/anthropic/v1/messages", "anthropic", selection.model,
          req.headers["x-gomodel-user-path"], JSON.stringify(req.headers["x-gomodel-labels"].split(",")),
          null, 3, 5, 8, "{}");
        res.writeHead(200, { "content-type": "text/event-stream", "request-id": reply.headers.get("request-id") }).end(body);
      });
      return { origin: loopback(gateway), key: "fixture-gateway", db: path,
        async stop() { await closeListener(gateway); db.close(); gatewayStopped = true; } };
    },
    async openUpstream(method, path, { beta, authorization }, _signal, admittedTurn) {
      assert.equal(authorization, nativeLogin ? "Bearer " + marker : undefined);
      assert.deepEqual([method, path, beta], ["POST", "/v1/messages?beta=true", "oauth-2025-04-20"]);
      upstreamCalls++;
      assert.equal(admittedTurn, upstreamCalls);
      if (durable && admittedTurn === 3) {
        await new Promise((resolve, reject) => {
          _signal.addEventListener("abort", () => {
            upstreamCanceled = true;
            reject(_signal.reason);
          }, { once: true });
        });
      }
      const suffix = upstreamCalls === 1 ? "" : "-" + upstreamCalls;
      return { type: "text/event-stream", requestId: "upstream" + suffix, body: [
        { type: "message_start", message: { id: "message" + suffix, model: selection.model, usage: { input_tokens: 3 } } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } },
        { type: "message_delta", usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ].map(frame => Buffer.from("data: " + JSON.stringify(frame) + "\n\n")) };
    },
  });
  void operation.catch(() => {});
  if (cancelAt === "startup-failure") {
    await assert.rejects(operation, /restore refused/);
    const receipt = await readFile(join(work, "restore-refused.json"), "utf8");
    assert.deepEqual(JSON.parse(receipt), {
      planSha256: planSha,
      failure: "strict stopped-state verification",
      restoreStage: "owned exit verification",
      operationStage: "native startup",
      nativeStartupStep: "environment discovery",
    });
    assert.doesNotMatch(receipt, /inert diagnostic marker/);
    assert.equal(nativeStarts, 1);
    assert.equal(upstreamCalls, 0);
    assert.notDeepEqual(await readFile(settings), baseline);
    return;
  }
  if (cancelAt === "foreign-run") {
    await assert.rejects(operation, /restore refused/);
    assert.deepEqual(mutations, []);
    assert.equal(upstreamCalls, 0);
    assert.ok(nativeStopped && gatewayStopped);
    assert.notDeepEqual(await readFile(settings), baseline);
    await assert.rejects(readFile(join(work, "restored.json")), { code: "ENOENT" });
    const receipt = JSON.parse(await readFile(join(work, "restore-refused.json")));
    assert.deepEqual(receipt, {
      planSha256: planSha,
      failure: "strict stopped-state verification",
      restoreStage: "active run ownership",
      operationStage: "native projection",
    });
    return;
  }
  if (cancelAt) {
    await assert.rejects(operation, /accounting/);
    assert.equal(gatewayStarts, cancelAt === "gateway" ? 0 : 1);
    assert.equal(nativeStarts, 0);
    assert.equal(upstreamCalls, 0);
    assert.deepEqual(await readFile(settings), baseline);
    return;
  }
  if (durable) {
    const cli = (...args) => promisify(execFile)(process.execPath,
      ["scripts/gomodel-claude-operator.mjs", ...args], { timeout: 60_000 });
    const readReceipt = async (name, predicate = () => true) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const value = await readFile(join(work, name), "utf8").then(JSON.parse, error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (value && predicate(value)) return value;
        await delay(40);
      }
      assert.fail("Missing receipt " + name);
    };
    const ready = number => readReceipt("ordinary-ready.json", value => value.turn === number);
    const input = join(base, "turn.json");
    const maxText = "\0".repeat(48 * 1024);
    await writeFile(input, JSON.stringify({ text: " " }), { mode: 0o600 });
    await assert.rejects(cli("turn", planPath, planSha, input));
    await writeFile(input, JSON.stringify({ text: maxText }), { mode: 0o600 });
    await Promise.race([ready(1), operation.then(() => assert.fail("Stopped before readiness"), async error => {
      throw new Error(String(await readFile(join(work, "restored.json")).catch(() => error)));
    })]);
    assert.equal((await send()).status, 403);
    assert.equal(upstreamCalls, 0);
    const { stdout } = await cli("turn", planPath, planSha, input);
    assert.equal(JSON.parse(stdout).turn, 1);
    await assert.rejects(submitDurableIntake(work, { planSha256: planSha, turn: 1, text: "duplicate" }));
    const first = await readReceipt("accounting-1.json");
    if (nativeLogin) {
      const db = new DatabaseSync(join(work, "usage.sqlite"), { readOnly: true });
      try {
        const rows = db.prepare("SELECT * FROM usage").all().map(row => ({ ...row }));
        assert.deepEqual(rows, [{ request_id: "upstream", model: selection.model, status: 200,
          input_tokens: 3, output_tokens: 5, cache_create: null, cache_read: null }]);
      } finally { db.close(); }
      for (const file of ["usage.sqlite", "accounting-1.json", "staged.json"]) {
        assert.ok(!(await readFile(join(work, file))).includes(marker));
      }
      assert.equal(gatewayStarts, 0);
    }
    await ready(2);
    await assert.rejects(submitDurableIntake(work, { planSha256: "0".repeat(64), turn: 2, text: "wrong plan" }));
    await cli("turn", planPath, planSha, input);
    const second = await readReceipt("accounting-2.json");
    await ready(3);
    assert.notEqual(first.run, second.run);
    assert.notEqual(first.row, second.row);
    assert.deepEqual([first.input, first.output, second.input, second.output], [3, 5, 3, 5]);
    assert.equal(upstreamCalls, 2);
    if (!nativeLogin) {
    await cli("turn", planPath, planSha, input);
    for (let attempt = 0; attempt < 100 && upstreamCalls < 3; attempt++) await delay(40);
    assert.equal(upstreamCalls, 3);
    }
    // Pause the actual writer with an empty staging file. The public stop
    // command must wait while the final name is absent.
    const restored = join(work, "restored.json");
    const { promise: writing, resolve: atWrite } = Promise.withResolvers();
    const { promise: resume, resolve: finishWrite } = Promise.withResolvers();
    const originalWrite = fsPromises.writeFile;
    const write = t.mock.method(fsPromises, "writeFile", async (path, bytes, options) => {
      if (path !== restored && !path.startsWith(restored + ".")) return originalWrite(path, bytes, options);
      await originalWrite(path, "", options);
      atWrite();
      await resume;
      return originalWrite(path, bytes);
    });
    syncBuiltinESMExports();
    const stop = cli("stop", planPath, planSha).then(
      () => ({ stopped: true }), error => ({ error }));
    try {
      assert.equal(await Promise.race([writing.then(() => "writing"), stop, delay(12_000, "timeout")]), "writing");
      await assert.rejects(readFile(restored), { code: "ENOENT" });
      assert.equal(await Promise.race([stop, delay(300, "waiting")]), "waiting");
    } finally {
      finishWrite();
      write.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await stop, { stopped: true });
    assert.equal(upstreamCanceled, !nativeLogin);
    if (!nativeLogin) assert.equal(view.runs[2].status, "interrupted");
    await assert.rejects(readFile(join(work, "accounting-3.json")), { code: "ENOENT" });
    await operation;
    await assert.rejects(cli("turn", planPath, planSha, input));
    assert.deepEqual(await readFile(settings), baseline);
    assert.deepEqual((await readReceipt("restored.json")).direct, plan.direct);
    assert.equal((await readReceipt("claim.json")).planSha256, planSha);
    assert.ok(nativeStopped);
    assert.equal(gatewayStopped, !nativeLogin);
    return;
  }
  let accounting;
  for (let attempt = 0; attempt < 100 && !accounting; attempt++) {
    accounting = await readFile(join(work, "accounting.json"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!accounting) await delay(40);
  }
  assert.ok(accounting);
  await sent;
  assert.equal((await send()).status, 403);
  assert.equal(upstreamCalls, 1);
  if (drift) await writeFile(settings, "changed after staging");
  await promisify(execFile)(process.execPath, ["scripts/gomodel-claude-operator.mjs", "rollback", planPath, planSha]);
  if (drift) {
    await assert.rejects(operation, /restore refused/);
    assert.equal(await readFile(settings, "utf8"), "changed after staging");
    assert.equal(JSON.parse(await readFile(join(work, "restore-refused.json"))).restoreStage, "stopped staged settings");
    await assert.rejects(readFile(join(work, "restored.json")), { code: "ENOENT" });
  } else {
    const result = await operation;
    assert.equal(result.input, 3);
    assert.equal(result.output, 5);
    assert.deepEqual(await readFile(settings), baseline);
    assert.deepEqual(JSON.parse(await readFile(join(work, "restored.json"))).direct, direct);
  }
  assert.ok(nativeStopped && gatewayStopped);
}

test("Claude relay refusal records only a fixed stage and numeric status", async () => {
  const open = events => async (_method, _route, _input, _signal, observe) => {
    for (const [event, value] of events) observe(event, value);
    throw new Error("synthetic sensitive response");
  };
  for (const [events, expected] of [
    [[["before_connection"], ["claude_dns"]], { policyStage: "relay DNS" }],
    [[["http_status", 403], ["synthetic header", "discard"]], { policyStage: "relay HTTP status", httpStatus: 403 }],
    [[["http_status", 200], ["claude_request_id", "discard"]], { policyStage: "relay response identity", httpStatus: 200 }],
    [[["http_status", "403 synthetic"]], { policyStage: "relay HTTP status" }],
  ]) {
    const recorded = [];
    await assert.rejects(observeClaudeOpen(open(events), {}, new AbortController().signal,
      value => recorded.push(value)), /synthetic sensitive response/);
    assert.deepEqual(recorded, [expected]);
  }
});

test("Claude operator joins one scoped Messages turn and rollback restores exact bytes",
  { timeout: 45_000 }, t => exerciseOperator(t, false));

test("Claude uncapped enrollment accounts manual turns and fences intake on stop",
  { timeout: 60_000 }, t => exerciseOperator(t, false, undefined, true));

test("Claude rollback delivers cancellation and refuses restoration over settings drift",
  { timeout: 15000 }, t => exerciseOperator(t, true));

test("Claude refusal records separate sanitized startup and restoration stages", { timeout: 15000 },
  t => exerciseOperator(t, false, "startup-failure"));

test("Claude rollback reports foreign active run ownership without a reset RPC", { timeout: 15000 },
  t => exerciseOperator(t, false, "foreign-run"));

for (const phase of ["gateway", "native"]) {
  test("Claude cancellation fences " + phase + " startup", { timeout: 15000 },
    t => exerciseOperator(t, false, phase));
}

const publicApply = (refuseRestore, nativeLogin = false, shapeFailure = false) =>
  async t => {
    const exec = promisify(execFile);
    const namespace = await exec("/usr/bin/unshare", ["--map-root-user", "--net", "--pid", "--fork",
      "/usr/bin/bwrap", "--unshare-user", "--disable-userns", "--unshare-pid",
      "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "/usr/bin/true"]).then(() => true, () => false);
    if (!namespace) return t.skip("Host lacks unprivileged PID/network/mount namespace support");

    const node = await realpath(process.execPath);
    const { base, lane, settings, baseline, work, saveSelection } = await fixture(t, node,
      nativeLogin ? "vp-claude-persistent" : undefined);
    if (nativeLogin) {
      const registry = new DatabaseSync(join(base, "roles.sqlite"));
      registry.prepare("UPDATE bindings SET role=? WHERE environment_id=?").run(lane.role, lane.environmentId);
      registry.close();
      saveSelection(selection);
      await mkdir(join(base, "claude-home/.claude"), { recursive: true, mode: 0o700 });
    }
    const marker = join(base, "outer-custody");
    const relayMarker = join(base, "outer-relay-state");
    const refuseUpstream = join(base, "refuse-upstream");
    const events = join(lane.cwd, "events.log");
    await writeFile(marker, "inert-synthetic-marker", { mode: 0o600 });
    await writeFile(relayMarker, "outer-only relay state");
    const runtime = join(base, "fixture-t3-runtime");
    const companions = join(runtime, "node_modules", "undici");
    await mkdir(companions, { recursive: true });
    const companion = join(companions, "index.js");
    const companionBytes = "inert runtime companion";
    await writeFile(companion, companionBytes);
    const fixturePlan = join(lane.cwd, "fixture.json");
    await writeFile(fixturePlan, JSON.stringify({ ...lane, marker, relayMarker, companion, companionBytes,
      events, settings, baseline: baseline.toString(), nativeLogin, shapeFailure,
      promptBytes: nativeLogin ? undefined : 8192 }));
    const source = await readFile(new URL("./fixtures/claude-operator-process.mjs", import.meta.url), "utf8");
    const websocket = join(lane.cwd, "bound-websocket.mjs");
    await copyFile(new URL("./fixtures/bound-websocket.mjs", import.meta.url), websocket);
    const t3 = join(runtime, "t3.mjs");
    await writeFile(t3, "#!" + node + "\n" + source
      .replace('"./bound-websocket.mjs"', JSON.stringify(websocket))
      .replace('new URL("./fixture.json", import.meta.url)', JSON.stringify(fixturePlan)), { mode: 0o700 });
    const gateway = join(lane.cwd, "gateway.mjs");
    await writeFile(gateway, "#!" + node + "\n" + source, { mode: 0o700 });
    if (nativeLogin) {
      await copyFile(new URL("./fixtures/claude-native-login-client.mjs", import.meta.url), join(lane.cwd, "claude.mjs"));
    } else await writeFile(join(lane.cwd, "claude.mjs"), `
import { appendFileSync } from "node:fs";
const { ANTHROPIC_BASE_URL, CLAUDE_CODE_OAUTH_TOKEN } = process.env;
process.on("SIGTERM", () => { appendFileSync(${JSON.stringify(events)}, "claude-stopped\\n"); process.exit(0); });
setInterval(() => {}, 1000);
void fetch(ANTHROPIC_BASE_URL + "/v1/messages?beta=true", {
  method: "POST", headers: { authorization: "Bearer " + CLAUDE_CODE_OAUTH_TOKEN,
    "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" },
  body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, max_tokens: 20, messages: [] }),
}).catch(() => {});
`);
    const artifacts = { t3, claude: node, gateway };
    const pins = { t3Companions: sha(sha(companionBytes) + "  ./undici/index.js\n") };
    for (const [name, path] of Object.entries(artifacts)) pins[name] = sha(await readFile(path));
    const plan = { lane, artifacts, pins, direct, baselineSha256: sha(baseline), gatewayPort: 32947,
      starts: new Date(Date.now() - 1000).toISOString(), expires: new Date(Date.now() + 60000).toISOString(),
      prompt: "x".repeat(8192) };
    if (nativeLogin) {
      for (const key of ["starts", "expires", "prompt"]) delete plan[key];
      Object.assign(plan, { direct: selection,
        durableEnrollment: true, credentialRoute: "native-login-pass-through" });
    }
    const planPath = join(base, "plan.json");
    const writePlan = async value => {
      // Keep the prompt-bearing one-shot plan above the former file ceiling
      // without relying on extended-length support in the RPC fixture.
      const bytes = JSON.stringify(value) + (nativeLogin ? "" : " ".repeat(256 * 1024));
      await writeFile(planPath, bytes, { mode: 0o600 });
      return sha(bytes);
    };
    const script = "scripts/gomodel-claude-operator.mjs";
    const apply = async (pin, loader, custody = marker) => {
      const file = await open(custody, "r");
      try {
        const child = spawn(node, [...(loader ? ["--experimental-loader", loader] : []), script, "apply", planPath, pin],
          { stdio: ["ignore", "ignore", "pipe", file.fd] });
        const closed = once(child, "close");
        t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
        return { child, closed };
      } finally { await file.close(); }
    };
    if (nativeLogin) {
      await exercisePublicNativeLogin(t, { exec, node, script, planPath, writePlan, plan, events, settings, baseline,
        base, work, shapeFailure });
      return;
    }

    const pin = await writePlan(plan);
    assert.equal((await (await apply("0".repeat(64))).closed)[0], 1);
    const wrongArtifact = await writePlan({ ...plan, pins: { ...pins, t3: "0".repeat(64) } });
    assert.equal((await (await apply(wrongArtifact)).closed)[0], 1);
    const wrongCompanions = await writePlan({ ...plan, pins: { ...pins, t3Companions: "0".repeat(64) } });
    assert.equal((await (await apply(wrongCompanions)).closed)[0], 1);
    await assert.rejects(readFile(join(work, "claim.json")), { code: "ENOENT" });
    assert.equal(await writePlan(plan), pin);

    const hold = spawn("/usr/bin/sleep", ["25"], { cwd: lane.cwd, stdio: "ignore" });
    const held = once(hold, "close");
    await once(hold, "spawn");
    try {
      assert.equal((await (await apply(pin)).closed)[0], 1);
      await assert.rejects(readFile(join(work, "claim.json")), { code: "ENOENT" });
    } finally { hold.kill(); await held; }

    const serviceBinary = join(base, "t3");
    await copyFile(node, serviceBinary);
    const service = spawn(serviceBinary, ["-e", "setInterval(() => {}, 1000)", "serve"], {
      cwd: tmpdir(), env: { T3CODE_HOME: base }, stdio: "ignore",
    });
    const serviceExited = once(service, "close");
    await once(service, "spawn");
    try {
      assert.equal((await (await apply(pin)).closed)[0], 1);
      await assert.rejects(readFile(join(work, "claim.json")), { code: "ENOENT" });
      assert.equal(service.exitCode, null);
    } finally { service.kill(); await serviceExited; }

    const mountedMarker = join(lane.cwd, "misplaced-custody");
    await writeFile(mountedMarker, "inert-synthetic-marker", { mode: 0o600 });
    assert.equal((await (await apply(pin, undefined, mountedMarker)).closed)[0], 1);
    await assert.rejects(readFile(join(work, "claim.json")), { code: "ENOENT" });

    // Only the *outer* process imports the synthetic transport. The public
    // apply CLI still launches the real namespaced worker and connects IPC.
    const transport = `
import assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
export function createClaudeStageEgress(custody, model, mode) {
  assert.equal(custody, "inert-synthetic-marker");
  assert.ok(existsSync(${JSON.stringify(marker)}));
  assert.ok(existsSync(${JSON.stringify(relayMarker)}));
  assert.deepEqual([model, mode], ["claude-sonnet-4-6", "oauth"]);
  return async (method, route, input, signal, observe) => {
    assert.deepEqual([method, route, input.body.model], ["POST", "/v1/messages?beta=true", model]);
    appendFileSync(${JSON.stringify(events)}, "outer-ipc-open\\n");
    if (${refuseRestore}) {
      while (!existsSync(${JSON.stringify(refuseUpstream)})) await delay(25, undefined, { signal });
      observe("http_status", 403);
      observe("unrecognized", "synthetic-sensitive-header");
      throw new Error("synthetic-sensitive-body");
    }
    return new Promise((resolve, reject) => signal.addEventListener("abort", () => {
      appendFileSync(${JSON.stringify(events)}, "outer-ipc-cancelled\\n");
      reject(signal.reason);
    }, { once: true }));
  };
}
`;
    const loader = join(base, "outer-loader.mjs");
    await writeFile(loader, `
export function resolve(specifier, context, next) {
  if (specifier === "../lib/gomodel-egress-relay.mjs" && context.parentURL.endsWith("/gomodel-claude-operator.mjs")) {
    return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(transport))}, shortCircuit: true };
  }
  return next(specifier, context);
}
`);
    const { child, closed } = await apply(pin, loader);
    let log = "";
    for (let attempt = 0; attempt < 400 && !log.includes("outer-ipc-open") && child.exitCode === null; attempt++) {
      log = await readFile(events, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      if (!log.includes("outer-ipc-open")) await delay(60);
    }
    assert.match(log, /outer-ipc-open/);
    assert.match(log, /custody-t3/);
    assert.match(log, /custody-gateway/);
    if (refuseRestore) {
      const staged = await readFile(settings);
      assert.notDeepEqual(staged, baseline);
      const holder = spawn("/usr/bin/sleep", ["45"], { cwd: lane.cwd, stdio: "ignore" });
      const exited = once(holder, "close");
      try {
        await once(holder, "spawn");
        await writeFile(refuseUpstream, "");
        assert.equal((await closed)[0], 1, "restore failed closed");
        const receipt = async name => JSON.parse(await readFile(join(work, name + ".json")));
        assert.deepEqual(await receipt("messages-refused"),
          { planSha256: pin, policyStage: "relay HTTP status", httpStatus: 403 });
        assert.deepEqual(await receipt("host-restore-refused"),
          { planSha256: pin, hostStage: "host lane process cwd" });
        assert.deepEqual(await receipt("restore-refused"), {
          planSha256: pin, failure: "strict stopped-state verification",
          restoreStage: "host stopped-state verification", operationStage: "Messages transport or policy",
          messagesStage: "private relay open",
        });
        assert.deepEqual(await readFile(settings), staged);
        for (const name of ["restored", "accounting"]) {
          await assert.rejects(readFile(join(work, name + ".json")), { code: "ENOENT" });
        }
      } finally { holder.kill(); await exited; }
      return;
    }
    await exec(node, [script, "rollback", planPath, pin]);
    assert.equal((await closed)[0], 1, "cancelled before joined accounting");
    log = await readFile(events, "utf8");
    for (const event of ["outer-ipc-cancelled", "native-interrupted", "claude-stopped", "native-stopped", "gateway-stopped"]) {
      assert.ok(log.includes(event), log);
    }
    assert.equal(log.match(/outer-ipc-open/g).length, 1);
    assert.deepEqual(await readFile(settings), baseline);
    const restored = JSON.parse(await readFile(join(work, "restored.json")));
    assert.deepEqual({ plan: restored.planSha256, settings: restored.baselineSha256, direct: restored.direct },
      { plan: pin, settings: sha(baseline), direct });
    await assert.rejects(readFile(join(work, "accounting.json")), { code: "ENOENT" });
  };

test("public apply hides custody, refuses host ownership, and joins IPC cancellation before restoring",
  { timeout: 120_000, skip: process.platform !== "linux" }, publicApply(false));

test("public apply records relay and host restore refusals with staged settings intact",
  { timeout: 120_000, skip: process.platform !== "linux" }, publicApply(true));

test("VP Claude enrollment and turn stop at the subscription pass-through fence", async t => {
  const base = mkdtempSync(join(tmpdir(), "claude-pass-through-fence-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const path = join(base, "plan.json");
  const bytes = JSON.stringify({ durableEnrollment: true, lane: { base, role: "vp-claude-persistent" } });
  await writeFile(path, bytes, { mode: 0o600 });
  const operator = new URL("../scripts/gomodel-claude-operator.mjs", import.meta.url).pathname;
  for (const [action, ...extra] of [["enroll"], ["turn", join(base, "missing-turn.json")]]) {
    await assert.rejects(promisify(execFile)(process.execPath, [operator, action, path, sha(bytes), ...extra]),
      error => error.code === 1 && error.stdout === "" &&
        error.stderr.includes("Claude subscription pass-through unavailable for this lane."));
  }
  await assert.rejects(readFile(join(base, "claude-operator", "claim.json")), { code: "ENOENT" });
});

test("native Claude login route accounts two manual turns without GoModel and restores", { timeout: 60000 },
  t => exerciseOperator(t, false, undefined, "native-login"));

async function exercisePublicNativeLogin(t, { exec, node, script, planPath, writePlan, plan, events, settings, baseline,
  base, work, shapeFailure }) {
  const sockets = new Set();
  const hello = Promise.withResolvers();
  const tunnelClosed = Promise.withResolvers();
  const auth = createServer(socket => {
    sockets.add(socket);
    socket.once("data", data => hello.resolve(data[0]));
    socket.once("close", () => { sockets.delete(socket); tunnelClosed.resolve(); });
  }).listen(0, "127.0.0.1");
  await once(auth, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    auth.close();
  });

  const marker = "synthetic-native-login-marker-204";
  const messages = `
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
let attempt = 0;
const note = event => appendFileSync(${JSON.stringify(events)}, event + "\\n");
export function createClaudeStageEgress(custody, model, mode) {
  assert.deepEqual([custody, model, mode], [undefined, "claude-sonnet-4-6", "native"]);
  return async (method, path, input, signal) => {
    assert.deepEqual([method, path, input.authorization, input.beta],
      ["POST", "/v1/messages?beta=true", "Bearer " + ${JSON.stringify(marker)}, "oauth-2025-04-20"]);
    note("outer-ipc-open-" + ++attempt);
    assert.equal(input.body.max_tokens, 100_000);
    assert.equal(input.body.messages[0].content.length, 2 * 1024 * 1024 + 1);
    const frames = [
      { type: "message_start", message: { id: "message", model, usage: { input_tokens: 3, cache_creation_input_tokens: 26_168 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "fixture" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "second fixture chunk" } },
      { type: "message_delta", usage: { output_tokens: 1445 } },
      { type: "message_stop" },
    ];
    return { requestId: "upstream", type: "text/event-stream", body: (async function* () {
      if (attempt === 2) {
        yield Buffer.from("data: " + JSON.stringify(frames[0]) + "\\n\\n");
        note("outer-ipc-stream-2");
        signal.throwIfAborted();
        await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => {
            note("outer-ipc-cancelled");
            reject(signal.reason);
          }, { once: true });
        });
        return;
      }
      for (const frame of frames) yield Buffer.from("data: " + JSON.stringify(frame) + "\\n\\n");
    })() };
  };
}
`;
  const authModule = new URL("../scripts/gomodel-claude-native-auth.mjs", import.meta.url).href;
  const authDial = `
import { connect } from "node:net";
import { startClaudeAuthRelay as start } from ${JSON.stringify(authModule)};
export { ownsClaudeSocket, startClaudeAuthConnect } from ${JSON.stringify(authModule)};
export const startClaudeAuthRelay = (directory, options) => start(directory, {
  ...options, dial: () => connect(${auth.address().port}, "127.0.0.1"),
});
`;
  const slowRestore = `
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import * as fs from "node:fs/promises";
export * from "node:fs/promises";
export async function realpath(path, ...args) {
  const events = ${JSON.stringify(events)};
  if (path === ${JSON.stringify(plan.artifacts.claude)} &&
      existsSync(events) && readFileSync(events, "utf8").includes("native-stopped")) {
    appendFileSync(events, "host-restore-check-started\\n");
    await delay(5500);
    appendFileSync(events, "host-restore-check-finished\\n");
  }
  return fs.realpath(path, ...args);
}
`;
  const loader = join(base, "native-loader.mjs");
  const substitutions = Object.fromEntries(Object.entries({
    "../lib/gomodel-egress-relay.mjs": messages, "./gomodel-claude-native-auth.mjs": authDial,
    ...(shapeFailure && { "node:fs/promises": slowRestore }),
  }).map(([specifier, source]) => [specifier, "data:text/javascript," + encodeURIComponent(source)]));
  await writeFile(loader, `
const substitutions = ${JSON.stringify(substitutions)};
export function resolve(specifier, context, next) {
  if (context.parentURL?.endsWith("/gomodel-claude-operator.mjs") && Object.hasOwn(substitutions, specifier)) {
    return { url: substitutions[specifier], shortCircuit: true };
  }
  return next(specifier, context);
}
`);
  const pin = await writePlan(plan);
  const child = spawn(node, ["--experimental-loader", loader, script, "enroll", planPath, pin],
    { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { output += data; });
  const closed = once(child, "close");
  t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
  function cli(action, ...args) { return exec(node, [script, action, planPath, pin, ...args], { timeout: 90_000 }); }
  async function waitFor(path, accept) {
    for (let attempt = 0; attempt < 1000 && child.exitCode === null; attempt++) {
      const value = await readFile(path, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      if (value && accept(value)) return value;
      await delay(50);
    }
    const receipts = await Promise.all(["restored", "restore-refused", "messages-refused"].map(name =>
      readFile(join(work, name + ".json"), "utf8").catch(() => "")));
    assert.fail("Missing " + path + "\n" + output + "\n" + receipts.join("\n") + "\n" +
      await readFile(events, "utf8").catch(() => ""));
  }
  const ready = turn => waitFor(join(work, "ordinary-ready.json"), value => JSON.parse(value).turn === turn);
  const input = join(base, "turn.json");
  await writeFile(input, JSON.stringify({ text: "synthetic public turn" }), { mode: 0o600 });
  await ready(1);
  assert.equal(JSON.parse((await cli("turn", input)).stdout).turn, 1);
  const receipt = JSON.parse(await waitFor(join(work, "accounting-1.json"), Boolean));
  assert.deepEqual(receipt, { planSha256: pin, run: sha("owned-run"), attempt: sha("attempt"),
    session: sha("session"), row: sha("upstream"), input: 3, output: 1445, create: 26_168, read: null });
  await ready(2);
  assert.equal(JSON.parse((await cli("turn", input)).stdout).turn, 2);
  if (shapeFailure) {
    assert.deepEqual(await closed, [1, null], "failed turn exits unsuccessfully even after safe restoration");
  } else {
    await waitFor(events, value => value.includes("outer-ipc-stream-2"));
    assert.equal(await hello.promise, 22, "auth tunnel carried the TLS ClientHello");
    assert.equal(sockets.size, 1);
    await assert.rejects(cli("turn", input), "serial admission refuses another turn while active");
    await cli("stop");
    await tunnelClosed.promise;
    assert.deepEqual(await closed, [0, null]);
  }
  const log = await readFile(events, "utf8");
  const transportEvents = shapeFailure ? ["host-restore-check-started", "host-restore-check-finished"] :
    ["outer-ipc-cancelled"];
  for (const event of ["custody-t3", "readonly-companion", "native-interrupted", "claude-exited", "native-stopped",
    ...transportEvents]) assert.ok(log.includes(event), log);
  if (shapeFailure) assert.doesNotMatch(log, /outer-ipc-open-2/);
  assert.doesNotMatch(log, /gateway/);
  assert.equal(sockets.size, 0);
  assert.deepEqual(await readFile(settings), baseline);
  const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"), { readOnly: true });
  try {
    const row = state.prepare("SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?")
      .get(plan.lane.threadId);
    assert.deepEqual(JSON.parse(row.payload_json).modelSelection, plan.direct);
  } finally { state.close(); }
  assert.deepEqual(JSON.parse(await readFile(join(work, "restored.json"), "utf8")),
    { planSha256: pin, baselineSha256: sha(baseline), direct: plan.direct,
      ...(shapeFailure && { failure: "Messages transport or policy", messagesStage: "worker request shape", messagesPredicate: "stream" }) });
  await assert.rejects(readFile(join(work, "restore-refused.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(work, "accounting-2.json")), { code: "ENOENT" });
  await assert.rejects(cli("turn", input));
  const usage = new DatabaseSync(join(work, "usage.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(usage.prepare("SELECT request_id, input_tokens, output_tokens, cache_create FROM usage").all().map(row => ({ ...row })),
      [{ request_id: "upstream", input_tokens: 3, output_tokens: 1445, cache_create: 26_168 }]);
  } finally { usage.close(); }
  const authLog = await readFile(join(work, "auth.ndjson"), "utf8");
  if (shapeFailure) assert.equal(authLog, "");
  else {
    const [entry] = authLog.trim().split("\n").map(JSON.parse);
    assert.deepEqual(Object.keys(entry), ["host", "time", "sentBytes", "receivedBytes"]);
    assert.equal(entry.host, "platform.claude.com");
    assert.ok(entry.sentBytes > 0);
  }
  assert.ok(![authLog, log, output].some(text => text.includes(marker)));
  for (const file of ["usage.sqlite", "accounting-1.json", "claim.json", "staged.json", "restored.json"]) {
    assert.ok(!(await readFile(join(work, file))).includes(marker), file);
  }
}

test("public native login joins streamed usage and stops a hung stream and auth tunnel before exact restore",
  { timeout: 120000, skip: process.platform !== "linux" }, publicApply(false, true));

test("public Claude request shape refusal restores after a healthy slow host stopped-state check",
  { timeout: 120000, skip: process.platform !== "linux" }, publicApply(false, true, true));
