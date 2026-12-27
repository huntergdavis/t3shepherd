#!/usr/bin/env node
// One-time T3 0.1.17 -> 0.1.18 upgrade, 2026-12-26 23:00 PST (#594). Runs OUTSIDE T3 from its own
// user unit. SWAP design: after a proven stop (no checkpoint; nothing writes the originals) the ORIGINAL
// state files are RENAMED into a new backup folder (instant, never touched again) and a working COPY is made for
// 0.1.18; a rollback renames the working copy aside and the originals back. Nothing is ever deleted;
// on any doubt 0.1.17 is started again on the original files.
//   node scripts/t3-upgrade-0118.mjs --preflight          read only (22:15)
//   node scripts/t3-upgrade-0118.mjs --run                the upgrade (23:00 timer)
//   node scripts/t3-upgrade-0118.mjs --rehearsal --run    throwaway unit from T3U_* env; live is refused
// Exit: 0 upgraded; 10 upgraded but the quick_check of the original (backup) database failed; 8 not
// upgraded, 0.1.17 running on the originals; 9 T3 down, stop not provable or rollback failed
// (notify-send + desktop file + issue comment); 2 refused, locked or bad usage.
// Worst case (step limits): preflight ~2, idle wait 30, 0.1.17 answering 5, stop 3,
// working copy 25, up-check 15 (version, threads, MCP, Pi <= 5, all inside it), rollback 9 (stop 3,
// kill + re-prove 1, renames, start 5) = 90 min (105 with T3_UPGRADE_UP_MINUTES=30). After a success
// the non-fatal helper check (<= 6 min) and the quick_check run with T3 already up.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeSync,
  readlinkSync, realpathSync, renameSync, statSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readHelperStates, readRunningTurns, resolveVpThread, sendToThread } from "../lib/planned-t3-restart-host.mjs";

const HOME = "/home/hunter";
const MIN = 60_000;
const LIVE = Object.freeze({
  runtimeNew: HOME + "/.local/share/t3shepard/runtime/t3-0.1.18-linux-x64",
  sums: HOME + "/.local/share/t3shepard/runtime/t3-0.1.18.SHA256SUMS",
  tarball: HOME + "/.local/share/t3shepard/runtime/t3-0.1.18-linux-x64.download/t3-0.1.18-linux-x64.tar.gz",
  tarballSha256: "f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2",
  binarySha256: "50835c62e81c30aa7b340d45792f1a5c91dfb29b188db2f5bb3f67505f884193", // tar member t3-linux-x64/t3
  oldTarget: HOME + "/.local/share/t3shepard/runtime/t3-0.1.17-linux-x64/t3",
  link: HOME + "/.local/bin/t3",
  home: HOME + "/.local/share/t3shepard/t3",
  unit: "t3shepard-t3.service",
  descriptor: "http://127.0.0.1:3773/.well-known/t3/environment",
  backupRoot: HOME + "/.local/share/t3shepard/upgrade-backups",
  desktop: HOME + "/Desktop",
  deskData: HOME + "/.local/share/t3shepard/desk",
  plannedTimer: "t3shepherd-planned-t3-restart.timer",
  ownTimer: "t3shepherd-upgrade-0118.timer",
  expect: "0.1.18", healthExpect: "0.1.18", oldVersion: "0.1.17", minFree: 40e9, reserve: 20e9, pi: true,
  piProvider: "pilot-pi", piModel: "opencode-go/iceman-contributor-free", piProject: HOME + "/workspace/t3shepard",
  modelsStore: HOME + "/.pi/agent/models-store.json",
  idleMs: 30 * MIN, stopMs: 3 * MIN, copyMs: 25 * MIN, upMs: 15 * MIN, rollbackStartMs: 5 * MIN, helperMs: 6 * MIN,
});
const STATE = ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"];
const ENTRIES = [...STATE, "settings.json", "server-owner.sqlite", "server-owner.sqlite-journal", "relay-clients", "secrets", "keybindings.json", "model-manifest.json"];
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const rehearsal = args.includes("--rehearsal");
const mode = args.find(arg => arg === "--preflight" || arg === "--run" || arg === "--recover");
const recoverDir = mode === "--recover" ? args[args.indexOf("--recover") + 1] : undefined;
if (!mode || args.some((arg, i) => !["--preflight", "--run", "--rehearsal", "--recover"].includes(arg) && !(mode === "--recover" && args[i - 1] === "--recover")) ||
    (mode === "--recover" && !/^\//.test(recoverDir ?? ""))) {
  console.error("usage: t3-upgrade-0118.mjs [--rehearsal] --preflight|--run|--recover /abs/backup/folder"); process.exit(2);
}

// Live mode ignores every override. Rehearsal takes T3U_<NAME> and must not reach anything live.
const C = { ...LIVE };
// The one live knob: the up-check limit (start + migration + checks), 15 to 30 minutes, for a slow
// migration of the 14 GB database. Set T3_UPGRADE_UP_MINUTES in a unit drop-in if the VP chooses so.
if (process.env.T3_UPGRADE_UP_MINUTES !== undefined) {
  const minutes = Number(process.env.T3_UPGRADE_UP_MINUTES);
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 30) { console.error("t3-upgrade-0118: T3_UPGRADE_UP_MINUTES must be 15..30"); process.exit(2); }
  C.upMs = minutes * MIN;
}
const real = path => { try { return realpathSync(path); } catch { return path; } };
const realLink = path => join(real(dirname(path)), basename(path));
const liveOrigin = url => { try { const u = new URL(url); return ["127.0.0.1", "localhost", "[::1]", "::1", "0.0.0.0"].includes(u.hostname) && (u.port || (u.protocol === "https:" ? "443" : "80")) === "3773"; } catch { return true; } };
if (rehearsal) {
  for (const key of Object.keys(LIVE)) {
    const value = process.env["T3U_" + key.replace(/[A-Z]/g, c => "_" + c).toUpperCase()];
    if (value !== undefined) C[key] = typeof LIVE[key] === "number" ? Number(value) : typeof LIVE[key] === "boolean" ? value === "1" : value;
  }
  // Same path, or one inside the other (ancestor or descendant), counts as live.
  const overlaps = (a, b) => { const x = real(a) + "/", y = real(b) + "/"; return x.startsWith(y) || y.startsWith(x); };
  const liveHit = C.unit === LIVE.unit || realLink(C.link) === realLink(LIVE.link) || overlaps(C.home, LIVE.home) ||
    overlaps(C.backupRoot, LIVE.backupRoot) || overlaps(C.backupRoot, LIVE.home) || overlaps(C.home, LIVE.backupRoot) ||
    liveOrigin(C.descriptor) || real(C.desktop) === real(LIVE.desktop) || (C.pi && real(C.piProject) === real(LIVE.piProject));
  if (liveHit) { console.error("t3-upgrade-0118: rehearsal refused: it names a live unit, link, home, backup root, desktop, project or port 3773"); process.exit(2); }
}
// ONE lock for every mutating entrypoint (--run and --recover, live and rehearsal): this process
// opens the lock file and flock(1) locks that open file description through an inherited fd, so
// the lock is held by this process until it exits. No environment bypass.
const LOCK = (process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid()) + "/t3-upgrade-0118.lock";
if (mode !== "--preflight") {
  const fd = openSync(LOCK, "a", 0o600);
  const locked = spawnSync("/usr/bin/flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
  if (locked.status !== 0) {
    console.error("t3-upgrade-0118: another run holds " + LOCK + "; refused");
    if (mode === "--run" && !rehearsal) spawnSync("systemctl", ["--user", "enable", "--now", LIVE.plannedTimer], { timeout: 60_000 });
    process.exit(2);
  }
}

const userdata = join(C.home, "userdata");
const sh = (file, argv, timeoutMs) => spawnSync(file, argv, { encoding: "utf8", timeout: Math.max(1_000, timeoutMs), killSignal: "SIGKILL" });
const systemctl = (...argv) => sh("systemctl", ["--user", ...argv], 60_000);
// Forward-path cancellation (Codex F4): a fatal signal only sets `cancelled` and aborts the forward
// waits; the ONE control flow then runs the rollback. The forward path checks after every await (and
// yields to deliver pending signals) before any link switch or start.
let cancelled = null;
const forwardAbort = new AbortController();
const sleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(resolve, Math.max(0, ms));
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});
const checkpoint = async () => { await new Promise(resolve => setImmediate(resolve)); if (cancelled) throw new Error("cancelled by " + cancelled); };
const left = deadline => deadline - Date.now();
let logFile = null;
const pending = [];
function log(line) {
  const text = new Date().toISOString() + " " + (rehearsal ? "[rehearsal] " : "") + line;
  console.log(text);
  try { if (logFile) appendFileSync(logFile, text + "\n"); else pending.push(text); } catch { /* the journal still has it */ }
}

