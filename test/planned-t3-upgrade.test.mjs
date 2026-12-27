// #594 upgrade mode for the planned T3 restart: offline, fake clock, fake unit and CLI; real files in
// a temporary directory for backup, restore and the live-link switch. No live unit, link or state.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { exitCodes, plannedRestartPolicy, runPlannedRestart } from "../lib/planned-t3-restart.mjs";
import { helperSpecs } from "../lib/planned-t3-restart-host.mjs";
import { sameVersion } from "../lib/planned-t3-upgrade.mjs";
import { backupEntries, isFreeModel, teamDirectoryCall, latestManifest, makeBackup, migrationSummary, quickCheckBackup, readSchemaState, restoreBackup, switchLink, updateManifest } from "../lib/planned-t3-upgrade-host.mjs";
import { main, plannedRestartConfig, rollbackMain, upgradeHost } from "../scripts/planned-t3-restart.mjs";

const minute = 60_000;
const okHelpers = helperSpecs.map(({ name }) => ({ name, ok: true }));

// A fake world: manual clock, scripted upgrade effects, every effect logged in order.
function world({ upgrade = {}, state = {}, rehearsal = false } = {}) {
  const log = [];
  let clock = Date.parse("2026-12-27T07:00:00Z");
  const s = { versions: ["0.1.17"], helperRounds: [okHelpers], threadCount: 12, ...state };
  let versionReads = 0;
  const step = (name, value) => async (...args) => {
    log.push([name, clock]);
    const result = typeof value === "function" ? await value(...args) : value;
    if (result instanceof Error) throw result;
    return result;
  };
  const deps = {
    now: () => clock,
    sleep: async ms => { clock += ms; },
    readRunning: async () => [],
    readSwitch: async () => "detached",
    readVersion: async () => {
      const value = typeof s.versions === "function" ? s.versions(clock) : s.versions[Math.min(versionReads, s.versions.length - 1)];
      versionReads++;
      if (value instanceof Error) throw value;
      return value;
    },
    restart: step("restart", undefined),
    unitFailed: async () => false,
    helperStates: step("helpers", () => s.helperRounds.shift() ?? okHelpers),
    resolveVp: async () => "vp-thread",
    send: async (thread, message) => { log.push(["send", message]); return true; },
    saveRecord: async record => { log.push(["record", record.code]); },
    upgradeSettings: { expectedVersion: "0.1.18", rehearsal },
    upgrade: {
      preflight: step("preflight", { ok: true, oldTarget: "/runtime/t3-0.1.17/t3", oldVersion: "0.1.17", threadCount: 12, stateBytes: 15e9, backupDir: "/backups/stamp" }),
      stop: step("stop", undefined),
      backup: step("backup", { bytes: 15e9, durationMs: 4 * minute, manifestPath: "/backups/stamp/manifest.json" }),
      switchLink: step("switch", undefined),
      start: step("start", () => { s.versions = s.afterStart ?? ["0.1.18"]; versionReads = 0; }),
      threadCount: step("threads", () => s.threadCount),
      mcpCheck: step("mcp", "vp-thread"),
      piCheck: step("pi", true),
      rollback: step("rollback", () => { s.versions = s.afterRollback ?? ["0.1.17"]; versionReads = 0; }),
      schemaAfter: step("schema", () => s.schemaAfter ?? { userVersion: 0, schemaVersion: 450, migrations: [1, 2, 3] }),
      summarize: (before, after) => migrationSummary(before ?? { userVersion: 0, schemaVersion: 443, migrations: [1, 2] }, after),
      recordMigration: step("record-migration", undefined),
      quickCheck: step("quickcheck", () => s.quickCheck ?? { ok: true, result: "ok", ms: 12 * minute }),
      ...upgrade,
    },
  };
  return { deps, log, state: s, names: () => log.map(entry => entry[0]).filter(name => !["record"].includes(name)) };
}
const message = w => w.log.find(entry => entry[0] === "send")?.[1] ?? "";
const allSends = w => w.log.filter(entry => entry[0] === "send").map(entry => entry[1]);

