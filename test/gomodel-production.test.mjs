import assert from "node:assert/strict";
import { chmod, open, readFile, readdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { readFixtureJson, requestLoopbackJson } from "../scripts/gomodel-qualification-runtime.mjs";
import { modelTierRoute } from "../lib/gomodel-boundary.mjs";
import { createFixtureEgress, systemOneUpstreamPath } from "../lib/gomodel-egress-relay.mjs";
import { runModelTierOnce } from "../scripts/gomodel-model-tier-once.mjs";
import { loadProductionCredentials, privateServiceAcl, runDisposableSmoke, startProduction } from "../scripts/gomodel-production.mjs";

const binary = process.env.GOMODEL_QUALIFICATION_BINARY;
const decision = "synthetic-decision-ingress-token";
const desk = "synthetic-desk-ingress-token";
const master = "synthetic-master-key-for-tests";
const provider = "synthetic-provider-key-for-tests";

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "production-boundary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("production credentials are explicit, distinct and private", async t => {
  const dir = await scratch(t);
  const values = { permit: "enable-jev-decisions-v1", project: "fixture-alpha", "jev-provider": provider,
    "gateway-master": master, "decision-ingress": decision, "desk-ingress": desk };
  await assert.rejects(loadProductionCredentials(dir));
  for (const [name, value] of Object.entries(values)) await writeFile(join(dir, name), value + "\n", { mode: 0o600 });
  if (process.getuid() === 0) return assert.rejects(loadProductionCredentials(dir));
  assert.deepEqual(await loadProductionCredentials(dir), { provider, master, decision, desk, project: "fixture-alpha" });
  await chmod(join(dir, "desk-ingress"), 0o640);
  await assert.rejects(loadProductionCredentials(dir));
  await chmod(join(dir, "desk-ingress"), 0o600);
  await writeFile(join(dir, "desk-ingress"), decision);
  await assert.rejects(loadProductionCredentials(dir));
});

test("bounded JSON reader counts UTF-8 bytes and accepts text and byte chunks", async () => {
  assert.deepEqual(await readFixtureJson(Readable.from(['{"name":"', Buffer.from("café"), '"}'])), { name: "café" });
  const atLimit = "é".repeat(32_767);
  assert.equal(await readFixtureJson(Readable.from([JSON.stringify(atLimit)])), atLimit);
  await assert.rejects(readFixtureJson(Readable.from([JSON.stringify(atLimit + "é")])), /^Error: body limit$/);
  await assert.rejects(readFixtureJson(Readable.from(["{broken"])), SyntaxError);
});

