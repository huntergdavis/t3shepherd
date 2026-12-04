import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { confirmedCanaryApply, withCodexCanaryLaunch } from "../lib/gomodel-codex-canary-launch.mjs";
import { codexCanary as canary } from "../lib/gomodel-codex-canary.mjs";
import { createFixtureCodexRelaySlot, relayAcknowledgementFilename } from "../lib/gomodel-codex-relay-slot.mjs";
import { statusFilename } from "../lib/gomodel-codex-sync.mjs";
import { codexFixtureBearer } from "../scripts/gomodel-codex-qualification-fixture.mjs";
import { prepareCanaryLaunch, sha256, writePrivateJson } from "./fixtures/gomodel-codex-canary-launch.mjs";

const json = async path => JSON.parse(await readFile(path, "utf8"));
const noStartup = () => assert.fail("startup must remain unreachable");

async function fixture(t, options) {
  const root = await mkdtemp(join(tmpdir(), "codex-canary-binding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return prepareCanaryLaunch(root, options);
}

test("a matching approval permanently spends the run, epoch and approval before the launcher runs", async t => {
  const { inputs, runPath, target } = await fixture(t);
  await assert.rejects(withCodexCanaryLaunch(inputs, async launch => {
    assert.equal(launch.deadline, Date.parse(target.window.deadline));
    assert.equal(launch.launchEpoch, target.launchEpoch);
    assert.deepEqual(launch.scope, target.scope);
    await rename(target.release.goModel.path, target.release.goModel.path + "-pinned");
    await writeFile(target.release.goModel.path, "replacement bytes");
    assert.equal(await readFile(`/proc/self/fd/${launch.goModelFd}`, "utf8"), "synthetic gomodel bytes\n");
    const local = await json(join(runPath, ".claimed"));
    assert.deepEqual(local, { approvalId: inputs.approvalId, launchEpoch: target.launchEpoch, claimedAt: launch.claimedAt });
    for (const name of [`spent-epoch-${target.launchEpoch}`, `spent-approval-${inputs.approvalId}`]) {
      const mark = join(inputs.root, name);
      assert.deepEqual(await json(mark), local);
      assert.equal((await stat(mark)).mode & 0o777, 0o600);
    }
    throw new Error("synthetic unknown startup result");
  }), /synthetic unknown startup result/);
  await assert.rejects(withCodexCanaryLaunch(inputs, noStartup));
});

for (const name of ["t3", "codex", "goModel"]) {
  test(`a hash-matching ${name} without execute permission leaves all spend marks absent`, async t => {
    const { inputs, target, runPath } = await fixture(t);
    const { path, sha256: expected } = target.release[name];
    const custodyEntries = (await readdir(inputs.root)).sort();
    await chmod(path, 0o400);
    assert.equal(sha256(await readFile(path)), expected);
    await assert.rejects(withCodexCanaryLaunch(inputs, noStartup), /Codex canary refused/);
    assert.deepEqual(await readdir(runPath), ["launch.json"]);
    assert.deepEqual((await readdir(inputs.root)).sort(), custodyEntries);
  });
}

test("the worker descriptor executes the approved bytes after the staged file changes in place", async t => {
  const f = await fixture(t);
  const source = f.target.release.goModel;
  const approved = "#!/bin/sh\nprintf 'approved fixture\\n'\n";
  await chmod(source.path, 0o700);
  await writeFile(source.path, approved);
  source.sha256 = f.inputs.goModelSha = sha256(approved);
  await f.save();
  const before = await stat(source.path);
  await withCodexCanaryLaunch(f.inputs, async launch => {
    await writeFile(source.path, "synthetic file changed in place\n");
    const after = await stat(source.path);
    assert.deepEqual([after.dev, after.ino], [before.dev, before.ino]);
    assert.notEqual(sha256(await readFile(source.path)), source.sha256);
    await launch.checkBinding();
    assert.equal(sha256(await readFile(`/proc/self/fd/${launch.goModelFd}`)), source.sha256);
    const executed = spawnSync("/proc/self/fd/3", [], {
      stdio: ["ignore", "pipe", "pipe", launch.goModelFd], encoding: "utf8", env: {}, timeout: 3_000,
    });
    assert.ifError(executed.error);
    assert.equal(executed.status, 0);
    assert.equal(executed.stdout, "approved fixture\n");
    assert.equal(executed.stderr, "");
  });
});

test("two separate launcher processes get one durable claim", async t => {
  const { inputs } = await fixture(t);
  const module = new URL("../lib/gomodel-codex-canary-launch.mjs", import.meta.url).href;
  const program = `
    const { withCodexCanaryLaunch } = await import(process.argv[1]);
    const result = await withCodexCanaryLaunch(JSON.parse(process.argv[2]), () => "claimed")
      .catch(() => "refused");
    console.log(result);
  `;
  const launch = () => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", program, module, JSON.stringify(inputs)], { env: { PATH: "/usr/bin:/bin" } });
  const results = await Promise.all([launch(), launch()]);
  assert.deepEqual(results.map(value => value.stdout.trim()).sort(), ["claimed", "refused"]);
});

test("absent and denied decisions or a changed launch plan cannot authorize startup", async t => {
  const f = await fixture(t);
  await assert.rejects(withCodexCanaryLaunch({ ...f.inputs, approvalId: randomUUID() }, noStartup));
  await writePrivateJson(f.approvalPath, { ...f.approval, decision: "denied" });
  await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup));
  await f.save();
  for (const [group, changes] of Object.entries({
    release: { revision: "0".repeat(40), tree: "0".repeat(40), pushCi: "2" },
    scope: { thread: randomUUID(), appServer: randomUUID(), model: "another-model", stopRestore: "another-operator" },
    window: { deadline: new Date(Date.now() + 60_000).toISOString() },
    run: { identity: "0:0" },
    policy: { codexStreamRetries: 1, directRollbackProof: true },
  })) {
    for (const [field, value] of Object.entries(changes)) {
      const plan = structuredClone(f.target);
      plan[group][field] = value;
      await writePrivateJson(f.planPath, plan);
      await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/, `${group}.${field}`);
    }
  }
  assert.deepEqual(await readdir(f.runPath), ["launch.json"]);
});

