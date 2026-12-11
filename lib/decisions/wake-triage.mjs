import { createDecisionRouter } from "../decision-router.mjs";

const incomplete = "incomplete_coverage_or_load_stall";
const inspect = "inspect_excerpt";
const runStatuses = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back", "quiet"]);
const excerptKinds = new Set([
  "deliverable", "coverage_gap", "retryable_read_failure", "authority_blocker", "unconfirmed_delivery",
]);

function loadBand(load) {
  if (load?.state !== "ok" || load.stale !== false || !Number.isSafeInteger(load.cpus) || load.cpus < 1) {
    return "unknown";
  }
  const averages = [load.load1, load.load5, load.load15];
  if (!averages.every(value => Number.isFinite(value) && value >= 0)) return "unknown";
  return averages.some(value => value >= load.cpus) ? "at-capacity" : "below-capacity";
}

const rules = [
  {
    id: "authority-blocker", action: "needs_vp_or_owner",
    matches: ({ evidence }) => evidence === "authority_blocker",
  },
  {
    id: "verified-deliverable", action: "complete_deliverable",
    matches: ({ status, evidence }) => status === "completed" && evidence === "deliverable",
  },
  {
    id: "unconfirmed-completion", action: incomplete,
    matches: ({ evidence }) => evidence === "deliverable",
  },
  {
    id: "coverage-gap", action: incomplete,
    matches: ({ evidence }) => evidence === "coverage_gap",
  },
  {
    id: "read-stall-under-load", action: incomplete,
    matches: ({ evidence, load }) => evidence === "retryable_read_failure" && load === "at-capacity",
  },
  {
    id: "bounded-read-retry", action: "needs_retry_bounded",
    matches: ({ evidence, load, retryAvailable }) =>
      evidence === "retryable_read_failure" && load === "below-capacity" && retryAvailable,
  },
  {
    id: "retry-prerequisites-unmet", action: incomplete,
    matches: ({ evidence }) => evidence === "retryable_read_failure",
  },
];

function advice({ action, source, confidence, reason, ruleId }) {
  return {
    workflow: "wake_triage",
    advisory: true,
    // A positive predicate can cue inspection of incomplete evidence.
    classification: action === inspect ? incomplete : action,
    actionable_for_coordinator: action !== incomplete,
    source: source === "gomodel" ? "synthetic" : source,
    confidence,
    reason: reason ?? ruleId ?? "synthetic-predicate",
  };
}

/**
 * Classify a synthetic { status, excerpt, load, retriesRemaining } fixture.
 * excerpt.verified asserts that the caller checked the evidence for this run.
 * A deliverable requires assignment evidence, and an authority blocker requires
 * a concrete VP/owner matter. Retry eligibility is for a safe, scoped read.
 * The load band compares each fresh load average with the reported CPU count.
 * Only typed evidence and a capacity band reach the injected in-memory client.
 */
export function createWakeTriage(options = {}) {
  // Accept either an options object ({ env, requestDecision }) or an env object directly,
  // e.g. createWakeTriage(process.env).
  let env = options;
  let requestDecision = () => ({ status: 503 });
  if (options && typeof options === "object" &&
      ("env" in options || "requestDecision" in options)) {
    env = options.env ?? {};
    if (typeof options.requestDecision === "function") requestDecision = options.requestDecision;
  }
  // The offline caller supplies the flag explicitly.
  if (env?.T3SHEPHERD_DECISION_WAKE_TRIAGE !== "1") return async () => null;

  const route = createDecisionRouter({
    rules: rules.map(({ matches, ...rule }) => ({ ...rule, matches: input => matches(JSON.parse(input)) })),
    question: {
      name: "actionable_for_coordinator",
      type: "predicate",
      instructions: "Do the projected run and host facts give the Coordinator a concrete item to inspect now?",
    },
    minConfidence: 0.8,
    maxInputChars: 256,
    timeoutMs: 500,
    trueAction: inspect,
    falseAction: incomplete,
    fallbackAction: incomplete,
  }, requestDecision);

  return async sample => {
    const { status, excerpt, load, retriesRemaining } = sample ?? {};
    if (!runStatuses.has(status)) {
      return advice({ action: incomplete, source: "fallback", confidence: 0, reason: "invalid-input" });
    }
    const kind = excerpt?.kind;
    const state = {
      status,
      evidence: excerpt?.verified === true && excerptKinds.has(kind) ? kind : "unverified",
      load: loadBand(load),
      retryAvailable: Number.isSafeInteger(retriesRemaining) && retriesRemaining > 0,
    };
    return advice(await route(JSON.stringify(state)));
  };
}