let lastMigration = null;
async function descriptorVersion(deadline) {
  const timeout = Math.min(10_000, left(deadline));
  if (timeout <= 0) return "";
  try {
    const response = await fetch(C.descriptor, { redirect: "error", signal: AbortSignal.timeout(timeout) });
    if (!response.ok || left(deadline) < 0) return "";
    const body = await response.json();
    if (left(deadline) < 0) return ""; // a reply after the deadline does not count
    if (Number.isInteger(body.databaseMigration)) lastMigration = body.databaseMigration;
    return String(body.serverVersion ?? "");
  } catch { return ""; }
}
// Up = 3 answers in a row containing `want`, all before `deadline`.
async function waitVersion(want, deadline, signal) {
  let streak = 0, last = "";
  while (left(deadline) > 0) {
    last = await descriptorVersion(deadline);
    streak = sameVersion(last, want) ? streak + 1 : 0;
    if (streak >= 3) return { ok: true, version: last };
    if (signal?.aborted) break;
    await sleep(Math.min(5_000, left(deadline)), signal);
    if (signal?.aborted) break;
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
const sha256 = path => new Promise((resolve, reject) => {
  const hash = createHash("sha256");
  createReadStream(path).on("data", chunk => hash.update(chunk)).on("end", () => resolve(hash.digest("hex"))).on("error", reject);
});
function treeSizes(root) {
  const out = {};
  const walk = (path, rel) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error(rel || basename(root) + " is a symlink");
    if (info.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name), rel + "/" + name);
    else if (info.isFile()) out[rel] = info.size;
    else throw new Error((rel || basename(root)) + " is not a regular file");
  };
  walk(root, "");
  return out;
}
const bytesOf = sizes => Object.values(sizes).reduce((a, b) => a + b, 0);
function headerMagic(path) {
  const fd = openSync(path, "r");
  try { const b = Buffer.alloc(16); readSync(fd, b, 0, 16, 0); return b.toString("latin1"); } finally { closeSync(fd); }
}
// Exact version compare: strip ANSI, take the first semver ("t3 v0.1.18" -> "0.1.18"), compare
// equal to the wanted one (a leading "v" there is ignored too). "0.1.180" is not "0.1.18".
export function versionOf(text) {
  const plain = String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  return /\bv?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/.exec(plain)?.[1] ?? "";
}
export const sameVersion = (text, want) => { const got = versionOf(text); return got !== "" && got === versionOf(want); };
const present = name => lstatSync(join(userdata, name), { throwIfNoEntry: false });