test("pinned private gateway handles actual HTTPS relay JSON and keeps scoped usage",
  { skip: !binary, timeout: 65_000 }, async t => {
    const state = await scratch(t);
    const tls = await scratch(t);
    const certPath = join(tls, "cert"), keyPath = join(tls, "key");
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-days", "1", "-subj", "/CN=Synthetic", "-addext", "subjectAltName=DNS:fixture-upstream.invalid",
      "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
    const cert = await readFile(certPath), key = await readFile(keyPath);
    const requests = [];
    const server = createHttpsServer({ cert, key }, async (req, res) => {
      try {
        const body = await readFixtureJson(req);
        requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body });
        const answers = body.questions?.tier?.type === "choice"
          ? { tier: { type: "choice", choice: "fast", confidence: 0.9,
            probabilities: { fast: 0.7, standard: 0.2, deep: 0.1 } } }
          : { urgent: { type: "noul", noul: 0.75 } };
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          model: "gpt-6-luna-decision", usage: { input_tokens: 2, output_tokens: 1 },
          answers,
        }));
      } catch { res.writeHead(500).end(); }
    });
    server.listen(0, "127.0.0.1");
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, "listening");
    const upstream = createFixtureEgress({ systemOne: true, ca: cert, port: server.address().port, credential: provider });
    const bootstrap = (project = "t3shepherd", modelTierArm) => startProduction({
      binary, state, port: 0, credentials: { master, decision, desk, project, provider }, upstream, modelTierArm,
    });
    const first = await bootstrap();
    try {
      const origin = "http://127.0.0.1:" + first.port;
      const body = { model: "shepherd/decision", input: "Fixture café.",
        questions: [{ name: "urgent", type: "predicate", instructions: "Is this urgent?" }] };
      const call = (path, token, payload) => requestLoopbackJson(origin + path, {
        method: payload ? "POST" : "GET", headers: { Authorization: "Bearer " + token,
          "Content-Type": "application/json", "X-GoModel-User-Path": "/projects/other" }, body: payload,
      });
      assert.equal((await call("/admin/auth-keys", master)).status, 403);
      assert.equal((await call("/v1/usage", decision)).status, 403);
      assert.equal((await call("/v1/chat/completions", decision, body)).status, 403);
      assert.equal((await call("/v1/decisions", desk, body)).status, 403);
      assert.equal(requests.length, 0);
      const result = await call("/v1/decisions", decision, body);
      assert.equal(result.status, 200);
      assert.deepEqual(result.body.answers, [{ name: "urgent", type: "predicate", probability: 0.75 }]);
      assert.deepEqual(requests, [{ method: "POST", path: systemOneUpstreamPath, authorization: "Bearer " + provider,
        body: { model: "gpt-6-luna-decision", state: "Fixture café.",
          questions: { urgent: { type: "noul", instructions: "Is this urgent?" } } } }]);

    } finally {
      assert.equal(await first.stop(), true);
    }
    const keyFile = join(state, "keys", "decision-router.key");
    const before = await readFile(keyFile, "utf8");
    const second = await bootstrap();
    try {
      const read = (path, token = desk) => requestLoopbackJson("http://127.0.0.1:" + second.port + path,
        { headers: { Authorization: "Bearer " + token, "X-GoModel-User-Path": "/projects/fixture-beta" } });
      const usage = await read("/usage");
      assert.deepEqual(usage, { status: 200, body: { scope: "/projects/t3shepherd", requests: 1 } });
      assert.equal((await read("/usage?days=7", decision)).status, 403);
      assert.equal((await read("/v1/usage?days=7")).status, 403);
      assert.equal((await read("/usage?days=7&cache_mode=all")).status, 403);
      const weekly = await read("/usage?days=7");
      assert.equal(weekly.status, 200);
      const { start_date, end_date } = weekly.body;
      assert.equal((Date.parse(end_date) - Date.parse(start_date)) / 86_400_000, 6);
      assert.deepEqual(weekly.body, {
        scope: "/projects/t3shepherd", start_date, end_date,
        total_requests: 1, total_input_tokens: 2, total_output_tokens: 1, total_tokens: 3,
        uncached_input_tokens: 2, cached_input_tokens: 0, cache_write_input_tokens: 0,
        total_cost: null, total_billed_cost: null,
      });
    } finally {
      assert.equal(await second.stop(), true);
    }
    assert.ok((await readFile(keyFile, "utf8")) === before);
    await assert.rejects(bootstrap("fixture-beta"));
    assert.equal(requests.length, 1);

    const callerToken = "synthetic-one-shot-typed-bearer";
    const assignmentId = "fixture-assignment";
    const arm = { assignmentId, callerToken, expiresAt: Date.now() + 60_000 };
    await assert.rejects(bootstrap("t3shepherd", { ...arm, callerToken: provider }));
    await assert.rejects(bootstrap("t3shepherd", { ...arm, expiresAt: Date.now() - 1 }));
    const oneShotState = await mkdtemp(join(tmpdir(), "once-"));
    t.after(() => rm(oneShotState, { recursive: true, force: true }));
    const privateInput = await scratch(t);
    const callerIngressFile = join(privateInput, "typed-ingress");
    const fixtureCredentials = { permit: "enable-jev-decisions-v1", project: "t3shepherd", "jev-provider": provider,
      "gateway-master": master, "decision-ingress": decision, "desk-ingress": desk, "typed-ingress": callerToken };
    for (const [name, value] of Object.entries(fixtureCredentials)) {
      await writeFile(join(privateInput, name), value + "\n", { mode: 0o600 });
    }
    const planPath = join(privateInput, "plan");
    await writeFile(planPath, JSON.stringify({
      state: oneShotState, credentialDirectory: privateInput, callerIngressFile, assignmentId, expiresAt: Date.now() + 60_000,
    }), { mode: 0o600 });
    const launcher = new URL("../scripts/gomodel-model-tier-once.mjs", import.meta.url);
    const production = new URL("../scripts/gomodel-production.mjs", import.meta.url);
    const relay = new URL("../lib/gomodel-egress-relay.mjs", import.meta.url);
    const launch = spawn(process.execPath, ["--input-type=module", "-e", `
      import { runModelTierOnce } from ${JSON.stringify(launcher.href)};
      import { startProduction } from ${JSON.stringify(production.href)};
      import { createFixtureEgress } from ${JSON.stringify(relay.href)};
      import { readFileSync } from "node:fs";
      await runModelTierOnce(["--apply", process.argv[1]], {
        start: config => startProduction({ ...config, binary: process.argv[2] }),
        makeUpstream: credential => createFixtureEgress({
          credential, systemOne: true, port: Number(process.argv[3]), ca: readFileSync(process.argv[4]),
        }),
      });
    `, planPath, binary, String(server.address().port), certPath], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const launcherExited = once(launch, "exit");
    const lines = createInterface({ input: launch.stdout })[Symbol.asyncIterator]();
    try {
      const ready = JSON.parse((await lines.next()).value);
      assert.equal(ready.status, "ready");
      assert.equal(ready.assignmentId, assignmentId);
      const { origin } = ready;
      const ordinaryDecision = () => requestLoopbackJson(origin + "/v1/decisions", {
        method: "POST", headers: { Authorization: "Bearer " + decision, "Content-Type": "application/json" },
        body: { model: "shepherd/decision", input: "Fixture predicate",
          questions: [{ name: "urgent", type: "predicate", instructions: "Is this urgent?" }] },
      });
      assert.equal((await ordinaryDecision()).status, 403);
      assert.equal((await requestLoopbackJson(origin + "/usage", {
        headers: { Authorization: "Bearer " + desk },
      })).status, 403);
      const input = { projectSlug: "t3shepherd", role: "writer", taskCategory: "fix",
        changedFileCount: 1, diffLines: 2, hasSecurityOrAuthTouch: false, priorHoldCount: 0 };
      const scope = {
        environmentId: "934455b2-2867-4221-8734-2365fb68eec4",
        projectId: "e450c6c4-11ea-48d8-a11e-1aacf1bae809", workflow: "model-tier-advice/v1", rubric: "model_tier_advice_v1",
      };
      const call = (token, body = { input, assignmentId, scope }) => requestLoopbackJson(origin + modelTierRoute, {
        method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body,
      });
      assert.equal((await call(decision)).status, 403);
      assert.equal((await call(callerToken, { input, assignmentId: "wrong-assignment", scope })).status, 502);
      assert.equal((await call(callerToken, { input: {}, assignmentId, scope })).status, 502);
      assert.equal((await call(callerToken, { input, assignmentId })).status, 502);
      for (const wrong of [
        { ...scope, environmentId: "wrong-environment" },
        { ...scope, projectId: "wrong-project" },
        { ...scope, workflow: "wrong-workflow" },
        { ...scope, rubric: "wrong-rubric" },
      ]) {
        assert.equal((await call(callerToken, { input, assignmentId, scope: wrong })).status, 502);
      }
      assert.equal(requests.length, 1);
      const attempts = await Promise.all([call(callerToken), call(callerToken)]);
      assert.deepEqual(attempts.map(result => result.status).sort(), [200, 502]);
      const evidence = attempts.find(result => result.status === 200).body;
      assert.deepEqual(evidence.scope, {
        environmentId: "934455b2-2867-4221-8734-2365fb68eec4",
        projectId: "e450c6c4-11ea-48d8-a11e-1aacf1bae809", workflow: "model-tier-advice/v1",
      });
      assert.equal(evidence.rubric, "model_tier_advice_v1");
      assert.equal(evidence.choice, "fast");
      assert.equal(evidence.confidence, 0.9);
      assert.deepEqual(evidence.probabilities, { fast: 0.7, standard: 0.2, deep: 0.1 });
      assert.equal((await call(callerToken)).status, 502);
      assert.equal((await ordinaryDecision()).status, 403);
      assert.equal(requests.length, 2);
      const [_, typedRequest] = requests;
      assert.equal(typedRequest.body.model, "gpt-6-luna-decision");
      assert.deepEqual(JSON.parse(typedRequest.body.state), input);
      assert.equal(typedRequest.body.questions.tier.type, "choice");
      assert.deepEqual(Object.keys(typedRequest.body.questions.tier.criteria), ["fast", "standard", "deep"]);
      const disarm = spawn(process.execPath, [fileURLToPath(launcher), "--disarm", oneShotState], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      const [receipt, [status]] = await Promise.all([readFixtureJson(disarm.stdout), once(disarm, "exit")]);
      assert.equal(status, 0);
      assert.deepEqual(receipt, { status: "stopped", teardown: "confirmed" });
      assert.deepEqual(await launcherExited, [0, null]);
      await assert.rejects(requestLoopbackJson(origin + "/usage"));
      assert.ok((await readdir(oneShotState)).includes("one-shot-consumed"));
      assert.ok(!(await readdir(oneShotState)).includes("stop.sock"));
      const reapply = spawn(process.execPath, [fileURLToPath(launcher), "--apply", planPath], { stdio: "ignore" });
      assert.deepEqual(await once(reapply, "exit"), [1, null]);
      assert.equal(requests.length, 2);
    } finally {
      if (launch.exitCode === null && launch.signalCode === null) {
        launch.kill("SIGTERM");
        await launcherExited;
      }
    }
  });

