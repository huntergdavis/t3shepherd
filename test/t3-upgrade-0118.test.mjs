import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assessCopyInputs, buildWorkingCopy, copyPlan, durableJson, formatGiB, selectLink, topology, verifyWorkingCopy } from "../lib/t3-upgrade-data.mjs";
import { connectHold, connectRelease, hideConnect, holdSnapshot, verifyConnectHold, verifyPrivateProviderAuth } from "../lib/t3-upgrade-connect-hold.mjs";
import { firstCommit, newTrial, protectOriginal, startupIssue, trialMs } from "../lib/t3-upgrade-trial.mjs";
import { readUnitBinding } from "../lib/t3-upgrade-unit-base.mjs";
import { classifyUnreadableHolder } from "../lib/t3-upgrade-holder-proof.mjs";
import { stoppedByProof } from "../lib/t3-upgrade-stop-proof.mjs";
import { acquireRestartLock, plannedTimer, plannedUnit, restartLockPath, unresolvedUpgrade, upgradeTimer, upgradeTimerPreflight } from "../lib/t3-restart-interlock.mjs";

test("effective T3 startup preserves the lexical userdata path and loopback origin", () => {
  const unit = "fixture-t3.service", home = "/fixture/t3", link = "/fixture/bin/t3";
  const opts = { unit, home, link, descriptor: "http://127.0.0.1:3796/.well-known/t3/environment" };
  const effective = (argv = "", env = "T3CODE_HOME=" + home, extra = "") => () => ({ status: 0, stdout:
    `Id=${unit}\nExecStart={ path=${link} ; argv[]=${link} serve --host 127.0.0.1 --port 3796 ${argv}; ignore_errors=no ; }\n` +
    `Environment=${env}\nPassEnvironment=\nUnsetEnvironment=\n${extra}` });
  assert.equal(readUnitBinding(effective(), opts).userdata, home + "/userdata");
  assert.equal(readUnitBinding(effective("--base-dir " + home, ""), opts).baseArg, home);
  assert.throws(() => readUnitBinding(effective("--base-dir " + home + ".0118"), opts), /exact configured base/);
  assert.throws(() => readUnitBinding(effective("", "T3CODE_HOME=" + home + "/userdata.0118"), opts), /exact configured base/);
  assert.throws(() => readUnitBinding(effective("", undefined, "EnvironmentFiles=/fixture/override\n"), opts), /secondary environment source/);
  assert.throws(() => readUnitBinding(effective("--dev-url https://example.invalid"), opts), /prevent verifying/);
});

