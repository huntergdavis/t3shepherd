import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { fileIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { codexCustodyTarget, codexDurablePurpose } from "../scripts/gomodel-codex-custody.mjs";
import { startDurableCodex, submitDurableCodexTurn } from "../scripts/gomodel-codex-durable.mjs";
import { until } from "../scripts/gomodel-pi-native-t3.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const save = (path, value) => writeFile(path, value, { mode: 0o600 });
const json = async path => JSON.parse(await readFile(path));
const exists = path => access(path).then(() => true, () => false);
const exec = promisify(execFile);
const accountFixture = fileURLToPath(new URL("./fixtures/gomodel-codex-durable-account.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../scripts/gomodel-codex-durable.mjs", import.meta.url));

async function setup(t, variant) {
  const root = await mkdtemp(join(tmpdir(), "codex-durable-"));
  const base = join(root, "lane"), account = join(root, "account");
  const work = join(base, "codex-operator"), cwd = join(base, "project");
  const directProfile = join(base, "codex-direct/config.toml");
  const settings = join(base, "userdata/settings.json");
  for (const directory of [base, account, cwd, join(base, "userdata"), join(base, "codex-direct")]) {
    await mkdir(directory, { mode: 0o700 });
  }
  const bin = await realpath(process.execPath);
  const binaryPin = await stageFileDigest(bin);
  const direct = { instanceId: "codex", model: "gpt-5" };
  const baseline = JSON.stringify({ providerInstances: { codex: { driver: "codex", enabled: true, config: {
    setupMode: "existing", binaryPath: bin, homePath: join(base, "codex-direct"),
  } } } }, null, 2);
  const profile = 'model_provider = "openai"\n';
  const lane = { base, cwd, project: "t3shepherd", role: "fixture", threadId: "thread", environmentId: "fixture-env" };
  await save(settings, baseline);
  await save(directProfile, profile);
  await save(join(base, "userdata/environment-id"), lane.environmentId);
  const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  const registry = new DatabaseSync(join(base, "roles.sqlite"));
  state.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, provider_instance_id TEXT,
      active_provider_thread_id TEXT, payload_json TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER,
      status TEXT, provider_instance_id TEXT, provider_thread_id TEXT, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, thread_id TEXT,
      provider_instance_id TEXT, driver TEXT);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('provider-thread', 'thread', 'codex', 'codex');
  `);
  state.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(lane.project, cwd);
  state.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, 'codex', 'provider-thread', ?, NULL, NULL)")
    .run(lane.threadId, lane.project, JSON.stringify({ modelSelection: direct }));
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  registry.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, NULL)").run(lane.environmentId, lane.project, lane.role, lane.threadId);
  registry.close();

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const origin = "http://127.0.0.1:" + probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const now = Date.now();
  const plan = { version: 1, purpose: codexDurablePurpose, host: hostname(), uid: process.getuid(),
    baseIdentity: fileIdentity(await stat(base, { bigint: true })), lane,
    custody: { root: account, identity: fileIdentity(await stat(account, { bigint: true })), accountSha256: sha256("fixture") },
    relayOrigin: origin, window: { epoch: "fixture-epoch",
      notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 6000).toISOString(),
    },
    artifacts: { t3: bin, codex: bin }, pins: { t3: binaryPin, codex: binaryPin },
    direct, baselineSha256: sha256(baseline), directProfileSha256: sha256(profile),
    mcpArgs: ['mcp_servers.sheep-recall={command="/bin/false"}', 'mcp_servers.t3shepard-team={command="/bin/false"}'],
    budget: { uploadBytes: 4096, outputTokens: 32, totalTokens: 4096 },
  };
  const pin = sha256(JSON.stringify(plan));
  const target = codexCustodyTarget(plan, pin);
  if (variant === "wrong-approval") target.origin = "http://127.0.0.1:23456";
  await save(join(base, "plan.json"), JSON.stringify(plan));
  await save(join(account, "approval.json"), JSON.stringify({ decision: "approved", target }));
  if (variant === "idle-stop") {
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = { exp: Math.floor(now / 1000) + 300, "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } };
    const token = [encode({ alg: "RS256" }), encode(claims), Buffer.from("synthetic").toString("base64url")].join(".");
    await save(join(account, "auth.json"), JSON.stringify({ tokens: { access_token: token } }));
  }

  const stop = new AbortController();
  const requests = [], runs = [], attempts = [], sent = [];
  let exited = false, starts = 0;
  const recordSelection = selection => state.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = ?")
    .run(JSON.stringify({ modelSelection: selection }));
  const started = startDurableCodex(base, pin, {
    signal: stop.signal, verifyChild: async () => true, verifyGroupExited: () => exited,
    ...(variant !== "idle-stop" && { spawnAccount: (laneBase, planPin) => fork(accountFixture, [laneBase, planPin, variant],
      { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] }) }),
    async startNative({ env }) {
      starts++;
      const routed = await readFile(join(base, "codex-routed/config.toml"), "utf8");
      const url = /^base_url = "(.*)"$/m.exec(routed)[1];
      const modelSelection = { instanceId: "codex", model: "gpt-6.2-sol" };
      function complete(run, status) {
        if (run.completedAt) return;
        run.status = status;
        run.completedAt = new Date().toISOString();
        attempts.find(attempt => attempt.runId === run.id).completedAt = run.completedAt;
        state.prepare("UPDATE orchestration_v2_projection_runs SET status = ?, completed_at = ? WHERE run_id = ?")
          .run(run.status, run.completedAt, run.id);
      }
      async function rpc(method, command) {
        if (method === "orchestration.getThreadProjection") return { runs: structuredClone(runs), attempts: structuredClone(attempts) };
        if (command.type === "thread.model-selection.set") return recordSelection(command.modelSelection);
        if (command.type === "run.interrupt") return complete(runs.find(run => run.id === command.runId), "interrupted");
        assert.equal(command.type, "message.dispatch");
        sent.push({ text: command.text, freshContext: command.freshContext });
        const run = { id: "run-" + sent.length, status: "running", modelSelection };
        runs.push(run);
        attempts.push({ runId: run.id });
        state.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, 'thread', ?, 'running', 'codex', 'provider-thread', NULL)")
          .run(run.id, runs.length);
        requests.push(fetch(url + "/responses", {
          method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + env.T3SHEPHERD_CODEX_PRIVATE_INGRESS },
          body: JSON.stringify({ model: modelSelection.model, input: command.text, stream: true, store: false }),
        }).then(async response => {
          assert.equal(response.status, 200);
          assert.match(await response.text(), /response\.completed.*\n\ndata: \[DONE\]\n\n$/);
          complete(run, "completed");
        }).catch(error => {
          complete(run, "failed");
          if (variant !== "uncertain-close") throw error;
        }));
        void requests.at(-1).catch(() => {});
      }
      return {
        pid: process.pid, environmentId: lane.environmentId, rpc,
        withRollbackRpc: operation => operation(rpc),
        async stop() { exited = true; },
        processState: () => exited ? "exited" : "exit-not-observed",
      };
    },
  });
  void started.catch(() => {});
  t.after(async () => {
    stop.abort();
    await started.catch(() => {});
    await Promise.allSettled(requests);
    state.close();
    await rm(root, { recursive: true, force: true });
  });
  const ready = turn => until(async () => {
    const path = join(work, "ordinary-ready.json");
    return await exists(path) && (await json(path)).turn === turn;
  }, "manual turn " + turn, 9000);
  async function submit(turn, throughCli = false) {
    const input = join(root, "turn-" + turn + "-" + randomUUID() + ".json");
    await save(input, JSON.stringify({ text: "Ordinary fixture turn " + turn }));
    if (!throughCli) return submitDurableCodexTurn(base, pin, String(turn), input);
    return JSON.parse((await exec(process.execPath, [cli, "turn", base, pin, String(turn), input])).stdout);
  }
  return { account, work, baseline, profile, direct, directProfile, settings, pin, started, ready, submit,
    stop, sent, requests, spawns: () => starts, exited: () => exited, activationEnd: Date.parse(plan.window.deadline),
    selection: () => JSON.parse(state.prepare("SELECT payload_json FROM orchestration_v2_projection_threads").get().payload_json).modelSelection,
    addThread: () => state.prepare("INSERT INTO orchestration_v2_projection_threads VALUES ('sibling', ?, 'codex', NULL, '{}', NULL, NULL)")
      .run(lane.project),
  };
}

test("durable Codex starts idle, joins serial turns through the account child, and revokes before restore", { timeout: 20_000 }, async t => {
  const f = await setup(t, "ordinary");
  await f.ready(1);
  assert.equal(f.spawns(), 1);
  assert.equal(f.sent.length, 0);
  const submissions = await Promise.allSettled([f.submit(1, true), f.submit(1, true)]);
  assert.equal(submissions.filter(item => item.status === "fulfilled").length, 1);
  await until(() => exists(join(f.account, "opened-1")), "first upstream");
  await assert.rejects(() => f.submit(2));
  await save(join(f.account, "release-1"), "");
  await f.ready(2);
  await until(() => Date.now() > f.activationEnd, "expiry of the activation window", 8000);
  await f.submit(2, true);
  await save(join(f.account, "release-2"), "");
  await f.ready(3);
  await Promise.all(f.requests);
  assert.deepEqual(f.sent, [
    { text: "Ordinary fixture turn 1", freshContext: true }, { text: "Ordinary fixture turn 2", freshContext: false },
  ]);
  for (const turn of [1, 2]) {
    const local = await json(join(f.work, turn === 1 ? "accounting.json" : "accounting-2.json"));
    const producer = await json(join(f.account, "codex-durable-account", "usage-" + turn + ".json"));
    assert.equal(local.planSha256, f.pin);
    assert.equal(local.turn, turn);
    assert.equal(local.scope, "/projects/t3shepherd/roles/fixture");
    assert.equal(local.runSha256, sha256("run-" + turn));
    assert.equal(local.requestSha256, sha256(producer.requestId));
    assert.equal(local.responseSha256, sha256(producer.responseId));
    assert.equal(producer.planSha256, f.pin);
    assert.deepEqual(local.tokens, [7 + turn, 3, 10 + turn]);
    assert.deepEqual(local.tokens, producer.tokens);
    assert.deepEqual([local.attempts, local.retries, producer.attempts, producer.retries, producer.rows], [1, 0, 1, 0, 1]);
    assert.deepEqual(await json(join(f.account, "transport-close-" + turn)), { restored: false });
  }
  f.stop.abort();
  await f.started;
  assert.equal(f.exited(), true);
  assert.deepEqual(await json(join(f.account, "codex-durable-account/revoked.json")),
    { planSha256: f.pin, epoch: "fixture-epoch", state: "revoked" });
  assert.equal((await json(join(f.work, "restored.json"))).baselineSha256, sha256(f.baseline));
  assert.equal(await readFile(f.settings, "utf8"), f.baseline);
  assert.equal(await readFile(f.directProfile, "utf8"), f.profile);
  assert.deepEqual(f.selection(), f.direct);
  await assert.rejects(() => f.submit(3));
});

test("durable Codex publishes refusal only when a stopped active turn lacks account revocation proof", { timeout: 20_000 }, async t => {
  const f = await setup(t, "uncertain-close");
  await f.ready(1);
  await f.submit(1);
  await until(() => exists(join(f.account, "opened-1")), "in-flight fixture transport");
  f.stop.abort();
  await assert.rejects(f.started);
  assert.equal(f.exited(), true);
  assert.deepEqual(await json(join(f.account, "transport-close-1")), { restored: false });
  assert.equal(await exists(join(f.account, "codex-durable-account/revoked.json")), false);
  assert.equal(await exists(join(f.work, "restored.json")), false);
  assert.equal(await exists(join(f.work, "accounting.json")), false);
  assert.equal(await exists(join(f.work, "ordinary-ready.json")), false);
  assert.equal((await json(join(f.work, "restore-refused.json"))).planSha256, f.pin);
});

test("default account child loads a pinned synthetic snapshot and stops from idle without egress", { timeout: 15_000 }, async t => {
  const f = await setup(t, "idle-stop");
  await f.ready(1);
  f.stop.abort();
  await f.started;
  assert.equal(f.sent.length, 0);
  assert.equal(f.exited(), true);
  assert.equal((await json(join(f.account, "codex-durable-account/revoked.json"))).state, "revoked");
  assert.equal(await exists(join(f.account, "codex-durable-account/usage-1.json")), false);
  assert.equal(await readFile(f.settings, "utf8"), f.baseline);
});

test("durable Codex refuses a producer approval for a different exact relay target before native startup", { timeout: 10_000 }, async t => {
  const f = await setup(t, "wrong-approval");
  await assert.rejects(f.started);
  assert.equal(f.spawns(), 0);
  assert.equal(await exists(join(f.account, "codex-durable-account")), false);
  assert.equal(await exists(f.work), false);
  assert.equal(await readFile(f.settings, "utf8"), f.baseline);
});

test("durable Codex fences a lane that gains a second thread after startup", { timeout: 15_000 }, async t => {
  const f = await setup(t, "late-thread");
  await f.ready(1);
  f.addThread();
  await f.submit(1);
  await assert.rejects(f.started);
  assert.equal(f.sent.length, 0);
  assert.equal(await exists(join(f.account, "opened-1")), false);
  assert.equal((await json(join(f.account, "codex-durable-account/revoked.json"))).state, "revoked");
  assert.equal(await readFile(f.settings, "utf8"), f.baseline);
});
