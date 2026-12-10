import { usageWindowDays } from "./gomodel-boundary.mjs";
import { normalizeSlug } from "./gomodel-contract.mjs";

const maxFixtureRows = 256;
const maxExportRows = 100;
export const maxDecisionOutcomeExportBytes = 16 * 1024;
const minCalibrationSamples = 5;
const minCandidateSamples = 10;
const minCandidateSupportPercent = 95;
const dayMs = 86_400_000;
const confidenceBins = [[0, 0.5], [0.5, 0.7], [0.7, 0.9], [0.9, 1]];
const sources = new Set(["rule", "gomodel", "fallback"]);
export const kevTrainingRevision = "6b719c3c3f367295f6ef336f4f751cf5ff970abc";
const requiredFields = [
  "id", "project", "workflow", "source", "confidence", "chosen_action",
  "outcome_action", "outcome_ok", "outcome_at",
];
const isConfidence = value => Number.isFinite(value) && value >= 0 && value <= 1;

function outcomeRecord(source, confidence, outcomeOk, actionMatchesOutcome) {
  return {
    schema_version: 1,
    source,
    confidence,
    outcome_ok: outcomeOk,
    action_matches_outcome: actionMatchesOutcome,
  };
}

function isCanonicalAction(value) {
  try {
    return normalizeSlug(value) === value;
  } catch {
    return false;
  }
}

function parseUtcTimestamp(value) {
  if (typeof value !== "string" || value.length !== 24) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function parseUtcDate(value) {
  return typeof value === "string" && value.length === 10
    ? parseUtcTimestamp(value + "T00:00:00.000Z")
    : NaN;
}

function requireFixtureRows(rows) {
  if (!Array.isArray(rows) || rows.length > maxFixtureRows) {
    throw new TypeError("Expected an array of at most 256 decision fixture rows");
  }
}

function collectDecisionOutcomes(rows, project, workflow, interval) {
  const records = new Map();
  const rowCount = rows.length;
  for (let index = 0; index < rowCount; index++) {
    const row = rows[index];
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        (project != null && row.project !== project) ||
        (workflow != null && row.workflow !== workflow) ||
        !requiredFields.every(field => Object.hasOwn(row, field))) continue;

    const { id, source, confidence, chosen_action, outcome_action, outcome_ok, outcome_at } = row;
    const outcomeTime = parseUtcTimestamp(outcome_at);
    if (!Number.isSafeInteger(id) || id < 1 || !sources.has(source) ||
        !isConfidence(confidence) ||
        (outcome_ok !== 0 && outcome_ok !== 1) || !Number.isFinite(outcomeTime) ||
        !isCanonicalAction(outcome_action) || !isCanonicalAction(chosen_action)) continue;

    if (interval) {
      const createdTime = Object.hasOwn(row, "created_at") ? parseUtcTimestamp(row.created_at) : NaN;
      if (!(interval.start <= createdTime && createdTime <= outcomeTime && outcomeTime < interval.end)) continue;
    }

    if (records.has(id)) throw new TypeError("Duplicate decision outcome export row ID");
    records.set(id, {
      chosenAction: chosen_action,
      evidence: outcomeRecord(source, confidence, outcome_ok === 1, chosen_action === outcome_action),
    });
  }
  return records;
}

function serializeOutcomeRecords(records, limit) {
  return [...records.keys()].sort((a, b) => b - a).slice(0, limit)
    .map(id => JSON.stringify(records.get(id).evidence) + "\n").join("");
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
  requireFixtureRows(rows);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxExportRows) {
    throw new TypeError("Invalid decision outcome export limit");
  }
  const records = collectDecisionOutcomes(rows, normalizeSlug(project), normalizeSlug(workflow));
  return serializeOutcomeRecords(records, limit);
}

