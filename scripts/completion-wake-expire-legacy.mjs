#!/usr/bin/env node
// One-shot, idempotent expiry of legacy completion-wake candidates stuck in
// `uncertain` from before redelivery existed. Dry-run by default.
//
// Usage:
//   node scripts/completion-wake-expire-legacy.mjs [dbPath] [--db path] [--apply]
//   [--cutoff 2026-12-09T00:00:00.000Z]
//
// Environment:
//   DESK_DATA=/approved/desk  (resolves <desk>/completion-wake/outbox.db)
//   COMPLETION_WAKE_DB=/path/to/outbox.db

import { existsSync, copyFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_CUTOFF = "2026-12-09T00:00:00.000Z";
export const OUTCOME = "missed:legacy-expired";

export function parseArgs(argv = process.argv.slice(2)) {
  const result = { apply: false, cutoff: DEFAULT_CUTOFF, dbPath: undefined };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") result.apply = true;
    else if (arg === "--dry-run") result.apply = false;
    else if (arg === "--db" || arg === "--database" || arg === "--path") {
      result.dbPath = argv[++i];
    } else if (arg === "--cutoff") {
      result.cutoff = argv[++i];
    } else if (arg.startsWith("--db=")) result.dbPath = arg.slice(5);
    else if (arg.startsWith("--database=")) result.dbPath = arg.slice(11);
    else if (arg.startsWith("--path=")) result.dbPath = arg.slice(7);
    else if (arg.startsWith("--cutoff=")) result.cutoff = arg.slice(9);
    else rest.push(arg);
  }
  if (!result.dbPath && rest.length) result.dbPath = rest[0];
  return result;
}

function resolveDbPath(dbPath) {
  if (dbPath) return dbPath;
  const envDb = process.env.COMPLETION_WAKE_DB || process.env.OUTBOX_DB;
  if (envDb) return envDb;
  const desk = process.env.DESK_DATA;
  if (desk && isAbsolute(desk)) return join(desk, "completion-wake", "outbox.db");
  return undefined;
}

// Derive kind the same way the wake does (completion-shell-wake.mjs:190-191):
// event kind from the event payload, else delegate, else sweep, else live.
export function deriveWakeKind(row) {
  if (row.event != null) {
    try {
      const kind = JSON.parse(row.event).kind;
      if (typeof kind === "string" && kind) return kind;
    } catch {
      // Missing or unreadable event data: use the wake's own fallback.
    }
  }
  if (row.delegate_parent != null) return "delegate";
  if (row.sweep_status != null) return "sweep";
  return "live";
}

export function classifyRows(db, cutoffMs) {
  const candidateInfo = db.prepare("PRAGMA table_info(completion_candidates)").all();
  const readbackInfo = db.prepare("PRAGMA table_info(completion_shell_readbacks)").all();
  const ledgerInfo = db.prepare("PRAGMA table_info(completion_shell_ledger)").all();
  if (!candidateInfo.some((c) => c.name === "status")) throw new Error("missing completion_candidates.status");
  if (!readbackInfo.some((c) => c.name === "due_at")) throw new Error("missing completion_shell_readbacks.due_at");
  if (!ledgerInfo.some((c) => c.name === "outcome")) throw new Error("missing completion_shell_ledger.outcome");

  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
  const hasEvents = tables.has("completion_shell_events");
  const hasDelegates = tables.has("completion_shell_delegates");
  const hasSwept = tables.has("completion_shell_swept");
  const eventCol = hasEvents ? "e.event AS event" : "NULL AS event";
  const delegateCol = hasDelegates ? "d.parent AS delegate_parent" : "NULL AS delegate_parent";
  const sweptCol = hasSwept ? "s.sweep_status AS sweep_status" : "NULL AS sweep_status";
  const eventJoin = hasEvents ? "LEFT JOIN completion_shell_events e ON e.command_id = c.command_id" : "";
  const delegateJoin = hasDelegates ? "LEFT JOIN completion_shell_delegates d ON d.command_id = c.command_id" : "";
  const sweptJoin = hasSwept ? "LEFT JOIN completion_shell_swept s ON s.command_id = c.command_id" : "";

  const rows = db.prepare(`
    SELECT c.command_id AS command_id, r.due_at AS due_at, l.outcome AS outcome,
      ${eventCol}, ${delegateCol}, ${sweptCol}
    FROM completion_candidates c
    JOIN completion_shell_readbacks r ON r.command_id = c.command_id
    LEFT JOIN completion_shell_ledger l ON l.command_id = c.command_id
    ${eventJoin}
    ${delegateJoin}
    ${sweptJoin}
    WHERE c.validated = 1 AND c.status = 'uncertain'
  `).all();

  let eligible = 0;
  let skippedAfterCutoff = 0;
  let skippedAlreadyTerminal = 0;
  const eligibleRows = [];
  for (const row of rows) {
    if (row.outcome != null) {
      skippedAlreadyTerminal += 1;
      continue;
    }
    if (!(Number(row.due_at) < cutoffMs)) {
      skippedAfterCutoff += 1;
      continue;
    }
    eligible += 1;
    eligibleRows.push({ commandId: row.command_id, kind: deriveWakeKind(row) });
  }
  return { eligible, skippedAfterCutoff, skippedAlreadyTerminal, eligibleRows };
}