test("#594 upgrade: normal path backs up, switches, checks everything and reports once", async () => {
  const w = world();
  const outcome = await runPlannedRestart(w.deps);
  assert.equal(outcome.code, exitCodes.ok);
  assert.deepEqual(w.names(), ["preflight", "stop", "backup", "switch", "start", "threads", "mcp", "pi", "helpers", "schema",
    "record-migration", "send", "quickcheck", "send"], "quick_check only after the new T3 is up and the main message is sent");
  assert.equal(outcome.result.upgrade.outcome, "upgraded");
  const text = message(w);
  assert.match(text, /Upgrade to 0\.1\.18: done\./);
  assert.match(text, /Version before 0\.1\.17, after 0\.1\.18\./);
  assert.match(text, /Backup: 15\.0 GB in 4\.0 min \(\/backups\/stamp\/manifest\.json\)\./);
  assert.match(text, /Start\/migration: 0\.0 min\./);
  assert.match(text, /Checks: version 0\.1\.18 up ok; health ok \(12 of 12\); threads ok \(12 live, 12 before\); MCP call ok; Pi session ok; helpers ok\./);
  assert.match(text, /Rollback: no\./);
  assert.match(text, /DB migrated by the new version: schema_version 443 -> 450, user_version 0 -> 0, migrations 2 -> 3 \(a link-only rollback would not be enough\)\./);
  const [, second] = allSends(w);
  assert.equal(allSends(w).length, 2, "the main message and one short quick_check message");
  assert.equal(second, "Planned T3 upgrade (#594): backup quick_check ok, took 12.0 min (/backups/stamp/manifest.json).");
});

test("#594 upgrade: a failed preflight stops nothing, restarts on the old runtime and says why (exit 8)", async () => {
  const w = world({ upgrade: { preflight: async () => ({ ok: false, reason: "backup needs 19.5 GB free, 10.0 GB available" }) } });
  const outcome = await runPlannedRestart(w.deps);
  assert.equal(outcome.code, exitCodes.upgradeNotDone);
  assert.deepEqual(w.names(), ["restart", "send"]);
  assert.match(message(w), /Upgrade preflight failed: backup needs 19\.5 GB free, 10\.0 GB available\. No switch; restarted on the old runtime\./);
  assert.match(message(w), /Health: 12 of 12/);
});

test("#594 upgrade: stop that times out, or a backup that fails, never switches; the old runtime is started again", async () => {
  for (const [name, broken] of [["stop", { stop: async () => { throw new Error("T3 still running or the database still open after 3 min"); } }],
    ["backup", { backup: async () => { throw new Error("copy differs: statev2.sqlite"); } }]]) {
    const w = world({ upgrade: broken, state: { afterStart: ["0.1.17"] } });
    const outcome = await runPlannedRestart(w.deps);
    assert.equal(outcome.code, exitCodes.upgradeNotDone, name);
    assert.ok(!w.names().includes("switch") && !w.names().includes("rollback"), name + ": no switch, nothing to roll back");
    assert.ok(w.names().includes("start"), name + ": started again");
    assert.match(message(w), new RegExp("Upgrade to 0\\.1\\.18: NOT done \\(" + name + ": "));
  }
  // The old runtime not coming back after an aborted upgrade is loud.
  const down = world({ upgrade: { stop: async () => { throw new Error("stuck"); }, start: async () => {} }, state: { versions: [""] } });
  assert.equal((await runPlannedRestart(down.deps)).code, exitCodes.rollbackFailed);
});

test("#594 upgrade: each failed check rolls back automatically and reports it (exit 8)", async () => {
  const cases = [
    ["wrong version", { state: { afterStart: ["0.1.17"] } }, /wrong version 0\.1\.17/],
    ["health", { state: { afterStart: ["0.1.18", "0.1.18", "0.1.18", "", "", "", "", "", "", "", "", "", ""] } }, /health 2 of 12/],
    ["threads", { state: { threadCount: 11 } }, /thread count 11 < 12/],
    ["mcp", { upgrade: { mcpCheck: async () => { throw new Error("team_directory timed out"); } } }, /MCP call failed/],
    ["pi", { upgrade: { piCheck: async () => { throw new Error("t3 thread failed"); } } }, /Pi session did not start/],
    ["helpers", { state: { helperRounds: Array(200).fill([{ name: "approval watcher", ok: false, reason: "still disconnected" }]) } }, /a helper did not reconnect/],
  ];
  for (const [name, setup, reason] of cases) {
    const w = world(setup);
    const outcome = await runPlannedRestart(w.deps);
    assert.equal(outcome.code, exitCodes.upgradeNotDone, name);
    assert.ok(w.names().includes("rollback"), name + ": rolled back");
    assert.match(message(w), reason, name);
    assert.match(message(w), /Rollback: succeeded/, name);
    assert.equal(outcome.result.upgrade.outcome, "rolled-back", name);
  }
});

