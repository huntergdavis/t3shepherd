#!/usr/bin/env node
// One-time T3 0.1.17 -> 0.1.18 upgrade for the planned restart of 2026-12-26 23:00 PST (#594).
// Runs OUTSIDE T3 from its own user unit (packaging/t3-upgrade-0118.service). Rules: nothing is ever
// deleted, and on any doubt 0.1.17 is started again.
//   node scripts/t3-upgrade-0118.mjs --preflight   read only (22:15): binary, checksum, free space, paths
//   node scripts/t3-upgrade-0118.mjs --run         the upgrade (23:00, from the timer)
//   ... --rehearsal --run                          throwaway unit/dir from T3U_* env (refuses live paths)
// Limits: preflight ~1 min, idle wait 30, stop 3, backup copy 15, start/version 15, checks ~7 (Pi 6),
// rollback stop 3+1, copy back 15, start 5: worst ~95 min, downtime worst ~65 min. The backup's full
// quick_check runs after T3 is up (nice 19, ionice idle, up to 90 min), outside the downtime.
// Exit: 0 upgraded; 8 not upgraded, 0.1.17 running; 9 T3 down or rollback failed (desktop note + issue
// comment); 2 refused or bad usage.
import { spawnSync } from "node:child_process";
import { appendFileSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, closeSync,
  readdirSync, readlinkSync, realpathSync, renameSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readRunningTurns, resolveVpThread, sendToThread } from "../lib/planned-t3-restart-host.mjs";

const HOME = "/home/hunter";
const LIVE = {
  runtimeNew: HOME + "/.local/share/t3shepard/runtime/t3-0.1.18-linux-x64",
  sums: HOME + "/.local/share/t3shepard/runtime/t3-0.1.18.SHA256SUMS",
  tarball: HOME + "/.local/share/t3shepard/runtime/t3-0.1.18-linux-x64.download/t3-0.1.18-linux-x64.tar.gz",
  oldTarget: HOME + "/.local/share/t3shepard/runtime/t3-0.1.17-linux-x64/t3",
  link: HOME + "/.local/bin/t3",
  home: HOME + "/.local/share/t3shepard/t3",
  unit: "t3shepard-t3.service",
  descriptor: "http://127.0.0.1:3773/.well-known/t3/environment",
  backupRoot: HOME + "/.local/share/t3shepard/upgrade-backups",
  desktop: HOME + "/Desktop",
  deskData: HOME + "/.local/share/t3shepard/desk",
  expect: "0.1.18", healthExpect: "0.1.18", oldVersion: "0.1.17", minFree: 40e9, pi: true, upLimitMs: 15 * 60_000,
  piProvider: "pilot-pi", piModel: "opencode-go/iceman-contributor-free", piProject: HOME + "/workspace/t3shepard",
};
const STATE = ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"];
const OTHERS = ["settings.json", "server-owner.sqlite", "server-owner.sqlite-journal", "relay-clients", "secrets", "keybindings.json", "model-manifest.json"];
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const rehearsal = args.includes("--rehearsal");
const mode = args.find(arg => arg === "--preflight" || arg === "--run");

