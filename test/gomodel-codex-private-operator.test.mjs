import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readStageExecutable, stageExecutablePin, stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { directoryAnchor, fileIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { applyIsolatedCodex } from "../scripts/gomodel-codex-isolated-operator.mjs";
import { prepareOfflineCodexRelay } from "../scripts/gomodel-codex-offline-relay.mjs";
import { runPrivateCodexOperator } from "../scripts/gomodel-codex-private-operator.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const save = (path, value) => writeFile(path, value, { mode: 0o600 });
const delta = 'data: {"type":"response.output_text.delta","delta":"fixture"}\n\n';
const completion = 'data: {"type":"response.completed","response":{"id":"response","status":"completed","usage":{"input_tokens":7,"output_tokens":3,"total_tokens":10}}}\n\ndata: [DONE]\n\n';
const wrongApplyStatus = variant => ["custody-scope", "custody-failed-handoff"].includes(variant);
const directCleanup = {
  "direct-no-proof": undefined,
  "direct-cleanup-throws": () => { throw new Error("cleanup fixture failed"); },
  "direct-unconfirmed-cleanup": () => ({ revoked: true }),
  "direct-confirmed-cleanup": () => true,
};

test("cached executable proof rehashes after the artifact changes in place", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-executable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "sleep");
  await copyFile("/usr/bin/sleep", binary);
  const original = await stageExecutablePin(binary);
  await appendFile(binary, "different bytes");
  const updated = await stageExecutablePin(binary);
  const child = spawn(binary, ["30"], { stdio: "ignore" });
  const closed = once(child, "close");
  try {
    await once(child, "spawn");
    assert.notEqual(original.sha256, updated.sha256);
    assert.equal(await readStageExecutable(child.pid, original), updated.sha256);
    assert.equal(await readStageExecutable(child.pid, updated), updated.sha256);
  } finally { child.kill("SIGTERM"); await closed; }
});

async function custodyFixture(t, base, variant, callbacks) {
  const directory = await open(base);
  const socket = join(base, "account.sock");
  let appliedAt, readStatus = false, revoked = false, requestId, problem;
  const server = createServer((req, res) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { target, requestId: id, body } = JSON.parse(Buffer.concat(chunks));
      assert.equal(req.method, "POST");
      assert.deepEqual(target, callbacks.target());
      switch (req.url) {
        case "/v1/codex/apply":
          assert.equal(appliedAt, undefined);
          callbacks.apply();
          appliedAt = new Date().toISOString();
          return res.writeHead(204).end();
        case "/v1/codex/status":
          readStatus = true;
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(
            revoked ? { target, state: "revoked" } : { state: "applied", appliedAt, target: wrongApplyStatus(variant) ?
              { ...target, lane: { ...target.lane, threadId: "wrong" } } : target }));
        case "/v1/codex/responses":
          assert.ok(appliedAt && !revoked && !requestId);
          requestId = id;
          assert.equal(body.input, "Ordinary fixture work");
          assert.equal(body.store, false);
          assert.equal(body.max_output_tokens, 32);
          callbacks.forward();
          return res.writeHead(200, { "content-type": "text/event-stream" }).end(delta + completion);
        case "/v1/codex/usage":
          assert.equal(id, requestId);
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            target, requestId, responseId: "response", tokens: variant === "custody-usage" ? [7, 4, 11] : [7, 3, 10],
            attempts: 1, retries: 0, rows: 1,
          }));
        case "/v1/codex/revoke":
          assert.ok(appliedAt && readStatus);
          await callbacks.revoke();
          revoked = !["custody-unverified", "custody-failed-handoff"].includes(variant);
          return res.writeHead(204).end();
        default: assert.fail("unknown custody operation");
      }
    })().catch(error => { problem = error; res.writeHead(500).end(); });
  });
  const address = join(directoryAnchor(directory), "account.sock");
  server.listen(address);
  await once(server, "listening");
  await chmod(socket, 0o600);
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await directory.close();
    assert.equal(problem, undefined);
  });
  return { socket, identity: fileIdentity(await lstat(socket, { bigint: true })) };
}