export function expireLegacyUncertain(db, { cutoffMs, apply = false, backupPath } = {}) {
  if (!apply) {
    const counts = classifyRows(db, cutoffMs);
    return {
      apply: false,
      eligible: counts.eligible,
      skippedAfterCutoff: counts.skippedAfterCutoff,
      skippedAlreadyTerminal: counts.skippedAlreadyTerminal,
      expired: 0,
    };
  }

  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const counts = classifyRows(db, cutoffMs);
    const ledgerExists = db.prepare("SELECT 1 FROM completion_shell_ledger WHERE command_id = ?");
    const ledgerInsert = db.prepare(`INSERT OR IGNORE INTO completion_shell_ledger(command_id, kind, observed_at, terminal_at)
      VALUES (?, ?, ?, NULL)`);
    const candidateDeny = db.prepare(`UPDATE completion_candidates SET status = 'denied'
      WHERE command_id = ? AND status = 'uncertain' AND validated = 1`);
    const readbackDelete = db.prepare(`DELETE FROM completion_shell_readbacks WHERE command_id = ?`);
    const ledgerSettle = db.prepare(`UPDATE completion_shell_ledger SET outcome = ?, outcome_at = ?
      WHERE command_id = ? AND outcome IS NULL`);

    let expired = 0;
    for (const row of counts.eligibleRows) {
      candidateDeny.run(row.commandId);
      readbackDelete.run(row.commandId);
      if (!ledgerExists.get(row.commandId)) ledgerInsert.run(row.commandId, row.kind, now);
      const result = ledgerSettle.run(OUTCOME, now, row.commandId);
      // Count only when the ledger outcome was actually written.
      if (result.changes > 0) expired += 1;
    }
    db.exec("COMMIT");
    return {
      apply: true,
      eligible: counts.eligible,
      skippedAfterCutoff: counts.skippedAfterCutoff,
      skippedAlreadyTerminal: counts.skippedAlreadyTerminal,
      expired,
      backupPath: backupPath ?? null,
    };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  }
}

function main() {
  const args = parseArgs();
  const dbPath = resolveDbPath(args.dbPath);
  const cutoffMs = Date.parse(args.cutoff);
  if (!Number.isFinite(cutoffMs)) throw new Error("invalid cutoff");
  if (!dbPath) throw new Error("database path required (positional, --db, or DESK_DATA/COMPLETION_WAKE_DB)");
  if (!existsSync(dbPath)) throw new Error("database not found: " + dbPath);

  let backupPath = null;
  if (args.apply) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = dbPath + ".backup-" + stamp;
    copyFileSync(dbPath, backupPath);
  }

  const db = new DatabaseSync(dbPath, { readOnly: !args.apply });
  try {
    const result = expireLegacyUncertain(db, { cutoffMs, apply: args.apply, backupPath });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error("completion-wake-expire-legacy: " + error.message);
    process.exitCode = 1;
  }
}
export default expireLegacyUncertain;
