import { exportDecisionOutcomes, summarizeDecisionCalibration } from "./decision-learn.mjs";
import { ledgerLabel } from "./decision-redaction.mjs";

const scopeKeys = ["environmentId", "projectId", "workflowId"];

function scopeValues(scope) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope) ||
      Reflect.ownKeys(scope).length !== scopeKeys.length) return null;
  const values = scopeKeys.map(key => Object.getOwnPropertyDescriptor(scope, key)?.value);
  return values.every(value => typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value.isWellFormed() && !value.includes("\0") && value.trim() === value) ? values : null;
}

function sameScope(left, right) {
  return left !== null && right !== null && left.every((value, index) => value === right[index]);
}

/**
 * Bind one offline reader to a trusted writer-side registration. The operator
 * supplies the ledger's scope, canonical slugs, and a synchronous reader for
 * one bounded snapshot. The reader must already be tied to that ledger by the
 * registration. Legacy SQLite rows and redacted exports carry no evidence of
 * that authority. No path, callback, or slug comes from the read request.
 */
export function createScopedDecisionOutcomeReader({ scope, project, workflow, readSnapshot }) {
  const bound = scopeValues(scope);
  if (bound === null || typeof readSnapshot !== "function" ||
      ledgerLabel(project) !== project || ledgerLabel(workflow) !== workflow) {
    throw new TypeError("Invalid decision outcome binding");
  }

  // The caller supplies an independently verified grant on every read.
  return (grant, request) => {
    const requested = scopeValues(request);
    if (!sameScope(bound, requested) || !sameScope(scopeValues(grant), requested)) return undefined;

    try {
      const rows = readSnapshot({ project, workflow });
      const jsonl = exportDecisionOutcomes(rows, { project, workflow, limit: 100 });
      return { jsonl, calibration: summarizeDecisionCalibration(jsonl) };
    } catch {
      throw new Error("Decision outcome snapshot unavailable");
    }
  };
}
