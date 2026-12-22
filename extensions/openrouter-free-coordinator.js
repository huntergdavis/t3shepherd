import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export const OPENROUTER_SLOT_MS = 4_000;
export const OPENROUTER_MAX_REQUEST_WAIT_MS = 90_000;
export const OPENROUTER_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const OPENROUTER_MAX_ROWS = 100_000;

const applicationId = 0x4f524643; // ORFC
const maxCooldownMs = 26 * 60 * 60 * 1_000;
const maxDatabaseBytes = 64 * 1_024 * 1_024;
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._~:/+-]{0,254}:free$/;
const pseudonymPattern = /^[a-f0-9]{64}$/;

function integer(value) {
  return Number.isSafeInteger(value) ? value : undefined;
}

export function isOpenRouterFreeModel(model) {
  return typeof model === "string" && modelPattern.test(model);
}

export function pseudonymizePiSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 1_024) {
    throw new TypeError("Invalid Pi session identifier");
  }
  return createHash("sha256").update(sessionId).digest("hex");
}

export function openRouterCoordinatorStatePath(env = process.env) {
  const root = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  if (!isAbsolute(root)) throw new TypeError("Pi agent directory must be absolute");
  return join(resolve(root), "state", "openrouter-free-coordinator", "state.sqlite");
}

function privateDirectory(path) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new Error("OpenRouter coordinator directory is not private");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      realpathSync(path) !== resolve(path)) {
    throw new Error("OpenRouter coordinator directory is not private");
  }
  chmodSync(path, 0o700);
  if ((lstatSync(path).mode & 0o7777) !== 0o700) {
    throw new Error("OpenRouter coordinator directory is not private");
  }
}

function privateFile(path, expected) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || info.nlink !== 1 ||
      (info.mode & 0o7777) !== 0o600 || (expected && (info.dev !== expected.dev || info.ino !== expected.ino))) {
    throw new Error("OpenRouter coordinator state is not private");
  }
  return info;
}

function validateSidecars(path) {
  for (const suffix of ["-journal", "-wal", "-shm"]) privateFile(path + suffix);
}

