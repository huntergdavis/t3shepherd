import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { readAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { startNativePiGateway } from "../scripts/gomodel-pi-native-gateway.mjs";
import { until } from "../scripts/gomodel-pi-native-t3.mjs";
import { apply } from "../scripts/gomodel-pi-operator.mjs";

const save = (path, bytes) => writeFile(path, bytes, { mode: 0o600 });
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const exec = promisify(execFile);

async function fixture(t) {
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
process.once("SIGTERM", () => process.exit(9));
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
      throw new Error("native launch failed");
    },
  }), /native launch/);
  assert.deepEqual(await readFile(f.settings), f.plan.baselineBytes);
  assert.deepEqual(await readAcknowledgement(join(f.root, "run/restored.json")), {
    planSha256: f.plan.planSha256, baselineSha256: f.plan.baselineSha256,
    directModel: f.plan.direct.model, gatewayExit: "verified-unclean",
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
          const request = await until(() => readAcknowledgement(join(f.root, "run/rollback.json")), "rollback request", 5000);
          assert.equal(request.planSha256, f.plan.planSha256);
          throw new Error("native fixture cancelled");
        },
      }), /saved direct artifact drift/);
      await materialized.promise;
      await save(drift === "profile" ? f.profile : f.plan.artifacts.pi, '{"drift":true}');
      await assert.rejects(exec(process.execPath, [new URL("../scripts/gomodel-pi-operator.mjs", import.meta.url).pathname,
        "rollback", f.root], { timeout: 8000 }), error => {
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
          if (unverified === "gateway") throw new Error("native launch failed");
          return { pid: 0, async stop() { throw new Error("unverified native stop"); } };
        },
      }), /scoped process exit/);
      assert.deepEqual(JSON.parse(await readFile(f.settings)), f.plan.candidate);
      assert.equal(await readAcknowledgement(join(f.root, "run/restored.json")), null);
      assert.equal((await readAcknowledgement(join(f.root, "run/restore-refused.json"))).result, "restore-refused");
    });
  }
});