for (const variant of ["accounted", "stalled-fixture", "row-mismatch", "unverified-stop", "stale-baseline", "wrong-role",
  "wrong-relay", "direct-before-acquire", ...Object.keys(directCleanup),
  "custody-accounted", "custody-scope", "custody-failed-handoff", "custody-usage", "custody-unverified", "custody-stop"]) {
  test("private Codex operator scoped entry and rollback: " + variant, { timeout: 18000 }, async t => {
    const base = await mkdtemp(join(tmpdir(), "codex-operator-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const cwd = join(base, "project");
    for (const path of [cwd, join(base, "userdata"), join(base, "codex-direct")]) await mkdir(path, { mode: 0o700 });
    const settings = join(base, "userdata/settings.json");
    const directPath = join(base, "codex-direct/config.toml");
    const bin = await realpath(process.execPath);
    const pin = await stageFileDigest(bin);
    const direct = { instanceId: "codex", model: "gpt-5" };
    let selected = direct;
    const baseline = Buffer.from(JSON.stringify({ providerInstances: { codex: {
      driver: "codex", enabled: true, config: {
        setupMode: "existing", binaryPath: bin, homePath: join(base, "codex-direct"),
      },
    } } }, null, 2));
    const profile = Buffer.from('model_provider = "openai"\n');
    const lane = { base, cwd, project: "t3shepherd", role: "fixture", threadId: "thread", environmentId: "fixture-env" };
    await save(settings, baseline);
    await save(directPath, profile);
    await save(join(base, "userdata/environment-id"), lane.environmentId);
    const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
    const registry = new DatabaseSync(join(base, "roles.sqlite"));
    const custodied = variant.startsWith("custody-");
    const stalled = variant === "stalled-fixture" || variant === "custody-stop";
    const realLease = variant === "accounted" || stalled || custodied;
    const cancellation = new AbortController();
    const lateStream = Promise.withResolvers();
    let lateReads = 0;
    const usage = realLease ? undefined : new DatabaseSync(join(base, "relay-usage.sqlite"));
    t.after(() => { state.close(); registry.close(); usage?.close(); });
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
    registry.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, NULL)").run(lane.environmentId, lane.project, variant === "wrong-role" ? "other" : lane.role, lane.threadId);
    usage?.exec(`CREATE TABLE usage (request_id TEXT, provider_id TEXT, endpoint TEXT, provider_name TEXT, model TEXT,
      user_path TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER)`);
    if (variant === "direct-before-acquire") usage.exec("INSERT INTO usage (request_id) VALUES ('prior')");
    const directHandoffFailed = Object.hasOwn(directCleanup, variant);
    const producerState = join(base, "synthetic-producer-applied");
    let cleanupCalls = 0;
    let leaseClosed = false, nativeStopped = false, requests = 0, reads = 0, acquisitions = 0, spawns = 0;
    const appliedPath = join(base, "relay-applied.json");
    const prepared = realLease && !custodied ? await prepareOfflineCodexRelay({
      base,
      async readApplied() {
        reads++;
        return JSON.parse(await readFile(appliedPath, "utf8"));
      },
      openFixtureStream(payload) {
        requests++;
        assert.equal(payload.model, "gpt-6.2-sol");
        assert.equal(payload.input, "Ordinary fixture work");
        assert.equal(payload.store, false);
        assert.equal(payload.max_output_tokens, 32);
        if (stalled) {
          cancellation.abort(new Error("cancel stalled fixture"));
          return lateStream.promise;
        }
        return [Buffer.from(delta), Buffer.from(completion)];
      },
    }) : undefined;
    if (prepared) t.after(prepared.close);
    const server = realLease ? undefined : createServer(async (request, response) => {
      requests++;
      assert.equal(request.url, "/v1/responses");
      assert.equal(request.headers.authorization, "Bearer synthetic-relay");
      assert.equal(request.headers["x-gomodel-user-path"], "/projects/t3shepherd/roles/fixture");
      for await (const _ of request) { /* drain the bounded fixture request */ }
      usage.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run("gateway", variant === "row-mismatch" ? "wrong" : "response", "/v1/responses",
          "codex", "gpt-6.2-sol", "/projects/t3shepherd/roles/fixture", 7, 3, 10);
      response.writeHead(200, { "content-type": "text/event-stream" }).end("data: [DONE]\n\n");
    }).listen(0, "127.0.0.1");
    if (server) {
      t.after(() => { server.close(); server.closeAllConnections(); });
      await once(server, "listening");
    }
    const portProbe = custodied ? createServer().listen(0, "127.0.0.1") : undefined;
    if (portProbe) await once(portProbe, "listening");
    const origin = prepared?.origin ?? "http://127.0.0.1:" + (server ?? portProbe).address().port;
    if (portProbe) await new Promise(resolve => portProbe.close(resolve));
    const budget = { uploadBytes: 65536, outputTokens: 32, totalTokens: 300 };
    const window = { epoch: "fixture-epoch", notBefore: new Date(Date.now() - 1000).toISOString(),
      deadline: new Date(Date.now() + 15000).toISOString() };
    const mcpArgs = ["mcp_servers.sheep-recall={enabled=false}", "mcp_servers.t3shepard-team={enabled=false}"];
    const plan = { version: 1, lane, artifacts: { t3: bin, codex: bin }, pins: { t3: pin, codex: pin },
      direct, budget, window, relayOrigin: origin, mcpArgs, baselineSha256: digest(variant === "stale-baseline" ? "stale" : baseline), directProfileSha256: digest(profile), prompt: "Inert smoke." };
    let planSha256;
    if (custodied) {
      Object.assign(plan, { purpose: "codex-isolated-operator", host: hostname(), uid: process.getuid(),
        baseIdentity: fileIdentity(await stat(base, { bigint: true })) });
      plan.custody = await custodyFixture(t, base, variant, {
        target: () => ({ planSha256, origin, epoch: window.epoch, model: "gpt-6.2-sol", maxRequests: 1, budget, lane,
          purpose: plan.purpose, host: plan.host, uid: plan.uid, notBefore: window.notBefore, deadline: window.deadline,
          scope: "/projects/t3shepherd/roles/fixture",
          upstream: { origin: "https://chatgpt.com", path: "/backend-api/codex/responses", method: "POST" } }),
        apply() { acquisitions++; },
        forward() {
          requests++;
          if (stalled) cancellation.abort(new Error("cancel stalled fixture"));
        },
        async revoke() {
          if (wrongApplyStatus(variant)) {
            await assert.rejects(stat(join(base, "codex-operator/restored.json")), { code: "ENOENT" });
          }
          await assert.rejects(fetch(origin + "/v1/responses"), error => error.cause?.code === "ECONNREFUSED");
          if (variant === "custody-accounted") {
            const accounting = JSON.parse(await readFile(join(base, "codex-operator/accounting.json"), "utf8"));
            assert.deepEqual(accounting.tokens, [7, 3, 10]);
          }
          leaseClosed = true;
        },
      });
      await save(join(base, "plan.json"), JSON.stringify(plan));
    }
    planSha256 = digest(JSON.stringify(plan));
    if (variant === "custody-accounted") {
      const oneUse = { ...plan, purpose: "codex-shared-stage" };
      await save(join(base, "plan.json"), JSON.stringify(oneUse));
      await assert.rejects(applyIsolatedCodex(base, digest(JSON.stringify(oneUse))), /plan refused/);
      await save(join(base, "plan.json"), JSON.stringify(plan));
      state.exec("INSERT INTO orchestration_v2_projection_threads SELECT 'other', project_id, provider_instance_id, " +
        "active_provider_thread_id, payload_json, NULL, NULL FROM orchestration_v2_projection_threads LIMIT 1");
      await assert.rejects(applyIsolatedCodex(base, planSha256), /plan refused/);
      state.exec("DELETE FROM orchestration_v2_projection_threads WHERE thread_id='other'");
      assert.equal(acquisitions, 0);
      await assert.rejects(stat(join(base, "relay-usage.sqlite")), { code: "ENOENT" });
    }
    const applied = { planSha256, budget, maxRequests: 1, origin, epoch: window.epoch, ready: true,
      scope: "/projects/t3shepherd/roles/fixture", model: "gpt-6.2-sol", appliedAt: window.notBefore };
    if (prepared) await save(appliedPath, JSON.stringify(applied));
    let run;
    const relay = {
      origin: variant === "wrong-relay" ? "http://127.0.0.1:1" : origin,
      token: "synthetic-relay",
      confirmApply() {
        reads++;
        return applied;
      },
      readReceipt: () => ({ epoch: window.epoch, attempts: 1, retries: 0, cleanEof: true, firstDelta: true,
        requestId: "gateway", responseId: "response", tokens: [7, 3, 10] }),
      close() { leaseClosed = true; return true; },
    };
    const options = {
      planSha256, signal: cancellation.signal,
      async acquireRelay(signal) {
        acquisitions++;
        if (directHandoffFailed) {
          await save(producerState, "applied");
          throw new Error("unacknowledged handoff");
        }
        if (!prepared) return relay;
        const lease = await prepared.acquireRelay(plan, planSha256, signal);
        return { ...lease, async close() {
          assert.deepEqual(lease.readReceipt()?.tokens, stalled ? undefined : [7, 3, 10]);
          assert.equal(await lease.close(), true);
          await assert.rejects(fetch(origin + "/v1/responses", { method: "POST",
            headers: { authorization: "Bearer " + lease.token } }),
          error => error.cause?.code === "ECONNREFUSED");
          leaseClosed = true;
          return true;
        } };
      },
      verifyChild(_native, proof, executable, expectedPin) {
        assert.equal(proof.home, join(base, "codex-routed"));
        assert.deepEqual(proof.mcpArgs, mcpArgs);
        assert.equal(executable, bin);
        assert.equal(expectedPin, pin);
        return true;
      },
      verifyGroupExited() {
        assert.ok(nativeStopped);
        if (variant === "unverified-stop") throw new Error("fixture group ownership unresolved");
        return true;
      },
      async startNative({ env, detached }) {
        spawns++;
        assert.ok(detached);
        const staged = JSON.parse(await readFile(settings));
        assert.equal(staged.providerInstances.codex.config.homePath, join(base, "codex-routed"));
        const key = env.T3SHEPHERD_CODEX_PRIVATE_INGRESS;
        assert.ok(key && key !== "synthetic-relay");
        const text = await readFile(join(base, "codex-routed/config.toml"), "utf8");
        const url = /base_url = "([^"]+)"/u.exec(text)[1];
        const rpc = async (method, { type, modelSelection }) => {
          if (method === "orchestration.getThreadProjection") return { runs: run ? [run] : [],
            attempts: run?.completedAt ? [{ runId: run.id, completedAt: run.completedAt }] : [] };
          if (type === "thread.model-selection.set") {
            selected = modelSelection;
            state.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=?")
              .run(JSON.stringify({ modelSelection: selected }));
          }
          if (type === "run.interrupt") run = { ...run, status: "interrupted", completedAt: new Date().toISOString() };
          if (type === "message.dispatch") {
            run = { id: "fresh-run", status: "running", modelSelection: selected };
            state.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('fresh-run', 'thread', 1, 'running', 'codex', 'provider-thread', NULL)");
            const responsePromise = fetch(url + "/responses", { method: "POST",
              headers: { authorization: "Bearer " + key, "content-type": "application/json" },
              body: JSON.stringify({ model: selected.model, stream: true, input: "Ordinary fixture work" }) });
            if (stalled) {
              void responsePromise.then(response => response.text()).catch(() => {});
              return;
            }
            const result = await responsePromise;
            assert.equal(result.status, 200);
            const response = await result.text();
            if (realLease) assert.match(response, /response.output_text.delta[\s\S]*response.completed[\s\S]*\[DONE\]/u);
            run = { ...run, status: "completed", completedAt: new Date().toISOString() };
          }
        };
        return { pid: process.pid, environmentId: lane.environmentId, rpc, withRollbackRpc: callback => callback(rpc),
          stop() { assert.ok(leaseClosed); nativeStopped = true; }, processState: () => "exited" };
      },
    };
    const cleanup = directCleanup[variant];
    if (cleanup) {
      options.closeUnacquiredRelay = async () => {
        cleanupCalls++;
        assert.equal(await readFile(producerState, "utf8"), "applied");
        await assert.rejects(stat(join(base, "codex-operator/restored.json")), { code: "ENOENT" });
        const proof = cleanup();
        if (proof === true) await save(producerState, "revoked");
        return proof;
      };
    }
    if (variant === "wrong-relay") {
      options.closeUnacquiredRelay = () => assert.fail("the transferred lease must close itself");
    }
    const execute = custodied ? applyIsolatedCodex(base, planSha256, options) : runPrivateCodexOperator(plan, options);
    if (directHandoffFailed || variant === "direct-before-acquire") {
      if (directHandoffFailed) {
        await assert.rejects(execute);
        assert.equal(await readFile(producerState, "utf8"), variant === "direct-confirmed-cleanup" ? "revoked" : "applied");
      } else await assert.rejects(execute, /fresh relay usage/);
      assert.equal(acquisitions, Number(directHandoffFailed));
      assert.equal(cleanupCalls, Number(Boolean(cleanup)));
      assert.equal(spawns, 0);
      assert.equal(requests, 0);
      assert.deepEqual(await readFile(settings), baseline);
      assert.deepEqual(await readFile(directPath), profile);
      const restored = join(base, "codex-operator/restored.json");
      const refused = join(base, "codex-operator/restore-refused.json");
      if (variant === "direct-before-acquire" || variant === "direct-confirmed-cleanup") {
        assert.deepEqual(JSON.parse(await readFile(restored)), { planSha256, baselineSha256: plan.baselineSha256 });
        await assert.rejects(stat(refused), { code: "ENOENT" });
      } else {
        await assert.rejects(stat(restored), { code: "ENOENT" });
        assert.deepEqual(JSON.parse(await readFile(refused)), { planSha256, result: "restore-refused" });
      }
      await assert.rejects(stat(join(base, "codex-operator/accounting.json")), { code: "ENOENT" });
      return;
    }
    const earlyErrors = {
      "stale-baseline": /saved direct baseline/,
      "wrong-role": /exact private role binding/,
      "wrong-relay": /acquired relay contract/,
      "custody-scope": /apply status/,
      "custody-failed-handoff": /revocation readback/,
    };
    if (earlyErrors[variant]) {
      await assert.rejects(execute, earlyErrors[variant]);
      const attempted = variant === "wrong-relay" || wrongApplyStatus(variant);
      assert.equal(acquisitions, Number(attempted));
      assert.equal(leaseClosed, attempted);
      assert.equal(spawns, 0);
      assert.equal(requests, 0);
      assert.deepEqual(await readFile(settings), baseline);
      assert.deepEqual(await readFile(directPath), profile);
      if (wrongApplyStatus(variant)) {
        const restored = join(base, "codex-operator/restored.json");
        const refused = join(base, "codex-operator/restore-refused.json");
        if (variant === "custody-failed-handoff") {
          await assert.rejects(stat(restored), { code: "ENOENT" });
          assert.deepEqual(JSON.parse(await readFile(refused)), { planSha256, result: "restore-refused" });
        } else {
          assert.equal(JSON.parse(await readFile(restored)).planSha256, planSha256);
          await assert.rejects(stat(refused), { code: "ENOENT" });
        }
        await assert.rejects(stat(join(base, "codex-operator/accounting.json")), { code: "ENOENT" });
      }
      return;
    }
    if (["accounted", "custody-accounted"].includes(variant)) assert.deepEqual((await execute).tokens, [7, 3, 10]);
    else if (stalled) {
      await assert.rejects(execute, /cancel stalled fixture/);
      assert.equal(run.status, "interrupted");
      lateStream.resolve({
        *[Symbol.iterator]() { lateReads++; yield Buffer.from("late"); },
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(lateReads, 0);
      const db = new DatabaseSync(join(base, "relay-usage.sqlite"), { readOnly: true });
      try { assert.equal(db.prepare("SELECT count(*) AS count FROM usage").get().count, 0); }
      finally { db.close(); }
    } else await assert.rejects(execute, {
      "row-mismatch": /joined relay accounting/,
      "unverified-stop": /group ownership unresolved/,
      "custody-usage": /joined upstream usage/,
      "custody-unverified": /revocation readback/,
    }[variant]);
    assert.equal(acquisitions, 1);
    assert.equal(requests, 1);
    if (!custodied) assert.ok(reads >= (prepared ? 4 : 2));
    assert.equal(nativeStopped, true);
    if (variant !== "custody-unverified") assert.deepEqual(selected, direct);
    assert.deepEqual(await readFile(directPath), profile);
    if (["unverified-stop", "custody-unverified"].includes(variant)) {
      assert.notDeepEqual(await readFile(settings), baseline);
      await assert.rejects(readFile(join(base, "codex-operator/restored.json")), { code: "ENOENT" });
      assert.equal(JSON.parse(await readFile(join(base, "codex-operator/restore-refused.json"))).result, "restore-refused");
    } else {
      assert.deepEqual(await readFile(settings), baseline);
      assert.equal(JSON.parse(await readFile(join(base, "codex-operator/restored.json"))).planSha256, planSha256);
    }
    if (variant === "custody-usage") {
      await assert.rejects(readFile(join(base, "codex-operator/accounting.json")), { code: "ENOENT" });
    }
  });
}