test("strict activation refuses an effective unit missing its expected ExecCondition guard", () => {
  const unit = "fixture-t3.service", home = "/fixture/t3", link = "/fixture/bin/t3";
  const opts = { unit, home, link, descriptor: "http://127.0.0.1:3796/.well-known/t3/environment", guardScript: process.execPath };
  const base = (extra = "") =>
    `Id=${unit}\nExecStart={ path=${link} ; argv[]=${link} serve --host 127.0.0.1 --port 3796; ignore_errors=no ; }\n` +
    `Environment=T3CODE_HOME=${home}\nPassEnvironment=\nUnsetEnvironment=\n${extra}`;
  const show = (stdout) => () => ({ status: 0, stdout });

  // Omitted guard property (host-observed case): actionable guard-not-installed diagnostic.
  assert.throws(() => readUnitBinding(show(base()), opts), /missing the required 0.1.18 trial startup guard/);
  // Present but empty guard: still refused as guard not installed.
  assert.throws(() => readUnitBinding(show(base("ExecCondition=\n")), opts), /missing the required 0.1.18 trial startup guard/);
  // Nonempty but incorrect guard: present, still refused, distinguished from not-installed.
  assert.throws(() => readUnitBinding(show(base("ExecCondition=/usr/bin/false\n")), opts), /ExecCondition does not match the required 0.1.18 trial startup guard/);
  // Unrelated missing property control: incomplete/wrong unit, not misreported as guard state.
  const missingExecStart = `Id=${unit}\nEnvironment=T3CODE_HOME=${home}\nPassEnvironment=\nUnsetEnvironment=\nExecCondition=\n`;
  assert.throws(() => readUnitBinding(show(missingExecStart), opts), /incomplete or wrong effective T3 unit/);
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3-0118-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("identity checks by value without emitting the synthetic identity or signer bytes", t => {
  const dir = temp(t), original = join(dir, "original"), candidate = join(dir, "candidate");
  for (const p of [original, candidate]) {
    mkdirSync(join(p, "secrets"), { recursive: true });
    writeFileSync(join(p, "environment-id"), "hidden-fixture-id\n");
    writeFileSync(join(p, "secrets/server-signing-key.bin"), "hidden-fixture-signing-bytes");
  }
  const check = () => spawnSync("/bin/sh", ["scripts/auth-check.sh", "--userdata", candidate, "--reference-userdata", original], { encoding: "utf8" });
  const same = check();
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /environment identity unchanged=True; signing key unchanged=True/);
  assert.doesNotMatch(same.stdout + same.stderr, /hidden-fixture/);
  writeFileSync(join(candidate, "secrets/server-signing-key.bin"), "other-hidden-fixture-bytes");
  const changed = check();
  assert.equal(changed.status, 1);
  assert.match(changed.stdout, /signing key unchanged=False/);
  assert.doesNotMatch(changed.stdout + changed.stderr, /hidden-fixture/);
});

// Reproduce Astra A against the actual publish primitive, without a live T3.
test("journal loops over partial writes and refuses zero progress or a false write receipt", t => {
  const path = join(temp(t), "phase.json");
  let writes = 0;
  const original = { phase: "stopped", detail: "x".repeat(211) };
  durableJson(path, original, (fd, bytes, from, count) => {
    writes++;
    return writeSync(fd, bytes, from, Math.min(count, 77));
  });
  assert.ok(writes > 1);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), original);
  assert.throws(() => durableJson(path, { phase: "activating" }, () => 0), /progress/);
  assert.throws(() => durableJson(path, { phase: "activating" }, (fd, _bytes, _from, count) => writeSync(fd, Buffer.alloc(count, 65))), /read-back mismatch/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), original);
});

test("slot topology handles the missing-selector gap, rejects partial activation and never replaces unexpected objects", t => {
  const dir = temp(t), u = join(dir, "userdata"), link = join(dir, "t3");
  const a = "/fixture/t3-0.1.17-linux-x64/t3", b = "/fixture/t3-0.1.18-linux-x64/t3";
  const layout = () => topology(dir, link, a, b);
  mkdirSync(u); writeFileSync(join(u, "statev2.sqlite"), "original"); symlinkSync(a, link);
  const ino = lstatSync(join(u, "statev2.sqlite")).ino;
  assert.equal(layout().selected, "real");
  assert.throws(() => selectLink(u, "userdata.0118", null), /unexpected|expected/);
  renameSync(u, u + ".0117");
  assert.equal(layout().selected, "missing");
  selectLink(u, "userdata.0117", null);
  assert.equal(layout().selected, "old");
  mkdirSync(u + ".0118.partial");
  selectLink(u, "userdata.0118", "userdata.0117");
  assert.throws(layout, /unexpected userdata/);
  selectLink(u, "userdata.0117", "userdata.0118");
  assert.equal(lstatSync(join(u, "statev2.sqlite")).ino, ino);
  assert.equal(readlinkSync(link), a);
});

