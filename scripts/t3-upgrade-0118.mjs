#!/usr/bin/env node
// One-time T3 0.1.17 -> 0.1.18 upgrade (#594). Keep the stopped original userdata as
// userdata.0117; stage a private copy, then select it at the existing logical path.
// Exit 0 upgraded/recovered, 8 refused or rolled back, 9 needs attention, 10 quick_check failed, 2 usage/lock.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readHelperStates, readRunningTurns, resolveVpThread, sendToThread } from "../lib/planned-t3-restart-host.mjs";
import { acquireRestartLock, describeTimer, plannedTimer, restartLockPath, timerStatus, unresolvedUpgrade, upgradeJournal, upgradeTimer, upgradeTimerPreflight } from "../lib/t3-restart-interlock.mjs";
import { buildWorkingCopy, copyPlan, durableBytes, durableJson, entry, mainDb, selectLink, sqliteTrio, syncPath, topology, verifyWorkingCopy } from "../lib/t3-upgrade-data.mjs";
import { connectHold, connectRelease, hideConnect, holdSnapshot, verifyConnectHold, verifyPrivateProviderAuth } from "../lib/t3-upgrade-connect-hold.mjs";
import { bootIdentity, firstCommit, monotonicMs, newTrial, protectionPlan, protectOriginal, readCommit, readTrial, remainingTrial, startupIssue, trialMs, validateCommit } from "../lib/t3-upgrade-trial.mjs";
import { readUnitBinding } from "../lib/t3-upgrade-unit-base.mjs";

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
  expect: "0.1.18", healthExpect: "0.1.18", oldVersion: "0.1.17", minFree: 40e9, reserve: 20e9, pi: true,
  piProvider: "pilot-pi", piModel: "opencode-go/iceman-contributor-free", piProject: HOME + "/workspace/t3shepard",
  modelsStore: HOME + "/.pi/agent/models-store.json",
  idleMs: 30 * MIN, stopMs: 3 * MIN, copyMs: 25 * MIN, upMs: 15 * MIN, rollbackStartMs: 5 * MIN, helperMs: 6 * MIN,
});
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const rehearsal = args.includes("--rehearsal");
const modes = args.filter(arg => arg !== "--rehearsal");
const [mode] = modes;
const argc = mode === "--trial-expired" ? 2 : 1;
if (modes.length !== argc || args.length !== argc + Number(rehearsal) ||
    !["--preflight", "--run", "--recover", "--commit", "--trial-expired", "--guard-start", "--rearm"].includes(mode) ||
    (mode === "--trial-expired" && !/^[a-f0-9-]{36}$/.test(modes[1]))) {
  console.error("usage: t3-upgrade-0118.mjs [--rehearsal] --preflight|--run|--recover|--commit"); process.exit(2);
}

// Rehearsal takes T3U_* overrides; it must not reach live state.
const C = { ...LIVE };
// The one live knob: the up-check limit (start + migration + checks), 15 to 30 minutes, for a slow
// migration of the 14 GB database. Set T3_UPGRADE_UP_MINUTES in a unit drop-in if the VP chooses so.
if (["--run", "--commit", "--preflight"].includes(mode) && process.env.T3_UPGRADE_UP_MINUTES !== undefined) {
  const minutes = Number(process.env.T3_UPGRADE_UP_MINUTES);
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 30) { console.error("t3-upgrade-0118: T3_UPGRADE_UP_MINUTES must be 15..30"); process.exit(8); }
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
// ExecStopPost sees the ExecStart service result. A lock/usage refusal hasn't
// acquired ownership of this upgrade and must not change either timer.
if (mode === "--rearm" && process.env.EXIT_CODE === "exited" && process.env.EXIT_STATUS === "2") {
  console.log("t3-upgrade-0118: refused run did not own rearm"); process.exit(0);
}
const LOCK = rehearsal ? join(C.backupRoot, ".t3-upgrade-0118.lock") : restartLockPath(process.env.XDG_RUNTIME_DIR);
let releaseLock;
if (!["--preflight", "--guard-start"].includes(mode)) {
  try { releaseLock = acquireRestartLock(LOCK, { wait: mode === "--trial-expired", waitMs: mode === "--rearm" ? MIN : 0 }); }
  catch (error) { console.error("t3-upgrade-0118: " + error.message); process.exit(2); }
  if (!releaseLock) {
    if (mode === "--rearm") {
      console.error("t3-upgrade-0118: re-arm lock still held after 60 seconds. Run: cd ~/workspace/t3shepard-current && node scripts/t3-upgrade-0118.mjs --rearm");
      process.exit(9);
    }
    console.error("t3-upgrade-0118: restart/upgrade lock held; refused"); process.exit(2);
  }
}