/**
 * Assess one proposed action for a condition selected by a human. Supply all
 * matching materialized synthetic rows from one snapshot, including rows with
 * other chosen actions or failed outcomes. Rows pass the same eligibility
 * checks as the redacted export.
 *
 * Count every complete, valid in-scope observation from all three sources up
 * to the 256-row input cap.
 * Support requires success and agreement between the proposed, chosen and
 * observed actions. Every other eligible observation counts as one conflict.
 * Below 10 observations, return the counts and refuse to report a support rate.
 * A support rate of at least 95% qualifies the summary for human review alone.
 * The output contains only aggregate counts, fixed labels and threshold values.
 */
export function summarizeDecisionRuleCandidate(rows, { project, workflow, action } = {}) {
  requireFixtureRows(rows);
  const candidateAction = normalizeSlug(action);
  const records = collectDecisionOutcomes(rows, normalizeSlug(project), normalizeSlug(workflow));
  const sourceCounts = Object.fromEntries([...sources].map(source => [source, 0]));
  let supportCount = 0;
  for (const { chosenAction, evidence } of records.values()) {
    sourceCounts[evidence.source]++;
    if (chosenAction === candidateAction && evidence.outcome_ok && evidence.action_matches_outcome) supportCount++;
  }

  const sampleCount = records.size;
  const sparse = sampleCount < minCandidateSamples;
  let status = "insufficient-data";
  if (!sparse) {
    status = supportCount * 100 >= sampleCount * minCandidateSupportPercent
      ? "eligible-for-human-review"
      : "below-support-threshold";
  }
  return {
    schema_version: 1,
    review_only: true,
    status,
    minimum_sample_count: minCandidateSamples,
    minimum_support_rate: minCandidateSupportPercent / 100,
    sample_count: sampleCount,
    support_count: supportCount,
    conflict_count: sampleCount - supportCount,
    source_counts: sourceCounts,
    support_rate: sparse ? null : supportCount / sampleCount,
  };
}

function parseOutcomeLine(line) {
  const errorMessage = "Invalid version 1 redacted decision outcome record";
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    throw new TypeError(errorMessage);
  }

  const { source, confidence, outcome_ok, action_matches_outcome } = record ?? {};
  // Check the exact projection, including keys that JSON.parse could have overwritten.
  if (!sources.has(source) || !isConfidence(confidence) ||
      typeof outcome_ok !== "boolean" || typeof action_matches_outcome !== "boolean" ||
      line !== JSON.stringify(outcomeRecord(source, confidence, outcome_ok, action_matches_outcome))) {
    throw new TypeError(errorMessage);
  }
  return record;
}

function parseOutcomeExport(jsonl) {
  if (typeof jsonl !== "string" || jsonl.length > maxDecisionOutcomeExportBytes ||
      Buffer.byteLength(jsonl) > maxDecisionOutcomeExportBytes) {
    throw new TypeError("Expected a redacted decision outcome export of at most 16 KiB");
  }
  if (jsonl !== "" && !jsonl.endsWith("\n")) {
    throw new TypeError("Expected LF-terminated decision outcome JSONL");
  }
  const lines = jsonl === "" ? [] : jsonl.slice(0, -1).split("\n", maxExportRows + 1);
  if (lines.length > maxExportRows) {
    throw new TypeError("Expected at most 100 redacted decision outcome records");
  }
  return lines.map(parseOutcomeLine);
}

/**
 * Project 1–100 canonical version 1 redacted outcome records (at most 16 KiB)
 * into labelled JSONL for offline Kev-0.8B format qualification. kevRevision
 * is the full source commit for the Kev 1.0 data format and load_records loader.
 * State contains only source and confidence. The recorded success and action
 * agreement flags become separate boolean labels on two fixed noul questions.
 * @see https://github.com/jaredpalmer/kev/blob/6b719c3c3f367295f6ef336f4f751cf5ff970abc/skills/kev-finetune/references/data-format.md
 */