test("#594 upgrade: migration may take up to 15 minutes; not up at 15 minutes rolls back", async () => {
  const slow = world();
  let startedAt = 0;
  slow.deps.upgrade.start = async () => { startedAt = slow.deps.now(); slow.state.versions = clock => clock - startedAt >= 14 * minute ? "0.1.18" : ""; };
  const ok = await runPlannedRestart(slow.deps);
  assert.equal(ok.code, exitCodes.ok);
  assert.match(message(slow), /Start\/migration: 14\.\d min\./);
  const stuck = world();
  stuck.deps.upgrade.start = async () => { stuck.state.versions = [""]; };
  const failed = await runPlannedRestart(stuck.deps);
  assert.equal(failed.code, exitCodes.upgradeNotDone);
  assert.match(message(stuck), /not up within 15 min/);
  assert.ok(failed.result.upgrade.startupMs >= plannedRestartPolicy.upgradeStartupWaitMs);
});

test("#594 upgrade: a failed rollback exits 9 loudly and leaves the backup alone", async () => {
  const restoreFails = world({ state: { afterStart: ["0.1.17"] }, upgrade: { rollback: async () => { throw new Error("restore differs: settings.json"); } } });
  const one = await runPlannedRestart(restoreFails.deps);
  assert.equal(one.code, exitCodes.rollbackFailed);
  assert.match(message(restoreFails), /ROLLBACK FAILED/);
  assert.match(message(restoreFails), /Rollback: FAILED: restore differs: settings\.json; backup left untouched at \/backups\/stamp\/manifest\.json/);
  const notHealthy = world({ state: { afterStart: ["0.1.17"], afterRollback: [""] } });
  const two = await runPlannedRestart(notHealthy.deps);
  assert.equal(two.code, exitCodes.rollbackFailed);
  assert.match(message(notHealthy), /old version not healthy after restore/);
});

test("#594 upgrade: a rehearsal sends no VP message, skips the live helpers and prefixes the record [REHEARSAL]", async () => {
  const w = world({ rehearsal: true });
  const outcome = await runPlannedRestart(w.deps);
  assert.equal(outcome.code, exitCodes.ok);
  assert.ok(!w.names().includes("send") && !w.names().includes("helpers"));
  assert.equal(outcome.rehearsal, true);
  assert.match(outcome.message, /^\[REHEARSAL\] Planned T3 restart/);
});

test("#594 upgrade: without the upgrade keys the job is unchanged (no upgrade config, plain restart)", async () => {
  const { config, missing } = plannedRestartConfig({ HOME: "/home/fixture" });
  assert.equal(config.upgrade, undefined);
  assert.deepEqual(missing, []);
  const w = world();
  delete w.deps.upgrade;
  delete w.deps.upgradeSettings;
  const outcome = await runPlannedRestart(w.deps);
  assert.equal(outcome.code, exitCodes.ok);
  assert.deepEqual(w.names(), ["restart", "helpers", "send"]);
  assert.doesNotMatch(message(w), /Upgrade/);
});

test("#594 upgrade: a rehearsal can never target the live unit, link, home or descriptor; live needs the explicit flag", async () => {
  const home = "/home/fixture";
  const upgradeKeys = { HOME: home, T3_RESTART_UPGRADE_RUNTIME: "/runtime/t3-0.1.18", T3_RESTART_UPGRADE_VERSION: "0.1.18", T3_RESTART_UPGRADE_PI_CHECK: "off" };
  const copy = { T3_RESTART_UNIT: "t3-rehearsal.service", T3_RESTART_LIVE_LINK: "/copy/bin/t3", T3_RESTART_T3_HOME: "/copy/t3",
    T3_RESTART_DESCRIPTOR_URL: "http://127.0.0.1:3999/.well-known/t3/environment" };
  assert.match(plannedRestartConfig(upgradeKeys).missing.join(), /rehearsal refused/);
  for (const key of Object.keys(copy)) {
    const { [key]: _, ...partial } = copy;
    assert.match(plannedRestartConfig({ ...upgradeKeys, ...partial }).missing.join(), /rehearsal refused/, key + " left at the live default");
  }
  const rehearsal = plannedRestartConfig({ ...upgradeKeys, ...copy });
  assert.deepEqual(rehearsal.missing, []);
  assert.equal(rehearsal.config.upgrade.live, false);
  const live = plannedRestartConfig({ ...upgradeKeys, T3_RESTART_UPGRADE_LIVE: "1" });
  assert.deepEqual(live.missing, []);
  assert.equal(live.config.upgrade.unit, "t3shepard-t3.service");
  assert.match(plannedRestartConfig({ ...upgradeKeys, ...copy, T3_RESTART_UPGRADE_PI_CHECK: "" }).missing.join(), /T3_RESTART_UPGRADE_PI_PROJECT/);
  assert.match(plannedRestartConfig({ HOME: home, T3_RESTART_UPGRADE_VERSION: "0.1.18" }).missing.join(), /set both/);
  // main refuses before touching anything.
  const touched = [];
  const errors = [];
  const original = console.error;
  console.error = line => errors.push(line);
  try {
    const code = await main([], upgradeKeys, { restart: async () => touched.push("restart"), readRunning: async () => { touched.push("read"); return []; } });
    assert.equal(code, exitCodes.notConfigured);
  } finally { console.error = original; }
  assert.deepEqual(touched, []);
  assert.match(errors.join(), /rehearsal refused/);
});