async function preflight() {
  const problems = [];
  const version = sh(join(C.runtimeNew, "t3"), ["--version"], 60_000);
  if (version.status !== 0 || !sameVersion(version.stdout, C.expect)) problems.push("new binary reports '" + versionOf(version.stdout) + "', not " + C.expect);
  if (!rehearsal) {
    const line = existsSync(C.sums) ? readFileSync(C.sums, "utf8").split("\n").find(l => l.endsWith("  t3-0.1.18-linux-x64.tar.gz")) ?? "" : "";
    if (line.split(" ")[0] !== C.tarballSha256 || !existsSync(C.tarball) || await sha256(C.tarball) !== C.tarballSha256) problems.push("tarball checksum mismatch");
    if (await sha256(join(C.runtimeNew, "t3")).catch(() => "") !== C.binarySha256) problems.push("new binary sha256 is not the pinned one");
  }
  // The Pi smoke model must be zero-cost in Pi's models store (no paid fallback).
  if (C.pi) {
    try {
      const [provider, ...rest] = C.piModel.split("/");
      const model = (JSON.parse(readFileSync(C.modelsStore, "utf8"))?.[provider]?.models ?? []).find(entry => entry?.id === rest.join("/"));
      if (!model?.cost || !["input", "output", "cacheRead", "cacheWrite"].every(key => model.cost[key] === 0)) problems.push(C.piModel + " is not zero-cost in " + C.modelsStore);
    } catch (error) { problems.push("models store unreadable: " + error.message); }
    if (C.piProvider !== "pilot-pi") problems.push("Pi provider must be pilot-pi");
  }
  let target = "";
  try { target = readlinkSync(C.link); } catch { problems.push("link " + C.link + " is not a symlink"); }
  if (target && target !== C.oldTarget) problems.push("link points to " + target + ", expected " + C.oldTarget);
  let bytes = 0;
  try {
    for (const name of ENTRIES) {
      const info = present(name);
      if (!info) { if (name === "statev2.sqlite") problems.push("statev2.sqlite missing"); continue; }
      if (STATE.includes(name) && !info.isFile()) problems.push(name + " is not a regular file");
      bytes += bytesOf(treeSizes(join(userdata, name)));
    }
  } catch (error) { problems.push("state not readable: " + error.message); }
  try {
    // Read only: the nearest existing ancestor of the backup root must be on the userdata filesystem.
    let anchor = C.backupRoot;
    while (!existsSync(anchor) && dirname(anchor) !== anchor) anchor = dirname(anchor);
    if (statSync(anchor).dev !== statSync(userdata).dev) problems.push("backup root is not on the userdata filesystem (renames would not be atomic)");
    const fs = statfsSync(userdata), free = fs.bavail * fs.bsize;
    // One working copy is the only extra space (the originals are renamed, not copied), plus the reserve.
    const need = Math.max(C.minFree, bytes + C.reserve);
    if (free < need) problems.push("only " + (free / 1e9).toFixed(1) + " GB free, need " + (need / 1e9).toFixed(1) + " GB (state " + (bytes / 1e9).toFixed(1) + " + " + (C.reserve / 1e9) + " reserve)");
    return { ok: problems.length === 0, problems, free, target, bytes };
  } catch (error) { problems.push("free space unreadable: " + error.message); return { ok: false, problems, free: 0, target, bytes }; }
}

// Stop proof (structural, no command-line heuristics):
//  - the unit is inactive (or failed), MainPID 0, and its cgroup subtree holds no process at all
//    (cgroup.procs of the unit cgroup and every child cgroup): T3 and anything it started are gone;
//  - every process of this user whose /proc/<pid>/fd is readable is checked by device+inode against
//    the state files;
//  - a process whose fds are unreadable (non-dumpable or capability-holding) is accepted only if it is
//    a zombie (no open files), or if its /proc/<pid>/cgroup (always readable) is OUTSIDE the unit's
//    cgroup subtree AND its parent chain does not reach the former MainPID. If its cgroup cannot be
//    read, the stop is NOT proven.
// Residual risk (documented): a foreign process of the same user, outside T3's cgroup and not
// descended from T3, that opened the database by hand and made itself non-dumpable cannot be seen.
let formerMainPid = 0;
// systemctl queries whose outcome is checked: a failed query throws, i.e. "not proven".
function show(property) {
  const r = systemctl("show", C.unit, "-p", property, "--value");
  if (r.status !== 0) throw new Error("systemctl show " + property + " failed");
  return r.stdout.trim();
}
// The unit's cgroup(s): the one systemd reports now, the one recorded while the unit ran, and every
// directory named after the unit anywhere in this user's systemd tree (a positive search, so a blank
// ControlGroup never counts as "empty" by itself). Any read error throws = not proven.
let recordedCg = "";
const USER_TREE = "/user.slice/user-" + process.getuid() + ".slice/user@" + process.getuid() + ".service";
function unitCgroups() {
  const found = new Set();
  const now = show("ControlGroup");
  if (now) { found.add(now); recordedCg = now; }
  if (recordedCg) found.add(recordedCg);
  const walk = (rel, depth) => {
    for (const entry of readdirSync(join("/sys/fs/cgroup", rel), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === C.unit) found.add(rel + "/" + entry.name);
      else if (depth < 6) walk(rel + "/" + entry.name, depth + 1);
    }
  };
  walk(USER_TREE, 0); // throws if this user's systemd tree cannot be read
  return [...found];
}
// Proven empty: every identified unit cgroup reports "populated 0" in cgroup.events (covers the
// whole subtree), or its directory is positively gone. Unreadable = throws = not proven.
function unitCgroupEmpty() {
  if (show("Id") !== C.unit) throw new Error("systemctl reports a different unit id");
  for (const cg of unitCgroups()) {
    const dir = join("/sys/fs/cgroup", cg);
    if (!lstatSync(dir, { throwIfNoEntry: false })) continue; // removed
    if (!/^populated 0$/m.test(readFileSync(join(dir, "cgroup.events"), "utf8"))) return false;
  }
  return true;
}
const statFields = pid => { const s = readFileSync("/proc/" + pid + "/stat", "utf8"); return s.slice(s.lastIndexOf(")") + 2).split(" "); };
function unreadableIsSafe(pid, cg) {
  const fields = statFields(pid);
  // VP ruling: every unreadable process (zombies included) must be outside the unit cgroup.
  let path;
  try { path = readFileSync("/proc/" + pid + "/cgroup", "utf8").trim().split("\n").find(line => line.startsWith("0::"))?.slice(3); }
  catch { return { safe: false, why: "cgroup unreadable" }; }
  if (!path) return { safe: false, why: "cgroup unknown" };
  const inside = cg.find(unitCg => path === unitCg || path.startsWith(unitCg + "/"));
  if (inside) return { safe: false, why: "inside the T3 unit cgroup " + path };
  // Parent chain, best effort: never a descendant of the former T3 main process.
  for (let parent = Number(fields[1]), hops = 0; parent > 1 && hops < 64; hops++) {
    if (formerMainPid && parent === formerMainPid) return { safe: false, why: "descendant of the former T3 main process" };
    try { parent = Number(statFields(parent)[1]); } catch { break; }
  }
  return { safe: true, why: "outside the T3 cgroup (" + path + ")" };
}
// Returns the number of holders; throws when the proof cannot be completed.
function holders(report) {
  const inodes = new Set();
  for (const name of STATE) { const info = present(name); if (info) inodes.add(info.dev + ":" + info.ino); }
  const uid = process.getuid(), cg = unitCgroups();
  let held = 0;
  for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
    let owner;
    try { owner = statSync("/proc/" + pid).uid; } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (owner !== uid || Number(pid) === process.pid) continue;
    let fds = null;
    try { fds = readdirSync("/proc/" + pid + "/fd"); } catch (error) { if (error.code === "ENOENT") continue; if (error.code !== "EACCES") throw error; }
    if (fds) {
      for (const fd of fds) {
        let info;
        try { info = statSync("/proc/" + pid + "/fd/" + fd); } catch (error) {
          if (error.code === "ENOENT") continue;
          if (error.code !== "EACCES") throw error;
          fds = null; // part of the fds unreadable: judge the process structurally below
          break;
        }
        if (inodes.has(info.dev + ":" + info.ino)) held++;
      }
      if (fds) continue;
    }
    let verdict;
    try { verdict = unreadableIsSafe(pid, cg); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (report) report.push(pid + " " + verdict.why);
    if (!verdict.safe) throw new Error("pid " + pid + " unreadable and " + verdict.why);
  }
  return held;
}
function stopped() {
  try {
    const state = show("ActiveState");
    const pid = show("MainPID");
    return (state === "inactive" || state === "failed") && pid === "0" && unitCgroupEmpty() && holders() === 0;
  } catch (error) { log("stop proof error: " + error.message); return false; }
}
async function stopUnit(ms) {
  const deadline = Date.now() + ms;
  try { unitCgroups(); } catch { /* recorded where possible; the proof below decides */ }
  sh("systemctl", ["--user", "stop", C.unit], left(deadline));
  while (left(deadline) > 0) { if (stopped()) return true; await sleep(2_000); }
  return stopped();
}
function relink(target) {
  const temporary = C.link + ".t3-upgrade-0118";
  if (lstatSync(temporary, { throwIfNoEntry: false })) renameSync(temporary, temporary + "." + Date.now()); // never delete
  symlinkSync(target, temporary);
  renameSync(temporary, C.link);
}
function aside(path) {
  let target = path + ".failed-0118";
  for (let n = 1; lstatSync(target, { throwIfNoEntry: false }); n++) target = path + ".failed-0118." + n;
  renameSync(path, target);
  return target;
}
// The manual recovery is ONE locked entrypoint with the same stop proof and checks as the automatic
// rollback (restoreOriginals below).
const recoveryCommand = dir => "cd " + dirname(here) + " && node scripts/t3-upgrade-0118.mjs" + (rehearsal ? " --rehearsal" : "") + " --recover " + dir;