test("private copy preserves WAL, holds Connect/Antigravity and restores exact files at commit", async t => {
  const dir = temp(t), old = join(dir, "userdata.0117"), stage = join(dir, "userdata.0118.partial"), working = join(dir, "userdata.0118");
  for (const name of ["providers/antigravity", "secrets", "logs"]) mkdirSync(join(old, name), { recursive: true });
  const settings = '{ "providerInstances": {"agy": {"driver":"antigravity","config":{"enabled":true}}, "codex":{"driver":"codex"}}, "projectSettingsOverrides":{"p":{"providerInstances":{"agy":{"enabled":true}}}} }\n';
  for (const [name, value] of Object.entries({
    "statev2.sqlite": "DB", "statev2.sqlite-wal": "original WAL", "statev2.sqlite-shm": "derived", "logs/old.log": "old log",
    "secrets/cloud-cli-oauth-token.bin": "fake opaque OAuth", "secrets/cloud-link-ed25519-key-pair.bin": "fake original signer",
    "secrets/server-signing-key.bin": "fake local auth key", "providers/antigravity/profile": "old profile", "settings.json": settings,
  })) writeFileSync(join(old, name), value);
  const originalWal = lstatSync(join(old, "statev2.sqlite-wal")).ino;
  const snapshot = holdSnapshot(old);
  const plan = copyPlan(old, { exclude: hideConnect, mounts: new Set() });
  await buildWorkingCopy(old, stage, plan, (a, b) => cpSync(a, b, { recursive: true, preserveTimestamps: true }));
  verifyWorkingCopy(stage, plan);
  connectHold(old, stage, snapshot);
  renameSync(stage, working);
  assert.equal(readFileSync(join(working, "statev2.sqlite-wal"), "utf8"), "original WAL");
  assert.notEqual(lstatSync(join(working, "statev2.sqlite-wal")).ino, originalWal);
  assert.ok(!existsSync(join(working, "statev2.sqlite-shm")) && !existsSync(join(working, "logs")));
  assert.ok(!existsSync(join(working, "secrets/cloud-cli-oauth-token.bin")));
  const held = JSON.parse(readFileSync(join(working, "settings.json"), "utf8"));
  assert.equal(held.providerInstances.agy.enabled, false);
  assert.equal(held.providerInstances.agy.config.enabled, false);
  assert.equal(held.projectSettingsOverrides.p.providerInstances.agy.enabled, false);
  writeFileSync(join(working, "secrets/cloud-link-ed25519-key-pair.bin"), "fake trial signer");
  writeFileSync(join(working, "providers/antigravity/profile"), "trial profile");
  assert.equal(readFileSync(join(old, "providers/antigravity/profile"), "utf8"), "old profile");
  verifyConnectHold(old, working, snapshot, true);
  writeFileSync(join(working, "secrets/cloud-cli-oauth-token.bin"), "fake broken hold");
  assert.throws(() => verifyConnectHold(old, working, snapshot, true), /Connect hold/);
  connectRelease(old, working, snapshot);
  connectRelease(old, working, snapshot); // stopped COMMIT continuation is idempotent
  assert.deepEqual(holdSnapshot(working), snapshot);
  assert.equal(readFileSync(join(working, "settings.json"), "utf8"), settings);
  assert.equal(readFileSync(join(working, "secrets/cloud-cli-oauth-token.bin"), "utf8"), "fake opaque OAuth");
  assert.equal(lstatSync(join(old, "statev2.sqlite-wal")).ino, originalWal);
  assert.throws(() => copyPlan(old, { mounts: new Set([join(old, "providers/antigravity")]) }), /mount or symlink/);
  symlinkSync("statev2.sqlite", join(old, "bad-link"));
  assert.throws(() => copyPlan(old, { mounts: new Set() }), /mount or symlink/);
});

test("copy preflight diagnostics: plan failure keeps valid capacity measured and unavailable capacity unknown", () => {
  const planError = new Error("mount or symlink inside copied userdata: bad-link");

  const validCapacity = assessCopyInputs({
    statfs: () => ({ bavail: 50, bsize: 1_000_000_000 }),
    plan: () => { throw planError; },
  });
  assert.equal(validCapacity.free, 50_000_000_000);
  assert.equal(validCapacity.bytes, null);
  assert.deepEqual(validCapacity.problems, [planError.message]);
  assert.equal(formatGiB(validCapacity.free), "50.0 GB");
  assert.equal(formatGiB(validCapacity.bytes), "unknown");
  assert.equal(formatGiB(0), "0.0 GB");

  const unavailableCapacity = assessCopyInputs({
    statfs: () => { throw new Error("statfs failed"); },
    plan: () => { throw planError; },
  });
  assert.equal(unavailableCapacity.free, null);
  assert.equal(unavailableCapacity.bytes, null);
  assert.deepEqual(unavailableCapacity.problems, [
    "filesystem capacity unavailable: statfs failed",
    planError.message,
  ]);
  assert.equal(formatGiB(unavailableCapacity.free), "unknown");
});

