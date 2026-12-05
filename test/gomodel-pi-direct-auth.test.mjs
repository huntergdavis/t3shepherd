import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { openPiDirectAuth, readPiDirectAuth, validPiDirectAuth } from "../scripts/gomodel-pi-direct-auth.mjs";

const exec = promisify(execFile);
const synthetic = "fixture-only-pi-direct-key";
const planSha256 = "a".repeat(64);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-direct-auth-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, "work");
  await mkdir(work);
  const plan = {
    lane: { cwd: join(work, "project") },
    artifacts: { pi: join(root, "pi.mjs") },
    directAuth: { handle: "b".repeat(32), selection: { instanceId: "pilot-pi", model: "opencode-go/direct" } },
    transport: { credential: "routed" },
    configuration: join(root, "config.json"),
    baseline: join(root, "baseline.json"),
  };
  const save = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  await save(plan.configuration, { directSelection: plan.directAuth.selection });
  await save(plan.baseline, {});
  return { root, work, plan, save, file: join(root, "direct-credential-" + plan.directAuth.handle) };
}

test("the direct handle and exact selection require a separate record bound to the approved plan digest", async t => {
  const { root, plan, save, file } = await fixture(t);
  assert.ok(validPiDirectAuth(plan.directAuth, plan.transport.credential));
  assert.equal(validPiDirectAuth(plan.directAuth, plan.directAuth.handle), false);
  assert.equal(validPiDirectAuth({ ...plan.directAuth, extra: "value" }, "routed"), false);
  await assert.rejects(readPiDirectAuth(root, plan, planSha256), /pi_direct_auth_refused/);
  await save(file, { planSha256: "b".repeat(64), credential: synthetic });
  await assert.rejects(readPiDirectAuth(root, plan, planSha256), /pi_direct_auth_refused/);
  await save(file, { planSha256, credential: "invalid\n" });
  await assert.rejects(readPiDirectAuth(root, plan, planSha256), /pi_direct_auth_refused/);
  await save(file, { planSha256, credential: synthetic });
  assert.equal(await readPiDirectAuth(root, plan, planSha256), synthetic);
  await save(plan.configuration, { directSelection: { ...plan.directAuth.selection, model: "opencode-go/other" } });
  await assert.rejects(readPiDirectAuth(root, plan, planSha256), /pi_direct_auth_refused/);
});

test("both direct phases inject only inside the selected Pi entry point and revoke access on teardown", async t => {
  const { root, work, plan } = await fixture(t);
  const program = `console.log(JSON.stringify({
    credentialMatches: process.env.OPENCODE_API_KEY === ${JSON.stringify(synthetic)},
    hasCredential: Object.hasOwn(process.env, "OPENCODE_API_KEY"),
    locatorsAbsent: !process.env.T3SHEPHERD_PI_DIRECT_AUTH && !process.env.NODE_OPTIONS,
  }))`;
  await writeFile(plan.artifacts.pi, program);
  const otherEntry = join(root, "other.mjs");
  await writeFile(otherEntry, program);
  const savedEnv = { PI_CODING_AGENT_DIR: join(work, "direct-profile") };
  const run = async (entry, env) => JSON.parse((await exec(process.execPath, [entry], { env, timeout: 4000 })).stdout);
  assert.equal((await run(plan.artifacts.pi, savedEnv)).hasCredential, false);
  assert.deepEqual(await readdir(work), []);
  for (const phase of ["bypass", "restore"]) {
    const auth = await openPiDirectAuth(plan, synthetic, phase);
    const env = { ...savedEnv, ...auth.env, ...(phase === "bypass" && { T3SHEPHERD_BYPASS_GOMODEL: "1" }) };
    try {
      assert.equal(JSON.stringify(env).includes(synthetic), false);
      assert.equal((await run(otherEntry, env)).hasCredential, false);
      assert.deepEqual(await run(plan.artifacts.pi, env), {
        credentialMatches: true, hasCredential: true, locatorsAbsent: true,
      });
      await assert.rejects(run(plan.artifacts.pi, { ...env, T3SHEPHERD_PI_SHIM_TOKEN: "fixture-shim" }), /pi_direct_auth_refused/);
      const wrong = { ...JSON.parse(env.T3SHEPHERD_PI_DIRECT_AUTH), nonce: "c".repeat(64) };
      await assert.rejects(run(plan.artifacts.pi, { ...env, T3SHEPHERD_PI_DIRECT_AUTH: JSON.stringify(wrong) }), /pi_direct_auth_refused/);
    } finally {
      await auth.close();
    }
    assert.deepEqual(await readdir(work), []);
    await assert.rejects(run(plan.artifacts.pi, env), /pi_direct_auth_refused/);
  }
  assert.equal(await readFile(plan.baseline, "utf8"), "{}");
  assert.equal(JSON.stringify(plan).includes(synthetic), false);
});