// Durable, fsynced write (phase journal and manifest).
function durableWrite(path, text) {
  const fd = openSync(path + ".tmp", "w", 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(path + ".tmp", path);
  const dirFd = openSync(dirname(path), "r");
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
}

// Put the originals back and start 0.1.17. Used by the automatic rollback and by --recover.
// IDEMPOTENT and RESUMABLE, per file over the fixed allowlist (Codex F1):
//   - an original still in the backup folder: set its working counterpart aside (if present), rename it back;
//   - an expected original absent from the backup folder but present in userdata: already back (or never
//     moved), skipped; only this script moves originals, so that file IS the original;
//   - an expected original in neither place: inconsistent, refuse before anything is touched.
// Order: the small files first, the DB trio LAST (-shm, -wal, then statev2.sqlite), so a main DB that is
// back means everything is back. If nothing is left in the backup folder, nothing is stopped or set
// aside (0.1.17 may already be running on the originals): only the link is checked and T3 started.
// T3 is started only after every original is verified in place and the link verified.
const RESTORE_ORDER = [...ENTRIES.filter(name => !STATE.includes(name)), "statev2.sqlite-shm", "statev2.sqlite-wal", "statev2.sqlite"];
async function restoreOriginals(dir, expected, oldTarget) {
  const originals = join(dir, "userdata");
  const inBackup = name => lstatSync(join(originals, name), { throwIfNoEntry: false });
  // Validate FIRST: nothing is stopped or renamed for an inconsistent folder.
  const extra = readdirSync(originals).filter(name => !RESTORE_ORDER.includes(name) || (expected && !expected.includes(name)));
  if (extra.length) return { code: 9, why: "unexpected entries in " + originals + ": " + extra.join(" ") + "; nothing was stopped or renamed" };
  const list = expected ?? RESTORE_ORDER.filter(name => inBackup(name) || present(name)); // no manifest: the folder contents decide
  const lost = list.filter(name => !inBackup(name) && !present(name));
  if (lost.length || !list.includes("statev2.sqlite")) return { code: 9, why: "originals in neither place: " + (lost.join(" ") || "statev2.sqlite") + "; nothing was stopped or renamed" };
  const pendingNames = RESTORE_ORDER.filter(name => list.includes(name) && inBackup(name));
  if (pendingNames.length) {
    log("to restore: " + pendingNames.join(" ") + (list.length > pendingNames.length ? "; already in place: " + list.filter(name => !pendingNames.includes(name)).join(" ") : ""));
    formerMainPid = Number((() => { try { return show("MainPID"); } catch { return "0"; } })()) || formerMainPid;
    let proven = await stopUnit(3 * MIN);
    if (!proven) { systemctl("kill", "-s", "KILL", C.unit); proven = await stopUnit(1 * MIN); }
    if (!proven) return { code: 9, why: "the stop could not be proven, so nothing was renamed" };
    // Rehearsal-only: a sidecar the new server might leave behind after a KILL must be set aside too.
    // It is a REAL WAL: a writer commits row 18 into the working DB and dies by SIGKILL (no checkpoint).
    if (rehearsal && mode === "--run" && process.env.T3U_FAULT === "sidecar") {
      sh(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(${JSON.stringify(join(userdata, "statev2.sqlite"))});
        d.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO rehearsal_marker VALUES (18)"); process.kill(process.pid, "SIGKILL");`], 30_000);
      log("rehearsal: working -wal left by a killed writer: " + (present("statev2.sqlite-wal")?.size ?? 0) + " bytes");
    }
    try {
      const putBack = name => {
        if (rehearsal && mode === "--run" && process.env.T3U_FAULT === "restore-small" && name === "model-manifest.json") throw new Error("injected rehearsal fault: restore of " + name);
        if (present(name)) log("aside: " + basename(aside(join(userdata, name))));
        renameSync(join(originals, name), join(userdata, name));
        log("restored: " + name);
      };
      // 1. small files: each original back, or a working-only name set aside.
      for (const name of RESTORE_ORDER.filter(name => !STATE.includes(name))) {
        if (pendingNames.includes(name)) putBack(name);
        else if (!list.includes(name) && present(name)) log("aside: " + basename(aside(join(userdata, name))));
      }
      // 2. the DB trio, only while the main DB is not back: every working trio name aside first, then -shm, -wal, main.
      if (pendingNames.includes("statev2.sqlite")) {
        for (const name of [...STATE, "statev2.sqlite-journal"]) if ((pendingNames.includes(name) || !list.includes(name)) && present(name)) log("aside: " + basename(aside(join(userdata, name))));
        const foreign = [...STATE, "statev2.sqlite-journal"].filter(name => !list.includes(name) && present(name));
        if (foreign.length) throw new Error("still present after setting aside: " + foreign.join(" "));
        for (const name of RESTORE_ORDER.filter(name => STATE.includes(name) && pendingNames.includes(name))) putBack(name);
      } else {
        for (const name of RESTORE_ORDER.filter(name => STATE.includes(name) && pendingNames.includes(name))) throw new Error(name + " still in the backup folder while statev2.sqlite is back");
      }
      if (rehearsal && mode === "--run" && process.env.T3U_FAULT === "restore-after-db") throw new Error("injected rehearsal fault: after the DB trio returned");
    } catch (error) {
      return { code: 9, why: "restore stopped (" + error.message + "); T3 left STOPPED, not started on an incomplete state; the recovery command resumes it" };
    }
  } else log("every original already in place; nothing stopped or set aside");
  try {
    const notBack = list.filter(name => !present(name) || inBackup(name));
    if (notBack.length) throw new Error("originals not in place: " + notBack.join(" "));
    relink(oldTarget);
    if (readlinkSync(C.link) !== oldTarget) throw new Error("link not back on " + oldTarget);
  } catch (error) { return { code: 9, why: "restore failed before start (" + error.message + "); T3 left STOPPED; the recovery command resumes it" }; }
  systemctl("start", C.unit);
  const old = await waitVersion(C.oldVersion, Date.now() + C.rollbackStartMs);
  return old.ok ? { code: 8, why: "", version: old.version } : { code: 9, why: "originals are back but " + C.oldVersion + " is not answering" };
}

// Re-enable the normal planned-restart timer (unit file untouched), disable this one-shot, verify.
async function rearmPlannedTimer(code) {
  systemctl("enable", "--now", C.plannedTimer);
  systemctl("disable", C.ownTimer);
  const enabled = systemctl("is-enabled", C.plannedTimer).stdout.trim(), active = systemctl("is-active", C.plannedTimer).stdout.trim();
  log("planned-restart timer: " + enabled + "/" + active);
  if (enabled !== "enabled" || active !== "active") {
    await alert("T3 upgrade 0118: the normal planned-restart timer could NOT be re-armed (" + enabled + "/" + active + "). Run: systemctl --user enable --now " + C.plannedTimer);
    return code === 0 ? 9 : code;
  }
  return code;
}

// Alerts are independent: one failing never blocks the others.
async function alert(text) {
  try { writeFileSync(join(C.desktop, "T3-DOWN-run-this-to-restore-0.1.17.txt"), text + "\n", { mode: 0o600 }); log("desktop note written"); } catch (error) { log("desktop note FAILED: " + error.message); }
  if (!rehearsal) {
    try { const r = sh("notify-send", ["-u", "critical", "T3 upgrade 0.1.18: T3 needs attention", "See ~/Desktop/T3-DOWN-run-this-to-restore-0.1.17.txt"], 15_000); log("notify-send exit " + r.status); } catch (error) { log("notify-send FAILED: " + error.message); }
    try {
      const r = sh("/usr/bin/gh", ["issue", "comment", "594", "-R", "huntergdavis/t3shepherd", "--body", "T3 upgrade 0118 (automated): " + text.split("\n")[0].slice(0, 500)], 60_000);
      log("issue comment " + (r.status === 0 ? "posted" : "FAILED"));
    } catch (error) { log("issue comment FAILED: " + error.message); }
  }
}
async function tell(text) {
  if (rehearsal) { log("VP message (rehearsal, not sent): " + text.replace(/\n/g, " | ")); return true; }
  try {
    const thread = await resolveVpThread({ script: join(here, "team-mcp.mjs"), deskData: C.deskData });
    if (await sendToThread({ cli: C.link, home: C.home }, thread, text)) { log("VP message sent"); return true; }
  } catch { /* reported below */ }
  log("VP message FAILED");
  return false;
}
function mcpCall(deadline) {
  const r = spawnSync(process.execPath, [join(here, "team-mcp.mjs")], { encoding: "utf8", timeout: Math.max(1_000, Math.min(60_000, left(deadline))), killSignal: "SIGKILL",
    env: { PATH: "/usr/bin:/bin", DESK_DATA: C.deskData, T3_URL: new URL(C.descriptor).origin },
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "team_directory", arguments: { role: "VP" } } }) + "\n" });
  try {
    const reply = JSON.parse(String(r.stdout).split("\n").find(line => line.trim()));
    return left(deadline) > 0 && !reply.error && !reply.result?.isError && Array.isArray(JSON.parse(reply.result.content[0].text));
  } catch { return false; }
}
// One Pi turn with the FREE model; proof is the CLI JSON {runId, status: "completed", reply}.
function piTurn(deadline) {
  if (!C.pi) { log("Pi step NOT rehearsed (an empty T3 has no provider)"); return { ok: true, detail: "Pi step NOT rehearsed" }; }
  const r = sh(C.link, ["thread", "start", "--base-dir", C.home, "--provider", C.piProvider, "--model", C.piModel,
    "--title", "[upgrade 0.1.18 smoke] " + new Date().toISOString(), "--wait", "--json", C.piProject, "Reply with the single word OK."], Math.min(5 * MIN, left(deadline)));
  let json = null;
  try { json = JSON.parse(String(r.stdout).trim()); } catch { /* not JSON */ }
  const ok = r.status === 0 && left(deadline) > 0 && typeof json?.runId === "string" && json.runId !== "" && json.status === "completed" && /^\s*ok\s*\.?\s*$/i.test(String(json.reply ?? ""));
  return { ok, detail: "exit " + r.status + ", run " + (json?.runId || "none") + ", status " + (json?.status ?? "none") };
}