test("private trial refuses copied managed OAuth files and enabled native managed OAuth", t => {
  const dir = temp(t), secrets = join(dir, "secrets");
  mkdirSync(secrets);
  const settings = join(dir, "settings.json");
  verifyPrivateProviderAuth(dir);
  const credential = join(secrets, "provider-auth-synthetic.bin");
  mkdirSync(credential); // the gate uses names only; it never opens a credential
  assert.throws(() => verifyPrivateProviderAuth(dir), /OAuth credentials are present/);
  rmSync(credential, { recursive: true });
  const provider = { driver: "codex", config: { setupMode: "managed" } };
  writeFileSync(settings, JSON.stringify({ providerInstances: { managed: provider } }));
  assert.throws(() => verifyPrivateProviderAuth(dir), /enabled T3-managed OAuth provider/);
  provider.enabled = false;
  writeFileSync(settings, JSON.stringify({ providerInstances: { managed: provider } }));
  verifyPrivateProviderAuth(dir);
  writeFileSync(settings, JSON.stringify({ providerInstances: { managed: provider },
    projectSettingsOverrides: { p: { providerInstances: { managed: { enabled: true } } } } }));
  assert.throws(() => verifyPrivateProviderAuth(dir), /enabled T3-managed OAuth provider/);
  provider.enabled = true; provider.config.setupMode = "existing";
  writeFileSync(settings, JSON.stringify({ providerInstances: { managed: provider } }));
  verifyPrivateProviderAuth(dir);
});

test("minute 44 commit wins, minute 45 cannot commit, and reboot cannot start uncommitted candidate", t => {
  const boot = "308fa0a7-4bb8-47d2-8863-5f2446c28bb5";
  const otherBoot = "68aa776f-d370-4c12-848c-f36962404647";
  const trial = newTrial({}, true, boot, trialMs, 0, 1000);
  const before = 44 * 60_000;
  const fence = firstCommit(trial, boot, before, 1000 + before);
  assert.equal(fence.stage, "restoring");
  assert.throws(() => firstCommit(trial, boot, trialMs, 1000 + trialMs), /expired/);
  assert.throws(() => firstCommit(trial, otherBoot, 0, 0), /expired/);
  const trialStart = { pair: "new", phase: "trial", trial, fence: null, boot, timerActive: true, now: before };
  assert.equal(startupIssue(trialStart), null);
  assert.match(startupIssue({ ...trialStart, boot: otherBoot }), /previous boot/);
  assert.match(startupIssue({ ...trialStart, timerActive: false }), /no bounded/);
  assert.match(startupIssue({ ...trialStart, fence, phase: "commit-restoring" }), /resume --commit/);
  assert.equal(startupIssue({ ...trialStart, fence: { ...fence, stage: "ready" }, phase: "commit-ready", timerActive: false, boot: otherBoot }), null);
  assert.match(startupIssue({ ...trialStart, fence, pair: "old" }), /stale/);
  const dir = temp(t), original = join(dir, "userdata.0117");
  mkdirSync(original); writeFileSync(join(original, "statev2.sqlite"), "original");
  protectOriginal(original);
  assert.equal(lstatSync(original).mode & 0o222, 0);
  assert.equal(lstatSync(join(original, "statev2.sqlite")).mode & 0o222, 0);
  chmodSync(original, 0o700); // permit cleanup of this synthetic fixture
});

test("normal restart fails closed on killed cutover even after the process lock is free", t => {
  const dir = temp(t), u = join(dir, "userdata"), link = join(dir, "t3"), b = join(dir, "backups"), j = join(b, "userdata-0118");
  mkdirSync(u); mkdirSync(j, { recursive: true }); symlinkSync("/fixture/t3-0.1.17-linux-x64/t3", link);
  durableJson(join(j, "phase.json"), { phase: "stopped" });
  renameSync(u, u + ".0117");
  assert.match(unresolvedUpgrade(b, dir, link), /not terminal/);
  durableJson(join(j, "phase.json"), { phase: "rolled-back" });
  assert.match(unresolvedUpgrade(b, dir, link), /unresolved/);
  selectLink(u, "userdata.0117", null);
  assert.equal(unresolvedUpgrade(b, dir, link), null);
  writeFileSync(join(j, "phase.json"), "{");
  assert.match(unresolvedUpgrade(b, dir, link), /unreadable/);
});

