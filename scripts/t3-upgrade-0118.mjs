#!/usr/bin/env node
// One-time T3 0.1.17 -> 0.1.18 upgrade, 2026-12-26 23:00 PST (#594). Runs OUTSIDE T3 from its own
// user unit. SWAP design: after a proven stop (and a WAL checkpoint so the WAL is empty) the ORIGINAL
// state files are RENAMED into a new backup folder (instant, never touched again) and a working COPY is made for
// 0.1.18; a rollback renames the working copy aside and the originals back. Nothing is ever deleted;
// on any doubt 0.1.17 is started again on the original files.
//   node scripts/t3-upgrade-0118.mjs --preflight          read only (22:15)
//   node scripts/t3-upgrade-0118.mjs --run                the upgrade (23:00 timer)
//   node scripts/t3-upgrade-0118.mjs --rehearsal --run    throwaway unit from T3U_* env; live is refused
// Exit: 0 upgraded; 10 upgraded but the quick_check of the original (backup) database failed; 8 not
// upgraded, 0.1.17 running on the originals; 9 T3 down, stop not provable or rollback failed
// (notify-send + desktop file + issue comment); 2 refused, locked or bad usage.
// Worst case (step limits): preflight ~2, idle wait 30, 0.1.17 answering 5, stop 3, WAL checkpoint ~1,
// working copy 25, up-check 15 (version, threads, MCP, Pi <= 5, all inside it), rollback 9 (stop 3,
// kill + re-prove 1, renames, start 5) = 90 min (105 with T3_UPGRADE_UP_MINUTES=30). After a success
// the non-fatal helper check (<= 6 min) and the quick_check run with T3 already up.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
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
const mode = args.find(arg => arg === "--preflight" || arg === "--run");
if (!mode || args.some(arg => !["--preflight", "--run", "--rehearsal"].includes(arg))) { console.error("usage: t3-upgrade-0118.mjs [--rehearsal] --preflight|--run"); process.exit(2); }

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
  const liveHit = C.unit === LIVE.unit || realLink(C.link) === realLink(LIVE.link) || real(C.home) === real(LIVE.home) ||
    real(join(C.home, "userdata")) === real(join(LIVE.home, "userdata")) || real(C.backupRoot) === real(LIVE.backupRoot) ||
    liveOrigin(C.descriptor) || real(C.desktop) === real(LIVE.desktop) || (C.pi && real(C.piProject) === real(LIVE.piProject));
  if (liveHit) { console.error("t3-upgrade-0118: rehearsal refused: it names a live unit, link, home, backup root, desktop, project or port 3773"); process.exit(2); }
}
// ONE lock for every mutating run (live and rehearsal share it).
const LOCK = (process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid()) + "/t3-upgrade-0118.lock";
if (mode === "--run" && process.env.T3_UPGRADE_0118_LOCKED !== "1") {
  const locked = spawnSync("/usr/bin/flock", ["-n", LOCK, process.execPath, fileURLToPath(import.meta.url), ...args],
    { stdio: "inherit", env: { ...process.env, T3_UPGRADE_0118_LOCKED: "1" } });
  // The script itself exits 0, 2, 8 or 9; flock -n exits 1 when another run holds the lock.
  if (locked.status === 1) console.error("t3-upgrade-0118: another run holds " + LOCK);
  process.exit(locked.status === 1 || locked.status === null ? 2 : locked.status);
}

