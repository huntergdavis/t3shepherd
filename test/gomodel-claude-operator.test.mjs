import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, open, readFile, copyFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { test } from "node:test";
import { NativePiT3StartupError } from "../scripts/gomodel-pi-native-t3.mjs";
import { runClaudeOperator } from "../scripts/gomodel-claude-operator.mjs";
import { closeListener, listener, loopback } from "../scripts/gomodel-claude-site-binding.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const selection = { instanceId: "claudeAgent", model: "claude-sonnet-4-6" };
const direct = { ...selection, model: "direct-model" };

async function fixture(t, binaryPath = "/synthetic/claude") {
  const base = mkdtempSync(join(tmpdir(), "claude-operator-"));
  mkdirSync(join(base, "project"));
  mkdirSync(join(base, "userdata"));
  const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  const registry = new DatabaseSync(join(base, "roles.sqlite"));
  t.after(() => { state.close(); registry.close(); rmSync(base, { recursive: true, force: true }); });
  const lane = { base, cwd: join(base, "project"), project: "t3shepherd",
    role: "vp-claude", threadId: "claude-thread", environmentId: "private-claude" };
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

async function exerciseOperator(t, drift, cancelAt) {
  const { base, lane, state, settings, baseline, work, saveSelection } = await fixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const plan = { lane, artifacts: { claude: "/synthetic/claude" }, direct, baselineSha256: sha(baseline),
    expires: new Date(Date.now() + 12000).toISOString(), maxOutput: 20, maxTokens: 4020, inputReserve: 4000,
    prompt: "Synthetic request" };
  const planPath = join(base, "plan.json");
  const planBytes = JSON.stringify(plan);
  const planSha = sha(planBytes);
  await writeFile(planPath, planBytes, { mode: 0o600 });
  let sent, nativeStopped = false, gatewayStopped = false, upstreamCalls = 0, gatewayStarts = 0, nativeStarts = 0;
  if (cancelAt === "gateway") controller.abort();
  const view = { runs: [], attempts: [], providerTurns: [] };
  const mutations = [];
  if (cancelAt === "foreign-run") view.runs.push({ id: "foreign-run", status: "running" });
  let send;
  const operation = runClaudeOperator(plan, {
    planSha, signal: controller.signal,
    checkArtifacts: async () => {}, verifyExited: async () => {},
    async verifyHost(phase) {
      if (cancelAt === "native" && phase === "native") {
        assert.notDeepEqual(await readFile(settings), baseline);
        controller.abort();
      }
    },
    findChild: async () => ({ pid: 1 }), verifyChild: async () => true,
    async startNative() {
      nativeStarts++;
      if (cancelAt === "startup-failure") {
        throw new NativePiT3StartupError("inert diagnostic marker", "unverified", undefined, "environment discovery");
      }
      const profile = join(base, "claude-routed");
      const env = Object.fromEntries(JSON.parse(await readFile(settings)).providerInstances.claudeAgent.environment
        .map(({ name, value }) => [name, value]));
      assert.match(env.CLAUDE_CODE_OAUTH_TOKEN, /^sk-ant-oat01-/);
      send = () => fetch(env.ANTHROPIC_BASE_URL + "/v1/messages?beta=true", {
        method: "POST", headers: { authorization: "Bearer " + env.CLAUDE_CODE_OAUTH_TOKEN,
          "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" },
        body: JSON.stringify({ model: selection.model, stream: true, max_tokens: 20, messages: [] }),
      });
      return { environmentId: lane.environmentId, async stop() { nativeStopped = true; },
        processState: () => nativeStopped ? "exited" : "exit-not-observed",
        async rpc(method, command) {
          if (method.endsWith("getThreadProjection")) return view;
          mutations.push(command.type);
          if (command.type === "thread.model-selection.set") return saveSelection(command.modelSelection);
          assert.equal(command.type, "message.dispatch");
          state.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('owned-run', 'claude-thread', 1, 'running', 'claudeAgent', 'provider-thread', NULL)");
          view.runs.push({ id: "owned-run", status: "running", modelSelection: selection });
          view.attempts.push({ id: "attempt", runId: "owned-run" });
          sent = (async () => {
            const response = await send();
            assert.equal(response.status, 200);
            await response.text();
            mkdirSync(join(profile, "projects"));
            await writeFile(join(profile, "projects/session.jsonl"), JSON.stringify({
              type: "assistant", requestId: response.headers.get("request-id"), message: { id: "message" },
              sessionId: "session", uuid: "uuid",
            }));
            Object.assign(view.runs[0], { status: "completed", completedAt: "done" });
            view.attempts[0].completedAt = "done";
            view.providerTurns.push({ id: "turn", runAttemptId: "attempt" });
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
        assert.equal(reply.status, 200);
        db.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
          "row", "message", "/p/anthropic/v1/messages", "anthropic", selection.model,
          req.headers["x-gomodel-user-path"], JSON.stringify(req.headers["x-gomodel-labels"].split(",")),
          null, 3, 5, 8, "{}");
        res.writeHead(200, { "content-type": "text/event-stream", "request-id": reply.headers.get("request-id") }).end(body);
      });
      return { origin: loopback(gateway), key: "fixture-gateway", db: path,
        async stop() { await closeListener(gateway); db.close(); gatewayStopped = true; } };
    },
    async openUpstream(method, path, { beta }) {
      assert.deepEqual([method, path, beta], ["POST", "/v1/messages?beta=true", "oauth-2025-04-20"]);
      upstreamCalls++;
      return { type: "text/event-stream", requestId: "upstream", body: [
        { type: "message_start", message: { id: "message", model: selection.model, usage: { input_tokens: 3 } } },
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

test("Claude operator joins one scoped Messages turn and rollback restores exact bytes",
  { timeout: 15000 }, t => exerciseOperator(t, false));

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

test("public apply hides custody, refuses host ownership, and joins IPC cancellation before restoring",
  { timeout: 70000, skip: process.platform !== "linux" }, async t => {
    const exec = promisify(execFile);
    const namespace = await exec("/usr/bin/unshare", ["--map-root-user", "--net", "--pid", "--fork",
      "/usr/bin/bwrap", "--unshare-user", "--disable-userns", "--unshare-pid",
      "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "/usr/bin/true"]).then(() => true, () => false);
    if (!namespace) return t.skip("Host lacks unprivileged PID/network/mount namespace support");

    const node = await realpath(process.execPath);
    const { base, lane, settings, baseline, work } = await fixture(t, node);
    const marker = join(base, "outer-custody");
    const relayMarker = join(base, "outer-relay-state");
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
      events, settings, baseline: baseline.toString() }));
    const source = await readFile(new URL("./fixtures/claude-operator-process.mjs", import.meta.url), "utf8");
    const websocket = join(lane.cwd, "bound-websocket.mjs");
    await copyFile(new URL("./fixtures/bound-websocket.mjs", import.meta.url), websocket);
    const t3 = join(runtime, "t3.mjs");
    await writeFile(t3, "#!" + node + "\n" + source
      .replace('"./bound-websocket.mjs"', JSON.stringify(websocket))
      .replace('new URL("./fixture.json", import.meta.url)', JSON.stringify(fixturePlan)), { mode: 0o700 });
    const gateway = join(lane.cwd, "gateway.mjs");
    await writeFile(gateway, "#!" + node + "\n" + source, { mode: 0o700 });
    await writeFile(join(lane.cwd, "claude.mjs"), `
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
      maxOutput: 20, maxTokens: 4020, inputReserve: 4000, prompt: "Synthetic request" };
    const planPath = join(base, "plan.json");
    const writePlan = async value => {
      const bytes = JSON.stringify(value);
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
export function createClaudeStageEgress(custody, model, mode) {
  assert.equal(custody, "inert-synthetic-marker");
  assert.ok(existsSync(${JSON.stringify(marker)}));
  assert.ok(existsSync(${JSON.stringify(relayMarker)}));
  assert.deepEqual([model, mode], ["claude-sonnet-4-6", "oauth"]);
  return async (method, route, input, signal) => {
    assert.deepEqual([method, route, input.body.model], ["POST", "/v1/messages?beta=true", model]);
    appendFileSync(${JSON.stringify(events)}, "outer-ipc-open\\n");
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
  });