async function run() {
  const t0 = Date.now();
  const pre = await preflight();
  if (!pre.ok) { log("preflight failed: " + pre.problems.join("; ") + ". Nothing changed."); await tell("T3 upgrade 0.1.18 NOT done: preflight failed (" + pre.problems.join("; ") + "). Nothing was changed; 0.1.17 keeps running."); return 8; }
  let busy = [];
  for (const end = Date.now() + C.idleMs; ;) {
    try { busy = readRunningTurns(C.home); } catch { busy = [{ threadId: "unknown" }]; }
    if (!busy.length || Date.now() >= end) break;
    await sleep(Math.min(60_000, end - Date.now()));
  }
  const before = await waitVersion(C.oldVersion, Date.now() + 5 * MIN);
  if (!before.ok) { log("running version is not " + C.oldVersion + "; nothing changed"); await tell("T3 upgrade NOT done: " + C.oldVersion + " is not answering (" + (before.version || "no answer") + "). Nothing changed."); return 8; }
  const migrationBefore = lastMigration, threadsBefore = threadCount();
  log("before: " + before.version + ", migration " + migrationBefore + ", " + threadsBefore + " live threads, cut off: " + (busy.map(t => t.threadId).join(" ") || "none"));

  formerMainPid = Number(systemctl("show", C.unit, "-p", "MainPID", "--value").stdout.trim()) || 0;
  // Stop with proof. Not proven: start (a no-op if it still runs) and end; nothing was touched.
  if (!(await stopUnit(C.stopMs))) {
    log("stop NOT proven; nothing touched");
    systemctl("start", C.unit);
    const up = await waitVersion(C.oldVersion, Date.now() + C.rollbackStartMs);
    if (!up.ok) { await alert("T3 upgrade 0.1.18: stop could not be proven and 0.1.17 is not answering. Nothing was changed. Start it: systemctl --user start " + C.unit); return 9; }
    await tell("T3 upgrade 0.1.18 NOT done: the stop could not be proven (a process still held the database). Nothing was touched; 0.1.17 is running.");
    return 8;
  }
  log("stopped (proven)");

  // VP rule (swap design): no checkpoint. The originals are only RENAMED and stay bit-exact, WAL
  // included; the working copy is a plain copy of the whole trio.

  // Swap: rename the originals into a new backup folder (same filesystem), then copy a working set.
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const dir = join(C.backupRoot, stamp), originals = join(dir, "userdata");
  const names = ENTRIES.filter(present);
  const moved = [];
  const WORKING = [...ENTRIES, "statev2.sqlite-journal"]; // every name a server can leave in userdata
  let manifest = { stamp, unit: C.unit, link: C.link, oldTarget: pre.target, versionBefore: before.version, migrationBefore, threadsBefore, originals: names };
  const save = () => { try { durableWrite(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n"); } catch (error) { log("manifest write FAILED: " + error.message); } };
  const phase = name => {
    try { durableWrite(join(dir, "phase"), name + " " + new Date().toISOString() + "\n"); } catch (error) { log("phase write FAILED: " + error.message); } log("phase " + name);
    // Rehearsal-only: block here so the wrapper can SIGKILL this process at a known phase.
    if (rehearsal && process.env.T3U_HANG === name) { log("rehearsal: hanging at phase " + name); while (true) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); }
  };
  const fault = name => { if (rehearsal && process.env.T3U_FAULT === name) throw new Error("injected rehearsal fault: " + name); };

  // The one rollback for every failure after the first rename (checks, exceptions, signals).
  let rolling = null;
  const rollback = (why, checks = []) => rolling ??= (async () => {
    if (cancelled) why = cancelled + " (" + why + ")";
    log("ROLLBACK: " + why);
    phase("rollback");
    const result = await restoreOriginals(dir, names, pre.target);
    manifest.outcome = result.code === 8 ? "rolled back after " + why : "ROLLBACK FAILED (" + why + "): " + result.why; save();
    phase(result.code === 8 ? "rolled-back" : "rollback-failed");
    if (result.code === 8) try { writeFileSync(join(C.desktop, "T3-UPGRADE-0118-IN-PROGRESS.txt"), "T3 0.1.18 upgrade ROLLED BACK " + new Date().toISOString() + "; 0.1.17 runs on the original files. Nothing to do.\n", { mode: 0o600 }); } catch { /* informational */ }
    if (result.code !== 8) {
      await alert("T3 upgrade 0.1.18 FAILED (" + why + ") and the rollback did not complete: " + result.why + ". Originals: " + originals + ". Recovery (after fixing the cause): " + manifest.recovery);
      return 9;
    }
    await tell(["T3 upgrade 0.1.18 NOT done (" + why + "), ROLLED BACK: " + result.version + " is running on the original files.",
      ...(checks.length ? ["Checks: " + checks.join("; ") + "."] : []), "The 0.1.18 working set, if any, is kept as *.failed-0118 in " + userdata + "."].join("\n"));
    return 8;
  })();

  // Before the first rename: the folder, the manifest and the phase journal must be durable, else nothing is renamed.
  try {
    mkdirSync(dir, { mode: 0o700 });
    mkdirSync(originals, { mode: 0o700 });
    logFile = join(dir, "upgrade.log");
    for (const line of pending.splice(0)) appendFileSync(logFile, line + "\n");
    manifest.recovery = recoveryCommand(dir);
    durableWrite(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    durableWrite(join(dir, "phase"), "swapping " + new Date().toISOString() + "\n");
    // F2: the recovery instruction exists BEFORE any rename, and works from the folder contents alone.
    try { writeFileSync(join(C.desktop, "T3-UPGRADE-0118-IN-PROGRESS.txt"), "T3 0.1.18 upgrade started " + new Date().toISOString() + ".\nIf T3 is down or not on 0.1.17/0.1.18 after 01:00, restore 0.1.17 on the original files with:\n" + manifest.recovery + "\n(The command is safe to re-run; it resumes a partial restore and refuses an inconsistent one.)\n", { mode: 0o600 }); }
    catch (error) { log("desktop recovery note FAILED: " + error.message); }
  } catch (error) {
    log("backup folder, manifest or phase journal could not be written: " + error.message + "; nothing renamed");
    systemctl("start", C.unit);
    const up = await waitVersion(C.oldVersion, Date.now() + C.rollbackStartMs);
    if (!up.ok) { await alert("T3 upgrade 0.1.18 NOT done (backup folder) and 0.1.17 is not answering. Nothing was renamed. Start it: systemctl --user start " + C.unit); return 9; }
    await tell("T3 upgrade 0.1.18 NOT done: the backup folder could not be prepared. Nothing was renamed; 0.1.17 is running.");
    return 8;
  }
  // From the first rename on, any exception or termination signal runs the rollback.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {
    if (cancelled) return;
    cancelled = "signal " + signal; log("received " + signal + ": the forward path stops at its next step and rolls back");
    forwardAbort.abort();
  });
  try {
    for (const name of names) {
      renameSync(join(userdata, name), join(originals, name)); moved.push(name);
      // Rehearsal-only: block right after the FIRST rename so the wrapper can SIGKILL here.
      if (rehearsal && process.env.T3U_HANG === "first-rename" && moved.length === 1) { log("rehearsal: hanging at phase first-rename"); while (true) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); }
    }
    if (!names.every(name => lstatSync(join(originals, name), { throwIfNoEntry: false }))) return await rollback("originals not all in the backup folder");
    phase("swapped");
    await checkpoint();
    // Re-measure: same mount, and the working copy plus the reserve still fit (stopped state).
    const copyDeadline = Date.now() + C.copyMs, copyStart = Date.now();
    let bytes = 0;
    try {
      if (statSync(originals).dev !== statSync(userdata).dev) throw new Error("backup folder not on the userdata mount");
      let need = 0;
      for (const name of names) need += bytesOf(treeSizes(join(originals, name)));
      const fsNow = statfsSync(userdata);
      if (fsNow.bavail * fsNow.bsize < need + C.reserve) throw new Error("only " + (fsNow.bavail * fsNow.bsize / 1e9).toFixed(1) + " GB free for a " + (need / 1e9).toFixed(1) + " GB copy + " + (C.reserve / 1e9) + " GB reserve");
      for (const name of names) {
        const info = lstatSync(join(originals, name));
        if (info.isSymbolicLink()) throw new Error(name + " is a symlink");
        const r = sh("cp", ["-a", "--reflink=auto", join(originals, name), join(userdata, name)], left(copyDeadline));
        if (r.status !== 0) throw new Error("copy of " + name + " failed: " + (String(r.stderr).trim().slice(0, 160) || "time limit"));
        const a = treeSizes(join(originals, name)), b = treeSizes(join(userdata, name));
        if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("working copy of " + name + " differs in size");
        bytes += bytesOf(a);
      }
      fault("verify");
      if (headerMagic(join(userdata, "statev2.sqlite")) !== "SQLite format 3\0") throw new Error("working database header check failed");
      await checkpoint();
      // Rehearsal-only: a slow (asynchronous) verify step, so a signal can arrive while it is awaited.
      if (rehearsal && process.env.T3U_FAULT === "slow-verify") { log("rehearsal: slow verify (30 s)"); await sleep(30_000, forwardAbort.signal); }
      if (!rehearsal && await sha256(join(C.runtimeNew, "t3")) !== C.binarySha256) throw new Error("new binary sha256 changed since preflight");
      await checkpoint();
      if (left(copyDeadline) < 0) throw new Error("copy phase over its time limit");
    } catch (error) { return await rollback("working copy failed: " + error.message); }
    manifest.copy = { bytes, ms: Date.now() - copyStart }; save();
    phase("copied");
    log("working copy ok: " + (bytes / 1e9).toFixed(1) + " GB in " + (manifest.copy.ms / MIN).toFixed(1) + " min");

    // Switch, start, bounded up-check: the clock starts BEFORE the link switch and the start.
    const upDeadline = Date.now() + C.upMs, upStart = Date.now();
    fault("link");
    await checkpoint();
    relink(join(C.runtimeNew, "t3"));
    phase("linked");
    await checkpoint();
    systemctl("start", C.unit);
    phase("started");
    const checks = [];
    let failed = "";
    const up = await waitVersion(C.healthExpect, upDeadline, forwardAbort.signal);
    await checkpoint();
    checks.push("version " + (up.ok ? up.version : "NOT " + C.healthExpect + " (" + (up.version || "no answer") + ")") + " after " + ((Date.now() - upStart) / MIN).toFixed(1) + " min");
    if (!up.ok) failed = "version check";
    manifest.migrationAfter = up.ok ? lastMigration : null;
    if (up.ok) checks.push("DB migration " + migrationBefore + " -> " + manifest.migrationAfter);
    if (!failed) { let n = -1; try { n = threadCount(); } catch { /* unreadable */ } checks.push("threads " + n + " (before " + threadsBefore + ")"); if (n < threadsBefore) failed = "thread count"; }
    if (!failed) {
      // team-mcp gives its descriptor read only 4 s; under load that can miss once, so up to 3 tries.
      let ok = false, tries = 0;
      while (!ok && tries < 3 && left(upDeadline) > 0) { tries++; ok = mcpCall(upDeadline); if (!ok) { await sleep(Math.min(5_000, left(upDeadline)), forwardAbort.signal); await checkpoint(); } }
      checks.push("MCP " + (ok ? "ok" : "FAILED") + " (" + tries + " tries)"); if (!ok) failed = "MCP call";
    }
    await checkpoint();
    if (!failed) { const pi = piTurn(upDeadline); checks.push("Pi " + (pi.ok ? "ok" : "FAILED") + " (" + pi.detail + ")"); if (!pi.ok) failed = "Pi turn"; }
    await checkpoint();
    if (!failed && left(upDeadline) < 0) failed = "up-check deadline";
    manifest.checks = checks; save();
    log("checks: " + checks.join("; "));
    if (failed) return await rollback(failed, checks);
    await checkpoint();
    manifest.outcome = "upgraded"; save();
    phase("upgraded");
    try { writeFileSync(join(C.desktop, "T3-UPGRADE-0118-IN-PROGRESS.txt"), "T3 0.1.18 upgrade DONE " + new Date().toISOString() + ". Nothing to do. (Running the recovery command now would roll back to 0.1.17; the originals are in " + originals + ".)\n", { mode: 0o600 }); } catch { /* informational */ }
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.removeAllListeners(signal);
    // Everything below is after a healthy upgrade: nothing here can roll it back.
    try {
      // Non-fatal: the Desk, the approval watcher and the completion wake reconnected, up to 6 minutes.
      let helpers = "not checked (rehearsal)";
      if (!rehearsal) {
        let states = [];
        for (const end = Date.now() + C.helperMs; ;) {
          try { states = await readHelperStates(C.deskData, upStart); } catch { states = [{ name: "helpers", ok: false, reason: "unreadable" }]; }
          if (states.every(state => state.ok) || Date.now() >= end) break;
          await sleep(10_000);
        }
        helpers = states.map(({ name, ok, reason }) => name + " " + (ok ? "reconnected" : "NOT reconnected (" + reason + ")")).join("; ");
      }
      log("helpers (warning only): " + helpers);
      await tell(["T3 upgraded " + before.version + " -> " + up.version + " (#594). Rollback: no.", "Checks: " + checks.join("; ") + ".",
        "Originals kept in " + dir + "; working copy " + (bytes / 1e9).toFixed(1) + " GB in " + (manifest.copy.ms / MIN).toFixed(1) + " min. Total " + ((Date.now() - t0) / MIN).toFixed(1) + " min.",
        "Helpers (warning only): " + helpers + ".", "Cut off: " + (busy.map(t => t.threadId).join(" ") || "none") + "."].join("\n"));
      // quick_check of the ORIGINAL database (its WAL was emptied before the swap).
      const wal = lstatSync(join(originals, "statev2.sqlite-wal"), { throwIfNoEntry: false });
      if (wal && wal.size > 0) { log("quick_check skipped: the original WAL is not empty"); manifest.quickCheck = "skipped: original WAL not empty"; save(); return 0; }
      const qc = sh("nice", ["-n", "19", "ionice", "-c", "3", process.execPath, join(here, "t3-backup-quickcheck.mjs"), join(originals, "statev2.sqlite")], 90 * MIN);
      manifest.quickCheck = String(qc.stdout).trim(); save();
      // A failed check does not roll back a healthy upgrade, but the run exits 10 and says so loudly.
      await tell(qc.status === 0 ? "T3 upgrade: quick_check of the original (backup) database ok: " + manifest.quickCheck.slice(0, 200)
        : "T3 upgrade: quick_check of the ORIGINAL (backup) database FAILED: " + manifest.quickCheck.slice(0, 300) + ". 0.1.18 is running; the backup in " + dir + " may NOT be safe to roll back to.");
      return qc.status === 0 ? 0 : 10;
    } catch (error) { log("after the upgrade (non-fatal): " + error.message); return 0; }
  } catch (error) {
    log("UNEXPECTED after the first rename: " + error.stack);
    return await rollback("unexpected error: " + String(error.message).slice(0, 160));
  }
}