test("one-shot teardown completes while the receipt peer keeps its write side open", { timeout: 5_000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), "once-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const privateInput = await scratch(t);
  const callerIngressFile = join(privateInput, "typed-ingress");
  await writeFile(callerIngressFile, "synthetic-half-open-ingress\n", { mode: 0o600 });
  const plan = join(privateInput, "plan");
  await writeFile(plan, JSON.stringify({
    state, credentialDirectory: privateInput, callerIngressFile,
    assignmentId: "synthetic-half-open", expiresAt: Date.now() + 60_000,
  }), { mode: 0o600 });
  const ready = Promise.withResolvers();
  let stopCalls = 0;
  const running = runModelTierOnce(["--apply", plan], {
    loadCredentials: async () => ({}),
    makeUpstream: () => () => assert.fail("Unexpected upstream request"),
    start: async () => ({
      port: 1, exited: new Promise(() => {}),
      async stop() { stopCalls++; return true; },
    }),
    report: value => { if (value.status === "ready") ready.resolve(); },
  });
  await Promise.race([ready.promise, running.then(() => assert.fail("Launcher stopped before ready"))]);
  // Use a raw Unix socket peer that deliberately never sends EOF while
  // apply is running. The stdin pipe lets the test release it after readback.
  const peer = spawn("python3", ["-c", `
import socket, sys
with socket.socket(socket.AF_UNIX) as peer:
    peer.connect(sys.argv[1])
    with peer.makefile("rb") as receipt:
        print(receipt.readline().decode().strip(), flush=True)
        sys.stdin.read()
`, join(state, "stop.sock")], { stdio: ["pipe", "pipe", "inherit"] });
  const peerExited = once(peer, "exit");
  try {
    const [line] = await once(createInterface({ input: peer.stdout }), "line", { signal: AbortSignal.timeout(2_000) });
    assert.deepEqual(JSON.parse(line), { status: "stopped", teardown: "confirmed" });
    const pending = new AbortController();
    try {
      await Promise.race([
        running, delay(1_500, undefined, { signal: pending.signal }).then(() => assert.fail("Launcher waited for peer EOF")),
      ]);
    } finally { pending.abort(); }
    assert.equal(peer.exitCode, null);
    assert.equal(stopCalls, 1);
    assert.ok(!(await readdir(state)).includes("stop.sock"));
  } finally {
    peer.stdin.end();
    await peerExited;
    await running;
  }
});