test("upgrade preflight refuses an active/queued normal service and enabled normal timer due within 24h", () => {
  const start = Date.parse("2026-12-27T23:00:00Z");
  let status = "inactive", job = "", enabled = "enabled", due = start + 3600_000;
  const systemctl = (...args) => {
    const unit = args.find(a => a.endsWith(".timer") || a.endsWith(".service"));
    const next = unit === plannedTimer ? "@" + due / 1000 : "n/a";
    return { status: 0, stdout: unit === plannedUnit ?
      `ActiveState=${status}\nJob=${job}\n` : `LoadState=loaded\nUnitFileState=${unit === plannedTimer ? enabled : "enabled"}\nActiveState=active\nNextElapseUSecRealtime=${next}\n` };
  };
  assert.match(upgradeTimerPreflight(systemctl, start).problems[0], /within 24/);
  due += 24 * 3600_000;
  assert.deepEqual(upgradeTimerPreflight(systemctl, start).problems, []);
  enabled = "disabled"; status = "activating";
  assert.match(upgradeTimerPreflight(systemctl, start).problems[0], /activating/);
  status = "inactive"; job = "215 /org/fake";
  assert.match(upgradeTimerPreflight(systemctl, start).problems[0], /queued/);
  job = "";
  assert.match(upgradeTimerPreflight(systemctl, start).problems[0], /not enabled but still has an active state/);
});

const target = Date.parse("2026-12-29T07:00:00Z") / 1000;
function timerFixture(dir, { onlyUpgrade = false, fail, wrongElapse, queued } = {}) {
  const bin = join(dir, "bin"), file = join(dir, "state.json");
  mkdirSync(bin);
  writeFileSync(file, JSON.stringify({ states: { [plannedTimer]: !onlyUpgrade, [upgradeTimer]: onlyUpgrade }, calls: [], fail, wrongElapse, queued }));
  writeFileSync(join(bin, "date"), `#!/bin/sh\nif [ "$#" = 1 ] && [ "$1" = +%s ]; then echo ${target - 3600}; else exec /usr/bin/date "$@"; fi\n`, { mode: 0o700 });
  writeFileSync(join(bin, "systemctl"), `#!/usr/bin/python3
import json,os,sys,time
p=os.environ['FIXTURE']
with open(p) as f:s=json.load(f)
a=[v for v in sys.argv[2:] if v!='--timestamp=unix']; op=a[0]
u=next((v for v in a if v.endswith(('.timer','.service'))),'')
yes=s['states'].get(u)
normal=${JSON.stringify(plannedTimer)}
due=max(${target}+86400,int(time.time())+3600) if u==normal else ${target}+int(bool(s.get('wrongElapse')))
n='@'+str(due) if yes else 'n/a'
rc=0
if op in ('enable','disable'):
 if s.get('fail')==op+':'+u:s['fail']=None;rc=1
 else:s['states'][u]=op=='enable'
 s['calls'].append([op,u,s['states'].copy()])
 with open(p,'w') as f:json.dump(s,f)
elif op=='is-active':print('active' if yes else 'inactive');rc=0 if yes else 3
elif op=='is-enabled':print('enabled' if yes else 'disabled');rc=0 if yes else 1
elif op=='show':
 if u.endswith('.service'):print(('219 /org/fake' if s.get('queued') else '0') if 'Job' in a else 'inactive')
 elif '--value' in a:print(n)
 else:
  print('LoadState=loaded')
  print('UnitFileState='+('enabled' if yes else 'disabled'))
  print('ActiveState='+('active' if yes else 'inactive'))
  print('NextElapseUSecRealtime='+n)
else:rc=2
sys.exit(rc)
`, { mode: 0o700 });
  return { file, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, XDG_RUNTIME_DIR: dir, FIXTURE: file } };
}
const readTimerFixture = f => JSON.parse(readFileSync(f.file));
for (const [name, mode, setup, code, armed] of [
  ["arm success", "--arm", {}, 0, upgradeTimer],
  ["wrong calendar", "--arm", { wrongElapse: true }, 1, plannedTimer],
  ["upgrade enable failure", "--arm", { fail: "enable:" + upgradeTimer }, 1, plannedTimer],
  ["normal disable failure", "--arm", { fail: "disable:" + plannedTimer }, 1, plannedTimer],
  ["queued normal service", "--arm", { queued: true }, 1, plannedTimer],
  ["undo success", "--undo", { onlyUpgrade: true }, 0, plannedTimer],
  ["undo enable failure", "--undo", { onlyUpgrade: true, fail: "enable:" + plannedTimer }, 1, plannedTimer],
  ["undo disable failure", "--undo", { onlyUpgrade: true, fail: "disable:" + upgradeTimer }, 1, plannedTimer],
]) test("transactional timer " + name, t => {
  const f = timerFixture(temp(t), setup);
  const p = spawnSync("/bin/sh", ["scripts/t3-upgrade-0118-arm.sh", mode], { env: f.env, encoding: "utf8" });
  const { calls, states } = readTimerFixture(f);
  assert.equal(p.status, code, p.stderr);
  assert.equal(calls[0][0], "enable");
  assert.ok(calls.every(([, , at]) => Object.values(at).some(Boolean)), "never strands both timers");
  assert.deepEqual(Object.keys(states).filter(k => states[k]), [armed]);
  assert.match(p.stdout, /planned-t3-restart\.timer/);
});