const userdata = join(C.home, "userdata");
const sh = (file, argv, timeoutMs) => spawnSync(file, argv, { encoding: "utf8", timeout: Math.max(1_000, timeoutMs), killSignal: "SIGKILL" });
const systemctl = (...argv) => sh("systemctl", ["--user", ...argv], 60_000);
const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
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
async function waitVersion(want, deadline) {
  let streak = 0, last = "";
  while (left(deadline) > 0) {
    last = await descriptorVersion(deadline);
    streak = sameVersion(last, want) ? streak + 1 : 0;
    if (streak >= 3) return { ok: true, version: last };
    await sleep(Math.min(5_000, left(deadline)));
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
    mkdirSync(C.backupRoot, { recursive: true, mode: 0o700 });
    if (statSync(C.backupRoot).dev !== statSync(userdata).dev) problems.push("backup root is not on the userdata filesystem (renames would not be atomic)");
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
const unitCgroup = () => systemctl("show", C.unit, "-p", "ControlGroup", "--value").stdout.trim();
function cgroupProcs(dir) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) count += cgroupProcs(join(dir, entry.name));
  const procs = join(dir, "cgroup.procs");
  if (existsSync(procs)) count += readFileSync(procs, "utf8").trim().split("\n").filter(Boolean).length;
  return count;
}
function unitCgroupEmpty() {
  const cg = unitCgroup();
  if (!cg) return true; // a stopped unit may have no cgroup at all
  const dir = join("/sys/fs/cgroup", cg);
  return !existsSync(dir) || cgroupProcs(dir) === 0;
}
const statFields = pid => { const s = readFileSync("/proc/" + pid + "/stat", "utf8"); return s.slice(s.lastIndexOf(")") + 2).split(" "); };
function unreadableIsSafe(pid, cg) {
  const fields = statFields(pid);
  if (fields[0] === "Z") return { safe: true, why: "zombie" };
  let path;
  try { path = readFileSync("/proc/" + pid + "/cgroup", "utf8").trim().split("\n").find(line => line.startsWith("0::"))?.slice(3); }
  catch { return { safe: false, why: "cgroup unreadable" }; }
  if (!path) return { safe: false, why: "cgroup unknown" };
  if (cg && (path === cg || path.startsWith(cg + "/"))) return { safe: false, why: "inside the T3 unit cgroup " + path };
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
  const uid = process.getuid(), cg = unitCgroup();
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
    const state = systemctl("is-active", C.unit).stdout.trim();
    const pid = systemctl("show", C.unit, "-p", "MainPID", "--value").stdout.trim();
    return (state === "inactive" || state === "failed") && pid === "0" && unitCgroupEmpty() && holders() === 0;
  } catch (error) { log("stop proof error: " + error.message); return false; }
}
async function stopUnit(ms) {
  const deadline = Date.now() + ms;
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
function recoveryCommand(dir, oldTarget) {
  const aside = [...ENTRIES, "statev2.sqlite-journal"].join(" ");
  return `flock -n "\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/t3-upgrade-0118.lock" sh -c 'systemctl --user stop ${C.unit}; ` +
    `case "$(systemctl --user show ${C.unit} -p ActiveState --value)" in inactive|failed) ;; *) echo "refused: T3 still active"; exit 1;; esac; ` +
    `if [ "$(systemctl --user show ${C.unit} -p MainPID --value)" != 0 ]; then echo "refused: T3 still has a main process"; exit 1; fi; ` +
    `cg=$(systemctl --user show ${C.unit} -p ControlGroup --value); if [ -n "$cg" ] && [ -n "$(cat "/sys/fs/cgroup$cg/cgroup.procs" 2>/dev/null)" ]; then echo "refused: processes left in the T3 cgroup"; exit 1; fi; ` +
    `cd ${userdata} || exit 1; if fuser -s ${STATE.join(" ")} 2>/dev/null; then echo "refused: a process still holds the database"; exit 1; fi; ` +
    `if [ ! -e "${dir}/userdata/statev2.sqlite" ]; then echo "refused: the originals are not in ${dir} (already restored?)"; exit 1; fi; ` +
    `for f in ${aside}; do if [ -e "$f" ] || [ -L "$f" ]; then mv -n "$f" "$f.failed-0118.$(date +%s)" || exit 1; fi; done; ` +
    `for f in ${ENTRIES.join(" ")}; do if [ -e "${dir}/userdata/$f" ]; then mv -n "${dir}/userdata/$f" "$f" || exit 1; fi; done; ` +
    `ln -s ${oldTarget} ${C.link}.recover-$$ && mv -T ${C.link}.recover-$$ ${C.link} && systemctl --user start ${C.unit}'`;
}

// Alerts are independent: one failing never blocks the others.
async function alert(text) {
  try { writeFileSync(join(C.desktop, "T3-DOWN-run-this-to-restore-0.1.17.txt"), text + "\n", { mode: 0o600 }); log("desktop note written"); } catch (error) { log("desktop note FAILED: " + error.message); }
  if (!rehearsal) {
    try { sh("notify-send", ["-u", "critical", "T3 upgrade 0.1.18: T3 needs attention", "See ~/Desktop/T3-DOWN-run-this-to-restore-0.1.17.txt"], 15_000); } catch (error) { log("notify-send FAILED: " + error.message); }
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
  const ok = r.status === 0 && left(deadline) > 0 && typeof json?.runId === "string" && json.runId !== "" && json.status === "completed" && /\bok\b/i.test(String(json.reply ?? ""));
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

  // WAL rule: with T3 stopped, fold a non-empty WAL into the database (one normal connection,
  // PRAGMA wal_checkpoint(TRUNCATE)) and require it empty before the swap; otherwise start 0.1.17.
  const walSize = () => lstatSync(join(userdata, "statev2.sqlite-wal"), { throwIfNoEntry: false })?.size ?? 0;
  if (walSize() > 0) {
    try {
      const db = new DatabaseSync(join(userdata, "statev2.sqlite"));
      try { db.exec("PRAGMA busy_timeout = 5000"); db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(); } finally { db.close(); }
    } catch (error) { log("WAL checkpoint failed: " + error.message); }
    log("WAL checkpoint done; WAL now " + walSize() + " bytes");
  }
  if (walSize() > 0) {
    systemctl("start", C.unit);
    const up = await waitVersion(C.oldVersion, Date.now() + C.rollbackStartMs);
    if (!up.ok) { await alert("T3 upgrade 0.1.18 NOT done (the WAL could not be emptied) and 0.1.17 is not answering. Nothing was renamed. Start it: systemctl --user start " + C.unit); return 9; }
    await tell("T3 upgrade 0.1.18 NOT done: the database WAL could not be emptied with T3 stopped. Nothing was renamed; 0.1.17 is running.");
    return 8;
  }

  // Swap: rename the originals into a new backup folder (same filesystem), then copy a working set.
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const dir = join(C.backupRoot, stamp), originals = join(dir, "userdata");
  const names = ENTRIES.filter(present);
  const moved = [];
  const WORKING = [...ENTRIES, "statev2.sqlite-journal"]; // every name a server can leave in userdata
  let manifest = { stamp, unit: C.unit, link: C.link, oldTarget: pre.target, versionBefore: before.version, migrationBefore, threadsBefore, originals: names };
  const save = () => { try { writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 }); } catch (error) { log("manifest write FAILED: " + error.message); } };
  const phase = name => { try { writeFileSync(join(dir, "phase"), name + " " + new Date().toISOString() + "\n", { mode: 0o600 }); } catch { /* logged below */ } log("phase " + name); };
  const fault = name => { if (rehearsal && process.env.T3U_FAULT === name) throw new Error("injected rehearsal fault: " + name); };

  // The one rollback for every failure after the first rename (checks, exceptions, signals): proven
  // stop (KILL the cgroup and re-prove), the whole working set aside (every allowlisted name that
  // exists now, also sidecars the new server created; originals that were never moved stay), the
  // originals back, the link back, 0.1.17 started and required to answer.
  let rolling = null;
  const rollback = (why, checks = []) => rolling ??= (async () => {
    log("ROLLBACK: " + why);
    phase("rollback");
    formerMainPid = Number(systemctl("show", C.unit, "-p", "MainPID", "--value").stdout.trim()) || formerMainPid;
    let proven = await stopUnit(3 * MIN);
    if (!proven) { systemctl("kill", "-s", "KILL", C.unit); proven = await stopUnit(1 * MIN); }
    if (!proven) {
      manifest.outcome = "ROLLBACK NOT STARTED: stop not provable after KILL (" + why + ")"; save();
      await alert("T3 upgrade 0.1.18 FAILED (" + why + ") and the stop could not be proven, so NOTHING was renamed. Originals are safe in " + originals + "." + (manifest.recovery ? " When T3 is stopped: " + manifest.recovery : ""));
      return 9;
    }
    const missing = moved.filter(name => !lstatSync(join(originals, name), { throwIfNoEntry: false }));
    if (missing.length) {
      manifest.outcome = "ROLLBACK NOT STARTED: originals missing from " + originals + ": " + missing.join(" "); save();
      await alert("T3 upgrade 0.1.18 FAILED (" + why + ") and the originals are incomplete in " + originals + " (" + missing.join(" ") + "); nothing was renamed. T3 is stopped.");
      return 9;
    }
    // Rehearsal-only: a sidecar the new server might leave behind after a KILL must be set aside too.
    if (rehearsal && process.env.T3U_FAULT === "sidecar") writeFileSync(join(userdata, "statev2.sqlite-wal"), "leftover frames");
    const neverMoved = names.filter(name => !moved.includes(name));
    try {
      for (const name of WORKING) if (!neverMoved.includes(name) && present(name)) log("aside: " + basename(aside(join(userdata, name))));
      for (const name of moved) renameSync(join(originals, name), join(userdata, name));
      relink(pre.target);
    } catch (error) {
      manifest.outcome = "ROLLBACK FAILED: " + error.message; save();
      await alert("T3 upgrade 0.1.18 FAILED (" + why + ") and the rollback rename failed (" + error.message + ")." + (manifest.recovery ? " Restore: " + manifest.recovery : ""));
      return 9;
    }
    phase("originals-back");
    systemctl("start", C.unit);
    const old = await waitVersion(C.oldVersion, Date.now() + C.rollbackStartMs);
    manifest.outcome = old.ok ? "rolled back after " + why : "DOWN after the rollback (" + why + ")"; save();
    phase(old.ok ? "rolled-back" : "down");
    if (!old.ok) { await alert("T3 upgrade 0.1.18 FAILED (" + why + "); originals are back but 0.1.17 is not answering. Try: systemctl --user restart " + C.unit); return 9; }
    await tell(["T3 upgrade 0.1.18 NOT done (" + why + "), ROLLED BACK: " + old.version + " is running on the original files.",
      ...(checks.length ? ["Checks: " + checks.join("; ") + "."] : []), "The 0.1.18 working set, if any, is kept as *.failed-0118 in " + userdata + "."].join("\n"));
    return 8;
  })();

  try {
    mkdirSync(dir, { mode: 0o700 });
    mkdirSync(originals, { mode: 0o700 });
    logFile = join(dir, "upgrade.log");
    for (const line of pending.splice(0)) appendFileSync(logFile, line + "\n");
  } catch (error) {
    log("backup folder could not be created: " + error.message + "; nothing renamed");
    systemctl("start", C.unit);
    const up = await waitVersion(C.oldVersion, Date.now() + C.rollbackStartMs);
    if (!up.ok) { await alert("T3 upgrade 0.1.18 NOT done (backup folder) and 0.1.17 is not answering. Nothing was renamed. Start it: systemctl --user start " + C.unit); return 9; }
    await tell("T3 upgrade 0.1.18 NOT done: the backup folder could not be created. Nothing was renamed; 0.1.17 is running.");
    return 8;
  }
  // From the first rename on, any exception or termination signal runs the rollback.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => { rollback("signal " + signal).then(code => process.exit(code)); });
  try {
    phase("swapping");
    for (const name of names) { renameSync(join(userdata, name), join(originals, name)); moved.push(name); }
    if (!names.every(name => lstatSync(join(originals, name), { throwIfNoEntry: false }))) return await rollback("originals not all in the backup folder");
    manifest.recovery = recoveryCommand(dir, pre.target);
    save();
    phase("swapped");
    const copyDeadline = Date.now() + C.copyMs, copyStart = Date.now();
    let bytes = 0;
    try {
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
      if (!rehearsal && await sha256(join(C.runtimeNew, "t3")) !== C.binarySha256) throw new Error("new binary sha256 changed since preflight");
    } catch (error) { return await rollback("working copy failed: " + error.message); }
    manifest.copy = { bytes, ms: Date.now() - copyStart }; save();
    phase("copied");
    log("working copy ok: " + (bytes / 1e9).toFixed(1) + " GB in " + (manifest.copy.ms / MIN).toFixed(1) + " min");

    // Switch, start, bounded up-check (one absolute deadline for every check).
    fault("link");
    relink(join(C.runtimeNew, "t3"));
    phase("linked");
    systemctl("start", C.unit);
    phase("started");
    const upDeadline = Date.now() + C.upMs, upStart = Date.now();
    const checks = [];
    let failed = "";
    const up = await waitVersion(C.healthExpect, upDeadline);
    checks.push("version " + (up.ok ? up.version : "NOT " + C.healthExpect + " (" + (up.version || "no answer") + ")") + " after " + ((Date.now() - upStart) / MIN).toFixed(1) + " min");
    if (!up.ok) failed = "version check";
    manifest.migrationAfter = up.ok ? lastMigration : null;
    if (up.ok) checks.push("DB migration " + migrationBefore + " -> " + manifest.migrationAfter);
    if (!failed) { let n = -1; try { n = threadCount(); } catch { /* unreadable */ } checks.push("threads " + n + " (before " + threadsBefore + ")"); if (n < threadsBefore) failed = "thread count"; }
    if (!failed) {
      // team-mcp gives its descriptor read only 4 s; under load that can miss once, so up to 3 tries.
      let ok = false, tries = 0;
      while (!ok && tries < 3 && left(upDeadline) > 0) { tries++; ok = mcpCall(upDeadline); if (!ok) await sleep(Math.min(5_000, left(upDeadline))); }
      checks.push("MCP " + (ok ? "ok" : "FAILED") + " (" + tries + " tries)"); if (!ok) failed = "MCP call";
    }
    if (!failed) { const pi = piTurn(upDeadline); checks.push("Pi " + (pi.ok ? "ok" : "FAILED") + " (" + pi.detail + ")"); if (!pi.ok) failed = "Pi turn"; }
    if (!failed && left(upDeadline) < 0) failed = "up-check deadline";
    manifest.checks = checks; save();
    log("checks: " + checks.join("; "));
    if (failed) return await rollback(failed, checks);
    manifest.outcome = "upgraded"; save();
    phase("upgraded");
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
  if (!rehearsal) {
    const r = systemctl("enable", "--now", C.plannedTimer);
    log("planned-restart timer " + (r.status === 0 ? "re-enabled" : "could NOT be re-enabled: run systemctl --user enable --now " + C.plannedTimer));
    systemctl("disable", C.ownTimer);
  }
  process.exitCode = code;
}
