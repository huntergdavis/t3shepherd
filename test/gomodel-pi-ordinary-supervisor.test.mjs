import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { readAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { pilotPiRequestBearer } from "../lib/gomodel-pi-lane-protocol.mjs";
import { publishPilotPiJson } from "../lib/gomodel-pi-lane-protocol.mjs";
import { observePiGatewaySse } from "../scripts/gomodel-pi-native-gateway.mjs";
import { until } from "../scripts/gomodel-pi-native-t3.mjs";
import { apply } from "../scripts/gomodel-pi-operator.mjs";

const exec = promisify(execFile);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const save = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
const cli = new URL("../scripts/gomodel-pi-operator.mjs", import.meta.url).pathname;
const selection = { instanceId: "pilot-pi", model: "gomodel/shepherd/worker" };

async function ownedFixture() {
  const server = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    child.once("spawn", () => process.stdout.write(String(child.pid)));
    child.once("close", () => process.exit(0));
    process.once("SIGTERM", () => child.kill("SIGTERM"));
  `], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(server, "close");
  const [pid] = await once(server.stdout, "data");
  let stopping;
  return {
    pid: server.pid, childPid: Number(pid),
    stop() {
      if (!stopping) {
        server.kill("SIGTERM");
        stopping = exited.then(([code]) => assert.equal(code, 0));
      }
      return stopping;
    },
  };
}

async function fixture(t, mismatch) {
  const root = await mkdtemp(join(tmpdir(), "pi-ordinary-supervisor-"));
  const directHome = join(root, "direct-profile");
  const lane = { project: "t3shepherd", role: "review", environment: "fixture-env",
    thread: "fixture-thread", cwd: join(root, "project"), model: "shepherd/worker" };
  await mkdir(directHome, { mode: 0o700 });
  await mkdir(lane.cwd, { mode: 0o700 });
  await save(join(directHome, "settings.json"), {});
  const bin = await realpath(process.execPath);
  const pin = await stageFileDigest(bin);
  const baseline = { providerInstances: { "pilot-pi": { enabled: true, driver: "pi", config: { binaryPath: bin } } } };
  const baselineBytes = Buffer.from(JSON.stringify(baseline, null, 2));
  await writeFile(join(root, "settings.direct.json"), baselineBytes, { mode: 0o600 });
  const plan = {
    host: hostname(), to: Date.now() + 30000, planSha256: digest(root), lane,
    artifacts: { t3: bin, pi: bin, node: bin }, pins: { t3: pin, pi: pin, node: pin },
    baseline, baselineBytes, baselineSha256: digest(baselineBytes), directProfileSha256: digest("{}"),
    candidate: { ...baseline, fixtureCandidate: true }, direct: { instanceId: "pilot-pi", model: "direct/saved" },
    budget: { uploadBytes: 1024, outputTokens: 16, totalTokens: 256 },
    ordinaryWork: { maxAttempts: 3, totalTokens: 600 }, prompt: "Smoke fixture",
  };
  const work = join(root, "run");
  const profile = join(work, "profile");
  const attemptRows = [];
  const calls = [];
  const rearm = [];
  const smokeStream = Promise.withResolvers();
  let showSmokeRow = false, wire, gateway, native, state, workTask;
  const runs = [];
  const shutdown = new AbortController();
  let finished;
  t.after(async () => {
    shutdown.abort();
    await finished;
    await rm(root, { recursive: true, force: true });
  });

  async function startGateway({ bridge }) {
    const rearmBridge = bridge.rearm;
    bridge.rearm = () => {
      const result = rearmBridge();
      if (result) rearm.push("bridge");
      return result;
    };
    const key = "synthetic-supervisor-gateway";
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.headers.authorization, "Bearer " + key);
        assert.equal(req.headers["x-gomodel-user-path"], "/projects/t3shepherd/roles/review");
        const input = JSON.parse(await new Response(req).text());
        const upstream = await fetch(bridge.origin + "/v1/chat/completions", { method: "POST",
          headers: { authorization: "Bearer " + bridge.key, "content-type": "application/json" },
          body: JSON.stringify({ ...input, model: "deepseek-v4.1-flash" }) });
        assert.equal(upstream.status, 200);
        const bytes = Buffer.from(await upstream.arrayBuffer());
        const observer = observePiGatewaySse();
        observer.write(bytes);
        const seen = observer.finish();
        wire = { ...seen, status: 200, cleanEof: true, upstreamAttempts: 1 };
        const number = attemptRows.length + 1;
        attemptRows.push({
          gatewayRequestId: "gateway-" + number, completionId: mismatch && number === 2 ? "wrong-completion" : seen.completionId,
          scope: "/projects/t3shepherd/roles/review", provider: "opencode-go", model: "deepseek-v4.1-flash",
          endpoint: "/v1/chat/completions", tokens: seen.tokens,
        });
        res.writeHead(200, { "content-type": "text/event-stream" }).end(bytes);
      } catch (error) {
        res.destroy(error);
        smokeStream.reject(error);
        shutdown.abort(error);
      }
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    gateway = {
      origin: "http://127.0.0.1:" + server.address().port, key,
      rows: () => showSmokeRow ? attemptRows : [],
      wire: () => { assert.ok(wire?.cleanEof); return wire; },
      rearm() { assert.ok(wire?.cleanEof); wire = undefined; rearm.push("gateway"); },
      stopForRollback: () => new Promise(resolve => {
        server.close(() => resolve({ clean: true }));
        server.closeAllConnections();
      }),
    };
    return gateway;
  }

  async function deliverTurn(run, request) {
    await publishPilotPiJson(join(profile, "route-session.json"), {
      request, sessionId: "018f0c9c-8000-7000-8000-0123456789ab",
    });
    await publishPilotPiJson(join(profile, "waiting.json"), request);
    const ready = await until(async () => {
      const current = await readAcknowledgement(join(profile, "ready.json"));
      return current?.requestId === request.requestId && current;
    }, "fixture native readiness", 5000);
    const launch = await readAcknowledgement(join(work, "child.json"));
    const response = await fetch(ready.baseUrl + "/chat/completions", { method: "POST",
      headers: { "content-type": "application/json",
        authorization: "Bearer " + pilotPiRequestBearer(launch.childEnv.T3SHEPHERD_PI_SHIM_TOKEN, request) },
      body: JSON.stringify({ model: lane.model, stream: true, max_tokens: 8 }) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /\[DONE\]/);
    run.completedAt = new Date().toISOString();
    run.status = "completed";
    state.prepare("UPDATE orchestration_v2_projection_runs SET status=?, completed_at=? WHERE run_id=?")
      .run(run.status, run.completedAt, run.id);
    if (runs.length === 1) smokeStream.resolve();
  }

  async function startT3({ base }) {
    native = await ownedFixture();
    const dbPath = join(base, "userdata/statev2.sqlite");
    state = new DatabaseSync(dbPath);
    state.exec(`
      CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT, project_id TEXT, provider_instance_id TEXT, active_provider_thread_id TEXT,
        payload_json TEXT, archived_at TEXT, deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, provider_instance_id TEXT,
        provider_thread_id TEXT, completed_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_threads (
        provider_thread_id TEXT, thread_id TEXT, provider_instance_id TEXT, driver TEXT
      );
      INSERT INTO orchestration_v2_projection_provider_threads VALUES ('provider-thread', 'fixture-thread', 'pilot-pi', 'pi');
    `);
    return {
      pid: native.pid, environmentId: lane.environment,
      async rpc(method, payload) {
        if (method === "projects.mutate") {
          state.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(payload.projectId, payload.workspaceRoot);
        } else if (method === "orchestration.launchThread") {
          state.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, 'pilot-pi', 'provider-thread', '{}', NULL, NULL)")
            .run(payload.threadId, payload.projectId);
        } else if (method === "orchestration.getThreadProjection") {
          return { runs: structuredClone(runs) };
        } else if (method === "orchestration.dispatchCommand" && payload.type === "message.dispatch") {
          calls.push({ text: payload.text, freshContext: payload.freshContext, threadId: payload.threadId });
          const ordinal = runs.length + 1;
          const run = { id: "run-" + ordinal, status: "running", modelSelection: selection, completedAt: null };
          runs.push(run);
          state.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 'running', 'pilot-pi', 'provider-thread', NULL)")
            .run(run.id, lane.thread, ordinal);
          workTask = deliverTurn(run, { requestId: "request-" + ordinal, runId: run.id, threadId: lane.thread,
            environmentId: lane.environment, pid: native.childPid, cli: bin }).catch(error => {
            smokeStream.reject(error);
            shutdown.abort(error);
          });
        } else {
          assert.equal(payload.type, "thread.model-selection.set");
          state.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=? WHERE thread_id=?")
            .run(JSON.stringify({ modelSelection: payload.modelSelection }), payload.threadId);
        }
      },
      async withRollbackRpc(operation) {
        return operation(this.rpc.bind(this));
      },
      async stop() { await workTask; state.close(); await native.stop(); },
    };
  }

  const run = apply(root, plan, shutdown.signal, async () => async () => {
    const id = "completion-" + calls.length;
    const frame = value => "data: " + JSON.stringify({ id, ...value }) + "\n\n";
    return { type: "text/event-stream", body: (async function* () {
      yield Buffer.from(frame({ choices: [{ delta: { content: "synthetic" } }] }));
      yield Buffer.from(frame({ usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }) + "data: [DONE]\n\n");
    })() };
  }, { startGateway, startT3 });
  finished = run.catch(error => error);
  return { plan, root, work, run, smokeStream, rearm, calls, attemptRows, showSmoke() { showSmokeRow = true; } };
}

test("supervisor admits ordinary work only after smoke joins, then joins the next row or rolls back on mismatch", async t => {
  for (const mismatch of [false, true]) {
    await t.test(mismatch ? "wrong completion fences before further intake" : "ordinary turn joins before scoped rollback", async t => {
      const f = await fixture(t, mismatch);
      const result = f.run.then(() => null, error => error);
      await Promise.race([f.smokeStream.promise, result.then(error => {
        throw error ?? new Error("Supervisor stopped before fixture smoke");
      })]);
      const readyPath = join(f.work, "ordinary-ready.json");
      assert.equal(await readAcknowledgement(readyPath), null);
      f.showSmoke();
      const ready = await until(() => readAcknowledgement(readyPath), "ordinary intake", 5000);
      assert.equal(ready.turn, 2);
      assert.equal((await readAcknowledgement(join(f.work, "accounting.json"))).attempts, 1);
      const request = join(f.root, "request.json");
      await save(request, { text: "Ordinary fixture" });
      const submit = () => exec(process.execPath, [cli, "turn", f.root, request], { timeout: 45_000 });
      assert.equal(JSON.parse((await submit()).stdout).turn, 2);
      if (mismatch) {
        const failure = await result;
        assert.match(failure.message, /ordinary work accounting/);
        assert.match(failure.cause.message, /accounting mismatch/);
        assert.equal(await readAcknowledgement(join(f.work, "accounting-2.json")), null);
      } else {
        const joined = await until(() => readAcknowledgement(join(f.work, "accounting-2.json")), "ordinary receipt", 5000);
        assert.equal(joined.attempts, 2);
        assert.equal(joined.runSha256, digest("run-2"));
        assert.equal(joined.cumulativeTokens, 20);
        assert.equal(joined.retries, 0);
        const next = await until(() => readAcknowledgement(readyPath), "next intake", 5000);
        assert.equal(next.turn, 3);
        const stopped = await exec(process.execPath, [cli, "rollback", f.root], { timeout: 45_000 });
        assert.equal(JSON.parse(stopped.stdout).baselineSha256, f.plan.baselineSha256);
        assert.equal(await result, null);
      }
      assert.deepEqual(f.rearm, ["bridge", "gateway"]);
      assert.deepEqual(f.calls, [
        { text: "Smoke fixture", freshContext: true, threadId: f.plan.lane.thread },
        { text: "Ordinary fixture", freshContext: false, threadId: f.plan.lane.thread },
      ]);
      assert.equal(f.attemptRows.length, 2);
      assert.equal(await readAcknowledgement(readyPath), null);
      await assert.rejects(submit(), error => /ordinary work unavailable/.test(error.stderr));
      assert.equal((await readAcknowledgement(join(f.work, "restored.json"))).baselineSha256, f.plan.baselineSha256);
      assert.deepEqual(await readFile(join(f.work, "t3/userdata/settings.json")), f.plan.baselineBytes);
    });
  }
});