const userdata = join(C.home, "userdata");
const newTarget = join(C.runtimeNew, "t3");
const journalDir = join(C.backupRoot, upgradeJournal);
const phasePath = join(journalDir, "phase.json");
const trialPath = join(journalDir, "trial.json");
const commitPath = join(journalDir, "commit.json");
const commitIntentPath = join(journalDir, "commit-intent.json");
const expiryUnit = rehearsal ? C.unit.replace(/\.service$/, "") + "-expiry" : "t3shepherd-upgrade-0118-expiry";
const getBoot = () => rehearsal && process.env.T3U_BOOT_FILE ? readFileSync(process.env.T3U_BOOT_FILE, "utf8").trim() : bootIdentity();
const readTopology = () => topology(C.home, C.link, C.oldTarget, newTarget);
const sh = (file, argv, timeoutMs) => spawnSync(file, argv, { encoding: "utf8", timeout: Math.max(1_000, timeoutMs), killSignal: "SIGKILL" });
function authorization(path, { reference, serving = false, connect, timeout = 30_000 } = {}) {
  const args = [join(here, "auth-check.sh"), "--userdata", path];
  if (reference) args.push("--reference-userdata", reference);
  if (serving) {
    args.push("--port", new URL(C.descriptor).port);
    const cookieFile = rehearsal ? process.env.T3U_COOKIE_FILE : process.env.T3_UPGRADE_COOKIE_FILE;
    if (cookieFile) args.push("--cookie-file", cookieFile);
    if (connect) args.push("--connect-state", connect);
  }
  const r = sh("/bin/sh", args, timeout);
  const lines = String(r.stdout ?? "").trim().split("\n");
  for (const line of lines) if (line) log(line);
  return { ok: r.status === 0, linked: lines.includes("T3 Connect linked: YES") };
}
const checkAuthorization = (...args) => authorization(...args).ok;
const systemctl = (...argv) => sh("systemctl", ["--user", ...argv], 60_000);
let originalBinding;
function verifyUnitBinding() {
  const binding = readUnitBinding(systemctl, { unit: C.unit, home: C.home, link: C.link, descriptor: C.descriptor,
    guardScript: fileURLToPath(import.meta.url),
    rehearsalDriver: rehearsal ? join(here, "t3-upgrade-0118-rehearsal-fixture.py") : undefined });
  if (originalBinding && JSON.stringify(binding) !== originalBinding) throw new Error("effective T3 unit startup binding changed");
  originalBinding ??= JSON.stringify(binding);
  return binding;
}
// Forward-path cancellation (Codex F4): a fatal signal only sets `cancelled` and aborts the forward
// waits; the ONE control flow then runs the rollback. The forward path checks after every await (and
// yields to deliver pending signals) before any link switch or start.
let cancelled = null;
const forwardAbort = new AbortController();
const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) { resolve(); return; }
  const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", finish); resolve(); };
  const timer = setTimeout(finish, Math.max(0, ms));
  signal?.addEventListener("abort", finish, { once: true });
});
const checkpoint = async () => { await new Promise(resolve => setImmediate(resolve)); if (cancelled) throw new Error("cancelled by " + cancelled); };
// Rehearsal can pause at more than one boundary: the harness hashes files while stopped and
// releases that point, or kills this exact process. SIGTERM can wake a forward pause.
async function pauseAt(name, signal) {
  if (!rehearsal || !process.env.T3U_HANG?.split(",").includes(name)) return;
  const release = process.env.T3U_RELEASE_DIR && join(process.env.T3U_RELEASE_DIR, name);
  log("rehearsal: paused at " + name + " [gate]");
  while (!signal?.aborted && !(release && existsSync(release))) await sleep(100);
}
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
    await sleep(Math.min(rehearsal ? 250 : 5_000, left(deadline)), signal);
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
async function preflight() {
  const problems = [];
  if ([expiryTimer, expiryService].some(unit => expiryFragment(unit) || entry(expiryFile(unit))))
    problems.push("stale trial expiry unit; run --recover before trying another activation");
  try { log("verified logical userdata path: " + verifyUnitBinding().userdata); }
  catch (error) { problems.push(error.message); }
  if (!rehearsal) {
    if (!isAbsolute(process.env.T3_UPGRADE_COOKIE_FILE ?? "")) problems.push("set T3_UPGRADE_COOKIE_FILE to the absolute path of the approved private browser cookie file");
    try {
      const { normal, upgrade, problems: conflicts } = upgradeTimerPreflight(systemctl);
      log(describeTimer(normal));
      log(describeTimer(upgrade));
      problems.push(...conflicts);
    } catch (error) { problems.push("timer preflight: " + error.message); }
  }
  try {
    const reason = unresolvedUpgrade(C.backupRoot, C.home, C.link);
    if (reason) problems.push(reason + "; run --recover first");
  } catch (error) { problems.push("upgrade journal: " + error.message); }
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
  let bytes = 0, free = 0;
  try {
    const layout = readTopology();
    if (!["real", "old"].includes(layout.selected) || layout.bin !== C.oldTarget ||
        layout.candidateExists || layout.partialExists) throw new Error("expected the original pair and vacant candidate slots");
    const plan = copyPlan(layout.original, { exclude: hideConnect });
    bytes = plan.bytes;
    protectionPlan(layout.original); // validate retention eligibility before stopping anything
    verifyPrivateProviderAuth(layout.original);
    holdSnapshot(layout.original); // read/validate only the audited original inputs
    log("userdata copy is private; Connect files are held out before the candidate starts");
    const fs = statfsSync(C.home);
    free = fs.bavail * fs.bsize;
    const need = Math.max(C.minFree, bytes + C.reserve);
    if (free < need) problems.push("only " + (free / 1e9).toFixed(1) + " GB free, need " + (need / 1e9).toFixed(1) + " GB");
  } catch (error) { problems.push("userdata preflight: " + error.message); }
  if (!problems.length && !checkAuthorization(userdata, { serving: true, connect: "inspect" })) problems.push("read-only authorization/Connect preflight failed");
  return { ok: !problems.length, problems, free, bytes };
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
  catch (error) {
    if (error.code === "ENOENT" && !lstatSync("/proc/" + pid, { throwIfNoEntry: false })) throw error; // exited; no remaining fds
    return { safe: false, why: "cgroup unreadable" };
  }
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
  for (const dir of [userdata, userdata + ".0117", userdata + ".0118"]) {
    for (const name of sqliteTrio) {
      const info = entry(join(dir, name));
      if (info) inodes.add(info.dev + ":" + info.ino);
    }
  }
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
  while (left(deadline) > 0) { if (stopped()) return true; await sleep(rehearsal ? 250 : 2_000); }
  return stopped();
}
// Re-sample a noisy /proc scan without issuing another stop. An active unit, or
// inability to prove the stopped state within the existing budget, fails closed.
async function confirmStopped(deadline, signal) {
  while (left(deadline) > 0 && !signal?.aborted) {
    if (stopped()) return true;
    if (!["inactive", "failed"].includes(show("ActiveState"))) return false;
    await sleep(Math.min(rehearsal ? 250 : 2000, left(deadline)), signal);
  }
  return false;
}
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
const operatorCommand = "cd " + quote(dirname(here)) + " && node scripts/t3-upgrade-0118.mjs" + (rehearsal ? " --rehearsal" : "");
const recoveryCommand = operatorCommand + " --recover";
const commitCommand = operatorCommand + " --commit";
const desktopNote = join(C.desktop, "T3-UPGRADE-0118-IN-PROGRESS.txt");
const rearmError = "Run: systemctl --user enable --now " + plannedTimer;