export function projectKevOutcomeFixtures(jsonl, kevRevision) {
  if (kevRevision !== kevTrainingRevision) {
    throw new TypeError("Unsupported Kev training schema revision");
  }
  const records = parseOutcomeExport(jsonl);
  if (records.length === 0) {
    throw new TypeError("Kev training fixtures require at least one decision outcome");
  }
  return records.map(({ source, confidence, outcome_ok, action_matches_outcome }) => JSON.stringify({
    state: { source, confidence },
    questions: {
      outcome_ok: {
        type: "noul",
        instructions: "Did the decision have a successful recorded outcome?",
        label: outcome_ok,
      },
      action_matches_outcome: {
        type: "noul",
        instructions: "Did the chosen action match the recorded outcome action?",
        label: action_matches_outcome,
      },
    },
  }) + "\n").join("");
}

function summarizeSamples(samples) {
  const sampleCount = samples.length;
  if (sampleCount < minCalibrationSamples) {
    return {
      sample_count: sampleCount,
      status: "insufficient-data",
      mean_confidence: null,
      action_agreement_rate: null,
      brier_score: null,
    };
  }

  let confidenceSum = 0;
  let agreements = 0;
  let squaredError = 0;
  for (const { confidence, action_matches_outcome } of samples) {
    const observed = Number(action_matches_outcome);
    confidenceSum += confidence;
    agreements += observed;
    squaredError += (confidence - observed) ** 2;
  }
  return {
    sample_count: sampleCount,
    status: "descriptive",
    mean_confidence: confidenceSum / sampleCount,
    action_agreement_rate: agreements / sampleCount,
    brier_score: squaredError / sampleCount,
  };
}

/**
 * Summarize one scoped synthetic export from exportDecisionOutcomes, accepting
 * its exact version 1 JSONL format (up to 100 lines and 16 KiB).
 *
 * Count all sources. GoModel confidence estimates the selected action's
 * probability. Rule confidence is fixed, and fallback confidence can refer to
 * a rejected proposal. Brier score compares GoModel confidence with
 * action_matches_outcome. outcome_ok records operational success.
 *
 * Overall model metrics and each bin use a five-observation display minimum.
 * Smaller groups report counts and null metrics. Bin lower bounds are
 * inclusive, and upper bounds are exclusive except for the final bound of 1.
 */
export function summarizeDecisionCalibration(jsonl) {
  const records = parseOutcomeExport(jsonl);
  const sourceCounts = Object.fromEntries([...sources].map(source => [source, 0]));
  const modelSamples = [];
  for (const record of records) {
    sourceCounts[record.source]++;
    if (record.source === "gomodel") modelSamples.push(record);
  }
  // Sum in a fixed order so reordering an export doesn't change floating-point results.
  modelSamples.sort((a, b) => a.confidence - b.confidence ||
    Number(a.action_matches_outcome) - Number(b.action_matches_outcome));

  const bins = confidenceBins.map(([lower, upper]) => ({
    lower_bound: lower,
    upper_bound: upper,
    ...summarizeSamples(modelSamples.filter(({ confidence }) =>
      confidence >= lower && (confidence < upper || upper === 1))),
  }));
  return {
    schema_version: 1,
    sample_count: records.length,
    source_counts: sourceCounts,
    minimum_sample_count: minCalibrationSamples,
    gomodel: { ...summarizeSamples(modelSamples), bins },
  };
}

function projectCalendarUsage(report, scope, window) {
  if (report == null || report.status === "degraded") return { status: "unavailable", totals: null };
  if (report.status !== "ok") return { status: "invalid-report", totals: null };
  if (report.scope !== scope) return { status: "scope-mismatch", totals: null };
  if (Object.keys(window).some(field => report.window?.[field] !== window[field])) {
    return { status: "window-mismatch", totals: null };
  }

  const { requests, providerCost, billedCost } = report.totals ?? {};
  if (!Number.isSafeInteger(requests) || requests < 0 ||
      [providerCost, billedCost].some(cost => cost !== null && (!Number.isFinite(cost) || cost < 0))) {
    return { status: "invalid-report", totals: null };
  }
  return { status: "available", totals: { requests, providerCost, billedCost } };
}

