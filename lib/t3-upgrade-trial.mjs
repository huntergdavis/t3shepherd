import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { copyPlan, entry } from "./t3-upgrade-data.mjs";

export const trialMs = 45 * 60_000;
export const retainMs = 7 * 24 * 60 * 60_000;
export const monotonicMs = () => Math.floor(uptime() * 1000);
export const bootIdentity = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function newTrial(snapshot, linked, boot, duration = trialMs, mono = monotonicMs(), wall = Date.now()) {
  return { id: randomUUID(), boot, deadline: mono + duration, expiresAt: wall + duration, snapshot, linked };
}

function readRecord(path) {
  if (!entry(path)?.isFile()) throw new Error("missing or invalid trial record");
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("trial record is unreadable or invalid JSON"); }
}

export function readTrial(path) {
  const t = readRecord(path);
  if (!uuid.test(t?.id ?? "") || !uuid.test(t.boot ?? "") || !Number.isSafeInteger(t.deadline) ||
      !Number.isSafeInteger(t.expiresAt) || !t.snapshot || typeof t.linked !== "boolean")
    throw new Error("invalid trial record");
  return t;
}

export const remainingTrial = (trial, boot, now = monotonicMs()) => trial.boot === boot ? trial.deadline - now : 0;
export const sameBoot = (trial, boot) => trial.boot === boot;

export function readCommit(path, trial) {
  return validateCommit(readRecord(path), trial);
}

export function validateCommit(r, trial) {
  if (r?.trialId !== trial.id || !["restoring", "ready"].includes(r.stage) || !Number.isSafeInteger(r.retainUntil))
    throw new Error("invalid forward-only commit fence; never start 0.1.17 on possibly stale credentials");
  return r;
}

export function firstCommit(trial, boot, now = monotonicMs(), wall = Date.now()) {
  if (remainingTrial(trial, boot, now) <= 0) throw new Error("trial expired; run --recover, not --commit");
  return { trialId: trial.id, stage: "restoring", retainUntil: wall + retainMs };
}

// The persisted timer handles recovery across a manager restart. The T3 unit's
// read-only ExecCondition never serves a trial from a previous boot while waiting.
export function startupIssue({ pair, phase, trial, fence, boot, timerActive, now = monotonicMs() }) {
  if (pair === "old") {
    if (fence) return "forward-only commit exists; 0.1.17 credentials may be stale";
    return ["rollback-starting", "rolled-back", "aborted"].includes(phase) ? null : "interrupted cutover; finish recovery before starting T3";
  }
  if (pair !== "new") return "userdata and executable selectors do not match";
  if (fence) return fence.stage === "ready" && ["commit-ready", "committed"].includes(phase) ? null : "commit interrupted; resume --commit";
  if (!["trial-starting", "trial"].includes(phase) || !trial || !timerActive || remainingTrial(trial, boot, now) <= 0)
    return "no bounded active trial (expired, interrupted or previous boot); run --recover";
  return null;
}

export function protectionPlan(userdata) {
  // Prevent chmod through an external hard link; link counts must be wholly
  // accounted for in this one stopped tree. Do not follow links or mount aliases.
  copyPlan(userdata);
  const files = [], dirs = [], counts = new Map();
  const walk = p => {
    const st = lstatSync(p);
    if (st.uid !== process.geteuid()) throw new Error("original contains an entry not owned by the upgrade user; cannot protect it");
    if (st.isDirectory()) {
      dirs.push([p, st]);
      for (const name of readdirSync(p)) walk(join(p, name));
    } else if (st.isFile()) {
      const id = `${st.dev}:${st.ino}`;
      counts.set(id, (counts.get(id) ?? 0) + 1);
      files.push([p, st, id]);
    } else throw new Error("cannot make an aliased original read-only");
  };
  walk(userdata);
  if (files.some(([, st, id]) => st.nlink !== counts.get(id))) throw new Error("original has a hard link outside userdata; cannot protect it without touching external data");
  return [...files, ...dirs.reverse()];
}

export function protectOriginal(userdata) {
  for (const [p, st] of protectionPlan(userdata)) {
    const mode = st.mode & 0o7555;
    if ((st.mode & 0o7777) !== mode) chmodSync(p, mode);
  }
}