if (mode === "--preflight") {
  const pre = await preflight();
  // Informational: processes whose fds this user cannot read, and how the stop proof would judge them.
  try { const report = []; holders(report); log("unreadable processes (stop proof would accept): " + (report.join("; ") || "none")); }
  catch (error) { log("stop proof would currently refuse: " + error.message); }
  log("preflight " + (pre.ok ? "OK" : "FAILED: " + pre.problems.join("; ")) + "; free " + (pre.free / 1e9).toFixed(1) + " GB; state " + (pre.bytes / 1e9).toFixed(1) + " GB; link " + pre.target);
  process.exitCode = pre.ok ? 0 : 8;
} else if (mode === "--recover") {
  // Manual recovery: the same restore as the automatic rollback, bound to this unit and link.
  let code;
  try {
    logFile = join(recoverDir, "upgrade.log");
    let manifest = null;
    try { manifest = JSON.parse(readFileSync(join(recoverDir, "manifest.json"), "utf8")); } catch { log("no readable manifest: the folder contents and the fixed allowlist decide"); }
    if (manifest && (manifest.unit !== C.unit || manifest.link !== C.link || !Array.isArray(manifest.originals) || manifest.oldTarget !== C.oldTarget))
      throw new Error("the manifest does not belong to " + C.unit + " / " + C.link + " / " + C.oldTarget);
    log("RECOVER from " + recoverDir);
    const result = await restoreOriginals(recoverDir, manifest?.originals, C.oldTarget);
    log(result.code === 8 ? "recovered: " + result.version + " running on the original files" : "recover REFUSED or FAILED: " + result.why);
    code = result.code === 8 ? 0 : 9;
  } catch (error) { log("recover refused: " + error.message); code = 2; }
  process.exitCode = code;
} else {
  let code;
  try { code = await run(); }
  catch (error) {
    log("UNEXPECTED: " + error.stack);
    await alert("T3 upgrade 0.1.18: unexpected error (" + String(error.message).slice(0, 200) + "). Check: systemctl --user status " + C.unit + "; journalctl --user -u t3shepherd-upgrade-0118.service");
    code = 9;
  }
  // The installer swapped the timers for tonight: re-enable the normal planned-restart timer on every
  // path (its unit file is not touched) so tomorrow's restart is not lost, and disable this one-shot.
  if (!rehearsal) code = await rearmPlannedTimer(code);
  process.exitCode = code;
}
