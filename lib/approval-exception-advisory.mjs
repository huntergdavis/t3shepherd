// Synthetic inspection priorities. Role and authority exceptions outrank card mechanics.
const recommendations = new Map([
  ["auto-self-approval", { recommendedAction: "inspect_independent_authority", riskScore: 1 }],
  ["auto-owner-reserved", { recommendedAction: "inspect_owner_reservation", riskScore: 1 }],
  ["auto-accept-not-offered", { recommendedAction: "inspect_offered_choices", riskScore: 0.5 }],
  ["auto-request-id-out-of-budget", { recommendedAction: "inspect_request_id_budget", riskScore: 0.5 }],
]);

/**
 * Advise on a synthetic broker audit row. The caller supplies a fresh pending
 * assertion for that exact card because an audit row can outlive the request.
 * decisionId correlates the advice within the fixture audit, and confidence
 * describes the outcome-to-inspection mapping.
 */
export function buildApprovalExceptionAdvisory(row, { pending } = {}) {
  if (pending !== true || !Number.isSafeInteger(row?.id) || row.id < 1 ||
      row.attempt !== null || row.decision !== null || row.sequence !== null) return null;

  const recommendation = recommendations.get(row.outcome);
  if (!recommendation) return null;
  return {
    workflow: "approval_exception",
    advisory: true,
    ...recommendation,
    confidence: 1,
    decisionId: "approval-exception:" + row.id,
  };
}