function ensureJournal() {
  mkdirSync(C.backupRoot, { mode: 0o700, recursive: true });
  if (!entry(journalDir)) { mkdirSync(journalDir, { mode: 0o700 }); syncPath(C.backupRoot); }
  if (!entry(journalDir)?.isDirectory()) throw new Error("upgrade journal is not a real directory");
}
function phase(name, details = {}) {
  const journal = phasePath;
  const now = new Date().toISOString();
  if (rehearsal && process.env.T3U_FAULT === "journal-" + name) {
    // Inject a real short first write followed by zero progress. The previous
    // journal must remain intact, and the next forward operation must not run.
    let first = true;
    durableJson(journal, { phase: name, at: now }, (fd, buf, offset, count) => {
      if (!first) return 0;
      first = false;
      return writeSync(fd, buf, offset, Math.min(7, count));
    });
  } else durableJson(journal, { phase: name, at: now, ...details });
  log("phase " + name);
}
function readPhase() {
  if (!entry(phasePath)?.isFile()) throw new Error("missing or invalid upgrade phase");
  let saved;
  try { saved = JSON.parse(readFileSync(phasePath, "utf8")); }
  catch { throw new Error("invalid upgrade phase JSON"); }
  if (typeof saved?.phase !== "string") throw new Error("invalid upgrade phase");
  return saved;
}
const phaseOrNull = () => { try { return readPhase(); } catch { return null; } };
const forwardPhase = saved => ["commit-restoring", "commit-ready", "committed"].includes(saved?.phase);
function hasForwardBoundary(saved = phaseOrNull()) {
  const old = entry(userdata + ".0117");
  return !!entry(commitPath) || forwardPhase(saved) ||
    !!(old?.isDirectory() && !(old.mode & 0o222) && entry(userdata + ".0118")?.isDirectory());
}
const expiryTimer = expiryUnit + ".timer", expiryService = expiryUnit + ".service";
const expiryInstallFlags = rehearsal ? ["--runtime"] : [];
const expiryFile = unit => join(journalDir, unit);
const expiryFragment = unit => {
  const path = systemctl("show", unit, "-p", "FragmentPath", "--value").stdout?.trim();
  return path ? real(path) : "";
};
const ownExpiryUnit = unit => expiryFragment(unit) === real(expiryFile(unit));
const timerActive = () => systemctl("is-active", "--quiet", expiryTimer).status === 0;
const timerEnabled = () => systemctl("is-enabled", expiryTimer).stdout?.trim() === (rehearsal ? "enabled-runtime" : "enabled");
function cancelExpiry() {
  if (![expiryTimer, expiryService].some(unit => entry(expiryFile(unit)))) return;
  let ok = true;
  if (ownExpiryUnit(expiryTimer)) {
    ok = systemctl("stop", expiryTimer).status === 0;
    systemctl("clean", "--what=state", expiryTimer); // remove the Persistent=true stamp where supported
    ok = systemctl("disable", ...expiryInstallFlags, expiryTimer).status === 0 && ok;
  }
  // Do not stop the expiry service: this may be its own rollback callback.
  if (ownExpiryUnit(expiryService))
    ok = systemctl("disable", ...expiryInstallFlags, expiryService).status === 0 && ok;
  if (!ok || timerActive() || timerEnabled()) {
    log("deadline timer could not be cancelled; its callback checks the durable state under the lock");
    return;
  }
  for (const unit of [expiryTimer, expiryService]) if (entry(expiryFile(unit))) unlinkSync(expiryFile(unit));
  syncPath(journalDir);
}
// Quote unit-file literals, independently of shell syntax. The ExecStart ':'
// prefix disables systemd's $ expansion; doubled '%' escapes unit specifiers.
const unitLiteral = value => JSON.stringify(value.replaceAll("%", "%%"));
function scheduleExpiry(trial) {
  if ([expiryTimer, expiryService].some(unit => expiryFragment(unit) || entry(expiryFile(unit))))
    throw new Error("trial expiry unit already exists");
  const delay = remainingTrial(trial, getBoot());
  if (delay <= 0) throw new Error("trial deadline already elapsed");
  const forwarded = rehearsal ? Object.keys(LIVE).map(key => "T3U_" + key.replace(/[A-Z]/g, c => "_" + c).toUpperCase())
    .concat(["T3U_BOOT_FILE", "T3U_COOKIE_FILE"]) : ["T3_UPGRADE_COOKIE_FILE"];
  const assignments = forwarded.filter(key => process.env[key] !== undefined).map(key => "Environment=" + unitLiteral(key + "=" + process.env[key]));
  const command = [process.execPath, fileURLToPath(import.meta.url), ...(rehearsal ? ["--rehearsal"] : []), "--trial-expired", trial.id];
  const calendar = new Date(trial.expiresAt).toISOString().replace("T", " ").replace("Z", " UTC");
  durableBytes(expiryFile(expiryService), Buffer.from([
    "[Unit]", "Description=T3 0.1.18 trial expiry recovery", "[Service]", "Type=oneshot",
    "TimeoutStartSec=infinity", "UMask=0077", ...assignments, "ExecStart=:" + command.map(unitLiteral).join(" "), "",
  ].join("\n")));
  durableBytes(expiryFile(expiryTimer), Buffer.from([
    "[Unit]", "Description=T3 0.1.18 trial rollback deadline", "[Timer]", "Unit=" + expiryService,
    "OnCalendar=" + calendar, "Persistent=true", "OnActiveSec=" + delay + "ms", "AccuracySec=1us",
    "[Install]", "WantedBy=timers.target", "",
  ].join("\n")));
  // Store the definitions in the durable journal and have systemd make its normal
  // persistent enablement links. Only disposable fixtures use runtime links.
  if (systemctl("link", ...expiryInstallFlags, expiryFile(expiryService)).status !== 0 ||
      systemctl("enable", "--now", ...expiryInstallFlags, expiryFile(expiryTimer)).status !== 0 ||
      !ownExpiryUnit(expiryTimer) || !ownExpiryUnit(expiryService) ||
      !timerEnabled() || !timerActive()) throw new Error("could not install and arm the independent trial deadline");
  log("persistent trial deadline armed until " + new Date(trial.expiresAt).toISOString());
}
function guardStart() {
  // Leave ordinary first-time installs and unrelated 0.1.17 operation alone.
  if (!entry(journalDir) && !entry(userdata + ".0117") && !entry(userdata + ".0118")) return 0;
  try {
    verifyUnitBinding();
    const t = readTopology(), saved = readPhase();
    const pair = ["old", "real"].includes(t.selected) && t.bin === C.oldTarget ? "old" :
      t.selected === "new" && t.bin === newTarget ? "new" : "mixed";
    const trial = pair === "new" ? readTrial(trialPath) : null;
    const fenced = hasForwardBoundary(saved);
    const fence = fenced ? (trial && entry(commitPath) ? readCommit(commitPath, trial) : { stage: "restoring" }) : null;
    const issue = startupIssue({ pair, phase: saved.phase, trial, fence, boot: getBoot(), timerActive: !fenced && pair === "new" && timerActive() && timerEnabled() });
    if (issue) throw new Error(issue);
    if (pair === "new" && !fenced) verifyPrivateProviderAuth(userdata);
    if (pair === "new" && !checkAuthorization(userdata, { reference: t.old }))
      throw new Error("candidate environment identity/signing key changed");
    return 0;
  } catch (error) {
    log("T3 startup refused: " + error.message + ". Continue: " + (hasForwardBoundary() ? commitCommand : recoveryCommand));
    return 1;
  }
}
const fault = name => {
  if (rehearsal && process.env.T3U_FAULT?.split(",").includes(name)) throw new Error("injected rehearsal fault: " + name);
};
const forwardStep = async name => { await pauseAt(name, forwardAbort.signal); await checkpoint(); };
function assertPair(version) {
  const t = readTopology();
  const ok = version === "old" ? ["real", "old"].includes(t.selected) && t.bin === C.oldTarget :
    t.selected === "new" && t.bin === newTarget;
  if (!ok) throw new Error("userdata and binary selectors are not the verified " + version + " pair");
  return t;
}
function note(text) {
  try { writeFileSync(desktopNote, text + "\n", { mode: 0o600 }); }
  catch (error) { log("desktop recovery note failed: " + error.message); }
}
async function startOld() {
  if (hasForwardBoundary()) throw new Error("forward-only commit started; the original credentials may be stale");
  verifyUnitBinding();
  assertPair("old");
  if (rehearsal && process.env.T3U_FAIL_OLD_START === "1") throw new Error("injected rehearsal fault: 0.1.17 start");
  phase("rollback-starting");
  if (systemctl("start", C.unit).status !== 0) throw new Error("0.1.17 start failed");
  await pauseAt("rollback-started");
  if (!(await waitVersion(C.oldVersion, Date.now() + C.rollbackStartMs)).ok) throw new Error("0.1.17 is not answering");
  verifyUnitBinding();
  if (!checkAuthorization(userdata, { serving: true })) throw new Error("0.1.17 authorization check failed");
}