test("explicit stop reaps the production worker while startup is waiting for ready", { skip: !binary }, async t => {
  const runtime = new URL("../scripts/gomodel-qualification-runtime.mjs", import.meta.url).href;
  const launcher = new URL("../scripts/gomodel-model-tier-once.mjs", import.meta.url).href;
  const production = new URL("../scripts/gomodel-production.mjs", import.meta.url).href;
  for (const via of ["disarm", "SIGTERM"]) {
    await t.test(via, { timeout: 30_000 }, async t => {
      const dir = await scratch(t);
      const state = await mkdtemp(join(tmpdir(), "once-"));
      t.after(() => rm(state, { recursive: true, force: true }));
      const readyMarker = join(dir, "waiting");
      const callerIngressFile = join(dir, "ingress");
      const plan = join(dir, "plan");
      await writeFile(callerIngressFile, "synthetic-startup-stop-ingress\n", { mode: 0o600 });
      await writeFile(plan, JSON.stringify({
        state, credentialDirectory: dir, callerIngressFile,
        assignmentId: "synthetic-startup-stop", expiresAt: Date.now() + 60_000,
      }), { mode: 0o600 });

      // Use the real host startup and cleanup path with a detached synthetic
      // worker that consumes its input and deliberately never sends ready.
      const stalledWorker = `
        const { writeFileSync } = require("node:fs");
        process.once("disconnect", () => process.exit(0));
        process.stdin.once("end", () => writeFileSync(${JSON.stringify(readyMarker)}, String(process.pid)));
        process.stdin.resume();
        setInterval(() => {}, 1000);
      `;
      const runtimeOverride = `
        export * from ${JSON.stringify(runtime)};
        import { spawn } from "node:child_process";
        export function startQualification() {
          return spawn(process.execPath, ["-e", ${JSON.stringify(stalledWorker)}],
            { detached: true, stdio: ["pipe", "ignore", "ignore", "ipc"] });
        }
      `;
      const loader = `
        export async function resolve(specifier, context, next) {
          if (specifier === "./gomodel-qualification-runtime.mjs" && context.parentURL === ${JSON.stringify(production)}) {
            return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(runtimeOverride))}, shortCircuit: true };
          }
          return next(specifier, context);
        }
      `;
      const preload = 'import { register } from "node:module"; register(' +
        JSON.stringify("data:text/javascript," + encodeURIComponent(loader)) + ");";
      const launch = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload),
        "--input-type=module", "-e", `
          import { runModelTierOnce } from ${JSON.stringify(launcher)};
          import { startProduction } from ${JSON.stringify(production)};
          await runModelTierOnce(["--apply", process.argv[1]], {
            start: config => startProduction({ ...config, binary: process.argv[2] }),
            loadCredentials: async () => ({ master: "synthetic-master", project: "t3shepherd" }),
            makeUpstream: () => () => { throw new Error("Unexpected upstream request"); },
          });
        `, plan, binary], { stdio: ["ignore", "pipe", "inherit"] });
      const exited = once(launch, "exit");
      t.signal.addEventListener("abort", () => launch.kill("SIGKILL"), { once: true });
      const stdout = readFixtureJson(launch.stdout);
      void stdout.catch(() => {});
      try {
        let pid;
        while (!pid) {
          assert.equal(launch.exitCode, null);
          pid = Number(await readFile(readyMarker, "utf8").catch(error => {
            if (error.code !== "ENOENT") throw error;
          }));
          if (!pid) await delay(20);
        }
        const stopped = { status: "stopped", teardown: "confirmed" };
        if (via === "SIGTERM") launch.kill("SIGTERM");
        else await runModelTierOnce(["--disarm", state], { report: receipt => assert.deepEqual(receipt, stopped) });
        assert.deepEqual(await stdout, stopped);
        assert.deepEqual(await exited, [0, null]);
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      } finally {
        if (launch.exitCode === null && launch.signalCode === null) launch.kill("SIGTERM");
        await exited;
      }
    });
  }
});

