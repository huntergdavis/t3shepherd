import { createHash } from "node:crypto";
import { buildApprovalExceptionAdvisory, isApprovalExceptionRow } from "../../lib/approval-exception-advisory.mjs";
import { createDecisionRouter } from "../../lib/decision-router.mjs";
import { approvalKinds, validApprovalRequestId } from "../../public/native-approval.js";

function pendingCardRevision(auditTarget, environmentId, readProjection) {
  let target;
  try { target = JSON.parse(auditTarget); } catch { return null; }
  if (!Array.isArray(target) || target.length !== 4 || target[0] !== environmentId) return null;
  const [, projectId, threadId] = target;
  if (typeof projectId !== "string" || typeof threadId !== "string") return null;
  const projection = readProjection(environmentId, threadId);
  const thread = projection?.thread;
  if (thread?.id !== threadId || thread.projectId !== projectId || thread.archivedAt || thread.deletedAt ||
      !Array.isArray(projection.runtimeRequests) || !Array.isArray(projection.turnItems)) return null;

  const [request, duplicate] = projection.runtimeRequests.filter(item => {
    const id = item?.id;
    if (typeof id !== "string" || !id) return false;
    // Match the broker's audit encoding even when the raw ID exceeds the response budget.
    const key = validApprovalRequestId(id) ? id : { sha256: createHash("sha256").update(id, "utf16le").digest("hex") };
    return JSON.stringify([environmentId, projectId, threadId, key]) === auditTarget;
  });
  if (duplicate || request?.status !== "pending" || request.decision != null ||
      !approvalKinds.has(request.kind) || !request.nodeId) return null;

  const [card, ambiguous] = projection.turnItems.filter(item => item?.type === "approval_request" &&
    item.threadId === threadId && item.requestId === request.id && item.nodeId === request.nodeId &&
    item.requestKind === request.kind);
  if (ambiguous || card?.status !== "waiting" || typeof card.id !== "string" || !card.id ||
      typeof card.updatedAt !== "string" || !card.updatedAt) return null;
  return JSON.stringify([request.kind, request.nodeId, request.createdAt, request.responseCapability?.type,
    request.responseCapability?.providerSessionId, card.id, card.updatedAt]);
}

// The disposable collector reads synthetic snapshots and returns advice to its caller.
export function createApprovalExceptionInspection({ enabled, environmentId, readProjection, requestDecision } = {}) {
  if (enabled !== true || typeof requestDecision !== "function") return async () => [];

  const route = createDecisionRouter({
    question: {
      name: "show_exception_for_inspection",
      type: "predicate",
      instructions: "Should the synthetic exception category be shown for human inspection?",
    },
    minConfidence: 0.8,
    maxInputChars: 64,
    timeoutMs: 500,
    trueAction: "show_inspection",
    falseAction: "omit_inspection",
    fallbackAction: "omit_inspection",
  }, requestDecision);

  return async rows => {
    const assessed = [];
    for (const row of rows) {
      if (!isApprovalExceptionRow(row)) continue;
      const { target, outcome } = row;
      const revision = pendingCardRevision(target, environmentId, readProjection);
      const advice = buildApprovalExceptionAdvisory(row, { pending: revision !== null });
      if (!advice) continue;
      const assessment = await route(outcome);
      if (assessment.action === "show_inspection") assessed.push({ target, revision, advice });
    }
    // Earlier candidates can change while the final predicate is in flight.
    return assessed
      .filter(({ target, revision }) => pendingCardRevision(target, environmentId, readProjection) === revision)
      .map(({ advice }) => advice);
  };
}