test("#594 upgrade: versions compare with or without a leading v", () => {
  assert.ok(sameVersion("v0.1.18", "0.1.18"));
  assert.ok(sameVersion("0.1.18\n", "0.1.18"));
  assert.ok(!sameVersion("0.1.17", "0.1.18"));
  assert.ok(!sameVersion("", ""));
});

// ---- Host effects on real files (copies only; systemctl, fuser and the t3 CLI are faked). ----
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "t3-upgrade-"));
  const t3Home = join(root, "t3"), userdata = join(t3Home, "userdata");
  mkdirSync(join(userdata, "secrets"), { recursive: true });
  mkdirSync(join(userdata, "logs"));
  mkdirSync(join(userdata, "caches"));
  const db = new DatabaseSync(join(userdata, "statev2.sqlite"));
  db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, archived_at TEXT, deleted_at TEXT)");
  db.exec("INSERT INTO orchestration_v2_projection_threads VALUES ('a', NULL, NULL), ('b', NULL, NULL), ('c', '2026', NULL)");
  db.close();
  writeFileSync(join(userdata, "statev2.sqlite-wal"), "wal-bytes");
  writeFileSync(join(userdata, "statev2.sqlite-shm"), "shm-bytes");
  writeFileSync(join(userdata, "settings.json"), '{"a":1}');
  writeFileSync(join(userdata, "secrets", "key"), "secret-fixture");
  writeFileSync(join(userdata, "logs", "server.trace.ndjson"), "log");
  writeFileSync(join(userdata, "caches", "x"), "cache");
  mkdirSync(join(userdata, "server-browser"));
  writeFileSync(join(userdata, "server-browser", "profile"), "browser");
  mkdirSync(join(userdata, "worktrees"));
  writeFileSync(join(userdata, "usage-scan-cache-1.json"), "{}");
  const instance = join(userdata, "providers", "antigravity", "inst");
  mkdirSync(join(instance, "config"), { recursive: true });
  mkdirSync(join(instance, "antigravity-acp", "conversations"), { recursive: true });
  mkdirSync(join(instance, "usage-home"));
  writeFileSync(join(instance, "config", "a.json"), "{}");
  writeFileSync(join(instance, "t3-runtime-modes.json"), "{}");
  writeFileSync(join(instance, "antigravity-acp", "antigravity-oauth-token"), "token-fixture");
  writeFileSync(join(instance, "antigravity-acp", "conversations", "c1"), "conversation");
  writeFileSync(join(userdata, "keybindings.json"), "[]");
  mkdirSync(join(root, "runtime-old"));
  mkdirSync(join(root, "runtime-new"));
  writeFileSync(join(root, "runtime-old", "t3"), "old");
  writeFileSync(join(root, "runtime-new", "t3"), "new");
  mkdirSync(join(root, "bin"));
  symlinkSync(join(root, "runtime-old", "t3"), join(root, "bin", "t3"));
  return { root, t3Home, userdata, link: join(root, "bin", "t3") };
}
// systemctl and fuser are faked (the unit is "stopped", no holder); cp runs for real.
const fakeRun = (log = []) => (file, args, options, callback) => {
  if (file === "cp") return execFile(file, args, options, callback);
  log.push([file, ...args]);
  if (file === "systemctl" && args.includes("MainPID")) return callback(null, "0\n");
  if (file === "fuser") return callback(Object.assign(new Error("none"), { code: 1 }), "");
  return callback(null, "");
};
const snapshot = dir => Object.fromEntries(readdirSync(dir, { recursive: true }).sort().map(name => {
  try { return [name, readFileSync(join(dir, name)).toString("base64")]; } catch { return [name, "dir"]; }
}));

