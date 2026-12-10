import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { stat, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { readAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { startNativePiGateway } from "../scripts/gomodel-pi-native-gateway.mjs";
import { NativePiT3StartupError, startNativePiT3, until } from "../scripts/gomodel-pi-native-t3.mjs";
import { apply } from "../scripts/gomodel-pi-operator.mjs";

const save = (path, bytes) => writeFile(path, bytes, { mode: 0o600 });
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const exec = promisify(execFile);

const operator = fileURLToPath(new URL("../scripts/gomodel-pi-operator.mjs", import.meta.url));

async function fixture(t, { ignoreTerm = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-operator-rollback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "project"), { mode: 0o700 });
  await mkdir(join(root, "direct-profile"), { mode: 0o700 });
  const profile = join(root, "direct-profile/settings.json");
  await save(profile, "{}");
  const executable = join(root, "gateway-fixture");
  await writeFile(executable, `#!${process.execPath}
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const config = JSON.parse(readFileSync("config.yaml"));
createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/v1/auth/verify") return res.end(JSON.stringify({ method: "master_key" }));
  res.writeHead(201).end(JSON.stringify({ allowed_models: ["shepherd/worker"],
    passthrough_access: false, dashboard_access: false, value: "synthetic-fixture-gateway-key" }));
}).listen(Number(config.server.port), "127.0.0.1");
process.on("SIGTERM", () => {
  require("node:fs").writeFileSync("sigterm", "");
  if (!${ignoreTerm}) process.exit(9);
});
`, { mode: 0o700 });
  const baseline = { providerInstances: { "pilot-pi": {
    enabled: true, driver: "pi", config: { binaryPath: executable },
  } } };
  const baselineBytes = Buffer.from(JSON.stringify(baseline, null, 2));
  await save(join(root, "settings.direct.json"), baselineBytes);
  const candidate = structuredClone(baseline);
  candidate.providerInstances["pilot-pi"].config.launchArgs = "--no-tools";
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const gatewayPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const pin = await stageFileDigest(executable);
  const plan = {
    host: hostname(), to: Date.now() + 30_000, planSha256: digest(root),
    artifacts: { gateway: executable, pi: executable, t3: executable, node: process.execPath },
    pins: { pi: pin, t3: pin }, gatewayPort, baseline, baselineBytes, candidate,
    baselineSha256: digest(baselineBytes), directProfileSha256: digest("{}"),
    direct: { instanceId: "pilot-pi", model: "direct/saved" },
    lane: { project: "fixture", role: "review", environment: "test-env", thread: "test-thread",
      cwd: join(root, "project"), model: "shepherd/worker" },
    budget: { uploadBytes: 1024, outputTokens: 16, totalTokens: 256 },
  };
  const signal = new AbortController();
  t.after(() => signal.abort());
  return { root, plan, profile, settings: join(root, "run/t3/userdata/settings.json"),
    run: options => apply(root, plan, signal.signal, async () => async () => assert.fail("no egress"), options) };
}

test("pre-spawn bypass selects the direct launch before opening egress and restores exact bytes on startup failure", async t => {
  const f = await fixture(t);
  await assert.rejects(f.run({
    launchEnv: { T3SHEPHERD_BYPASS_GOMODEL: "1", T3SHEPHERD_PI_SHIM_TOKEN: "inherited-fixture-token" },
    startGateway() { assert.fail("bypass started the gateway"); },
    async startT3({ env }) {
      assert.deepEqual(await readFile(f.settings), f.plan.baselineBytes);
      assert.equal(env.PI_CODING_AGENT_DIR, join(f.root, "direct-profile"));
      assert.equal(Object.hasOwn(env, "T3SHEPHERD_PI_SHIM_TOKEN"), false);
      assert.equal(Object.hasOwn(env, "T3SHEPHERD_PI_CHILD_CONFIG"), false);
      throw new NativePiT3StartupError("fixture stopped before spawn", "not-spawned");
    },
  }), /native launch/);
  assert.deepEqual(await readFile(f.settings), f.plan.baselineBytes);
  assert.equal((await readAcknowledgement(join(f.root, "run/restored.json"))).directModel, f.plan.direct.model);
});

test("failed apply recovers the exact baseline after the owned gateway already exited", async t => {
  const f = await fixture(t);
  let gateway;
  await assert.rejects(f.run({
    async startGateway(options) { return gateway = await startNativePiGateway(options); },
    async startT3() {
      assert.deepEqual(JSON.parse(await readFile(f.settings)), f.plan.candidate);
      process.kill(gateway.pid, "SIGTERM");
      await until(() => {
        try { process.kill(gateway.pid, 0); }
        catch (error) { if (error.code === "ESRCH") return true; throw error; }
      }, "owned fixture exit", 4000);
      await save(join(f.root, "run/force-rollback.json"), JSON.stringify({ planSha256: f.plan.planSha256 }));
      throw new NativePiT3StartupError("native launch failed", "not-spawned");
    },
  }), /native launch/);
  assert.deepEqual(await readFile(f.settings), f.plan.baselineBytes);
  assert.deepEqual(await readAcknowledgement(join(f.root, "run/restored.json")), {
    planSha256: f.plan.planSha256, baselineSha256: f.plan.baselineSha256,
    directModel: f.plan.direct.model, gatewayExit: "verified-unclean",
  });
});

test("force rollback during graceful shutdown signals only the owned gateway and verifies restore", async t => {
  const f = await fixture(t, { ignoreTerm: true });
  const foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => foreign.kill("SIGKILL"));
  await once(foreign, "spawn");
  const nativeStarting = Promise.withResolvers();
  const applied = assert.rejects(f.run({
    async startT3({ signal }) {
      nativeStarting.resolve();
      if (!signal.aborted) await once(signal, "abort");
      throw new NativePiT3StartupError("native launch cancelled", "not-spawned");
    },
  }), /native launch/);
  await nativeStarting.promise;
  const graceful = exec(process.execPath, [operator, "rollback", f.root]);
  await until(() => stat(join(f.root, "run/gateway/sigterm")).catch(error => {
    if (error.code !== "ENOENT") throw error;
  }), "owned gateway SIGTERM");
  assert.equal(await readAcknowledgement(join(f.root, "run/restored.json")), null);
  await save(join(f.root, "run/force-rollback.json"), JSON.stringify({ planSha256: "0".repeat(64), pid: foreign.pid }));
  await assert.rejects(until(async () => {
    const restored = await readAcknowledgement(join(f.root, "run/restored.json"));
    if (restored) return restored;
  }, "wrong-plan force rollback to be ignored", 500), /Timed out waiting for wrong-plan force rollback to be ignored/);
  await exec(process.execPath, [operator, "rollback", f.root, "--force"]);
  await Promise.all([graceful, applied]);
  assert.equal(foreign.exitCode, null);
  assert.equal(foreign.signalCode, null);
  assert.doesNotThrow(() => process.kill(foreign.pid, 0));
  assert.deepEqual(await readFile(f.settings), f.plan.baselineBytes);
  assert.deepEqual(await readAcknowledgement(join(f.root, "run/restored.json")), {
    planSha256: f.plan.planSha256, baselineSha256: f.plan.baselineSha256,
    directModel: f.plan.direct.model, gatewayExit: "verified-unclean", gatewayForced: true,
  });
});