// Rehearsal: every constant may be overridden by T3U_<NAME>, and none may resolve to a live path.
const C = { ...LIVE };
if (rehearsal) {
  for (const key of Object.keys(LIVE)) {
    const value = process.env["T3U_" + key.replace(/[A-Z]/g, c => "_" + c).toUpperCase()];
    if (value !== undefined) C[key] = typeof LIVE[key] === "number" ? Number(value) : typeof LIVE[key] === "boolean" ? value === "1" : value;
  }
  const real = path => { try { return realpathSync(path); } catch { return path; } };
  // The link itself, not its target (both links point at the same 0.1.17 binary).
  const realLink = path => join(real(dirname(path)), basename(path));
  if (C.unit === LIVE.unit || realLink(C.link) === realLink(LIVE.link) || real(C.home) === real(LIVE.home) || real(C.backupRoot) === real(LIVE.backupRoot) ||
      C.descriptor === LIVE.descriptor) { console.error("t3-upgrade-0118: rehearsal refused: a live unit, link, home, backup root or descriptor"); process.exit(2); }
}
if (!mode) { console.error("usage: t3-upgrade-0118.mjs [--rehearsal] --preflight|--run"); process.exit(2); }
const userdata = join(C.home, "userdata");
const sh = (file, argv, timeoutMs = 120_000) => spawnSync(file, argv, { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" });
const systemctl = (...argv) => sh("systemctl", ["--user", ...argv], 180_000);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let logFile = null;
const pending = [];
function log(line) {
  const text = new Date().toISOString() + " " + (rehearsal ? "[rehearsal] " : "") + line;
  console.log(text);
  if (logFile) appendFileSync(logFile, text + "\n"); else pending.push(text);
}

let lastMigration = null;
async function descriptorVersion() {
  try {
    const response = await fetch(C.descriptor, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return "";
    const body = await response.json();
    // The descriptor also reports the applied database migration (0.1.17: 164).
    if (Number.isInteger(body.databaseMigration)) lastMigration = body.databaseMigration;
    return String(body.serverVersion ?? "");
  } catch { return ""; }
}
// Up = the descriptor answers a version containing `want`, 3 answers in a row, within `limitMs`.
async function waitVersion(want, limitMs) {
  const end = Date.now() + limitMs;
  let streak = 0, last = "";
  while (Date.now() < end) {
    last = await descriptorVersion();
    streak = last.includes(want) ? streak + 1 : 0;
    if (streak >= 3) return { ok: true, version: last };
    await sleep(5_000);
  }
  return { ok: false, version: last };
}
function threadCount() {
  const db = new DatabaseSync(join(userdata, "statev2.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare("SELECT COUNT(*) AS n FROM orchestration_v2_projection_threads WHERE archived_at IS NULL AND deleted_at IS NULL").get().n;
  } finally { db.close(); }
}
const freeBytes = path => { const s = statfsSync(path); return s.bavail * s.bsize; };
const sha256 = path => new Promise((resolve, reject) => {
  const hash = createHash("sha256");
  createReadStream(path).on("data", chunk => hash.update(chunk)).on("end", () => resolve(hash.digest("hex"))).on("error", reject);
});

async function preflight() {
  const problems = [];
  const version = sh(join(C.runtimeNew, "t3"), ["--version"], 60_000);
  if (version.status !== 0 || !String(version.stdout).includes(C.expect)) problems.push("new binary does not report " + C.expect);
  if (!rehearsal) {
    const line = existsSync(C.sums) ? readFileSync(C.sums, "utf8").split("\n").find(l => l.endsWith("  t3-0.1.18-linux-x64.tar.gz")) : "";
    if (!line || !existsSync(C.tarball) || line.split(" ")[0] !== await sha256(C.tarball)) problems.push("tarball checksum does not match SHA256SUMS");
  }
  let target = "";
  try { target = readlinkSync(C.link); } catch { problems.push("live link " + C.link + " is not a symlink"); }
  if (target && target !== C.oldTarget) problems.push("live link points to " + target + ", expected " + C.oldTarget);
  if (!lstatSync(join(userdata, "statev2.sqlite"), { throwIfNoEntry: false })?.isFile()) problems.push("statev2.sqlite missing or not a regular file");
  mkdirSync(C.backupRoot, { recursive: true, mode: 0o700 });
  const free = freeBytes(C.backupRoot);
  if (free < C.minFree) problems.push("only " + (free / 1e9).toFixed(1) + " GB free, need " + (C.minFree / 1e9).toFixed(0) + " GB");
  return { ok: problems.length === 0, problems, free, target };
}

// Stopped = inactive, MainPID 0 and no process holds a database file (/proc scan). Any error = not stopped.
function holders() {
  const files = new Set(STATE.map(name => join(userdata, name)));
  let held = 0;
  for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
    let fds;
    try { fds = readdirSync("/proc/" + pid + "/fd"); } catch (error) { if (["ENOENT", "EACCES", "ESRCH"].includes(error.code)) continue; throw error; }
    for (const fd of fds) {
      try { if (files.has(readlinkSync("/proc/" + pid + "/fd/" + fd))) held++; } catch (error) { if (!["ENOENT", "EACCES", "ESRCH"].includes(error.code)) throw error; }
    }
  }
  return held;
}
async function stopUnit(limitMs) {
  systemctl("stop", C.unit);
  const end = Date.now() + limitMs;
  while (Date.now() < end) {
    try {
      const state = systemctl("is-active", C.unit).stdout.trim();
      const pid = systemctl("show", C.unit, "-p", "MainPID", "--value").stdout.trim();
      if ((state === "inactive" || state === "failed") && pid === "0" && holders() === 0) return true;
    } catch (error) { log("stop check error: " + error.message); }
    await sleep(2_000);
  }
  return false;
}
function relink(target) {
  const temporary = C.link + ".t3-upgrade-0118";
  if (existsSync(temporary) || lstatSync(temporary, { throwIfNoEntry: false })) renameSync(temporary, temporary + "." + Date.now()); // never delete
  symlinkSync(target, temporary);
  renameSync(temporary, C.link);
}
function treeSizes(root) {
  const out = {};
  const walk = (path, rel) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error(rel + " is a symlink");
    if (info.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name), rel + "/" + name);
    else if (info.isFile()) out[rel] = info.size;
    else throw new Error(rel + " is not a regular file");
  };
  walk(root, "");
  return out;
}
function sqliteHeader(path) {
  const fd = openSync(path, "r");
  try { const b = Buffer.alloc(100); readSync(fd, b, 0, 100, 0); return b.subarray(0, 16).toString("latin1") + ":" + b.readUInt32BE(40); }
  finally { closeSync(fd); }
}
function backup(dir) {
  const entries = [];
  for (const name of [...STATE, ...OTHERS]) {
    const info = lstatSync(join(userdata, name), { throwIfNoEntry: false });
    if (!info) { if (name === "statev2.sqlite") throw new Error("statev2.sqlite missing"); continue; }
    if (info.isSymbolicLink()) throw new Error(name + " is a symlink");
    if (STATE.includes(name) && !info.isFile()) throw new Error(name + " is not a regular file");
    entries.push(name);
  }
  mkdirSync(join(dir, "userdata"), { mode: 0o700 });
  let bytes = 0;
  for (const name of entries) {
    const copied = sh("cp", ["-a", "--reflink=auto", join(userdata, name), join(dir, "userdata", name)], 15 * 60_000);
    if (copied.status !== 0) throw new Error("copy of " + name + " failed: " + String(copied.stderr).trim().slice(0, 160));
    const a = treeSizes(join(userdata, name)), b = treeSizes(join(dir, "userdata", name));
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("copy of " + name + " differs in size");
    bytes += Object.values(a).reduce((x, y) => x + y, 0);
  }
  if (sqliteHeader(join(userdata, "statev2.sqlite")) !== sqliteHeader(join(dir, "userdata", "statev2.sqlite")) ||
      !sqliteHeader(join(dir, "userdata", "statev2.sqlite")).startsWith("SQLite format 3\0")) throw new Error("database header check failed");
  return { entries, bytes };
}
function recoveryCommand(dir, oldTarget) {
  return `systemctl --user stop ${C.unit}; cd ${userdata} && for f in ${STATE.join(" ")}; do [ -e "$f" ] && mv -n "$f" "$f.failed-0118"; done; ` +
    `cp -a ${join(dir, "userdata")}/. ${userdata}/ && ln -sfn ${oldTarget} ${C.link} && systemctl --user start ${C.unit}`;
}
async function piSmoke() {
  if (!C.pi) return { ok: true, detail: "not run (rehearsal: no provider configured)" };
  const r = sh(C.link, ["thread", "start", "--base-dir", C.home, "--provider", C.piProvider, "--model", C.piModel,
    "--title", "[upgrade 0.1.18 smoke] " + new Date().toISOString(), "--wait", "--json", C.piProject, "Reply with the single word OK."], 6 * 60_000);
  let json = null;
  try { json = JSON.parse(String(r.stdout).trim().split("\n").filter(Boolean).pop()); } catch { /* not JSON */ }
  return { ok: r.status === 0 && json !== null, detail: "exit " + r.status + (json ? ", JSON ok" : ", no JSON") };
}
function mcpCall() {
  const r = spawnSync(process.execPath, [join(here, "team-mcp.mjs")], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
    env: { PATH: "/usr/bin:/bin", DESK_DATA: C.deskData, T3_URL: new URL(C.descriptor).origin },
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "team_directory", arguments: { role: "VP" } } }) + "\n" });
  try {
    const reply = JSON.parse(String(r.stdout).split("\n").find(line => line.trim()));
    return !reply.error && !reply.result?.isError && Array.isArray(JSON.parse(reply.result.content[0].text));
  } catch { return false; }
}
async function tell(text, down) {
  if (rehearsal) { log("VP message (rehearsal, not sent): " + text.replace(/\n/g, " | ")); return; }
  if (!down) {
    try {
      const thread = await resolveVpThread({ script: join(here, "team-mcp.mjs"), deskData: C.deskData });
      if (await sendToThread({ cli: C.link, home: C.home }, thread, text)) { log("VP message sent"); return; }
    } catch { /* fall through to the issue comment */ }
  }
  const comment = sh("/usr/bin/gh", ["issue", "comment", "594", "-R", "huntergdavis/t3shepherd", "--body", "T3 upgrade 0118 (automated, no secrets): " + text.split("\n").slice(0, 6).join(" | ")], 60_000);
  log("issue comment " + (comment.status === 0 ? "posted" : "FAILED"));
}
function desktopNote(command) {
  const path = join(C.desktop, "T3-DOWN-run-this-to-restore-0.1.17.txt");
  writeFileSync(path, command + "\n", { mode: 0o600 });
  if (!rehearsal) sh("notify-send", ["-u", "critical", "T3 is down after the 0.1.18 upgrade", "Restore command: " + path], 15_000);
  log("desktop note written: " + path);
}