test("a claimed one-shot can complete after assignment expiry and still requires explicit disarm", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 120_000 });
  const state = await mkdtemp(join(tmpdir(), "once-claimed-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const privateInput = await scratch(t);
  const callerToken = "synthetic-claimed-assignment-ingress";
  const callerIngressFile = join(privateInput, "ingress");
  const plan = join(privateInput, "plan");
  const assignmentId = "fixture-claimed-assignment";
  const expiresAt = Date.now() + 60_000;
  await writeFile(callerIngressFile, callerToken + "\n", { mode: 0o600 });
  await writeFile(plan, JSON.stringify({ state, credentialDirectory: privateInput, callerIngressFile, assignmentId, expiresAt }),
    { mode: 0o600 });
  const ready = Promise.withResolvers();
  const complete = Promise.withResolvers();
  let stopped = false;
  const launcher = runModelTierOnce(["--apply", plan], {
    loadCredentials: async () => ({}),
    makeUpstream: () => () => assert.fail("Unexpected upstream request"),
    async start({ modelTierArm }) {
      assert.deepEqual(modelTierArm, { callerToken, assignmentId, expiresAt });
      return { port: 1, exited: new Promise(() => {}), async stop() { stopped = true; return true; } };
    },
    report(record) { if (record.status === "ready") ready.resolve(); },
  });
  await Promise.race([ready.promise, launcher.then(() => assert.fail("Stopped before ready"))]);
  try {
    // The synthetic backend has claimed the bound assignment before its expiry.
    assert.ok(Date.now() < expiresAt);
    const claimedRun = complete.promise.then(() => {
      assert.equal(stopped, false);
      return "completed";
    });
    t.mock.timers.tick(60_001);
    await new Promise(setImmediate);
    assert.ok(Date.now() > expiresAt);
    complete.resolve();
    assert.equal(await claimedRun, "completed");
    assert.equal(stopped, false);
  } finally {
    await runModelTierOnce(["--disarm", state], { report() {} });
    await launcher;
  }
  assert.equal(stopped, true);
});