test("rollback still reaches the exact claimed run with direct profile or artifact drift", async t => {
  for (const drift of ["profile", "artifact"]) {
    await t.test(drift, async t => {
      const f = await fixture(t);
      const materialized = Promise.withResolvers();
      const pending = assert.rejects(f.run({
        startGateway: async () => ({ origin: "http://127.0.0.1:1", key: "synthetic-gateway",
          stopForRollback: async () => ({ clean: true }) }),
        async startT3() {
          materialized.resolve();
          const request = await until(() => readAcknowledgement(join(f.root, "run/rollback.json")), "rollback request", 30_000);
          assert.equal(request.planSha256, f.plan.planSha256);
          throw new NativePiT3StartupError("native fixture cancelled", "not-spawned");
        },
      }), /saved direct artifact drift/);
      await materialized.promise;
      await save(drift === "profile" ? f.profile : f.plan.artifacts.pi, '{"drift":true}');
      await assert.rejects(exec(process.execPath, [new URL("../scripts/gomodel-pi-operator.mjs", import.meta.url).pathname,
        "rollback", f.root], { timeout: 40_000 }), error => {
        assert.match(error.stderr, /rollback fenced; restore refused/);
        assert.deepEqual(JSON.parse(error.stdout), { planSha256: f.plan.planSha256, result: "restore-refused" });
        return true;
      });
      await pending;
      assert.deepEqual(JSON.parse(await readFile(f.settings)), f.plan.candidate);
      assert.equal(await readAcknowledgement(join(f.root, "run/restored.json")), null);
    });
  }
});

test("ambiguous owned shutdown refuses baseline writes and a restored receipt", async t => {
  for (const unverified of ["gateway", "native"]) {
    await t.test(unverified, async t => {
      const f = await fixture(t);
      await assert.rejects(f.run({
        startGateway: async () => ({ origin: "http://127.0.0.1:1", key: "synthetic-gateway", async stopForRollback() {
          if (unverified === "gateway") throw new Error("no owned close event");
          return { clean: true };
        } }),
        async startT3() {
          if (unverified === "gateway") throw new NativePiT3StartupError("native launch failed", "not-spawned");
          return { pid: 0, async stop() { throw new Error("unverified native stop"); } };
        },
      }), /scoped process exit/);
      assert.deepEqual(JSON.parse(await readFile(f.settings)), f.plan.candidate);
      assert.equal(await readAcknowledgement(join(f.root, "run/restored.json")), null);
      assert.equal((await readAcknowledgement(join(f.root, "run/restore-refused.json"))).result, "restore-refused");
    });
  }
});