/**
 * Project calendar context from one synthetic #202 Desk aggregate and up to
 * 256 materialized synthetic #203 rows. Dates are inclusive UTC dates.
 * The workflow cohort requires creation and recorded outcome within the
 * window, in chronological order. Calibration uses up to the newest 100
 * eligible IDs. The eligibility count describes the supplied fixture rows.
 *
 * Usage covers the entire project and keeps native provider and billed costs
 * separately nullable. The usage report has no workflow breakdown, decision
 * key or snapshot cutoff. Matching date labels establish calendar context only.
 */
export function projectDecisionCalibrationEvidence(rows, usageReport, { project, workflow, startDate, endDate } = {}) {
  requireFixtureRows(rows);
  const projectSlug = normalizeSlug(project);
  const workflowSlug = normalizeSlug(workflow);
  const start = parseUtcDate(startDate);
  const end = parseUtcDate(endDate) + dayMs;
  const days = (end - start) / dayMs;
  if (!usageWindowDays.includes(days)) throw new RangeError("Expected a 1, 7, or 30 day UTC calendar window");

  const window = { days, kind: "calendar", timeZone: "UTC", startDate, endDate };
  const records = collectDecisionOutcomes(rows, projectSlug, workflowSlug, { start, end });
  return {
    schema_version: 1,
    alignment: "calendar-dates-only",
    window,
    project_usage: projectCalendarUsage(usageReport, "/projects/" + projectSlug, window),
    workflow_calibration: {
      eligible_outcome_count: records.size,
      ...summarizeDecisionCalibration(serializeOutcomeRecords(records, maxExportRows)),
    },
  };
}

/**
 * Count rule-promotion candidate statuses across all project/workflow/action
 * groups in up to 256 materialized ledger rows. Returns only aggregate counts
 * and a fixed schema version. No raw rows, previews, IDs, action names, or secrets.
 */
export function summarizeDecisionRuleCandidateCounts(rows) {
  requireFixtureRows(rows);
  const pairActions = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const { project, workflow, chosen_action } = row;
    if (typeof project !== "string" || typeof workflow !== "string" || typeof chosen_action !== "string") continue;
    let projectSlug, workflowSlug, actionSlug;
    try {
      projectSlug = normalizeSlug(project);
      workflowSlug = normalizeSlug(workflow);
      actionSlug = normalizeSlug(chosen_action);
    } catch { continue; }
    const pairKey = projectSlug + "\0" + workflowSlug;
    let pair = pairActions.get(pairKey);
    if (!pair) {
      pair = { project: projectSlug, workflow: workflowSlug, actions: new Set() };
      pairActions.set(pairKey, pair);
    }
    pair.actions.add(actionSlug);
  }

  const counts = { eligible_for_human_review: 0, below_support_threshold: 0, insufficient_data: 0, total: 0 };
  for (const { project, workflow, actions } of pairActions.values()) {
    for (const action of actions) {
      const result = summarizeDecisionRuleCandidate(rows, { project, workflow, action });
      if (result.status === "eligible-for-human-review") counts.eligible_for_human_review++;
      else if (result.status === "below-support-threshold") counts.below_support_threshold++;
      else counts.insufficient_data++;
      counts.total++;
    }
  }
  return { ...counts };
}

/**
 * Summarize a bounded decision ledger snapshot: aggregate calibration across
 * all project/workflow outcomes plus rule-candidate counts. Returns only
 * aggregate counts and fixed labels. No raw rows, previews, IDs, action names,
 * project/workflow names, or secrets.
 */
export function summarizeDecisionLedger(rows, { limit = maxExportRows } = {}) {
  requireFixtureRows(rows);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxExportRows) {
    throw new TypeError("Invalid decision outcome export limit");
  }
  const jsonl = serializeOutcomeRecords(collectDecisionOutcomes(rows, null, null), limit);
  return {
    schema_version: 1,
    calibration: summarizeDecisionCalibration(jsonl),
    rule_candidates: summarizeDecisionRuleCandidateCounts(rows),
  };
}