test("#594 upgrade host: backup copies the stopped state (not logs or caches), checks it, and rollback restores it byte for byte", async t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const before = snapshot(f.userdata);
  const backupDir = join(f.root, "backups", "20261227T070000Z");
  const result = await makeBackup({ t3Home: f.t3Home, backupDir, oldTarget: join(f.root, "runtime-old", "t3"), oldVersion: "0.1.17",
    newRuntime: join(f.root, "runtime-new"), newVersion: "0.1.18", threadCount: 2, unit: "t3-rehearsal.service", link: f.link, run: fakeRun() });
  const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
  assert.deepEqual(manifest.entries, ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm", "settings.json", "secrets", "keybindings.json",
    "providers/antigravity/inst/config", "providers/antigravity/inst/t3-runtime-modes.json"], "the server's state only");
  for (const absent of ["logs", "caches", "server-browser", "worktrees", "usage-scan-cache-1.json", "providers/antigravity/inst/antigravity-acp", "providers/antigravity/inst/usage-home"])
    assert.ok(!existsSync(join(backupDir, "userdata", absent)), absent + " is not backed up");
  assert.equal(manifest.files.find(file => file.path === "settings.json").sha256.length, 64, "small files are checksummed");
  assert.equal(manifest.files.find(file => file.path === "statev2.sqlite").sha256, undefined, "the database is size-checked only");
  assert.equal(manifest.oldTarget, join(f.root, "runtime-old", "t3"));
  // The upgrade: link switched, the database migrated, new WAL, settings changed.
  await switchLink(f.link, join(f.root, "runtime-new", "t3"));
  assert.equal(readlinkSync(f.link), join(f.root, "runtime-new", "t3"));
  writeFileSync(join(f.userdata, "statev2.sqlite"), "migrated");
  writeFileSync(join(f.userdata, "statev2.sqlite-wal"), "new-wal");
  writeFileSync(join(f.userdata, "settings.json"), '{"a":2}');
  writeFileSync(join(f.userdata, "providers", "antigravity", "inst", "config", "a.json"), '{"new":1}');
  // The provider CLI rotated its token meanwhile: not part of the backup, so never rolled back.
  writeFileSync(join(f.userdata, "providers", "antigravity", "inst", "antigravity-acp", "antigravity-oauth-token"), "rotated-token");
  const log = [];
  await restoreBackup(result.manifestPath, { run: fakeRun(log), sleep: async () => {} });
  const expected = { ...before, ["providers/antigravity/inst/antigravity-acp/antigravity-oauth-token"]: Buffer.from("rotated-token").toString("base64") };
  assert.deepEqual(snapshot(f.userdata), expected, "every backed-up file restored byte-identically; nothing else touched or deleted");
  assert.equal(readlinkSync(f.link), join(f.root, "runtime-old", "t3"), "link back to the old target");
  assert.deepEqual(log.filter(entry => entry[0] === "systemctl" && ["stop", "start"].includes(entry[2])).map(entry => entry[2] + " " + entry[3]),
    ["stop t3-rehearsal.service", "start t3-rehearsal.service"], "only the manifest's unit");
  assert.equal(await latestManifest(join(f.root, "backups")), result.manifestPath);
});

test("#594 upgrade host: a failed copy removes the partial backup; an incomplete one is never chosen for rollback", async t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const backupDir = join(f.root, "backups", "20261227T080000Z");
  const failingCp = (file, args, options, callback) => file === "cp" && args.at(-1).endsWith("statev2.sqlite")
    ? callback(Object.assign(new Error("No space left on device"), { code: 1 }), "") : fakeRun()(file, args, options, callback);
  await assert.rejects(makeBackup({ t3Home: f.t3Home, backupDir, oldTarget: "x", oldVersion: "0.1.17", newRuntime: "y", newVersion: "0.1.18",
    threadCount: 2, unit: "u", link: f.link, run: failingCp }), /cp -a failed/);
  assert.equal(existsSync(backupDir), false, "partial copy removed");
  mkdirSync(join(f.root, "backups", "20261227T090000Z"), { recursive: true });
  writeFileSync(join(f.root, "backups", "20261227T090000Z", "manifest.json"), JSON.stringify({ version: 1, complete: false }));
  await assert.rejects(latestManifest(join(f.root, "backups")), /no complete backup manifest/);
});