async function run() {
  const start = Date.now();
  const pre = await preflight();
  if (!pre.ok) { log("preflight failed: " + pre.problems.join("; ") + ". Nothing changed."); await tell("T3 upgrade 0.1.18 NOT done: preflight failed (" + pre.problems.join("; ") + "). Nothing was changed; 0.1.17 keeps running.", false); return 8; }
  // Idle wait (at most 30 min), same read-only predicate as the planned restart.
  let busy = [];
  for (const end = Date.now() + 30 * 60_000; ;) {
    try { busy = readRunningTurns(C.home); } catch { busy = [{ threadId: "unknown" }]; }
    if (!busy.length || Date.now() >= end) break;
    await sleep(60_000);
  }
  // The running version, from the descriptor (3 answers in a row within 5 min).
  const before = await waitVersion(C.oldVersion, 5 * 60_000);
  const versionBefore = before.version;
  const migrationBefore = lastMigration;
  const threadsBefore = threadCount();
  log("before: version " + versionBefore + ", " + threadsBefore + " live threads, link " + pre.target + ", cut off: " + (busy.map(t => t.threadId).join(" ") || "none"));
  if (!before.ok) { log("running version is not " + C.oldVersion + "; nothing changed"); await tell("T3 upgrade NOT done: running version " + versionBefore + " is not " + C.oldVersion + ". Nothing changed.", false); return 8; }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const dir = join(C.backupRoot, stamp);
  mkdirSync(dir, { mode: 0o700 });
  logFile = join(dir, "upgrade.log");
  for (const line of pending.splice(0)) appendFileSync(logFile, line + "\n");
  const manifest = { stamp, unit: C.unit, link: C.link, oldTarget: pre.target, versionBefore, migrationBefore, threadsBefore, recovery: recoveryCommand(dir, pre.target) };
  const saveManifest = () => writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  saveManifest();
  const startOld = async why => {
    log(why + "; starting 0.1.17 again (nothing was switched)");
    systemctl("start", C.unit);
    const up = await waitVersion(C.oldVersion, 5 * 60_000);
    manifest.outcome = up.ok ? "not upgraded: " + why : "DOWN: " + why; saveManifest();
    if (!up.ok) { desktopNote(manifest.recovery); await tell("T3 upgrade 0.1.18 NOT done (" + why + ") and 0.1.17 did NOT come back. Restore: " + manifest.recovery, true); return 9; }
    await tell("T3 upgrade 0.1.18 NOT done: " + why + ". 0.1.17 is running again (" + up.version + "). Nothing was switched.", false);
    return 8;
  };
  // Stop.
  if (!(await stopUnit(3 * 60_000))) return startOld("T3 did not stop cleanly within 3 min");
  log("stopped");
  // Backup.
  const backupStart = Date.now();
  let saved;
  try { saved = backup(dir); } catch (error) { log("backup failed: " + error.message); return startOld("backup failed: " + error.message); }
  manifest.backup = { ...saved, ms: Date.now() - backupStart }; saveManifest();
  log("backup ok: " + (saved.bytes / 1e9).toFixed(1) + " GB in " + ((Date.now() - backupStart) / 60_000).toFixed(1) + " min");
  // Switch and start.
  relink(join(C.runtimeNew, "t3"));
  systemctl("start", C.unit);
  const upStart = Date.now();
  const checks = [];
  let failed = "";
  const up = await waitVersion(C.healthExpect, C.upLimitMs);
  checks.push("version " + (up.ok ? up.version : "NOT " + C.healthExpect + " (" + (up.version || "no answer") + ")") + " after " + ((Date.now() - upStart) / 60_000).toFixed(1) + " min");
  manifest.migrationAfter = up.ok ? lastMigration : null;
  checks.push("DB migration " + migrationBefore + " -> " + (manifest.migrationAfter ?? "unknown") +
    (manifest.migrationAfter !== null && manifest.migrationAfter !== migrationBefore ? " (migrated: a link-only rollback would not be enough)" : ""));
  if (!up.ok) failed = "version check";
  if (!failed) { let n = -1; try { n = threadCount(); } catch { /* unreadable */ } checks.push("threads " + n + " (before " + threadsBefore + ")"); if (n < threadsBefore) failed = "thread count"; }
  if (!failed) { const ok = mcpCall(); checks.push("MCP " + (ok ? "ok" : "FAILED")); if (!ok) failed = "MCP call"; }
  if (!failed) { const pi = await piSmoke(); checks.push("Pi " + (pi.ok ? "ok" : "FAILED") + " (" + pi.detail + ")"); if (!pi.ok) failed = "Pi session"; }
  log("checks: " + checks.join("; "));
  manifest.checks = checks;
  if (!failed) {
    manifest.outcome = "upgraded"; saveManifest();
    await tell(["T3 upgraded " + versionBefore + " -> " + up.version + " (#594).", "Backup " + (saved.bytes / 1e9).toFixed(1) + " GB in " + (manifest.backup.ms / 60_000).toFixed(1) + " min: " + dir,
      "Checks: " + checks.join("; ") + ".", "Rollback: no. Cut off: " + (busy.map(t => t.threadId).join(" ") || "none") + ". Total " + ((Date.now() - start) / 60_000).toFixed(1) + " min."].join("\n"), false);
    // Full quick_check of the BACKUP COPY, outside the downtime, at the lowest priority.
    const qc = sh("nice", ["-n", "19", "ionice", "-c", "3", process.execPath, join(here, "t3-backup-quickcheck.mjs"), join(dir, "userdata", "statev2.sqlite")], 90 * 60_000);
    manifest.quickCheck = String(qc.stdout).trim(); saveManifest();
    log("backup quick_check: " + manifest.quickCheck);
    await tell("T3 upgrade backup quick_check " + (qc.status === 0 ? "ok" : "FAILED (backup NOT safe to restore)") + ": " + manifest.quickCheck.slice(0, 300), false);
    return 0;
  }
  // Rollback: rename the new database trio, copy the backup back, relink, start. Nothing is deleted.
  log("ROLLBACK: " + failed);
  if (!(await stopUnit(3 * 60_000))) { systemctl("kill", "-s", "KILL", C.unit); await stopUnit(60_000); }
  try {
    for (const name of STATE) if (lstatSync(join(userdata, name), { throwIfNoEntry: false })) {
      let target = join(userdata, name + ".failed-0118");
      while (lstatSync(target, { throwIfNoEntry: false })) target += ".1";
      renameSync(join(userdata, name), target);
    }
    const back = sh("cp", ["-a", join(dir, "userdata") + "/.", userdata + "/"], 15 * 60_000);
    if (back.status !== 0) throw new Error("copy back failed: " + String(back.stderr).trim().slice(0, 160));
    relink(pre.target);
  } catch (error) { log("rollback step failed: " + error.message); }
  systemctl("start", C.unit);
  const old = await waitVersion(C.oldVersion, 5 * 60_000);
  manifest.outcome = old.ok ? "rolled back after " + failed : "DOWN after a failed rollback (" + failed + ")"; saveManifest();
  log(manifest.outcome);
  if (!old.ok) { desktopNote(manifest.recovery); await tell("T3 upgrade 0.1.18 FAILED (" + failed + ") and the rollback did NOT bring 0.1.17 back. Restore: " + manifest.recovery, true); return 9; }
  await tell(["T3 upgrade 0.1.18 FAILED (" + failed + "), ROLLED BACK: " + old.version + " is running.", "Checks: " + checks.join("; ") + ".",
    "Backup " + (saved.bytes / 1e9).toFixed(1) + " GB in " + (manifest.backup.ms / 60_000).toFixed(1) + " min: " + dir + ". New database kept as *.failed-0118."].join("\n"), false);
  return 8;
}

if (mode === "--preflight") {
  const pre = await preflight();
  log("preflight " + (pre.ok ? "OK" : "FAILED: " + pre.problems.join("; ")) + "; free " + (pre.free / 1e9).toFixed(1) + " GB; link " + pre.target);
  process.exitCode = pre.ok ? 0 : 8;
} else process.exitCode = await run();
