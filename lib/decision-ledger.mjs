import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ledgerLabel as label, preview } from "./decision-redaction.mjs";
import { isTypedFallbackReason, isTypedId } from "./decision-typed.mjs";
import { VIRTUAL_MODELS } from "./gomodel-contract.mjs";

const predicateApplicationId = 0x5433444c;
const typedApplicationId = 0x54334454;
const retainedRows = 256;
const databaseCeilingBytes = 16 * 1024 * 1024;
const walWriteCeilingBytes = 1024 * 1024;
const sources = new Set(["rule", "gomodel", "fallback"]);

function privateFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o600 || info.nlink !== 1)) {
    throw new Error("Decision ledger files must be private regular files");
  }
  return info;
}

function transaction(db, write) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // Some SQLite failures already roll back the transaction.
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

function identifyLedger(db, create, applicationId) {
  const marker = db.prepare("PRAGMA application_id");
  if (marker.get().application_id === applicationId) return;
  if (!create) throw new Error("Unrecognized decision ledger database");
  transaction(db, () => {
    const id = marker.get().application_id;
    if (id === applicationId) return; // Another connection initialized it.
    if (id !== 0 || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      throw new Error("Unrecognized decision ledger database");
    }
    db.exec(`
      CREATE TABLE decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        workflow TEXT NOT NULL,
        project TEXT NOT NULL,
        subject_ref TEXT,
        state_sha256 TEXT NOT NULL,
        state_text TEXT NOT NULL,
        questions_json TEXT NOT NULL,
        answers_json TEXT NOT NULL,
        chosen_action TEXT NOT NULL,
        confidence REAL NOT NULL,
        source TEXT NOT NULL,
        reason TEXT,
        rule_id TEXT,
        model TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cost_usd REAL,
        outcome_action TEXT,
        outcome_ok INTEGER,
        outcome_notes TEXT,
        outcome_at TEXT
      ) STRICT;
      PRAGMA application_id = ${applicationId};
    `);
  });
}

// The caller supplies an absolute path in a dedicated, trusted 0700 directory.
// Unix file modes protect against other users. Same-UID processes share file access.
function withLedger(path, { create = false, readOnly = false, applicationId = predicateApplicationId } = {}, operation) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new TypeError("An absolute decision ledger path is required");
  path = resolve(path);
  const parent = lstatSync(dirname(path), { throwIfNoEntry: false });
  if (!parent?.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o7777) !== 0o700) {
    throw new Error("Decision ledger directory must be private");
  }
  const wal = path + "-wal";
  const shm = path + "-shm";
  privateFile(wal);
  privateFile(shm);
  privateFile(path + "-journal");
  if (!privateFile(path)) {
    if (!create) return;
    try {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (!privateFile(path)) throw new Error("Decision ledger file disappeared");
  }

  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 100");
    identifyLedger(db, create, applicationId);
    if (!readOnly) {
      const { page_size: pageSize } = db.prepare("PRAGMA page_size").get();
      const maxPages = Math.floor(databaseCeilingBytes / pageSize);
      if (db.prepare(`PRAGMA max_page_count = ${maxPages}`).get().max_page_count > maxPages) {
        throw new Error("Decision ledger database exceeds its size limit");
      }
      db.exec("PRAGMA wal_autocheckpoint = 64; PRAGMA journal_size_limit = 262144; PRAGMA cache_spill = OFF");
    }
    const journalMode = readOnly ? "PRAGMA journal_mode" : "PRAGMA journal_mode = WAL";
    if (db.prepare(journalMode).get().journal_mode !== "wal") throw new Error("Decision ledger requires WAL");
    privateFile(wal);
    privateFile(shm);
    return operation(db, wal);
  } finally {
    db.close();
  }
}

function writeLedger(db, wal, write) {
  if (privateFile(wal)?.size >= walWriteCeilingBytes) db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  return transaction(db, () => {
    // Check again under the write lock. An external reader can pin WAL frames.
    // Allow a bounded transaction to finish, then refuse further growth until checkpointable.
    if (privateFile(wal)?.size >= walWriteCeilingBytes) throw new Error("Decision ledger WAL limit reached");
    return write();
  });
}