// Recovery trusts topology, not journal contents. When interrupting recovery, the
// installed signal handler only records the signal; this one flow completes or alerts.
async function restoreOld(why) {
  if (hasForwardBoundary()) {
    log("recovery refused: forward-only commit has begun; the originals' credentials may be stale. Continue: " + commitCommand);
    return 2;
  }
  try {
    let t = readTopology();  // refuse an unexpected layout before any stop or relink
    verifyUnitBinding();
    ensureJournal();
    if (["real", "old"].includes(t.selected) && t.bin === C.oldTarget && ["active", "activating"].includes(show("ActiveState"))) {
      if ((await waitVersion(C.oldVersion, Date.now() + C.rollbackStartMs)).ok) {
        if (!checkAuthorization(userdata, { serving: true })) throw new Error("0.1.17 authorization check failed");
        phase("rolled-back");
        cancelExpiry();
        log("0.1.17 already answering on originals; nothing stopped or switched");
        return 0;
      }
    }
    // A broken journal must not prevent recovery of the positively identified old
    // slot. Planned restart still fails closed on the nonterminal/invalid journal.
    try { phase("rollback"); } catch (error) { log("could not record rollback phase: " + error.message); }
    await pauseAt("rollback");
    formerMainPid = Number(show("MainPID")) || formerMainPid;
    let proven = stopped() || await stopUnit(C.stopMs);
    if (!proven) {
      systemctl("kill", "-s", "KILL", C.unit);
      proven = await stopUnit(rehearsal ? C.stopMs : MIN);
    }
    if (!proven) throw new Error("cannot prove T3 stopped; no selectors changed");
    await pauseAt("rollback-stopped");
    t = readTopology();
    if (t.selected === "missing" || t.selected === "new") {
      fault("rollback-data");
      selectLink(userdata, "userdata.0117", t.selected === "missing" ? null : "userdata.0118");
    }
    await pauseAt("rollback-data-selected");
    fault("rollback-binary");
    if (!(await confirmStopped(Date.now() + C.stopMs))) throw new Error("lost stop proof before restoring the binary selector");
    selectLink(C.link, C.oldTarget, t.bin);
    await pauseAt("rollback-binary-selected");
    await startOld();
    phase("rolled-back");
    cancelExpiry();
    await pauseAt("rolled-back");
    note("T3 0.1.17 is running on its original userdata. Candidate files, if any, were retained.");
    return 0;
  } catch (error) {
    await alert("T3 upgrade " + why + " could not restore/verify 0.1.17: " + error.message + ". Recovery: " + recoveryCommand);
    return 9;
  }
}