test("#594 upgrade host: preflight checks version, link, space and location, read only", async t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  // The byte fixtures for -wal/-shm are not a valid WAL; the read-only thread count needs a real database.
  rmSync(join(f.userdata, "statev2.sqlite-wal"));
  rmSync(join(f.userdata, "statev2.sqlite-shm"));
  const config = { t3Home: f.t3Home, descriptorUrl: "http://127.0.0.1:3999/.well-known/t3/environment",
    upgrade: { runtime: join(f.root, "runtime-new"), version: "0.1.18", unit: "t3-rehearsal.service", link: f.link, backupDir: join(f.root, "backups", "s") } };
  const effects = { runtimeVersion: async () => "v0.1.18", freeBytes: async () => 1e12, readVersion: async () => "0.1.17" };
  assert.match((await upgradeHost(config, { ...effects, freeBytes: async () => 20e9 }).preflight()).reason,
    /would stay free after the 0\.0 GB backup \(minimum 20\.0 GB\)/, "VP rule: 20 GB must stay free after the backup");
  assert.equal((await upgradeHost(config, { ...effects, freeBytes: async () => 21e9 }).preflight()).ok, true);
  const ok = await upgradeHost(config, effects).preflight();
  assert.equal(ok.ok, true);
  assert.equal(ok.threadCount, 2, "live, not archived");
  assert.equal(ok.oldTarget, join(f.root, "runtime-old", "t3"));
  assert.equal(ok.oldVersion, "0.1.17");
  assert.ok(ok.stateBytes > 0);
  assert.match((await upgradeHost(config, { ...effects, runtimeVersion: async () => "v0.1.17" }).preflight()).reason, /reports v0\.1\.17, expected 0\.1\.18/);
  assert.match((await upgradeHost(config, { ...effects, freeBytes: async () => 10 }).preflight()).reason, /backup needs .* free, 0\.0 GB available/);
  assert.match((await upgradeHost({ ...config, upgrade: { ...config.upgrade, backupDir: join(f.t3Home, "b") } }, effects).preflight()).reason, /inside the T3 home/);
  assert.match((await upgradeHost({ ...config, upgrade: { ...config.upgrade, link: join(f.root, "runtime-old", "t3") } }, effects).preflight()).reason, /not a readable symlink/);
  assert.match((await upgradeHost(config, { ...effects, readVersion: async () => { throw new Error("down"); } }).preflight()).reason, /version is unreadable/);
  assert.ok(!(await backupEntries(f.userdata)).some(entry => /logs|caches|usage-scan|server-browser|worktrees|antigravity-acp/.test(entry)));
});

