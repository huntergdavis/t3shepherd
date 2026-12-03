import { normalizeSlug } from "./gomodel-contract.mjs";

const maxFixtureRows = 256;
const maxExportRows = 100;
const sources = new Set(["rule", "gomodel", "fallback"]);
const requiredFields = [
  "id", "project", "workflow", "source", "confidence", "chosen_action",
  "outcome_action", "outcome_ok", "outcome_at",
];

function isCanonicalAction(value) {
  try {
    return normalizeSlug(value) === value;
  } catch {
    return false;
  }
}

function isOutcomeTimestamp(value) {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

/**
 * Project up to 256 materialized synthetic SQLite ledger rows from one snapshot
 * to JSONL for the specified project and workflow. The export defaults to 50
 * lines (allowed range 1–100). Filter first, then emit newest ledger IDs first.
 * Missing or invalid observations are skipped. Duplicate eligible IDs are errors.
 *
 * Each line has exactly these fields:
 * - schema_version: 1
 * - source: "rule", "gomodel", or "fallback"
 * - confidence: finite number in [0, 1]
 * - outcome_ok: boolean derived from the recorded SQLite 0 or 1
 * - action_matches_outcome: boolean comparing the chosen and observed actions
 *
 * Both successful and unsuccessful recorded outcomes are observations. Action
 * names, identifiers, timestamps, and all free text stay out of the projection.
 * Empty exports are an empty string. Every emitted line ends with LF.
 */
export function exportDecisionOutcomes(rows, { project, workflow, limit = 50 } = {}) {
  if (!Array.isArray(rows) || rows.length > maxFixtureRows) {
    throw new TypeError("Expected an array of at most 256 decision fixture rows");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxExportRows) {
    throw new TypeError("Invalid decision outcome export limit");
  }
  const projectSlug = normalizeSlug(project);
  const workflowSlug = normalizeSlug(workflow);

  const records = new Map();
  const rowCount = rows.length;
  for (let index = 0; index < rowCount; index++) {
    const row = rows[index];
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        row.project !== projectSlug || row.workflow !== workflowSlug ||
        !requiredFields.every(field => Object.hasOwn(row, field))) continue;

    const { id, source, confidence, chosen_action, outcome_action, outcome_ok, outcome_at } = row;
    if (!Number.isSafeInteger(id) || id < 1 || !sources.has(source) ||
        !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
        (outcome_ok !== 0 && outcome_ok !== 1) || !isOutcomeTimestamp(outcome_at) ||
        !isCanonicalAction(outcome_action) || !isCanonicalAction(chosen_action)) continue;

    if (records.has(id)) throw new TypeError("Duplicate decision outcome export row ID");
    records.set(id, {
      schema_version: 1,
      source,
      confidence,
      outcome_ok: outcome_ok === 1,
      action_matches_outcome: chosen_action === outcome_action,
    });
  }

  return [...records.keys()].sort((a, b) => b - a).slice(0, limit)
    .map(id => JSON.stringify(records.get(id)) + "\n").join("");
}