async function rearmPlannedTimer(code) {
  try {
    const n = timerStatus(systemctl, plannedTimer), u = timerStatus(systemctl, upgradeTimer);
    if (n.enabled === "enabled" && n.active === "active" && n.next !== null && n.next > Date.now() &&
        u.enabled === "disabled" && u.active === "inactive" && u.next === null) {
      log("restart timers already restored; no timer operation needed");
      return code;
    }
  } catch { /* make and verify the safe state below */ }
  try {
    const normal = systemctl("enable", "--now", plannedTimer);
    const n = timerStatus(systemctl, plannedTimer);
    const enabled = systemctl("is-enabled", plannedTimer), active = systemctl("is-active", plannedTimer);
    if (normal.status !== 0 || enabled.status !== 0 || active.status !== 0 ||
        enabled.stdout.trim() !== "enabled" || active.stdout.trim() !== "active" || n.next === null || n.next <= Date.now())
      throw new Error("normal timer not verified enabled/active with a future elapse");
    const own = systemctl("disable", "--now", upgradeTimer);
    const u = timerStatus(systemctl, upgradeTimer);
    log(describeTimer(n)); log(describeTimer(u));
    if (own.status !== 0 || u.enabled !== "disabled" || u.active !== "inactive" || u.next !== null)
      throw new Error("one-shot not verified disabled/inactive with no elapse");
  } catch (error) {
    for (const timer of [plannedTimer, upgradeTimer]) {
      try { log(describeTimer(timerStatus(systemctl, timer))); } catch { log(timer + ": state unavailable"); }
    }
    await alert("T3 upgrade: timer cleanup failed (" + error.message + "). " + rearmError);
    return code === 0 || code === 8 ? 9 : code;
  }
  return code;
}