test("native startup failure carries owned shutdown proof into rollback", async t => {
  for (const shutdown of ["stopped", "unverified"]) {
    await t.test(shutdown, async t => {
      const f = await fixture(t);
      const nativeBin = join(f.root, "native-fixture");
      const serving = join(f.root, "native-serving");
      await writeFile(nativeBin, `#!${process.execPath}
if (process.argv[2] === "auth") console.log("synthetic-fixture-token");
else {
  process.on("SIGTERM", () => { ${shutdown === "stopped" ? "process.exit(0);" : ""} });
  require("node:fs").writeFileSync(${JSON.stringify(serving)}, "");
  setInterval(() => {}, 1000);
}
`, { mode: 0o700 });
      await assert.rejects(f.run({
        startGateway: async () => ({ origin: "http://127.0.0.1:1", key: "synthetic-gateway",
          stopForRollback: async () => ({ clean: true }) }),
        async startT3(options) {
          const abort = new AbortController();
          const startup = startNativePiT3({ ...options, bin: nativeBin, useDeadlines: true, discoveryTimeout: Infinity,
            signal: AbortSignal.any([options.signal, abort.signal]), discoveryDiagnostics: true });
          void startup.catch(() => {});
          try {
            await until(() => stat(serving).catch(error => { if (error.code !== "ENOENT") throw error; }), "fixture signal handler");
          } finally { abort.abort(); }
          try {
            return await startup;
          } catch (error) {
            assert.ok(error instanceof NativePiT3StartupError);
            assert.equal(error.shutdown, shutdown);
            throw error;
          }
        },
      }), shutdown === "stopped" ? /native launch/ : /scoped process exit/);
      const restored = await readAcknowledgement(join(f.root, "run/restored.json"));
      const refusal = await readAcknowledgement(join(f.root, "run/restore-refused.json"));
      const settings = await readFile(f.settings);
      if (shutdown === "stopped") {
        assert.equal(restored.baselineSha256, f.plan.baselineSha256);
        assert.equal(refusal, null);
        assert.deepEqual(settings, f.plan.baselineBytes);
      } else {
        assert.equal(restored, null);
        assert.equal(refusal.result, "restore-refused");
        assert.deepEqual(JSON.parse(settings), f.plan.candidate);
      }
    });
  }
});

test("rollback fences the claimed run but refuses a saved direct entry point without execute access", async t => {
  for (const role of ["t3", "pi"]) {
    await t.test(role, async t => {
      const f = await fixture(t);
      // Separate the T3 and Pi entry points from the fake gateway.
      const executable = join(f.root, "direct-entry");
      await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      f.plan.artifacts[role] = executable;
      f.plan.pins[role] = await stageFileDigest(executable, { executable: true });
      if (role === "pi") {
        f.plan.baseline.providerInstances["pilot-pi"].config.binaryPath = executable;
        f.plan.baselineBytes = Buffer.from(JSON.stringify(f.plan.baseline, null, 2));
        f.plan.baselineSha256 = digest(f.plan.baselineBytes);
        await save(join(f.root, "settings.direct.json"), f.plan.baselineBytes);
      }
      const started = Promise.withResolvers();
      let cancelled = false;
      const pending = assert.rejects(f.run({
        startGateway: async () => ({ origin: "http://127.0.0.1:1", key: "synthetic-gateway",
          stopForRollback: async () => ({ clean: true }) }),
        async startT3() {
          started.resolve();
          const request = await until(() => readAcknowledgement(join(f.root, "run/rollback.json")), "rollback request");
          cancelled = request.planSha256 === f.plan.planSha256;
          throw new NativePiT3StartupError("native fixture cancelled", "not-spawned");
        },
      }), /saved direct entry point is not executable/);
      await started.promise;
      await chmod(executable, 0o600);
      assert.equal(await stageFileDigest(executable), f.plan.pins[role]);
      await assert.rejects(exec(process.execPath, [new URL("../scripts/gomodel-pi-operator.mjs", import.meta.url).pathname,
        "rollback", f.root], { timeout: 40_000 }), error => {
        assert.match(error.stderr, /rollback fenced; restore refused/);
        return true;
      });
      await pending;
      assert.ok(cancelled);
      assert.deepEqual(JSON.parse(await readFile(f.settings)), f.plan.candidate);
      assert.equal(await readAcknowledgement(join(f.root, "run/restored.json")), null);
      assert.equal((await readAcknowledgement(join(f.root, "run/restore-refused.json"))).result, "restore-refused");
    });
  }
});
