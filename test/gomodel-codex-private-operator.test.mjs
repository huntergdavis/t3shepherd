import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { prepareOfflineCodexRelay } from "../scripts/gomodel-codex-offline-relay.mjs";
import { runPrivateCodexOperator } from "../scripts/gomodel-codex-private-operator.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const save = (path, value) => writeFile(path, value, { mode: 0o600 });

for (const variant of ["accounted", "stalled-fixture", "row-mismatch", "unverified-stop", "stale-baseline", "wrong-role", "wrong-relay"]) {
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
    const stalled = variant === "stalled-fixture";
    const realLease = variant === "accounted" || stalled;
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
    let leaseClosed = false, nativeStopped = false, requests = 0, reads = 0, acquisitions = 0, spawns = 0;
    const appliedPath = join(base, "relay-applied.json");
    const prepared = realLease ? await prepareOfflineCodexRelay({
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
        return [
          Buffer.from('data: {"type":"response.output_text.delta","delta":"fixture"}\n\n'),
          Buffer.from('data: {"type":"response.completed","response":{"id":"response","status":"completed","usage":{"input_tokens":7,"output_tokens":3,"total_tokens":10}}}\n\ndata: [DONE]\n\n'),
        ];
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
    const origin = prepared?.origin ?? "http://127.0.0.1:" + server.address().port;
    const budget = { uploadBytes: 65536, outputTokens: 32, totalTokens: 300 };
    const window = { epoch: "fixture-epoch", notBefore: new Date(Date.now() - 1000).toISOString(),
      deadline: new Date(Date.now() + 15000).toISOString() };
    const mcpArgs = ["mcp_servers.sheep-recall={enabled=false}", "mcp_servers.t3shepard-team={enabled=false}"];
    const plan = { version: 1, lane, artifacts: { t3: bin, codex: bin }, pins: { t3: pin, codex: pin },
      direct, budget, window, relayOrigin: origin, mcpArgs, baselineSha256: digest(variant === "stale-baseline" ? "stale" : baseline), directProfileSha256: digest(profile), prompt: "Inert smoke." };
    const planSha256 = digest(JSON.stringify(plan));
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
    const execute = runPrivateCodexOperator(plan, {
      planSha256, signal: cancellation.signal,
      async acquireRelay(signal) {
        acquisitions++;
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
            if (prepared) assert.match(response, /response.output_text.delta[\s\S]*response.completed[\s\S]*\[DONE\]/u);
            run = { ...run, status: "completed", completedAt: new Date().toISOString() };
          }
        };
        return { pid: process.pid, environmentId: lane.environmentId, rpc, withRollbackRpc: callback => callback(rpc),
          stop() { assert.ok(leaseClosed); nativeStopped = true; }, processState: () => "exited" };
      },
    });
    const earlyErrors = {
      "stale-baseline": /saved direct baseline/,
      "wrong-role": /exact private role binding/,
      "wrong-relay": /acquired relay contract/,
    };
    if (earlyErrors[variant]) {
      await assert.rejects(execute, earlyErrors[variant]);
      const transferred = variant === "wrong-relay";
      assert.equal(acquisitions, Number(transferred));
      assert.equal(leaseClosed, transferred);
      assert.equal(spawns, 0);
      assert.equal(requests, 0);
      assert.deepEqual(await readFile(settings), baseline);
      assert.deepEqual(await readFile(directPath), profile);
      return;
    }
    if (variant === "accounted") assert.deepEqual((await execute).tokens, [7, 3, 10]);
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
    } else await assert.rejects(execute, variant === "row-mismatch" ? /joined relay accounting/ : /group ownership unresolved/);
    assert.equal(acquisitions, 1);
    assert.equal(requests, 1);
    assert.ok(reads >= (prepared ? 4 : 2));
    assert.equal(nativeStopped, true);
    assert.deepEqual(selected, direct);
    assert.deepEqual(await readFile(directPath), profile);
    if (variant === "unverified-stop") {
      assert.notDeepEqual(await readFile(settings), baseline);
      await assert.rejects(readFile(join(base, "codex-operator/restored.json")), { code: "ENOENT" });
    } else {
      assert.deepEqual(await readFile(settings), baseline);
      assert.equal(JSON.parse(await readFile(join(base, "codex-operator/restored.json"))).planSha256, planSha256);
    }
  });
}
