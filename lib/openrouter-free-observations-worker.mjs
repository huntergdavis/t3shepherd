import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const applicationId = 0x4f524643; // ORFC
const maxDatabaseBytes = 64 * 1_024 * 1_024;
const maxCooldownMs = 26 * 60 * 60 * 1_000;
const maxRows = 100_000;
const pseudonymPattern = /^[a-f0-9]{64}$/;
const qualifiedPattern = /^openrouter\/[A-Za-z0-9][A-Za-z0-9._~:+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~:+-]*)+:free$/;
const sqliteMagic = Buffer.from("SQLite format 3\0", "binary");
const unavailable = () => ({ available: false, history: [], cooldowns: {} });

const expectedSql = Object.freeze({
  coordination: "create table coordination ( singleton integer primary key check (singleton = 1), next_slot_ms integer not null, cooldown_until_ms integer not null ) strict",
  observations: "create table observations ( observed_at_ms integer not null, model_id text not null, status integer check (status is null or status between 100 and 599), session_pseudonym text not null, rate_remaining integer check (rate_remaining is null or rate_remaining >= 0), rate_reset_ms integer check (rate_reset_ms is null or rate_reset_ms >= 0), cooldown_until_ms integer check (cooldown_until_ms is null or cooldown_until_ms >= 0) ) strict",
  observations_time: "create index observations_time on observations(observed_at_ms)",
});

function normalizeSql(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().toLowerCase() : "";
}

function privateParent(path) {
  const parent = dirname(path);
  const info = lstatSync(parent, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== BigInt(process.getuid()) ||
      (info.mode & 0o7777n) !== 0o700n || realpathSync(parent) !== resolve(parent)) throw new Error("unavailable");
}

function rejectSidecars(path) {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error("unavailable");
  }
}

function sameSource(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function validateSource(info) {
  if (!info.isFile() || info.uid !== BigInt(process.getuid()) || info.nlink !== 1n ||
      (info.mode & 0o7777n) !== 0o600n || info.size < 100n || info.size > BigInt(maxDatabaseBytes)) {
    throw new Error("unavailable");
  }
}

function readConsistentImage(source) {
  privateParent(source);
  rejectSidecars(source);
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    validateSource(before);
    const size = Number(before.size);
    const image = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(fd, image, offset, size - offset, offset);
      if (read <= 0) throw new Error("unavailable");
      offset += read;
    }
    if (!image.subarray(0, sqliteMagic.length).equals(sqliteMagic) || image[18] !== 1 || image[19] !== 1) {
      throw new Error("unavailable"); // Reject WAL-mode headers before SQLite opens anything.
    }
    const after = fstatSync(fd, { bigint: true });
    const named = lstatSync(source, { bigint: true });
    validateSource(after);
    validateSource(named);
    privateParent(source);
    rejectSidecars(source);
    if (!sameSource(before, after) || !sameSource(after, named)) throw new Error("unavailable");
    return image;
  } finally {
    closeSync(fd);
  }
}

function validateScratch(path) {
  if (!isAbsolute(path)) throw new Error("unavailable");
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o7777) !== 0o700 || realpathSync(path) !== resolve(path)) throw new Error("unavailable");
}

function validateSchema(db) {
  if (db.prepare("PRAGMA application_id").get().application_id !== applicationId) throw new Error("unavailable");
  const schema = db.prepare(`SELECT type, name, sql FROM main.sqlite_schema
    WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all();
  if (schema.length !== 3) throw new Error("unavailable");
  for (const row of schema) {
    if (!Object.hasOwn(expectedSql, row.name) || normalizeSql(row.sql) !== expectedSql[row.name]) {
      throw new Error("unavailable");
    }
  }
  const coordinationRows = db.prepare("SELECT COUNT(*) AS count FROM main.coordination").get().count;
  const observationRows = db.prepare("SELECT COUNT(*) AS count FROM main.observations").get().count;
  if (coordinationRows !== 1 || !Number.isSafeInteger(observationRows) || observationRows < 0 || observationRows > maxRows) {
    throw new Error("unavailable");
  }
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
    if (!pseudonymPattern.test(row.sessionPseudonym) || !Number.isSafeInteger(row.requests) || row.requests <= 0 ||
        !Number.isSafeInteger(row.latestObservedAtMs) || row.latestObservedAtMs < 0) throw new Error("unavailable");
    return { model: qualifiedModel, requests: row.requests, latestObservedAtMs: row.latestObservedAtMs };
  });
}

function readSnapshot(input) {
  const { source, scratch, now, models, retentionMs, sampleLimit } = input ?? {};
  if (!isAbsolute(source ?? "") || !Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(retentionMs) || retentionMs < 1 || retentionMs > 31 * 24 * 60 * 60 * 1_000 ||
      !Number.isSafeInteger(sampleLimit) || sampleLimit < 1 || sampleLimit > 50 || !Array.isArray(models) ||
      models.length === 0 || models.some(model => typeof model !== "string" || !qualifiedPattern.test(model))) {
    throw new Error("unavailable");
  }
  validateScratch(scratch);
  const image = readConsistentImage(source);
  const snapshot = join(scratch, "snapshot.sqlite");
  writeFileSync(snapshot, image, { flag: "wx", mode: 0o600 });
  chmodSync(snapshot, 0o600);
  let db;
  try {
    db = new DatabaseSync(snapshot, { readOnly: true, timeout: 0 });
    unlinkSync(snapshot); // The validated raw image has no persistent pathname while queried.
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA busy_timeout = 0");
    validateSchema(db);
    const coordination = db.prepare(`SELECT singleton, next_slot_ms AS nextSlotMs,
      cooldown_until_ms AS cooldownUntilMs FROM main.coordination`).get();
    if (!coordination || coordination.singleton !== 1 || !Number.isSafeInteger(coordination.nextSlotMs) ||
        coordination.nextSlotMs < 0 || !Number.isSafeInteger(coordination.cooldownUntilMs) ||
        coordination.cooldownUntilMs < 0 || coordination.cooldownUntilMs > now + maxCooldownMs) {
      throw new Error("unavailable");
    }
    const history = models.flatMap(model => samplesForModel(db, model, now, retentionMs, sampleLimit))
      .sort((a, b) => a.latestObservedAtMs - b.latestObservedAtMs || a.model.localeCompare(b.model))
      .map(({ model, requests }) => ({ model, requests }));
    const cooldowns = coordination.cooldownUntilMs > now
      ? Object.fromEntries(models.map(model => [model, coordination.cooldownUntilMs]))
      : {};
    return { available: true, history, cooldowns };
  } finally {
    try { db?.close(); } catch {}
    try { unlinkSync(snapshot); } catch {}
  }
}

async function input() {
  let text = "";
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 64 * 1_024) throw new Error("unavailable");
  }
  return JSON.parse(text);
}

let result;
try {
  result = readSnapshot(await input());
} catch {
  result = unavailable();
}
process.stdout.write(JSON.stringify(result));