function jsonEvidence(question, answer) {
  if (question === undefined && answer === undefined) return ["[]", "[]"];
  if (question?.type !== "predicate" || typeof question.name !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(question.name)) {
    throw new TypeError("Invalid decision ledger question");
  }
  const name = label(question.name);
  const questions = [{ name, type: "predicate", instructions: preview(question.instructions, 1_024) }];
  const answers = [];
  if (answer !== undefined) {
    if (answer?.name !== name || answer.type !== "predicate" || !Number.isFinite(answer.probability) ||
        answer.probability < 0 || answer.probability > 1) throw new TypeError("Invalid decision ledger answer");
    answers.push({ name, type: "predicate", probability: answer.probability });
  }
  return [JSON.stringify(questions), JSON.stringify(answers)];
}

function typedEvidence({ typed, source, action, reason, confidence }) {
  const { schema_version, spec_id, type, choice_id, score } = typed ?? {};
  const accepted = source === "gomodel";
  if (schema_version !== 1 || !isTypedId(spec_id) || !["choice", "score"].includes(type) ||
      (source === "fallback" ? !isTypedFallbackReason(reason) : reason !== undefined) ||
      (accepted && confidence <= 0) ||
      (!accepted && (choice_id !== undefined || score !== undefined))) {
    throw new TypeError("Invalid typed ledger evidence");
  }
  const descriptor = { schema_version, spec_id: label(spec_id), type };
  let answers = [];
  if (accepted) {
    if (type === "choice" && isTypedId(choice_id) && action === choice_id && score === undefined) {
      answers = [{ choice_id: label(choice_id) }];
    } else if (type === "score" && Number.isFinite(score) && score >= 0 && score <= 7 && choice_id === undefined) {
      answers = [{ score }];
    } else {
      throw new TypeError("Invalid typed ledger answer");
    }
  }
  return [JSON.stringify([descriptor]), JSON.stringify(answers)];
}

/** Store one advisory decision and retain the newest 256 rows. */
export function recordDecision(path, entry) {
  if (entry.decision.typed !== undefined) throw new TypeError("Typed decisions require a typed ledger");
  return insertDecision(path, entry, predicateApplicationId);
}