function prepareDatabaseFile(path) {
  privateDirectory(dirname(path));
  // Validate every SQLite-managed sibling before SQLite can recover, replace,
  // truncate, or otherwise touch it while opening the database.
  validateSidecars(path);
  if (!privateFile(path)) {
    try {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  return privateFile(path);
}

function remainingBudget(remainingWaitMs) {
  if (!remainingWaitMs) return undefined;
  const remaining = remainingWaitMs();
  if (!(remaining > 0)) throw new Error("OpenRouter coordinator wait budget exhausted");
  return remaining;
}

function databaseStep(db, options, operation, checkAfter = true) {
  const remaining = remainingBudget(options.remainingWaitMs);
  const timeout = remaining === undefined
    ? options.busyTimeoutMs
    : Math.min(options.busyTimeoutMs, Math.max(0, Math.floor(remaining)));
  db.exec(`PRAGMA busy_timeout = ${timeout}`);
  const value = operation();
  if (checkAfter) remainingBudget(options.remainingWaitMs);
  return value;
}

function transaction(db, operation, options) {
  try {
    databaseStep(db, options, () => db.exec("BEGIN IMMEDIATE"));
    const value = operation();
    remainingBudget(options.remainingWaitMs); // Roll back writes if the total budget expired before commit.
    databaseStep(db, options, () => db.exec("COMMIT"), false);
    return value;
  } catch (error) {
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

function initialize(db, options) {
  const marker = db.prepare("PRAGMA application_id");
  if (databaseStep(db, options, () => marker.get()).application_id === applicationId) return;
  transaction(db, () => {
    const current = databaseStep(db, options, () => marker.get()).application_id;
    if (current === applicationId) return;
    if (current !== 0 || databaseStep(db, options,
      () => db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get())) {
      throw new Error("Unrecognized OpenRouter coordinator database");
    }
    db.exec(`
      CREATE TABLE coordination (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        next_slot_ms INTEGER NOT NULL,
        cooldown_until_ms INTEGER NOT NULL
      ) STRICT;
      INSERT INTO coordination(singleton, next_slot_ms, cooldown_until_ms) VALUES (1, 0, 0);
      CREATE TABLE observations (
        observed_at_ms INTEGER NOT NULL,
        model_id TEXT NOT NULL,
        status INTEGER CHECK (status IS NULL OR status BETWEEN 100 AND 599),
        session_pseudonym TEXT NOT NULL,
        rate_remaining INTEGER CHECK (rate_remaining IS NULL OR rate_remaining >= 0),
        rate_reset_ms INTEGER CHECK (rate_reset_ms IS NULL OR rate_reset_ms >= 0),
        cooldown_until_ms INTEGER CHECK (cooldown_until_ms IS NULL OR cooldown_until_ms >= 0)
      ) STRICT;
      CREATE INDEX observations_time ON observations(observed_at_ms);
      PRAGMA application_id = ${applicationId};
    `);
  }, options);
}

function withDatabase(path, readOnly, operation, busyTimeoutMs = 150, remainingWaitMs) {
  const expected = prepareDatabaseFile(path);
  const db = new DatabaseSync(path, { readOnly, timeout: 0 });
  const options = { busyTimeoutMs: Math.max(0, Math.floor(busyTimeoutMs)), remainingWaitMs };
  try {
    privateFile(path, expected);
    databaseStep(db, options, () => db.exec("PRAGMA trusted_schema = OFF"));
    databaseStep(db, options, () => db.exec("PRAGMA synchronous = FULL"));
    if (!readOnly) {
      const mode = databaseStep(db, options, () => db.prepare("PRAGMA journal_mode = DELETE").get());
      if (mode.journal_mode !== "delete") {
        throw new Error("OpenRouter coordinator requires SQLite rollback journaling");
      }
    }
    initialize(db, options);
    if (!readOnly) {
      const { page_size: pageSize } = databaseStep(db, options, () => db.prepare("PRAGMA page_size").get());
      const maxPages = Math.floor(maxDatabaseBytes / pageSize);
      const pages = databaseStep(db, options, () => db.prepare(`PRAGMA max_page_count = ${maxPages}`).get());
      if (pages.max_page_count > maxPages) throw new Error("OpenRouter coordinator database is too large");
      databaseStep(db, options, () => db.exec("PRAGMA journal_size_limit = 262144"));
      databaseStep(db, options, () => db.exec("PRAGMA cache_spill = OFF"));
    }
    return operation(db, options);
  } finally {
    db.close();
    privateFile(path);
    validateSidecars(path);
  }
}

function validateObservation({ now, model, sessionPseudonym }) {
  if (!Number.isSafeInteger(now) || now < 0 || !isOpenRouterFreeModel(model) ||
      !pseudonymPattern.test(sessionPseudonym)) {
    throw new TypeError("Invalid OpenRouter coordinator observation");
  }
}

function prune(db, now, retentionMs, maxRows) {
  db.prepare("DELETE FROM observations WHERE observed_at_ms < ?").run(Math.max(0, now - retentionMs));
  db.prepare(`DELETE FROM observations WHERE rowid IN (
    SELECT rowid FROM observations ORDER BY observed_at_ms DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(maxRows);
}

function reserve(path, sample, options) {
  validateObservation(sample);
  const { now, model, sessionPseudonym } = sample;
  const { slotMs, retentionMs, maxRows, busyTimeoutMs, remainingWaitMs } = options;
  return withDatabase(path, false, (db, lockOptions) => transaction(db, () => {
    const state = db.prepare("SELECT next_slot_ms AS nextSlot, cooldown_until_ms AS cooldownUntil FROM coordination WHERE singleton = 1").get();
    if (!state || !Number.isSafeInteger(state.nextSlot) || !Number.isSafeInteger(state.cooldownUntil) ||
        state.nextSlot < 0 || state.cooldownUntil < 0 ||
        state.nextSlot > now + maxCooldownMs || state.cooldownUntil > now + maxCooldownMs) {
      throw new Error("Invalid OpenRouter coordinator timing state");
    }
    remainingBudget(remainingWaitMs);
    const waitUntil = Math.max(now, state.nextSlot, state.cooldownUntil);
    if (waitUntil > now) return { reserved: false, waitUntil };
    db.prepare("UPDATE coordination SET next_slot_ms = ? WHERE singleton = 1").run(now + slotMs);
    db.prepare(`INSERT INTO observations(
      observed_at_ms, model_id, status, session_pseudonym, rate_remaining, rate_reset_ms, cooldown_until_ms
    ) VALUES (?, ?, NULL, ?, NULL, NULL, NULL)`).run(now, model, sessionPseudonym);
    prune(db, now, retentionMs, maxRows);
    return { reserved: true, reservedAt: now };
  }, lockOptions), busyTimeoutMs, remainingWaitMs);
}

function numericHeader(headers, name) {
  const entry = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name);
  return entry?.[1];
}

function rateRemaining(headers) {
  const raw = numericHeader(headers, "x-ratelimit-remaining");
  if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function rateReset(headers, now) {
  const raw = numericHeader(headers, "x-ratelimit-reset");
  if (typeof raw !== "string" || !/^\d{10,16}$/.test(raw)) return undefined;
  const encoded = Number(raw);
  if (!Number.isSafeInteger(encoded)) return undefined;
  const value = encoded < 10_000_000_000 ? encoded * 1_000 : encoded;
  return value >= now && value <= now + maxCooldownMs ? value : undefined;
}

function retryAfter(headers, now) {
  const raw = numericHeader(headers, "retry-after");
  if (typeof raw !== "string" || raw.length > 128) return undefined;
  if (/^\d+(?:\.\d{1,3})?$/.test(raw)) {
    const value = now + Math.ceil(Number(raw) * 1_000);
    return value <= now + maxCooldownMs ? value : undefined;
  }
  const parsed = Date.parse(raw);
  return Number.isSafeInteger(parsed) && parsed >= now && parsed <= now + maxCooldownMs ? parsed : undefined;
}

function responseObservation(status, headers, now, slotMs) {
  if (!Number.isSafeInteger(status) || status < 100 || status > 599) {
    throw new TypeError("Invalid provider response status");
  }
  const remaining = rateRemaining(headers);
  const reset = rateReset(headers, now);
  let cooldownUntil;
  if (status === 429) cooldownUntil = Math.max(now + slotMs, reset ?? 0, retryAfter(headers, now) ?? 0);
  else if (remaining === 0 && reset !== undefined) cooldownUntil = reset;
  return { status, remaining, reset, cooldownUntil };
}

function recordResponse(path, sample, event, options) {
  validateObservation(sample);
  const { now, model, sessionPseudonym } = sample;
  const { status, remaining, reset, cooldownUntil } = responseObservation(event.status, event.headers, now, options.slotMs);
  return withDatabase(path, false, (db, lockOptions) => transaction(db, () => {
    if (cooldownUntil !== undefined) {
      db.prepare(`UPDATE coordination SET cooldown_until_ms = MAX(cooldown_until_ms, ?)
        WHERE singleton = 1`).run(cooldownUntil);
    }
    db.prepare(`INSERT INTO observations(
      observed_at_ms, model_id, status, session_pseudonym, rate_remaining, rate_reset_ms, cooldown_until_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(now, model, status, sessionPseudonym, remaining ?? null, reset ?? null, cooldownUntil ?? null);
    prune(db, now, options.retentionMs, options.maxRows);
  }, lockOptions), options.busyTimeoutMs);
}

export function createOpenRouterFreeCoordinator({
  statePath,
  slotMs = OPENROUTER_SLOT_MS,
  retentionMs = OPENROUTER_RETENTION_MS,
  maxRows = OPENROUTER_MAX_ROWS,
  busyTimeoutMs = 150,
  now = Date.now,
  monotonicNow = () => performance.now(),
  sleep = delay,
} = {}) {
  const path = statePath ?? openRouterCoordinatorStatePath();
  if (!isAbsolute(path) || !Number.isSafeInteger(slotMs) || slotMs < 1 || slotMs > 60_000 ||
      !Number.isSafeInteger(retentionMs) || retentionMs < 1 || retentionMs > 31 * 24 * 60 * 60 * 1_000 ||
      !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > OPENROUTER_MAX_ROWS ||
      !Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 1_000 ||
      typeof now !== "function" || typeof monotonicNow !== "function" || typeof sleep !== "function") {
    throw new TypeError("Invalid OpenRouter coordinator configuration");
  }
  const options = { slotMs, retentionMs, maxRows, busyTimeoutMs };

  function modelAndSession(ctx) {
    if (ctx.model?.provider !== "openrouter" || !isOpenRouterFreeModel(ctx.model.id)) return undefined;
    return {
      model: ctx.model.id,
      sessionPseudonym: pseudonymizePiSessionId(ctx.sessionManager.getSessionId()),
    };
  }

  return {
    async beforeProviderRequest(_event, ctx) {
      let identity;
      try { identity = modelAndSession(ctx); } catch { return; }
      if (!identity) return;
      const readMonotonic = () => {
        try {
          const value = monotonicNow();
          return Number.isFinite(value) ? value : undefined;
        } catch {
          return undefined;
        }
      };
      const startedAt = readMonotonic();
      if (startedAt === undefined) return;
      let greatestElapsedMs = 0;
      const remainingWaitMs = () => {
        const current = readMonotonic();
        if (current === undefined) return 0;
        greatestElapsedMs = Math.max(greatestElapsedMs, current - startedAt, 0);
        return Math.max(0, OPENROUTER_MAX_REQUEST_WAIT_MS - greatestElapsedMs);
      };
      while (remainingWaitMs() > 0) {
        const observedAt = integer(now());
        if (observedAt === undefined || observedAt < 0) return;
        const remainingBeforeReserve = remainingWaitMs();
        if (remainingBeforeReserve <= 0) return;
        let result;
        try {
          result = reserve(path, { now: observedAt, ...identity }, {
            ...options,
            busyTimeoutMs: Math.min(options.busyTimeoutMs, Math.floor(remainingBeforeReserve)),
            remainingWaitMs,
          });
        } catch {
          return; // Storage and extension failures are bounded and fail open.
        }
        if (result.reserved) return;
        const remainingBeforeSleep = remainingWaitMs();
        if (remainingBeforeSleep <= 0) return;
        const sleepMs = Math.min(Math.max(1, result.waitUntil - observedAt), remainingBeforeSleep);
        try {
          await sleep(sleepMs, undefined, { signal: ctx.signal });
        } catch {
          return;
        }
      }
    },

    afterProviderResponse(event, ctx) {
      let identity;
      try { identity = modelAndSession(ctx); } catch { return; }
      if (!identity) return;
      const observedAt = integer(now());
      if (observedAt === undefined || observedAt < 0) return;
      try {
        recordResponse(path, { now: observedAt, ...identity }, event, options);
      } catch {
        // Response accounting is explanatory only; provider behavior must continue.
      }
    },
  };
}

export function readOpenRouterCoordinatorState(statePath) {
  return withDatabase(statePath, true, db => ({
    coordination: db.prepare(`SELECT next_slot_ms AS nextSlotMs, cooldown_until_ms AS cooldownUntilMs
      FROM coordination WHERE singleton = 1`).get(),
    observations: db.prepare(`SELECT observed_at_ms AS observedAtMs, model_id AS modelId, status,
      session_pseudonym AS sessionPseudonym, rate_remaining AS rateRemaining,
      rate_reset_ms AS rateResetMs, cooldown_until_ms AS cooldownUntilMs
      FROM observations ORDER BY observed_at_ms, rowid`).all(),
  }));
}

export default function registerOpenRouterFreeCoordinator(pi) {
  const coordinator = createOpenRouterFreeCoordinator();
  pi.on("before_provider_request", coordinator.beforeProviderRequest);
  pi.on("after_provider_response", coordinator.afterProviderResponse);
}