test("release and isolation readback independently reject approved but mismatched facts", async t => {
  const f = await fixture(t);
  const prior = f.target.release.tree;
  f.target.release.tree = "0".repeat(40);
  await f.save();
  await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/);
  f.target.release.tree = prior;
  await f.save();

  const extra = join(f.inputs.checkout, "untracked.txt");
  await writeFile(extra, "fixture checkout changed");
  await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/);
  await rm(extra);
  const codex = f.target.release.codex.path;
  await chmod(codex, 0o700);
  const bytes = await readFile(codex);
  await writeFile(codex, "another Codex executable");
  await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/);
  await writeFile(codex, bytes);

  f.settings.providerInstances.codex.config.homePath = join(f.inputs.root, "other-home");
  await writePrivateJson(f.settingsPath, f.settings);
  await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/, "settings hash");
  f.target.scope.settingsSha256 = sha256(JSON.stringify(f.settings));
  await f.save();
  await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/, "staged Codex home");
  assert.deepEqual(await readdir(f.runPath), ["launch.json"]);
});

test("any retained claim file or reused directory inode boundary denies a new launch", async t => {
  const f = await fixture(t);
  const marks = [join(f.runPath, ".claimed"), join(f.inputs.root, `spent-epoch-${f.target.launchEpoch}`),
    join(f.inputs.root, `spent-approval-${f.inputs.approvalId}`)];
  for (const mark of marks) {
    await writeFile(mark, "", { flag: "wx", mode: 0o600 });
    await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/);
    assert.equal((await stat(mark)).size, 0);
    await rm(mark);
  }
  const old = f.runPath + "-old";
  await rename(f.runPath, old);
  await symlink(old, f.runPath);
  await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/);
  await rm(f.runPath);
  await mkdir(f.runPath, { mode: 0o700 });
  await writePrivateJson(f.planPath, f.target);
  await assert.rejects(withCodexCanaryLaunch(f.inputs, noStartup), /Codex canary refused/);
});