test("separate service cleanup rearms after SIGKILL but never rearms for a blocked invocation", t => {
  const dir = temp(t), f = timerFixture(dir, { onlyUpgrade: true });
  const run = (mode, env = {}) => spawnSync(process.execPath, ["scripts/t3-upgrade-0118.mjs", mode],
    { env: { ...f.env, ...env }, encoding: "utf8" });
  const release = acquireRestartLock(restartLockPath(dir));
  try {
    assert.equal(run("--run").status, 2);
    assert.equal(run("--recover").status, 2);
    assert.equal(run("--rearm", { EXIT_CODE: "exited", EXIT_STATUS: "2" }).status, 0);
    assert.equal(acquireRestartLock(restartLockPath(dir), { waitMs: 60 }), null);
    assert.deepEqual(readTimerFixture(f).calls, []);
  } finally { release(); }
  assert.equal(run("--rearm", { EXIT_CODE: "exited", EXIT_STATUS: "2" }).status, 0);
  assert.deepEqual(readTimerFixture(f).calls, []);
  const killed = run("--rearm", { EXIT_CODE: "killed", EXIT_STATUS: "KILL" });
  assert.equal(killed.status, 0, killed.stderr);
  assert.deepEqual(Object.keys(readTimerFixture(f).states).filter(k => readTimerFixture(f).states[k]), [plannedTimer]);
  assert.match(readFileSync("packaging/t3shepherd-upgrade-0118.service", "utf8"), /^ExecStopPost=.*t3-upgrade-0118\.mjs --rearm$/m);
  const count = readTimerFixture(f).calls.length;
  assert.equal(run("--rearm", { EXIT_CODE: "exited", EXIT_STATUS: "8" }).status, 0);
  assert.equal(readTimerFixture(f).calls.length, count, "already restored timers must not be mutated again");
});