test("#594 manual rollback (scripts/t3-rollback.sh): newest manifest, live refusal, failure exit 9", async () => {
  const manifest = { unit: "t3-rehearsal.service", link: "/copy/bin/t3", t3Home: "/copy/t3", oldVersion: "0.1.17" };
  const quiet = fn => async (...args) => { const o = console.log, e = console.error; console.log = () => {}; console.error = () => {}; try { return await fn(...args); } finally { console.log = o; console.error = e; } };
  const deps = (over = {}) => {
    let clock = 0;
    return { latestManifest: async () => "/b/new/manifest.json", readManifest: async () => manifest, restoreBackup: async () => {},
      readVersion: async () => "0.1.17", unitFailed: async () => false, now: () => clock, sleep: async ms => { clock += ms; }, ...over };
  };
  const config = { descriptorUrl: "http://127.0.0.1:3999/.well-known/t3/environment" };
  const d = deps();
  assert.equal(await quiet(rollbackMain)(undefined, config, { HOME: "/home/fixture" }, d), exitCodes.ok);
  assert.equal(await quiet(rollbackMain)("/b/old/manifest.json", config, { HOME: "/home/fixture" }, deps()), exitCodes.ok);
  const liveManifest = { ...manifest, unit: "t3shepard-t3.service" };
  assert.equal(await quiet(rollbackMain)(undefined, config, { HOME: "/home/fixture" }, deps({ readManifest: async () => liveManifest })), exitCodes.notConfigured);
  assert.equal(await quiet(rollbackMain)(undefined, config, { HOME: "/home/fixture", T3_RESTART_UPGRADE_LIVE: "1" }, deps({ readManifest: async () => liveManifest })), exitCodes.ok);
  assert.equal(await quiet(rollbackMain)(undefined, config, { HOME: "/home/fixture" }, deps({ restoreBackup: async () => { throw new Error("cp failed"); } })), exitCodes.rollbackFailed);
  assert.equal(await quiet(rollbackMain)(undefined, config, { HOME: "/home/fixture" }, deps({ readVersion: async () => "" })), exitCodes.rollbackFailed);
  assert.equal(await quiet(rollbackMain)(undefined, config, { HOME: "/home/fixture" }, deps({ latestManifest: async () => { throw new Error("none"); } })), exitCodes.notConfigured);
  const script = readFileSync(new URL("../scripts/t3-rollback.sh", import.meta.url), "utf8");
  assert.match(script, /planned-t3-restart\.mjs" --rollback "\$@"/);
});

test("#594 upgrade: the unit's start timeout covers the upgrade worst case with a full rollback", () => {
  const service = readFileSync(new URL("../packaging/t3shepherd-planned-t3-restart.service", import.meta.url), "utf8");
  const seconds = Number(/^TimeoutStartSec=(\d+)$/m.exec(service)?.[1]);
  const p = plannedRestartPolicy;
  const worst = p.maxSwitchWaitMs + 3 * minute /* stop */ + 15 * minute /* backup copy */ + p.upgradeStartupWaitMs + minute /* health */
    + 6 * minute /* Pi and MCP */ + p.helperWaitMs + 4 * minute /* rollback stop */ + 15 * minute /* restore */ + p.rollbackStartupWaitMs
    + minute + p.helperWaitMs + 3 * minute /* message */ + p.quickCheckTimeoutMs + 3 * minute /* second message */;
  assert.ok(seconds * 1000 >= worst + 10 * minute, `TimeoutStartSec ${seconds} s vs worst ${worst / 60_000} min + 10`);
});

test("#594 upgrade: a failed backup quick_check is reported in the second message as unsafe to restore (exit 10)", async () => {
  const w = world({ state: { quickCheck: { ok: false, result: "*** in database main *** Page 7: btreeInitPage() returns error code 11", ms: 30 * minute } } });
  const outcome = await runPlannedRestart(w.deps);
  assert.equal(outcome.code, exitCodes.backupCheckFailed);
  assert.equal(outcome.result.upgrade.outcome, "upgraded", "the upgrade itself stands");
  const [, second] = allSends(w);
  assert.match(second, /backup quick_check FAILED, took 30\.0 min: \*\*\* in database main .*NOT safe to restore; rollback from it is not safe\./);
  // Not run when the upgrade was rolled back or not done.
  const rolled = world({ state: { threadCount: 1 } });
  await runPlannedRestart(rolled.deps);
  assert.ok(!rolled.names().includes("quickcheck"));
});

test("#594 upgrade: an unmigrated database is reported as link-only-rollback-safe; rehearsal prints the second message", async () => {
  const w = world({ rehearsal: true, state: { schemaAfter: { userVersion: 0, schemaVersion: 443, migrations: [1, 2] } } });
  const outcome = await runPlannedRestart(w.deps);
  assert.equal(outcome.code, exitCodes.ok);
  assert.match(outcome.message, /DB not migrated by the new version \(schema and migrations unchanged; a link-only rollback would have been enough\)\./);
  assert.equal(allSends(w).length, 0);
  assert.match(outcome.quickMessage, /^\[REHEARSAL\] Planned T3 upgrade \(#594\): backup quick_check ok/);
});

test("#594 upgrade host: schema state, migration summary and manifest update are read-only and exact", async t => {
  const root = mkdtempSync(join(tmpdir(), "t3-schema-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "statev2.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER, created_at TEXT, name TEXT); INSERT INTO effect_sql_migrations VALUES (1,'x','a'),(2,'x','b')");
  db.close();
  const before = readSchemaState(path);
  assert.deepEqual(before.migrations, [1, 2]);
  const again = new DatabaseSync(path);
  again.exec("INSERT INTO effect_sql_migrations VALUES (3,'x','c'); CREATE TABLE added (x)");
  again.close();
  const after = readSchemaState(path);
  const summary = migrationSummary(before, after);
  assert.equal(summary.migrated, true);
  assert.deepEqual(summary.added, [3]);
  assert.equal(summary.after.schemaVersion, before.schemaVersion + 1);
  assert.equal(migrationSummary(before, before).migrated, false);
  assert.deepEqual(migrationSummary(null, after), { known: false });
  const manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ version: 1, complete: true }));
  await updateManifest(manifestPath, { migration: summary });
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")).migration.added, [3]);
});

test("#594 backup quick_check: runs on the copy at low priority, writes nothing beside the database, reports corruption", async t => {
  const root = mkdtempSync(join(tmpdir(), "t3-quickcheck-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "userdata"));
  const path = join(root, "userdata", "statev2.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
  db.close();
  const script = new URL("../scripts/t3-backup-quickcheck.mjs", import.meta.url).pathname;
  const calls = [];
  const run = (file, args, options, callback) => { calls.push([file, ...args.slice(0, 4)]); return execFile(file, args, options, callback); };
  const ok = await quickCheckBackup(join(root, "manifest.json"), { script, run });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls[0], ["nice", "-n", "19", "ionice", "-c"], "nice 19, ionice idle");
  assert.deepEqual(readdirSync(join(root, "userdata")), ["statev2.sqlite"], "immutable read: no -shm, -wal or lock file");
  assert.equal(JSON.parse(readFileSync(join(root, "quick_check.json"), "utf8")).ok, true);
  // Corrupt page 2 of the copy.
  const bytes = readFileSync(path);
  bytes.fill(0xff, 4096, 8192);
  writeFileSync(path, bytes);
  const bad = await quickCheckBackup(join(root, "manifest.json"), { script, run });
  assert.equal(bad.ok, false);
  assert.equal(JSON.parse(readFileSync(join(root, "quick_check.json"), "utf8")).ok, false);
});

test("#594 upgrade: a Pi smoke that cannot be attempted (no free model) fails the check loudly, not the upgrade", async () => {
  const w = world({ upgrade: { piCheck: async () => ({ notRun: "opencode-go/paid-model is not a free model in models-store.json; no Pi session was started" }) } });
  const outcome = await runPlannedRestart(w.deps);
  assert.equal(outcome.result.upgrade.outcome, "upgraded");
  assert.ok(!w.names().includes("rollback"));
  assert.match(message(w), /Pi session FAILED \(NOT RUN: opencode-go\/paid-model is not a free model/);
});

test("#594 upgrade host: only a free model (every cost 0 in models-store.json) may run the Pi smoke", async t => {
  const root = mkdtempSync(join(tmpdir(), "t3-models-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "models-store.json");
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  writeFileSync(store, JSON.stringify({ "opencode-go": { models: [{ id: "iceman-contributor-free", cost: zero },
    { id: "paid", cost: { ...zero, output: 1.5 } }, { id: "nocost" }] } }));
  assert.equal(await isFreeModel("opencode-go/iceman-contributor-free", store), true);
  for (const slug of ["opencode-go/paid", "opencode-go/nocost", "opencode-go/missing", "iceman-contributor-free", "other/iceman-contributor-free"])
    assert.equal(await isFreeModel(slug, store), false, slug);
  const cliCalls = [];
  const config = { t3Home: root, cli: "/fake/t3", descriptorUrl: "http://127.0.0.1:3999/x",
    upgrade: { runtime: "/r", version: "0.1.18", unit: "u", link: "/l", backupDir: "/b", modelsStore: store,
      pi: { project: "p", provider: "pilot-pi", model: "opencode-go/paid" } } };
  const paid = await upgradeHost(config, { run: () => cliCalls.push(1) }).piCheck();
  assert.match(paid.notRun, /opencode-go\/paid is not a free model/);
  assert.deepEqual(cliCalls, [], "no Pi session for a paid model");
});

test("#594 upgrade host: the MCP check accepts any well-formed team_directory list and rejects errors", async t => {
  const root = mkdtempSync(join(tmpdir(), "t3-mcp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fake = (reply) => { const path = join(root, Math.random().toString(36).slice(2) + ".mjs");
    writeFileSync(path, "process.stdin.resume(); process.stdin.on('end', () => console.log(" + JSON.stringify(JSON.stringify(reply)) + "));"); return path; };
  const list = rows => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(rows) }] } });
  assert.equal(await teamDirectoryCall({ script: fake(list([])), deskData: root, timeoutMs: 90_000 }), 0, "an empty directory (a rehearsal) is a working call");
  assert.equal(await teamDirectoryCall({ script: fake(list([{ role: "VP", thread: "x" }])), deskData: root, timeoutMs: 90_000 }), 1);
  await assert.rejects(teamDirectoryCall({ script: fake({ jsonrpc: "2.0", id: 1, error: { message: "x" } }), deskData: root, timeoutMs: 90_000 }));
  await assert.rejects(teamDirectoryCall({ script: fake({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ text: "[]" }] } }), deskData: root, timeoutMs: 90_000 }));
});