test("systemd credential group-class bit permits only the named service reader", async t => {
  const dir = await scratch(t);
  const path = join(dir, "credential");
  const uid = process.getuid() || 1000;
  await writeFile(path, "synthetic", { mode: 0o400 });
  const set = spec => execFileSync("/usr/bin/setfacl", ["-m", spec, "--", path]);
  const file = await open(path);
  t.after(() => file.close());
  const acl = () => execFileSync("/usr/bin/getfacl", ["-cpn", "--", `/proc/${process.pid}/fd/${file.fd}`], { encoding: "utf8" });
  set(`u:${uid}:r--,g::---`);
  assert.equal((await file.stat()).mode & 0o777, 0o440);
  assert.equal(privateServiceAcl(acl(), uid), true);
  assert.equal(privateServiceAcl(acl(), uid + 1), false);
  set("g::r--");
  assert.equal((await file.stat()).mode & 0o777, 0o440);
  assert.equal(privateServiceAcl(acl(), uid), false);
  set(`g::---,u:${uid + 1}:r--`);
  assert.equal(privateServiceAcl(acl(), uid), false);
});

test("disposable smoke keeps its state if teardown fails", async t => {
  const dir = await scratch(t);
  await assert.rejects(runDisposableSmoke(dir, async () => ({
    async stop() { throw new Error("injected unconfirmed exit"); },
  }), async () => { throw new Error("injected exercise failure"); }), /unconfirmed exit/);
  assert.equal((await readdir(dir)).length, 1);
});