// Alerts are independent: one failing never blocks the others.
async function alert(text) {
  try { appendFileSync(join(C.desktop, "T3-DOWN-run-this-to-restore-0.1.17.txt"), new Date().toISOString() + " " + text + "\n", { mode: 0o600 }); log("desktop note appended"); } catch (error) { log("desktop note FAILED: " + error.message); }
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

async function upCheck(threadsBefore, migrationBefore, deadline) {
  const checks = [];
  let failed;
  const up = await waitVersion(C.healthExpect, deadline, forwardAbort.signal);
  up.ok ? checks.push("version " + up.version, "DB migration " + migrationBefore + " -> " + lastMigration)
    : (failed = "version check (last " + (up.version || "no answer") + ")");
  await forwardStep("version-checked");
  if (!failed) {
    const threads = threadCount();
    checks.push("threads " + threads + " (before " + threadsBefore + ")");
    if (threads < threadsBefore) failed = "thread count";
    await forwardStep("threads-checked");
  }
  if (!failed) {
    let ok = false, tries = 0;
    while (!ok && tries < 3 && left(deadline) > 0) {
      tries++;
      ok = mcpCall(deadline);
      if (!ok) await sleep(Math.min(5000, left(deadline)), forwardAbort.signal);
      await checkpoint();
    }
    checks.push("MCP " + (ok ? "ok" : "FAILED") + " (" + tries + " tries)");
    if (!ok) failed = "MCP call";
    await forwardStep("mcp-checked");
  }
  if (!failed) {
    const pi = piTurn(deadline);
    checks.push("Pi " + (pi.ok ? "ok" : "FAILED") + " (" + pi.detail + ")");
    if (!pi.ok) failed = "Pi turn";
    await forwardStep("pi-checked");
  }
  log("checks: " + checks.join("; "));
  await forwardStep("checks-complete");
  if (failed || left(deadline) <= 0) throw new Error(failed || "up-check deadline expired");
  return { checks, version: up.version };
}

async function afterTrial(before, after, trial) {
  if (cancelled) return;
  let helpers = "not checked (rehearsal)";
  if (!rehearsal) {
    try {
      const states = await readHelperStates(C.deskData);
      helpers = states.map(({ name, ok, reason }) => name + " " + (ok ? "reconnected" : "NOT reconnected (" + reason + ")")).join("; ");
    } catch { helpers = "unreadable"; }
  }
  log("TRIAL healthy, Connect/Antigravity held; expires " + new Date(trial.expiresAt).toISOString() + "; helpers: " + helpers);
  await tell("T3 trial " + before.version + " -> " + after.version + " (#594), Connect and Antigravity held. " +
    "Checks: " + after.checks.join("; ") + ". Helpers: " + helpers + ". Ends " + new Date(trial.expiresAt).toISOString() +
    " unless the VP commits. Commit: " + commitCommand + ". Recovery: " + recoveryCommand);
}

async function expire() {
  // A timer callback that raced a commit or a completed recovery is a no-op.
  if (hasForwardBoundary()) { log("trial expiry: forward-only commit already won; no rollback"); return 0; }
  const saved = readTrial(trialPath);
  if (saved.id !== modes[1] || !["trial-starting", "trial", "rollback", "rollback-starting"].includes(readPhase().phase)) {
    log("trial expiry: no matching active trial"); return 0;
  }
  const delay = remainingTrial(saved, getBoot());
  if (delay > 0) await sleep(delay);
  log("trial deadline elapsed without COMMIT");
  const code = await restoreOld("trial expiry");
  if (code === 0) await tell("T3 0.1.18 trial expired without VP COMMIT. Automatic rollback restored 0.1.17 on its original userdata.");
  return code;
}

async function commit() {
  const savedPhase = phaseOrNull();
  if (savedPhase?.phase === "rolled-back" && !hasForwardBoundary(savedPhase)) {
    log("COMMIT refused: the original 0.1.17 has already been recovered");
    return 2;
  }
  const t = assertPair("new");
  verifyUnitBinding();
  const trial = readTrial(trialPath);
  let fence = entry(commitPath) ? readCommit(commitPath, trial) : null;
  if (!fence && hasForwardBoundary(savedPhase)) {
    // One lost record never authorizes starting the original with stale trust.
    // Rebuild only from the matching receipt in a known forward-only phase.
    if (!forwardPhase(savedPhase)) throw new Error("forward-only state lacks a verified COMMIT receipt; do not restore 0.1.17");
    fence = validateCommit(savedPhase.fence, trial);
    if ((savedPhase.phase === "commit-restoring") !== (fence.stage === "restoring"))
      throw new Error("forward-only markers disagree; do not restore 0.1.17");
    durableJson(commitPath, fence);
  }
  if (fence?.stage === "restoring" && ["commit-ready", "committed"].includes(savedPhase?.phase))
    throw new Error("forward-only markers disagree; do not restore 0.1.17");
  const committedNote = () => note("T3 0.1.18 COMMITTED. Forward only. Read-only originals retained at " + t.old +
    " for at least seven days (through " + new Date(fence.retainUntil).toISOString() + ").");
  const alreadyCommitted = fence?.stage === "ready" && savedPhase?.phase === "committed";
  if (!rehearsal && !process.env.T3_UPGRADE_COOKIE_FILE) throw new Error("COMMIT requires T3_UPGRADE_COOKIE_FILE for authorization verification");
  if (!fence) {
    const saved = readPhase();
    if (saved.phase !== "trial" || !Number.isSafeInteger(saved.healthyAt)) throw new Error("no verified healthy trial to commit");
    const min = rehearsal ? Number(process.env.T3U_TRIAL_MIN_MS ?? 0) : 15 * MIN;
    if (monotonicMs() - saved.healthyAt < min) throw new Error("wait for at least 15 minutes of healthy trial observation");
    firstCommit(trial, getBoot()); // fail before stopping if the expiry window has closed
    protectionPlan(t.old);
    verifyConnectHold(t.old, t.candidate, trial.snapshot, true);
    formerMainPid = Number(show("MainPID")) || 0;
    const alreadyStopped = stopped();
    if (alreadyStopped || ["inactive", "failed", "deactivating"].includes(show("ActiveState"))) {
      // A stopped or stopping trial has no HTTP endpoint. Only resume a previously authorized
      // stop, not an unrelated outage. An intent never blocks rollback.
      readCommit(commitIntentPath, trial);
    } else {
      if (!checkAuthorization(userdata, { reference: t.old, serving: true, connect: "held" }))
        throw new Error("trial failed its authorization/Connect hold check before COMMIT");
      durableJson(commitIntentPath, firstCommit(trial, getBoot()));
    }
    try {
      if (!(alreadyStopped || await stopUnit(C.stopMs))) throw new Error("could not prove trial stopped for COMMIT");
      await pauseAt("commit-stopped");
      protectionPlan(t.old);
      verifyConnectHold(t.old, t.candidate, trial.snapshot, true);
      if (!checkAuthorization(userdata, { reference: t.old })) throw new Error("candidate identity changed during COMMIT shutdown");
      // Complete and verify all slow writes before deciding the winner. The last
      // clock sample under the common flock decides immediately before the rename.
      // Until that point a crash leaves only intent, so expiry can still roll back.
      const staged = { ...firstCommit(trial, getBoot()), continue: commitCommand };
      durableJson(commitIntentPath, staged);
      await pauseAt("commit-intent-durable");
      const sampled = rehearsal && process.env.T3U_COMMIT_CLOCK_FILE ? Number(readFileSync(process.env.T3U_COMMIT_CLOCK_FILE, "utf8")) : monotonicMs();
      if (!Number.isSafeInteger(sampled)) throw new Error("invalid COMMIT clock sample");
      firstCommit(trial, getBoot(), sampled);
      renameSync(commitIntentPath, commitPath);
      syncPath(journalDir);
      fence = readCommit(commitPath, trial);
    } catch (error) {
      if (entry(commitPath)) throw error;
      log("COMMIT refused before the forward-only fence: " + error.message);
      const code = await restoreOld("COMMIT before fence");
      return code === 0 ? 8 : code;
    }
    note("T3 0.1.18 COMMIT is forward-only; it includes a short second restart. Continue: " + commitCommand);
    log("COMMIT accepted; ordinary rollback is disabled. Performing a short second 0.1.18 restart.");
    await pauseAt("commit-fenced");
  }
  if (fence.stage === "restoring") {
    formerMainPid = Number(show("MainPID")) || 0;
    if (!(stopped() || await stopUnit(C.stopMs))) throw new Error("could not prove trial stopped before restoring its Connect files");
    phase("commit-restoring", { fence, continue: commitCommand });
    await pauseAt("commit-restoring");
    connectRelease(t.old, t.candidate, trial.snapshot);
    log("Connect files and settings restored byte-exact before restart");
    await pauseAt("commit-files-restored");
    protectOriginal(t.old);
    await pauseAt("commit-original-protected");
    fence = { ...fence, stage: "ready" };
    durableJson(commitPath, fence);
  }
  assertPair("new");
  verifyUnitBinding();
  if (!checkAuthorization(userdata, { reference: t.old })) throw new Error("candidate identity changed before forward continuation");
  if (!alreadyCommitted) {
    phase("commit-ready", { fence, continue: commitCommand });
    await pauseAt("commit-ready");
  }
  const deadline = Date.now() + C.upMs;
  if (!["active", "activating"].includes(show("ActiveState"))) {
    if (!(await confirmStopped(Math.min(deadline, Date.now() + C.stopMs)))) throw new Error("could not prove the committed T3 unit stopped");
    if (!checkAuthorization(userdata, { reference: t.old, timeout: left(deadline) })) throw new Error("candidate identity changed before forward restart");
    if (systemctl("start", C.unit).status !== 0) throw new Error("committed 0.1.18 restart failed");
    if (alreadyCommitted) log("started the stopped committed 0.1.18 on its verified pair");
  }
  await pauseAt("commit-started");
  if (!(await waitVersion(C.expect, deadline)).ok) throw new Error("committed 0.1.18 is not answering");
  verifyUnitBinding();
  let authorized = false;
  do {
    authorized = checkAuthorization(userdata, { reference: t.old, serving: true,
      connect: alreadyCommitted ? "inspect" : trial.linked ? "linked" : "held", timeout: left(deadline) });
    if (!authorized && left(deadline) > 0) await sleep(Math.min(5000, left(deadline)));
  } while (!authorized && left(deadline) > 0);
  if (!authorized) throw new Error("committed Connect/browser authorization was not verified; do not re-link or roll back");
  if (alreadyCommitted) {
    cancelExpiry();
    committedNote();
    log("already committed; serving authorization verified without restoring settings or credentials again");
    return 0;
  }
  if (JSON.stringify(holdSnapshot(userdata).settings) !== JSON.stringify(trial.snapshot.settings))
    throw new Error("0.1.18 rewrote settings after the byte-exact restore; verify the version migration before handback");
  log("COMMIT settings still byte-identical after the 0.1.18 restart");
  await pauseAt("commit-verified");
  phase("committed", { fence });
  await pauseAt("commit-recorded");
  cancelExpiry();
  committedNote();
  log("COMMIT verified on 0.1.18; originals remain read-only");
  if (cancelled) return 0;
  if (entry(join(t.old, mainDb + "-wal"))?.size > 0) { log("quick_check skipped: original WAL preserved and nonempty"); return 0; }
  const qc = sh("nice", ["-n", "19", "ionice", "-c", "3", process.execPath, join(here, "t3-backup-quickcheck.mjs"), join(t.old, mainDb)], 90 * MIN);
  if (qc.status !== 0) {
    await alert("0.1.18 is committed, but quick_check of the original failed. Do not roll back.");
    return 10;
  }
  return 0;
}

let rearmNeeded = ["--recover", "--rearm", "--trial-expired", "--commit"].includes(mode);
async function run() {
  let prepared = false, mayHaveStopped = false, healthyTrial = false;
  try {
    const pre = await preflight();
    if (!pre.ok) {
      log("preflight failed: " + pre.problems.join("; ") + "; nothing changed");
      return 8;
    }
    rearmNeeded = true;
    await forwardStep("preflight-checked");
    let busy = [];
    for (const end = Date.now() + C.idleMs; ;) {
      try { busy = readRunningTurns(C.home); } catch { busy = [{ threadId: "unknown" }]; }
      if (!busy.length || Date.now() >= end) break;
      await sleep(Math.min(60_000, end - Date.now()), forwardAbort.signal);
      await checkpoint();
    }
    await forwardStep("idle-checked");
    const before = await waitVersion(C.oldVersion, Date.now() + 5 * MIN, forwardAbort.signal);
    await forwardStep("old-version-checked");
    if (!before.ok) { log("0.1.17 is not answering; nothing stopped or switched"); return 8; }
    const migrationBefore = lastMigration, threadsBefore = threadCount();
    const oldAuth = authorization(userdata, { serving: true, connect: "inspect" });
    if (!oldAuth.ok) { log("could not record the existing authorization/link state; nothing changed"); return 8; }
    await forwardStep("inventory-checked");
    ensureJournal();
    phase("prepared");
    prepared = true;
    note("T3 upgrade started. To recover the original 0.1.17, run:\n" + recoveryCommand);
    await forwardStep("journaled");
    if (!rehearsal) {
      const { problems } = upgradeTimerPreflight(systemctl);
      if (problems.length) { phase("aborted"); log(problems.join("; ") + "; nothing stopped or switched"); return 8; }
    }
    verifyUnitBinding();
    assertPair("old");
    formerMainPid = Number(show("MainPID")) || 0;
    mayHaveStopped = true;
    if (!(await stopUnit(C.stopMs))) {
      // Preserve the existing stop-proof contract: no selector change on an unproved stop.
      log("stop NOT proven; no selector changed");
      await startOld();
      phase("aborted");
      return 8;
    }
    phase("stopped");
    await forwardStep("stopped");

    let t = assertPair("old");
    protectionPlan(t.original);
    verifyPrivateProviderAuth(t.original);
    const snapshot = holdSnapshot(t.original); // post-shutdown credentials, not pre-shutdown token bytes
    const planned = copyPlan(t.original, { exclude: hideConnect });
    const fs = statfsSync(C.home);
    if (fs.bavail * fs.bsize < Math.max(C.minFree, planned.bytes + C.reserve)) throw new Error("insufficient space for the stopped userdata copy");
    if (t.candidateExists || t.partialExists) throw new Error("candidate slot or staging path already exists");
    if (t.selected === "real") {
      // This is the only operation on the old tree. Its contents and inode stay
      // together, including the original WAL. The gap is recoverable from topology.
      fault("directory-rename");
      if (entry(t.old)) throw new Error("original slot already exists");
      renameSync(t.current, t.old);
      syncPath(C.home);
      await forwardStep("directory-renamed");
      fault("initial-data-link");
      selectLink(t.current, "userdata.0117", null);
      t = assertPair("old");
    }
    phase("old-selected");
    await forwardStep("old-selected");

    const plan = copyPlan(t.old, { exclude: hideConnect });
    const copyDeadline = Date.now() + C.copyMs;
    phase("copying");
    await forwardStep("copy-start");
    fault("copy");
    await buildWorkingCopy(t.old, t.partial, plan, async (from, to) => {
      if (left(copyDeadline) <= 0) throw new Error("25-minute copy budget exhausted");
      const r = sh("cp", ["-a", "--reflink=auto", "--", from, to], left(copyDeadline));
      if (r.status !== 0) throw new Error("working copy failed for " + basename(from));
      await forwardStep("copy-entry");
    });
    await forwardStep("copy-end");
    verifyWorkingCopy(t.partial, plan);
    if (left(copyDeadline) <= 0) throw new Error("25-minute copy budget exhausted during verification");
    if (headerMagic(join(t.partial, mainDb)) !== "SQLite format 3\0") throw new Error("working DB header is not SQLite");
    if (!checkAuthorization(t.partial, { reference: t.old, timeout: left(copyDeadline) })) throw new Error("working copy changed environment identity or signing key");
    connectHold(t.old, t.partial, snapshot);
    log("Connect/Antigravity held on private copy; original authorization files unchanged");
    await forwardStep("copy-verified");
    if (entry(t.candidate)) throw new Error("candidate slot already exists");
    fault("publish-copy");
    renameSync(t.partial, t.candidate);
    syncPath(C.home);
    phase("copied");
    await forwardStep("copied");
    if (!rehearsal && await sha256(newTarget) !== C.binarySha256) throw new Error("new binary digest changed since preflight");
    await checkpoint();
    const duration = rehearsal ? Number(process.env.T3U_TRIAL_MS ?? trialMs) : trialMs;
    if (!Number.isSafeInteger(duration) || duration <= 0) throw new Error("invalid trial duration");
    const trial = newTrial(snapshot, oldAuth.linked, getBoot(), duration);
    durableJson(trialPath, trial);
    phase("trial-starting");
    scheduleExpiry(trial);
    await forwardStep("trial-armed");
    const upStart = Date.now(); // BEFORE the first activation link change
    const upDeadline = upStart + C.upMs;
    await checkpoint();
    if (!(await confirmStopped(Math.min(upDeadline, Date.now() + C.stopMs), forwardAbort.signal))) throw new Error("lost stop proof before activation");
    await checkpoint();
    fault("activate-data");
    selectLink(userdata, "userdata.0118", "userdata.0117");
    await forwardStep("data-selected");
    fault("activate-binary");
    if (!(await confirmStopped(Math.min(upDeadline, Date.now() + C.stopMs), forwardAbort.signal))) throw new Error("lost stop proof before switching the binary");
    await checkpoint();
    selectLink(C.link, newTarget, C.oldTarget);
    await forwardStep("binary-selected");
    verifyUnitBinding();
    assertPair("new");
    if (!(await confirmStopped(Math.min(upDeadline, Date.now() + C.stopMs), forwardAbort.signal))) throw new Error("lost stop proof before starting 0.1.18");
    await checkpoint();
    if (left(upDeadline) <= 0) throw new Error("up-check deadline expired before start");
    fault("new-start");
    if (systemctl("start", C.unit).status !== 0) throw new Error("0.1.18 start failed");
    await forwardStep("started");
    fault("after-start");
    const after = await upCheck(threadsBefore, migrationBefore, upDeadline);
    log("logical userdata path unchanged after start: " + verifyUnitBinding().userdata);
    verifyConnectHold(t.old, userdata, snapshot, true);
    if (left(upDeadline) <= 0 || !checkAuthorization(userdata, { reference: t.old, serving: true, connect: "held", timeout: left(upDeadline) }))
      throw new Error("0.1.18 did not pass the read-only authorization/Connect hold check");
    await forwardStep("authorization-checked");
    if (left(upDeadline) <= 0) throw new Error("authorization check exceeded the up-check deadline");
    if (remainingTrial(trial, getBoot()) <= 0) throw new Error("trial deadline elapsed during activation");
    phase("trial", { healthyAt: monotonicMs() });
    healthyTrial = true;
    note("T3 0.1.18 is in TRIAL until " + new Date(trial.expiresAt).toISOString() + ". Recovery: " + recoveryCommand + ". VP-only COMMIT: " + commitCommand);
    await pauseAt("trial", forwardAbort.signal);
    await afterTrial(before, after, trial);
    return 0;
  } catch (error) {
    if (healthyTrial) { log("post-trial notification interrupted/failed: " + error.message); return 0; }
    const why = cancelled ? "after " + cancelled : error.message;
    if (!mayHaveStopped) {
      if (prepared) {
        phase("aborted");
        note("T3 upgrade aborted before stop. 0.1.17 remains on its original userdata.");
      }
      log("upgrade aborted before stop: " + why);
      return 8;
    }
    log("ROLLBACK: " + why);
    const code = await restoreOld("rollback (" + why + ")");
    if (code === 0) { await tell("T3 upgrade NOT done: " + why + ". 0.1.17 restarted on the originals."); return 8; }
    return code;
  }
}

async function main() {
  if (mode === "--guard-start") return guardStart();
  if (mode === "--preflight") {
    const pre = await preflight();
    try { const report = []; holders(report); log("unreadable processes: " + (report.join("; ") || "none")); }
    catch (error) { log("stop proof would currently refuse: " + error.message); }
    log("preflight " + (pre.ok ? "OK" : "FAILED: " + pre.problems.join("; ")) + "; free " + (pre.free / 1e9).toFixed(1) + " GB; copy " + (pre.bytes / 1e9).toFixed(1) + " GB");
    return pre.ok ? 0 : 8;
  }
  // Installed immediately on acquiring ownership; retain through rollback, manual
  // recovery, postchecks and timer repair. Only the forward path is cancellable.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {
    if (cancelled) return;
    cancelled = signal;
    log("received " + signal + (["--recover", "--trial-expired"].includes(mode) ? "; finishing recovery or alerting with " + recoveryCommand :
      mode === "--commit" ? "; finishing commit or alerting with " + commitCommand : "; cancelling forward work only"));
    forwardAbort.abort();
  });
  let code = 9;
  try {
    if (mode === "--rearm") code = 0;
    else if (mode === "--recover") {
      log("RECOVER: " + recoveryCommand);
      code = await restoreOld("manual recovery");
      if (code === 2) rearmNeeded = false;
    } else if (mode === "--trial-expired") code = await expire();
    else if (mode === "--commit") code = await commit();
    else code = await run();
  } catch (error) {
    await alert("T3 upgrade failure: " + error.message + ". Continue: " + (hasForwardBoundary() ? commitCommand : recoveryCommand));
  } finally {
    if (rearmNeeded && !rehearsal) code = await rearmPlannedTimer(code);
    releaseLock();
  }
  return code;
}

process.exitCode = await main();
