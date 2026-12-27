import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";

export const plannedUnit = "t3shepherd-planned-t3-restart.service";
export const plannedTimer = "t3shepherd-planned-t3-restart.timer";
export const upgradeTimer = "t3shepherd-upgrade-0118.timer";
export const upgradeJournal = "userdata-0118";
const finished = new Set(["aborted", "rolled-back", "committed"]);
const regular = path => lstatSync(path, { throwIfNoEntry: false });

export function restartLockPath(runtimeDir) {
  return join(runtimeDir || `/run/user/${process.getuid()}`, "t3-upgrade-0118.lock");
}

// flock is on the inherited open description, not the child PID. Keep the fd until the
// caller finishes; never unlink the path, which could give two processes different locks.
export function acquireRestartLock(path, { wait = false, waitMs = 0 } = {}) {
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid()) throw new Error("unsafe restart lock: " + path);
    const args = wait ? ["3"] : waitMs > 0 ? ["-w", String(waitMs / 1000), "3"] : ["-n", "3"];
    const r = spawnSync("/usr/bin/flock", args, {
      stdio: ["ignore", "ignore", "ignore", fd], ...(wait ? {} : { timeout: waitMs + 5000 }),
    });
    if (r.status === 0) return () => closeSync(fd);
    if (r.status !== 1) throw new Error("could not acquire restart lock: " + path);
    closeSync(fd);
    return null;
  } catch (error) { closeSync(fd); throw error; }
}

// Called only under the lock. A killed upgrader drops the flock but may have left a
// mixed data/executable pair. The journal is NOT authority to select either DB.
export function unresolvedUpgrade(backupRoot, home, link) {
  const dirs = regular(backupRoot) ? readdirSync(backupRoot, { withFileTypes: true }) : [];
  const current = join(home, "userdata");
  const info = regular(current), old = regular(current + ".0117");
  let journalPhase;
  for (const dir of dirs) {
    if (dir.name === upgradeJournal) {
      if (!dir.isDirectory()) return "unexpected upgrade journal path";
      const path = join(backupRoot, dir.name, "phase.json");
      const phaseFile = regular(path);
      // A crash while creating the run folder, before sealing the prepared phase,
      // cannot have moved userdata. A missing phase with any slot change is unsafe.
      if (!phaseFile && info?.isDirectory() && !old && !regular(current + ".0118") && !regular(current + ".0118.partial")) continue;
      if (!phaseFile?.isFile()) return "upgrade journal has no readable phase";
      try { journalPhase = JSON.parse(readFileSync(path, "utf8")).phase; } catch { return "upgrade journal is unreadable"; }
      if (!finished.has(journalPhase)) return "upgrade journal is not terminal";
      if (journalPhase === "committed") {
        const fence = join(backupRoot, dir.name, "commit.json");
        try {
          if (!regular(fence)?.isFile() || JSON.parse(readFileSync(fence, "utf8")).stage !== "ready") return "incomplete forward-only commit fence";
        } catch { return "unreadable forward-only commit fence"; }
      }
    } else if (dir.isDirectory()) {
      const old = join(backupRoot, dir.name, "phase");
      if (regular(old) && (!regular(old)?.isFile() || !finished.has(readFileSync(old, "utf8").split(/\s+/)[0])))
        return "unresolved legacy upgrade journal";
    }
  }
  if (info?.isDirectory() && !old && !regular(current + ".0118") && !regular(current + ".0118.partial") &&
      (!journalPhase || (["aborted", "rolled-back"].includes(journalPhase) && readlinkSync(link).endsWith("/t3-0.1.17-linux-x64/t3")))) return null;
  if (info?.isSymbolicLink() && old?.isDirectory()) {
    const data = readlinkSync(current);
    const version = data === "userdata.0117" && ["aborted", "rolled-back"].includes(journalPhase) ? "17" :
      data === "userdata.0118" && journalPhase === "committed" && regular(current + ".0118")?.isDirectory() ? "18" : null;
    if (version && readlinkSync(link).endsWith(`/t3-0.1.${version}-linux-x64/t3`)) return null;
  }
  return "unresolved upgrade userdata/binary selection";
}

export function timerStatus(systemctl, unit, { allowMissing = false } = {}) {
  const r = systemctl("--timestamp=unix", "show", unit, "-p", "LoadState", "-p", "UnitFileState", "-p", "ActiveState", "-p", "NextElapseUSecRealtime");
  if (r.status !== 0) throw new Error("could not read timer state: " + unit);
  const fields = Object.fromEntries(r.stdout.trim().split("\n").map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  if (allowMissing && fields.LoadState === "not-found" && fields.ActiveState === "inactive" &&
      !fields.UnitFileState && ["", "n/a", "0", undefined].includes(fields.NextElapseUSecRealtime)) return null;
  if (fields.LoadState !== "loaded" || !fields.UnitFileState || !fields.ActiveState || !Object.hasOwn(fields, "NextElapseUSecRealtime"))
    throw new Error("incomplete timer state: " + unit);
  const raw = fields.NextElapseUSecRealtime;
  const unix = /^@(\d+(?:\.\d+)?)$/.exec(raw);
  const next = !raw || raw === "n/a" || raw === "0" ? null : unix ? Number(unix[1]) * 1000 : Date.parse(raw);
  if (next !== null && !Number.isFinite(next)) throw new Error("unrecognized next elapse: " + unit);
  return { unit, enabled: fields.UnitFileState, active: fields.ActiveState, next };
}

export const describeTimer = ({ unit, enabled, active, next }) =>
  `${unit}: ${enabled}/${active}, next ${next === null ? "none" : new Date(next).toISOString()}`;

export function armedUpgradeIssue(systemctl, now = Date.now()) {
  const timer = timerStatus(systemctl, upgradeTimer, { allowMissing: true });
  if (!timer) return null; // Normal restarts predate installation of the one-shot.
  const dueSoon = timer.next !== null && timer.next <= now + 24 * 60 * 60_000;
  if (/^enabled(?:-runtime)?$/.test(timer.enabled) || timer.active !== "inactive" || dueSoon)
    return "upgrade timer armed, active or due within 24 hours: " + describeTimer(timer);
  return null;
}

export function upgradeTimerPreflight(systemctl, now = Date.now()) {
  const normal = timerStatus(systemctl, plannedTimer), upgrade = timerStatus(systemctl, upgradeTimer);
  const r = systemctl("show", plannedUnit, "-p", "ActiveState", "-p", "Job");
  if (r.status !== 0) throw new Error("could not read normal restart service state");
  const state = /^ActiveState=(.+)$/m.exec(r.stdout)?.[1];
  const job = /^Job=(.*)$/m.exec(r.stdout)?.[1];
  // An absent Job property on this systemd version is equivalent to no queued job.
  const queued = Boolean(job && !/^(?:0|0 \/|n\/a)$/.test(job));
  const problems = [];
  if (!["inactive", "failed"].includes(state) || queued) problems.push("normal restart service is " + (state || "unknown") + (queued ? " with a queued job" : ""));
  if (/^enabled(?:-runtime)?$/.test(normal.enabled)) {
    if (normal.next !== null && normal.next <= now + 24 * 60 * 60_000)
      problems.push("normal restart timer is enabled and due within 24 hours");
    else if (normal.next === null && normal.active !== "inactive")
      problems.push("normal restart timer is enabled with no verifiable calendar elapse");
  } else if (normal.active !== "inactive" || normal.next !== null) {
    problems.push("normal restart timer is not enabled but still has an active state or next elapse");
  }
  return { normal, upgrade, problems };
}