test("killed owner's cleanup waits through real flock contention and rearms after release", async t => {
  const dir = temp(t), f = timerFixture(dir, { onlyUpgrade: true });
  const holder = spawn("/usr/bin/flock", ["-F", restartLockPath(dir), "/bin/sh", "-c", "printf 'held\\n'; read x"],
    { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => { holder.stdin.destroy(); holder.kill(); });
  const [ready] = await once(holder.stdout, "data");
  assert.match(String(ready), /held/);
  const post = spawn(process.execPath, ["scripts/t3-upgrade-0118.mjs", "--rearm"],
    { env: { ...f.env, EXIT_CODE: "killed", EXIT_STATUS: "KILL" }, stdio: ["ignore", "ignore", "ignore"] });
  const done = once(post, "exit");
  const release = setTimeout(() => holder.stdin.end("release\n"), 750);
  t.after(() => { clearTimeout(release); post.kill(); });
  assert.equal((await done)[0], 0);
  assert.deepEqual(Object.keys(readTimerFixture(f).states).filter(k => readTimerFixture(f).states[k]), [plannedTimer]);
});

test("invalid service-only startup budget is not mistaken for lock contention by ExecStopPost", t => {
  const f = timerFixture(temp(t), { onlyUpgrade: true });
  const args = ["scripts/t3-upgrade-0118.mjs"];
  const run = spawnSync(process.execPath, [...args, "--run"], { env: { ...f.env, T3_UPGRADE_UP_MINUTES: "invalid" }, encoding: "utf8" });
  assert.equal(run.status, 8, run.stderr);
  assert.deepEqual(readTimerFixture(f).calls, [], "invalid config must not reach the service operations");
  const post = spawnSync(process.execPath, [...args, "--rearm"],
    { env: { ...f.env, T3_UPGRADE_UP_MINUTES: "invalid", EXIT_CODE: "exited", EXIT_STATUS: String(run.status) }, encoding: "utf8" });
  assert.equal(post.status, 0, post.stderr);
  assert.deepEqual(Object.keys(readTimerFixture(f).states).filter(k => readTimerFixture(f).states[k]), [plannedTimer]);
});
test("unreadable-holder classification: in-cgroup and missing/unreadable v2 cgroup refuse; outside cgroup is observation only", () => {
  const unitCgroup = "/user.slice/user-1000.slice/user@1000.service/app.slice/t3.service";
  const cg = [unitCgroup];
  const stat = (pid, ppid) => `${pid} (cat) S ${ppid} 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0`;
  const outside = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/other.service";

  const inside = classifyUnreadableHolder(42, cg, {
    readStat: () => stat(42, 1),
    readCgroup: () => "0::" + unitCgroup + "\n",
    procExists: () => true,
  });
  assert.equal(inside.safe, false);
  assert.match(inside.why, /inside the T3 unit cgroup/);

  const descendant = classifyUnreadableHolder(43, cg, {
    readStat: () => stat(43, 1),
    readCgroup: () => "0::" + unitCgroup + "/child\n",
    procExists: () => true,
  });
  assert.equal(descendant.safe, false);
  assert.match(descendant.why, /inside the T3 unit cgroup/);

  const missingV2 = classifyUnreadableHolder(44, cg, {
    readStat: () => stat(44, 1),
    readCgroup: () => "1:name=systemd:/user.slice\n",
    procExists: () => true,
  });
  assert.equal(missingV2.safe, false);
  assert.equal(missingV2.why, "cgroup unknown");

  const unreadableCgroup = classifyUnreadableHolder(45, cg, {
    readStat: () => stat(45, 1),
    readCgroup: () => { const err = new Error("nope"); err.code = "EACCES"; throw err; },
    procExists: () => true,
  });
  assert.equal(unreadableCgroup.safe, false);
  assert.equal(unreadableCgroup.why, "cgroup unreadable");

  // ENOENT race: cgroup vanished and proc is gone => propagate ENOENT (caller treats as exited).
  assert.throws(() => classifyUnreadableHolder(46, cg, {
    readStat: () => stat(46, 1),
    readCgroup: () => { const err = new Error("gone"); err.code = "ENOENT"; throw err; },
    procExists: () => false,
  }), (err) => err.code === "ENOENT");

  // Known outside cgroup with no former ancestor: observation only, not proof of a stop.
  const observation = classifyUnreadableHolder(47, cg, {
    formerMainPid: 999,
    readStat: (pid) => stat(pid, 1),
    readCgroup: () => outside + "\n",
    procExists: () => true,
  });
  assert.equal(observation.safe, true);
  assert.equal(observation.why, "outside the T3 cgroup (" + outside.slice(3) + ")");
});

test("unreadable-holder classification refuses a descendant of the former MainPID", () => {
  const cg = ["/user.slice/user-1000.slice/user@1000.service/app.slice/t3.service"];
  const stat = (pid, ppid) => `${pid} (cat) S ${ppid} 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0`;
  const outside = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/other.service\n";
  const stats = new Map([[50, stat(50, 49)], [49, stat(49, 777)], [777, stat(777, 1)]]);
  const verdict = classifyUnreadableHolder(50, cg, {
    formerMainPid: 777,
    readStat: (pid) => { const s = stats.get(Number(pid)); if (!s) { const e = new Error("no"); e.code = "ENOENT"; throw e; } return s; },
    readCgroup: () => outside,
    procExists: () => true,
  });
  assert.equal(verdict.safe, false);
  assert.equal(verdict.why, "descendant of the former T3 main process");
});


test("stopped() post-stop conjunction: only proven inactive/failed+MainPID0+empty cgroup+zero holders passes (synthetic fixture)", () => {
  const logs = [];
  const log = (msg) => logs.push(msg);
  const show = (map) => (prop) => {
    if (!(prop in map)) throw new Error("unexpected property " + prop);
    const v = map[prop];
    if (v instanceof Error) throw v;
    return v;
  };
  const proven = { ActiveState: "inactive", MainPID: "0" };
  const emptyCgroup = () => true;
  const noHolders = () => 0;

  // Positive: only the full proven conjunction passes.
  assert.equal(stoppedByProof({ show: show({ ...proven, ActiveState: "inactive" }), unitCgroupEmpty: emptyCgroup, holders: noHolders, log }), true);
  assert.equal(stoppedByProof({ show: show({ ...proven, ActiveState: "failed" }), unitCgroupEmpty: emptyCgroup, holders: noHolders, log }), true);

  // Outside-cgroup observation is not completed stop proof: a real holder scan classifies an
  // outside-cgroup unreadable process as safe (no holder counted), but that observation alone
  // must not make stopped() true when any other gate fails.
  const cg = ["/user.slice/user-1000.slice/user@1000.service/app.slice/t3.service"];
  const outsidePath = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/other.service\n";
  const stat = (pid, ppid) => `${pid} (cat) S ${ppid} 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0`;
  const outsideObservation = classifyUnreadableHolder(47, cg, {
    formerMainPid: 999,
    readStat: (pid) => stat(pid, 1),
    readCgroup: () => outsidePath,
    procExists: () => true,
  });
  assert.equal(outsideObservation.safe, true); // observed outside cgroup: not a holder
  assert.match(outsideObservation.why, /outside the T3 cgroup/);
  const outsideCgroupObservedNoHolder = () => 0; // real holder scan would count 0 for this safe observation
  assert.equal(stoppedByProof({ show: show({ ...proven, ActiveState: "active" }), unitCgroupEmpty: emptyCgroup, holders: outsideCgroupObservedNoHolder, log }), false);
  assert.equal(stoppedByProof({ show: show({ ...proven, MainPID: "1234" }), unitCgroupEmpty: emptyCgroup, holders: outsideCgroupObservedNoHolder, log }), false);
  assert.equal(stoppedByProof({ show: show(proven), unitCgroupEmpty: () => false, holders: outsideCgroupObservedNoHolder, log }), false);
  assert.equal(stoppedByProof({ show: show({ ...proven, ActiveState: "unknown" }), unitCgroupEmpty: emptyCgroup, holders: outsideCgroupObservedNoHolder, log }), false);

  // Unavailable/unknown state cannot pass.
  for (const state of ["unknown", "activating", "deactivating", "maintenance", "reloading", ""]) {
    assert.equal(stoppedByProof({ show: show({ ActiveState: state, MainPID: "0" }), unitCgroupEmpty: emptyCgroup, holders: noHolders, log }), false, state);
  }
  // State probe unavailable (throw) cannot pass.
  assert.equal(stoppedByProof({ show: show({ ActiveState: new Error("systemctl show ActiveState failed"), MainPID: "0" }), unitCgroupEmpty: emptyCgroup, holders: noHolders, log }), false);

  // Wrong or populated cgroup cannot pass.
  assert.equal(stoppedByProof({ show: show(proven), unitCgroupEmpty: () => false, holders: noHolders, log }), false);
  assert.equal(stoppedByProof({ show: show(proven), unitCgroupEmpty: () => { throw new Error("systemctl reports a different unit id"); }, holders: noHolders, log }), false);
  assert.equal(stoppedByProof({ show: show(proven), unitCgroupEmpty: () => { throw new Error("cgroup.events unreadable"); }, holders: noHolders, log }), false);

  // Remaining holder cannot pass.
  assert.equal(stoppedByProof({ show: show(proven), unitCgroupEmpty: emptyCgroup, holders: () => 1, log }), false);

  // Thrown probe error cannot pass (fail closed, logged).
  const before = logs.length;
  assert.equal(stoppedByProof({ show: () => { throw new Error("dbus unavailable"); }, unitCgroupEmpty: emptyCgroup, holders: noHolders, log }), false);
  assert.equal(stoppedByProof({ show: show(proven), unitCgroupEmpty: () => { throw new Error("cgroup unreadable"); }, holders: noHolders, log }), false);
  assert.equal(stoppedByProof({ show: show(proven), unitCgroupEmpty: emptyCgroup, holders: () => { throw new Error("pid 42 unreadable and cgroup unknown"); }, log }), false);
  assert.equal(stoppedByProof({ show: show({ ActiveState: "inactive", MainPID: new Error("show MainPID failed") }), unitCgroupEmpty: emptyCgroup, holders: noHolders, log }), false);
  const errorLogs = logs.slice(before);
  assert.ok(errorLogs.length >= 4);
  assert.ok(errorLogs.every(m => m.includes("stop proof error:")));
});