test("FD 3 smoke CLI uses one synthetic upstream call, redacts output and cleans pinned and refused runs",
  { skip: process.getuid() === 0, timeout: 90_000 }, async t => {
    const dir = await scratch(t);
    const state = await mkdtemp(join(dir, "state-"));
    const credential = join(dir, "credential");
    const wrongBinary = join(dir, "wrong-binary");
    const marker = join(dir, "calls");
    const script = fileURLToPath(new URL("../scripts/gomodel-production.mjs", import.meta.url));
    await writeFile(credential, provider + "\n", { mode: 0o600 });
    await writeFile(wrongBinary, "wrong digest");
    const relay = `
      import { appendFile } from "node:fs/promises";
      import { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
      export const systemOneRoute = "/v1/systemone";
      export const systemOneUpstreamPath = "/zen/go/v1/systemone";
      export function createSystemOneEgress(credential) {
        if (credential !== ${JSON.stringify(provider)}) throw Error("incorrect FD");
        return async (method, path, body, _signal, observe) => {
          if (method !== "POST" || path !== systemOneRoute || body.model !== "gpt-6-luna-decision") throw Error("incorrect route");
          await appendFile(${JSON.stringify(marker)}, "call\\n");
          if (process.env.FIXTURE_UPSTREAM_REFUSES === "status") {
            observe("http_status", 429);
            throw Error("synthetic refusal");
          }
          observe("http_status", 200);
          observe("body_validated");
          const scenario = process.env.FIXTURE_UPSTREAM_REFUSES;
          return { body: Readable.from([Buffer.from(JSON.stringify({
            model: scenario === "decode" ? 42 : body.model,
            answers: scenario === "shape" ? {} : { color: { type: "noul", noul: scenario === "range" ? 2 : 0.8 } },
          }))]) };
        };
      }`;
    const runtimeUrl = new URL("../scripts/gomodel-qualification-runtime.mjs", import.meta.url).href;
    const nativeRuntime = `
      import { createServer } from "node:http";
      import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
      export * from ${JSON.stringify(runtimeUrl)};
      import { openLoopback as open } from ${JSON.stringify(runtimeUrl)};
      export async function openLoopback(url, options) {
        if (!url.endsWith("/v1/decisions") || options.body?.input !== "The sky is blue.") return open(url, options);
        const server = createServer((req, res) => {
          if (process.env.FIXTURE_NATIVE_FAULT === "no_headers") req.socket.destroy();
          else res.writeHead(200, { "Content-Type": "application/json" }).end("{broken");
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        try {
          return await open("http://127.0.0.1:" + server.address().port + "/v1/decisions", options);
        } finally {
          server.close();
        }
      }`;
    const nativeLoader = `export async function resolve(specifier, context, next) {
      if (specifier === "./gomodel-qualification-runtime.mjs" && context.parentURL.endsWith("/gomodel-production.mjs"))
        return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(nativeRuntime))}, shortCircuit: true };
      return next(specifier, context);
    }`;
    const nativePreload = 'import { register } from "node:module"; register(' +
      JSON.stringify("data:text/javascript," + encodeURIComponent(nativeLoader)) + ");";
    const runtime = `
      export * from ${JSON.stringify(runtimeUrl)};
      import { startQualification as start, stopQualification as stop } from ${JSON.stringify(runtimeUrl)};
      export function startQualification(args, options) {
        const nativeFault = process.env.FIXTURE_NATIVE_FAULT;
        if (!nativeFault) return start(args, options);
        return start([...args.slice(0, 2), "--import", ${JSON.stringify("data:text/javascript," + encodeURIComponent(nativePreload))},
          ...args.slice(2)], { ...options, env: { ...options.env, FIXTURE_NATIVE_FAULT: nativeFault } });
      }
      export async function stopQualification(...args) {
        const forced = await stop(...args);
        if (process.env.FIXTURE_UNCONFIRMED_TEARDOWN) throw Error("fixture: teardown confirmation unavailable");
        return forced;
      }`;
    const loader = `export async function resolve(specifier, context, next) {
      if (specifier === "../lib/gomodel-egress-relay.mjs" && context.parentURL.endsWith("/gomodel-production.mjs"))
        return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(relay))}, shortCircuit: true };
      if (specifier === "./gomodel-qualification-runtime.mjs" && context.parentURL.endsWith("/gomodel-production.mjs") &&
          (process.env.FIXTURE_UNCONFIRMED_TEARDOWN || process.env.FIXTURE_NATIVE_FAULT))
        return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(runtime))}, shortCircuit: true };
      return next(specifier, context);
    }`;
    const preload = 'import { register } from "node:module"; register(' +
      JSON.stringify("data:text/javascript," + encodeURIComponent(loader)) + ");";
    // The pinned gateway runs as-is. Transport fault fixtures replace only
    // the smoke worker's one native request with a synthetic loopback response.
    const run = async (path, { scratchPath = state, refuse, nativeFault, unconfirmed = false } = {}) => {
      const fd = await open(credential);
      const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload),
        script, "--smoke-fd3", path, scratchPath], { stdio: ["ignore", "pipe", "pipe", fd.fd],
        env: { PATH: "/usr/bin:/bin", ...(refuse && { FIXTURE_UPSTREAM_REFUSES: refuse }),
          ...(unconfirmed && { FIXTURE_UNCONFIRMED_TEARDOWN: "1" }),
          ...(nativeFault && { FIXTURE_NATIVE_FAULT: nativeFault }) } });
      await fd.close();
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
      child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
      const [status] = await once(child, "close");
      assert.equal((await readdir(state)).length, unconfirmed ? 1 : 0);
      for (const value of [provider, dir, script]) assert.ok(!(stdout + stderr).includes(value));
      return { status, stdout, stderr };
    };
    const failedReceipt = phase => JSON.stringify({ path: "/zen/go/v1/systemone", model: "gpt-6-luna-decision",
      phase, relay: "not_invoked", upstreamPhase: null, upstreamStatus: null,
      adapterPhase: null, adapterStatus: null, nativePhase: null, nativeStatus: null, decisionResult: null, status: null, accepted: null, teardown: "not_started" }) + "\n";
    const blocked = { status: 1, stdout: failedReceipt("gateway_startup"),
      stderr: "GoModel startup or shutdown refused; inspect provisioning and private issuance intent.\n" };
    assert.deepEqual(await run("relative"), { ...blocked, stdout: failedReceipt("arguments") });
    assert.deepEqual(await run(wrongBinary), blocked);
    assert.ok(!(await readdir(dir)).includes("calls"));
    await chmod(credential, 0o640);
    assert.deepEqual(await run(wrongBinary), { ...blocked, stdout: failedReceipt("fd_read") });
    assert.ok(!(await readdir(dir)).includes("calls"));
    await chmod(credential, 0o600);
    await writeFile(credential, "invalid synthetic bearer\n");
    assert.deepEqual(await run(wrongBinary), { ...blocked, stdout: failedReceipt("bearer_validation") });
    await writeFile(credential, provider + "\n");
    assert.deepEqual(await run(wrongBinary, { scratchPath: join(dir, "missing") }),
      { ...blocked, stdout: failedReceipt("scratch_allocation") });
    assert.ok(!(await readdir(dir)).includes("calls"));
    if (!binary) return;
    const evidence = ({ status, accepted = status === 200, phase = "complete", teardown = "graceful",
      upstreamPhase = "body_validated", upstreamStatus = 200, adapterStatus = 200, nativeStatus = 200,
      decisionResult = "accepted", nativePhase = "body_decoded", relayEntered = true }) => JSON.stringify({
      path: "/zen/go/v1/systemone", model: "gpt-6-luna-decision", phase, relay: relayEntered ? "invoked" : "not_invoked",
      upstreamPhase: relayEntered ? upstreamPhase : null, upstreamStatus: relayEntered ? upstreamStatus : null,
      adapterPhase: relayEntered ? "response_finished" : null, adapterStatus: relayEntered ? adapterStatus : null,
      nativePhase, nativeStatus, decisionResult,
      status, accepted, teardown,
    }) + "\n";
    assert.deepEqual(await run(binary), { status: 0, stdout: evidence({ status: 200 }), stderr: "" });
    assert.equal(await readFile(marker, "utf8"), "call\n");
    assert.deepEqual(await run(binary, { refuse: "status" }), {
      status: 1, stdout: evidence({ status: 502, upstreamPhase: "http_status", upstreamStatus: 429, adapterStatus: 502,
        nativeStatus: 502, decisionResult: "native_non_200" }), stderr: "",
    });
    assert.equal(await readFile(marker, "utf8"), "call\ncall\n");
    // The same upstream and local statuses can mask three different native outcomes.
    for (const [refuse, nativeStatus, decisionResult] of [
      ["shape", 200, "refusal"], ["decode", 502, "native_non_200"], ["range", 200, "predicate_rejected"],
    ]) {
      assert.deepEqual(await run(binary, { refuse }), {
        status: 1, stdout: evidence({ status: 502, nativeStatus, decisionResult }), stderr: "",
      });
    }
    for (const [nativePhase, nativeStatus, decisionResult] of [
      ["no_headers", null, "native_status_unavailable"], ["body_unreadable", 200, "native_body_unreadable"],
    ]) {
      assert.deepEqual(await run(binary, { nativeFault: nativePhase }), {
        status: 1, stdout: evidence({ status: 502, nativePhase, nativeStatus, decisionResult, relayEntered: false }),
        stderr: "",
      });
    }
    assert.deepEqual(await run(binary, { unconfirmed: true }), {
      ...blocked, stdout: evidence({ status: 200, phase: "shutdown", teardown: "unconfirmed" }),
    });
    assert.equal(await readFile(marker, "utf8"), "call\n".repeat(6));
  });
