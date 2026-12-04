import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { hostname, networkInterfaces, userInfo } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startFixtureT3 } from "./t3-pi-fixture-server.mjs";
import { models } from "./gomodel-pi-cold-start-extension.mjs";
import { mappedModel } from "./gomodel-pi-replay-gateway.mjs";

assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
const { TMPDIR, PI_FIXTURE_T3: t3, PI_FIXTURE_PACKAGE, PI_FIXTURE_GATEWAY: gateway } = process.env;
const root = join(TMPDIR, "approval");
const epoch = "synthetic-epoch";
const approvalId = "synthetic-approval";
const run = join(root, "run-" + epoch);
const home = join(TMPDIR, "synthetic");
const cwd = join(home, "project");
const base = join(home, "routed-t3");
const runtime = join(home, "run");
for (const dir of [root, run, home, cwd, base, runtime]) await mkdir(dir, { mode: 0o700 });
const env = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: runtime,
  LANG: "C.UTF-8", T3CODE_DISABLE_TELEMETRY: "1" };
const seed = await startFixtureT3({ bin: t3, base, cwd, env });
await seed.stop();
const pkg = JSON.parse(await readFile(join(PI_FIXTURE_PACKAGE, "package.json"), "utf8"));
const pi = await realpath(join(PI_FIXTURE_PACKAGE, pkg.bin.pi));
const artifacts = { t3, node: await realpath(process.execPath), pi, gateway };
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const hashFile = async path => sha(await readFile(path));
const pins = Object.fromEntries(await Promise.all(Object.entries(artifacts).map(async ([role, path]) =>
  [role, await hashFile(path)])));
assert.equal(pins.t3, "8c2326d938f3bb9d13853a2e66a385f78eb556c27e1224d77a994e678efd9095");
assert.equal(pins.pi, "e79626f2dd6f94aa45d30f3fa63cd84319a6eefcd150b353cfaf274366926774");
assert.equal(pins.gateway, "2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c");
const baseline = join(run, "baseline.json");
const configuration = join(run, "configuration.json");
const adapter = join(root, "site-binding.mjs");
const save = (path, content) => writeFile(path, JSON.stringify(content), { mode: 0o600, flag: "wx" });
await save(configuration, { profile: "stock-pi-loopback", gatewayPort: Number(process.env.PI_FIXTURE_GATEWAY_PORT) });
await save(baseline, { providerInstances: { "pilot-pi": {
  driver: "pi", displayName: "Pilot Pi", enabled: true, usageAccess: "denied",
  config: { enabled: true, binaryPath: pi, launchArgs: '--offline --no-tools --no-context-files --no-skills --thinking "off"' },
} } });
const siteUrl = new URL("./gomodel-pi-stage-site.mjs", import.meta.url).href;
await writeFile(adapter, `export { default } from ${JSON.stringify(siteUrl)};\n`, { mode: 0o600, flag: "wx" });
const [revision, tree] = execFileSync("/usr/bin/git", ["rev-parse", "HEAD", "HEAD^{tree}"], { encoding: "utf8" }).trim().split("\n");
const now = Date.now();
const plan = {
  version: 1, approvalId, epoch, operator: userInfo().username, uid: process.getuid(), host: hostname(),
  release: { revision, tree, pushCi: "47295451987" }, artifacts, pins,
  lane: { environment: seed.environmentId, project: "example", role: "writer", thread: "writer-thread",
    cwd, instance: "pilot-pi", provider: "pi", model: models[0], mappedModel, mappedProvider: "openai" },
  configuration, baseline, configurationSha256: await hashFile(configuration), baselineSha256: await hashFile(baseline),
  adapterSha256: await hashFile(adapter), budget: {
    turns: 1, bypass: 1, restore: 1, uploadBytes: 128 * 1024, outputTokens: 256, totalTokens: 256 * 1024,
  },
  window: { notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 240_000).toISOString() },
  denials: ["missing-bearer", "wrong-model", "wrong-endpoint", "wrong-lane"],
};
const identity = async path => { const { dev, ino } = await stat(path); return dev + ":" + ino; };
await save(join(run, "launch.json"), plan);
await save(join(root, "approval-" + approvalId + ".json"), {
  decision: "approved", purpose: "pi-stage", id: approvalId, epoch, planSha256: sha(JSON.stringify(plan)),
  custody: await identity(root), run: await identity(run),
});