function insertDecision(path, { workflow, project, subjectRef, stateText, decision }, applicationId, bindingHash) {
  const { source, action, confidence, reason, ruleId, question, answer,
    model = null, inputTokens = null, outputTokens = null, costUsd = null } = decision;
  if (!sources.has(source) || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
      (model !== null && model !== VIRTUAL_MODELS.decision) ||
      ![inputTokens, outputTokens].every(count => count === null || (Number.isSafeInteger(count) && count >= 0)) ||
      (costUsd !== null && (!Number.isFinite(costUsd) || costUsd < 0))) throw new TypeError("Invalid decision ledger result");

  const projectSlug = label(project);
  const workflowSlug = label(workflow);
  const typed = applicationId === typedApplicationId;
  const subject = typed || subjectRef === undefined ? null : preview(subjectRef, 256);
  const state = typed ? "" : preview(stateText, 4_096);
  const hash = bindingHash ?? createHash("sha256").update(state).digest("hex");
  const [questions, answers] = typed ? typedEvidence(decision) : jsonEvidence(question, answer);
  const chosen = label(action);
  const reasonCode = reason === undefined ? null : label(reason);
  const rule = ruleId === undefined ? null : label(ruleId);
  return withLedger(path, { create: true, applicationId }, (db, wal) => writeLedger(db, wal, () => {
    const { lastInsertRowid: id } = db.prepare(`
      INSERT INTO decisions (created_at, workflow, project, subject_ref, state_sha256, state_text,
        questions_json, answers_json, chosen_action, confidence, source, reason, rule_id, model,
        input_tokens, output_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(new Date().toISOString(), workflowSlug, projectSlug, subject, hash, state, questions, answers,
      chosen, confidence, source, reasonCode, rule, model, inputTokens, outputTokens, costUsd);
    if (!Number.isSafeInteger(id)) throw new Error("Decision ledger row ID exceeds its limit");
    db.prepare("DELETE FROM decisions WHERE id <= (SELECT id FROM decisions ORDER BY id DESC LIMIT 1 OFFSET ?)").run(retainedRows);
    return id;
  }));
}

/** Record the first outcome for a retained row. Returns false for a missing or completed row. */
export function recordOutcome(path, id, outcome) {
  return updateOutcome(path, id, outcome, predicateApplicationId);
}

function updateOutcome(path, id, { action, ok, notes = "" }, applicationId, bindingHash = null) {
  if (!Number.isSafeInteger(id) || id < 1 || typeof ok !== "boolean") throw new TypeError("Invalid decision outcome");
  const outcome = label(action);
  const detail = applicationId === typedApplicationId ? "" : preview(notes, 1_024);
  return withLedger(path, { applicationId }, (db, wal) => writeLedger(db, wal, () => db.prepare(`
    UPDATE decisions SET outcome_action = ?, outcome_ok = ?, outcome_notes = ?, outcome_at = ?
    WHERE id = ? AND outcome_at IS NULL AND (? IS NULL OR state_sha256 = ?)
  `).run(outcome, Number(ok), detail, new Date().toISOString(), id, bindingHash, bindingHash).changes === 1)) ?? false;
}

/** Read newest first, optionally by project, workflow or an exclusive pagination ID. */
export function queryDecisions(path, options) {
  return readDecisions(path, options, predicateApplicationId);
}

function readDecisions(path, { project, workflow, beforeId = null, limit = 50 } = {}, applicationId) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      (beforeId !== null && (!Number.isSafeInteger(beforeId) || beforeId < 1))) {
    throw new TypeError("Invalid decision ledger query bounds");
  }
  const projectSlug = project === undefined ? null : label(project);
  const workflowSlug = workflow === undefined ? null : label(workflow);
  return withLedger(path, { readOnly: true, applicationId }, db => db.prepare(`
    SELECT * FROM decisions
    WHERE (? IS NULL OR project = ?) AND (? IS NULL OR workflow = ?) AND (? IS NULL OR id < ?)
    ORDER BY id DESC LIMIT ?
  `).all(projectSlug, projectSlug, workflowSlug, workflowSlug, beforeId, beforeId, limit)) ?? [];
}

// Bound rows omit raw assignment identifiers. Require the same binding
// inside the first-write transaction, so an ID alone cannot select the row.
function hashTypedBinding(binding) {
  if (!Array.isArray(binding) || binding.length !== 6 ||
      !binding.every(value => typeof value === "string" && value.length > 0 && value.length <= 512)) {
    throw new TypeError("Invalid typed assignment binding");
  }
  return createHash("sha256").update(JSON.stringify(["typed-assignment/v2", ...binding])).digest("hex");
}

/** Bind the existing private WAL and outcome semantics to a separate typed file.
 * Typed rows omit narrative state, subject and outcome notes. The distinct
 * SQLite application ID prevents this file from entering predicate exports.
 */
export function createTypedDecisionLedger(path, { binding } = {}) {
  const bindingHash = binding === undefined ? undefined : hashTypedBinding(binding);
  const outcomeHash = bindingHash ?? createHash("sha256").update("").digest("hex");
  return Object.freeze({
    recordDecision: entry => insertDecision(path, entry, typedApplicationId, bindingHash),
    readPendingDecision(id) {
      return withLedger(path, { readOnly: true, applicationId: typedApplicationId }, db => db.prepare(`
        SELECT chosen_action, source FROM decisions
        WHERE id = ? AND outcome_at IS NULL AND state_sha256 = ?
      `).get(id, outcomeHash));
    },
    recordOutcome: (id, outcome) => updateOutcome(path, id, outcome, typedApplicationId, outcomeHash),
    queryDecisions: options => readDecisions(path, options, typedApplicationId),
  });
}