test("early and expired launches claim nothing, but expiry during durable claim leaves all marks", async t => {
  const f = await fixture(t);
  const notBefore = Date.parse(f.target.window.notBefore), deadline = Date.parse(f.target.window.deadline);
  for (const at of [notBefore - 1, deadline]) {
    await assert.rejects(withCodexCanaryLaunch({ ...f.inputs, now: () => at }, noStartup), /Codex canary refused/);
  }
  assert.deepEqual(await readdir(f.runPath), ["launch.json"]);
  let checks = 0;
  const now = () => ++checks < 3 ? notBefore : deadline;
  await assert.rejects(withCodexCanaryLaunch({ ...f.inputs, now }, noStartup), /Codex canary refused/);
  assert.ok(await stat(join(f.runPath, ".claimed")));
  assert.ok(await stat(join(f.inputs.root, `spent-epoch-${f.target.launchEpoch}`)));
  assert.ok(await stat(join(f.inputs.root, `spent-approval-${f.inputs.approvalId}`)));
});

test("a claimed launch refuses settings drift and run-directory substitution during readback", async t => {
  const f = await fixture(t);
  await withCodexCanaryLaunch(f.inputs, async launch => {
    await launch.checkBinding();
    await writePrivateJson(f.settingsPath, {});
    await assert.rejects(launch.checkBinding(), /Codex canary refused/);
    await writePrivateJson(f.settingsPath, f.settings);
    await rename(f.runPath, f.runPath + "-moved");
    await mkdir(f.runPath, { mode: 0o700 });
    await assert.rejects(launch.checkBinding(), /Codex canary refused/);
  });
});

test("readiness requires exact slot, current saved journal, status readback and open window", async t => {
  const ca = Buffer.from("synthetic, socket-free trust");
  const destination = { name: canary.provider, model: canary.model, origin: "https://fixture-upstream.invalid:1",
    path: "/backend-api/codex/responses", trustSha256: sha256(ca) };
  const f = await fixture(t, { destination });
  const authFile = f.target.scope.protectedReference;
  let clock = Date.now();
  const bearer = codexFixtureBearer("fixture-account", Math.floor(clock / 1000) + 3600);
  await writePrivateJson(authFile, { tokens: { access_token: bearer } });
  await withCodexCanaryLaunch({ ...f.inputs, now: () => clock }, async launch => {
    const relayDir = join(launch.state, "relay"), relay = randomUUID();
    await mkdir(relayDir, { mode: 0o700 });
    const slot = await createFixtureCodexRelaySlot({
      port: 1, ca, now: () => clock, config: { name: canary.provider, model: canary.model },
      acknowledgementDir: relayDir, relay, state: launch.launchEpoch,
      monitor: { authFile, statusDir: relayDir, protectedSource: true },
    });
    try {
      const applied = await slot.sync();
      const proof = { launch, relayDir, relay, slotScope: slot.scope, applied };
      assert.deepEqual(await confirmedCanaryApply(proof), { epoch: slot.scope.epoch, appliedAt: applied.lastSyncedAt });
      await assert.rejects(confirmedCanaryApply({ ...proof, slotScope: { ...slot.scope, epoch: randomUUID() } }));
      await assert.rejects(confirmedCanaryApply({ ...proof, slotScope: { ...slot.scope, state: randomUUID() } }));
      const journalPath = join(relayDir, relayAcknowledgementFilename), saved = await json(journalPath);
      await writePrivateJson(journalPath, { ...saved, status: "pending" });
      await assert.rejects(confirmedCanaryApply(proof));
      await writePrivateJson(journalPath, saved);
      const statusPath = join(relayDir, statusFilename);
      await writePrivateJson(statusPath, { ...applied, tokenSha256Prefix: "0".repeat(12) });
      await assert.rejects(confirmedCanaryApply(proof));
      await writePrivateJson(statusPath, applied);
      clock = launch.deadline;
      await assert.rejects(confirmedCanaryApply(proof));
      clock = launch.claimedAt;
      await assert.rejects(confirmedCanaryApply(proof));
    } finally {
      await slot.close();
    }
  });
});
