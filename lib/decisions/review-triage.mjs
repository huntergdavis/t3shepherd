import { createDecisionRouter } from "../decision-router.mjs";

const workflow = "review_triage";
const followup = "valid_followup";
// Owner policies [review-severity] and [follow-up-filter].
const criteria = [
  {
    id: "confirmed-defect",
    action: "blocker",
    kinds: ["changed_behavior_bug", "security_flaw", "permission_flaw", "regression", "data_loss"],
    evidence: ["reproduction", "failing_test", "defect_trace"],
  },
  {
    id: "unmet-owner-requirement",
    action: "blocker",
    kinds: ["unmet_owner_requirement"],
    evidence: ["requirement_check"],
  },
  {
    id: "untested-main-change",
    action: "blocker",
    kinds: ["untested_main_changed_path"],
    evidence: ["main_path_coverage_gap"],
  },
  {
    id: "nonblocking-impact",
    action: followup,
    kinds: ["correctness", "data", "security"],
    evidence: ["nonblocking_observation"],
  },
  {
    id: "cosmetic-only",
    action: "drop_noise",
    kinds: ["polish", "comments", "wording", "style"],
    evidence: ["scope_check"],
  },
  {
    id: "ancillary-coverage-only",
    action: "drop_noise",
    kinds: ["coverage_only"],
    evidence: ["ancillary_coverage_gap"],
  },
];
const findingKinds = new Set(["uncertain", ...criteria.flatMap(rule => rule.kinds)]);
const evidenceKinds = new Set(criteria.flatMap(rule => rule.evidence));

function verifiedEvidenceKind(evidence) {
  if (evidence?.verified !== true || !evidenceKinds.has(evidence.kind)) return null;
  const { ref } = evidence;
  if (typeof ref !== "string" || ref.length > 256) return null;
  const match = /^([A-Za-z0-9._/-]+):[1-9][0-9]{0,8}$/.exec(ref);
  if (!match || match[0] !== ref || match[1].split("/").some(part => !part || part === "." || part === "..")) return null;
  return evidence.kind;
}

function projectFinding(finding) {
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) finding = {};
  const { kind, evidence, holdRounds = 0, disputed = false } = finding;
  return {
    kind: findingKinds.has(kind) ? kind : null,
    evidenceKind: verifiedEvidenceKind(evidence),
    holdRounds: Number.isSafeInteger(holdRounds) && holdRounds >= 0 ? holdRounds : null,
    disputed: typeof disputed === "boolean" ? disputed : null,
  };
}

const fallback = reason => ({ source: "fallback", action: followup, confidence: 0, reason });

/**
 * Advise on one synthetic finding. A verified evidence kind asserts that the
 * caller checked the observation at its repository-relative path:line citation.
 * nonblocking_observation supports a limited impact with no blocker criterion.
 * scope_check and ancillary_coverage_gap confirm the narrower scope of noise.
 * The predicate sees only the finding kind and the projected evidence kind.
 * An optional recordAdvice(entry) can append the projection to a test ledger.
 */
export function createReviewTriage({ requestDecision = () => ({ status: 503 }), recordAdvice } = {}) {
  const route = createDecisionRouter({
    rules: criteria.map(({ id, action, kinds, evidence }) => ({
      id, action,
      matches(input) {
        const [kind, evidenceKind] = input.split(":");
        return kinds.includes(kind) && evidence.includes(evidenceKind);
      },
    })),
    question: {
      name: "has_reproduced_evidence",
      type: "predicate",
      instructions: "Do the finding kind and verified evidence kind indicate a reproduction, failing test, or concrete defect in changed behavior?",
    },
    minConfidence: 0.8,
    timeoutMs: 500,
    // Predicate confidence alone cannot establish a severity or a basis for dropping a finding.
    trueAction: followup,
    falseAction: followup,
    fallbackAction: followup,
  }, requestDecision);

  return async finding => {
    const state = projectFinding(finding);
    const { kind, evidenceKind, holdRounds, disputed } = state;
    let decision;
    if (!kind || holdRounds === null || disputed === null) decision = fallback("invalid-input");
    else if (disputed) decision = fallback("disputed-finding");
    else decision = await route(`${kind}:${evidenceKind ?? "unverified"}`);

    // At the round cap, the VP cue concerns the remaining blockers in the review.
    const needsVpRuling = disputed === true || holdRounds >= 2;
    const advice = {
      workflow,
      advisory: true,
      disposition: decision.action,
      source: decision.source === "gomodel" ? "synthetic" : decision.source,
      confidence: decision.confidence,
      has_reproduced_evidence_probability: decision.answer?.probability ?? null,
      reason: decision.reason ?? decision.ruleId ?? "synthetic-evidence-assessment",
      non_blocking_reason: decision.ruleId === "nonblocking-impact"
        ? `The verified ${kind} concern has no evidence meeting a blocker criterion.`
        : null,
      needs_human_review: decision.source !== "rule" || needsVpRuling,
      needs_vp_ruling: needsVpRuling,
    };
    if (!recordAdvice) return advice;

    try {
      const id = await recordAdvice({ workflow, project: "synthetic-review-triage", stateText: JSON.stringify(state), decision });
      if (Number.isSafeInteger(id) && id > 0) return { ...advice, decision_id: id };
    } catch {
      // The optional ledger is independent of the advice. Its error can contain a local path.
    }
    return { ...advice, ledger_status: "unavailable" };
  };
}
