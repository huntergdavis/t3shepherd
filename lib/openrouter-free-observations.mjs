import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openrouterFreeQualifiedRoster } from "./openrouter-free-roster.mjs";

export const OPENROUTER_OBSERVATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const OPENROUTER_OBSERVATION_SAMPLE_LIMIT = 50;
const applicationId = 0x4f524643;
const activeSessionMs = 10 * 60 * 1_000;
const modelPattern = /^openrouter\/[A-Za-z0-9][A-Za-z0-9._~:+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~:+-]*)+:free$/;
const pseudonymPattern = /^[a-f0-9]{64}$/;
const unavailable = () => ({ available: false, history: [], cooldowns: {} });

export function readOpenRouterFreeObservationContext({ env = process.env, now = Date.now(),
  roster = openrouterFreeQualifiedRoster, retentionMs = OPENROUTER_OBSERVATION_RETENTION_MS,
  sampleLimit = OPENROUTER_OBSERVATION_SAMPLE_LIMIT, path } = {}) {
  let db, transaction = false;
  try {
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(retentionMs) || retentionMs < 1 ||
        retentionMs > 31 * 24 * 60 * 60 * 1_000 || !Number.isSafeInteger(sampleLimit) || sampleLimit < 1 ||
        sampleLimit > OPENROUTER_OBSERVATION_SAMPLE_LIMIT) throw new Error("unavailable");
    const models = [...new Set(roster)].filter(model => typeof model === "string" && modelPattern.test(model));
    const root = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    if (models.length === 0 || !isAbsolute(path ?? root)) throw new Error("unavailable");
    const filename = path ?? join(resolve(root), "state", "openrouter-free-coordinator", "state.sqlite");
    const file = lstatSync(filename);
    if (!file.isFile() || file.isSymbolicLink() || file.uid !== process.getuid() || (file.mode & 0o7777) !== 0o600)
      throw new Error("unavailable");
    db = new DatabaseSync(filename, { readOnly: true, timeout: 150 });
    db.exec("BEGIN"); transaction = true;
    if (db.prepare("PRAGMA application_id").get().application_id !== applicationId) throw new Error("unavailable");
    const states = db.prepare(`SELECT singleton, next_slot_ms AS nextSlot,
      cooldown_until_ms AS cooldownUntil FROM coordination`).all();
    const state = states[0];
    if (states.length !== 1 || state.singleton !== 1 || !Number.isSafeInteger(state.nextSlot) || state.nextSlot < 0 ||
        !Number.isSafeInteger(state.cooldownUntil) || state.cooldownUntil < 0 || state.cooldownUntil > now + 26 * 60 * 60 * 1_000)
      throw new Error("unavailable");
    const modelById = new Map(models.flatMap(model => [[model, model], [model.slice("openrouter/".length), model]]));
    const modelIds = [...modelById.keys()];
    const rows = db.prepare(`WITH inactive AS (
        SELECT session_pseudonym FROM observations GROUP BY session_pseudonym HAVING MAX(observed_at_ms) < ?
      ), grouped AS (
        SELECT model_id modelId, observations.session_pseudonym session, COUNT(*) requests,
          MAX(observed_at_ms) latest FROM observations JOIN inactive USING (session_pseudonym)
        WHERE model_id IN (${modelIds.map(() => "?").join(",")}) AND status BETWEEN 100 AND 599
          AND observed_at_ms >= ? GROUP BY model_id, observations.session_pseudonym
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY modelId ORDER BY latest DESC, session DESC) sampleRank FROM grouped
      ) SELECT modelId, session, requests, latest FROM ranked WHERE sampleRank <= ?
        ORDER BY latest, modelId, session`).all(
          now - activeSessionMs, ...modelIds, Math.max(0, now - retentionMs), sampleLimit);
    const history = rows.map(row => {
      const model = modelById.get(row.modelId);
      if (!model || !pseudonymPattern.test(row.session) || !Number.isSafeInteger(row.requests) ||
          row.requests < 1 || row.requests > 100_000 || !Number.isSafeInteger(row.latest) || row.latest < 0)
        throw new Error("unavailable");
      return { model, requests: row.requests };
    });
    db.exec("COMMIT"); transaction = false;
    const cooldowns = state.cooldownUntil > now ? Object.fromEntries(models.map(model => [model, state.cooldownUntil])) : {};
    return { available: true, history, cooldowns };
  } catch {
    if (transaction) try { db.exec("ROLLBACK"); } catch {}
    return unavailable();
  } finally {
    try { db?.close(); } catch {}
  }
}
