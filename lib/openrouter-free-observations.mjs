import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openrouterFreeQualifiedRoster } from "./openrouter-free-roster.mjs";

// Read-only projection of the optional Pi extension's private coordinator DB.
// The daily account reading remains the sole budget authority. These rows only
// provide an advisory per-Pi-session proxy for request demand: each non-NULL
// response row counts (including retries), reservation rows do not, sessions
// are never combined, and no task/run success is inferred.

export const OPENROUTER_OBSERVATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const OPENROUTER_OBSERVATION_SAMPLE_LIMIT = 50;

const applicationId = 0x4f524643; // ORFC, owned by extensions/openrouter-free-coordinator.js
const maxDatabaseBytes = 64 * 1_024 * 1_024;
const maxCooldownMs = 26 * 60 * 60 * 1_000;
const qualifiedPattern = /^openrouter\/[A-Za-z0-9][A-Za-z0-9._~:+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~:+-]*)+:free$/;
const unavailable = () => ({ available: false, history: [], cooldowns: {} });

function statePath(env) {
  const root = env?.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  if (!isAbsolute(root)) throw new Error("unavailable");
  return join(resolve(root), "state", "openrouter-free-coordinator", "state.sqlite");
}

function privateParent(path) {
  const parent = dirname(path);
  const info = lstatSync(parent);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o7777) !== 0o700 || realpathSync(parent) !== resolve(parent)) {
    throw new Error("unavailable");
  }
}

function privateSibling(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || info.nlink !== 1 ||
      (info.mode & 0o7777) !== 0o600 || info.size > maxDatabaseBytes) throw new Error("unavailable");
}

function openPrivateFile(path) {
  privateParent(path);
  for (const suffix of ["-journal", "-wal", "-shm"]) privateSibling(path + suffix);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 ||
        (info.mode & 0o7777) !== 0o600 || info.size <= 0 || info.size > maxDatabaseBytes) {
      throw new Error("unavailable");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function exactColumns(db, table, expected) {
  const rows = db.prepare(`PRAGMA main.table_info(${table})`).all();
  return rows.length === expected.length && rows.every((row, index) => row.name === expected[index]);
}

function validateSchema(db) {
  if (db.prepare("PRAGMA application_id").get().application_id !== applicationId) throw new Error("unavailable");
  const tables = db.prepare("PRAGMA main.table_list").all();
  for (const name of ["coordination", "observations"]) {
    const table = tables.find(row => row.name === name && row.type === "table");
    if (!table || table.strict !== 1 || table.wr !== 0) throw new Error("unavailable");
  }
  if (!exactColumns(db, "coordination", ["singleton", "next_slot_ms", "cooldown_until_ms"]) ||
      !exactColumns(db, "observations", ["observed_at_ms", "model_id", "status", "session_pseudonym",
        "rate_remaining", "rate_reset_ms", "cooldown_until_ms"])) {
    throw new Error("unavailable");
  }
}

function qualifiedModels(roster) {
  return [...new Set((Array.isArray(roster) ? roster : [])
    .filter(model => typeof model === "string" && qualifiedPattern.test(model)))];
}

function samplesForModel(db, qualifiedModel, now, retentionMs, sampleLimit) {
  const rawModel = qualifiedModel.slice("openrouter/".length);
  const rows = db.prepare(`
    SELECT session_pseudonym AS sessionPseudonym, COUNT(*) AS requests,
      MAX(observed_at_ms) AS latestObservedAtMs
    FROM main.observations
    WHERE model_id IN (?, ?)
      AND status BETWEEN 100 AND 599
      AND observed_at_ms >= ?
      AND observed_at_ms <= ?
      AND length(session_pseudonym) = 64
      AND session_pseudonym NOT GLOB '*[^0-9a-f]*'
    GROUP BY session_pseudonym
    ORDER BY latestObservedAtMs DESC, session_pseudonym DESC
    LIMIT ?
  `).all(rawModel, qualifiedModel, Math.max(0, now - retentionMs), now, sampleLimit);

  return rows.reverse().map(row => {
    if (!Number.isSafeInteger(row.requests) || row.requests <= 0 ||
        !Number.isSafeInteger(row.latestObservedAtMs) || row.latestObservedAtMs < 0) {
      throw new Error("unavailable");
    }
    return { model: qualifiedModel, requests: row.requests, latestObservedAtMs: row.latestObservedAtMs };
  });
}

export function readOpenRouterFreeObservationContext({
  env = process.env,
  now = Date.now(),
  roster = openrouterFreeQualifiedRoster,
  retentionMs = OPENROUTER_OBSERVATION_RETENTION_MS,
  sampleLimit = OPENROUTER_OBSERVATION_SAMPLE_LIMIT,
  path,
} = {}) {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(retentionMs) || retentionMs < 1 ||
      retentionMs > 31 * 24 * 60 * 60 * 1_000 || !Number.isSafeInteger(sampleLimit) ||
      sampleLimit < 1 || sampleLimit > OPENROUTER_OBSERVATION_SAMPLE_LIMIT) return unavailable();
  const models = qualifiedModels(roster);
  if (models.length === 0) return unavailable();

  let fd;
  let db;
  try {
    const source = path ?? statePath(env);
    if (!isAbsolute(source)) throw new Error("unavailable");
    fd = openPrivateFile(source);
    // Opening through the no-follow descriptor pins SQLite to the validated
    // inode. readOnly + query_only + timeout 0 forbids mutation and fails fast
    // under writer contention.
    db = new DatabaseSync(`/proc/self/fd/${fd}`, { readOnly: true, timeout: 0 });
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA busy_timeout = 0");
    validateSchema(db);

    const coordination = db.prepare(`SELECT next_slot_ms AS nextSlotMs,
      cooldown_until_ms AS cooldownUntilMs FROM main.coordination WHERE singleton = 1`).get();
    if (!coordination || !Number.isSafeInteger(coordination.nextSlotMs) || coordination.nextSlotMs < 0 ||
        !Number.isSafeInteger(coordination.cooldownUntilMs) || coordination.cooldownUntilMs < 0 ||
        coordination.cooldownUntilMs > now + maxCooldownMs) throw new Error("unavailable");

    const history = models.flatMap(model => samplesForModel(db, model, now, retentionMs, sampleLimit))
      .sort((a, b) => a.latestObservedAtMs - b.latestObservedAtMs || a.model.localeCompare(b.model))
      .map(({ model, requests }) => ({ model, requests }));
    const cooldowns = coordination.cooldownUntilMs > now
      ? Object.fromEntries(models.map(model => [model, coordination.cooldownUntilMs]))
      : {};
    return { available: true, history, cooldowns };
  } catch {
    return unavailable();
  } finally {
    try { db?.close(); } catch {}
    try { if (fd !== undefined) closeSync(fd); } catch {}
  }
}
