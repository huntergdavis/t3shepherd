// RuntimeRequestId is unbounded in T3. This is the desk's local wire budget.
export const approvalRequestIdLimit = 8 * 1024;
export const approvalRequestBodyLimit = 32 * 1024;
const encoder = new TextEncoder();

export function validApprovalRequestId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= approvalRequestIdLimit &&
    value.trim() === value && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value) &&
    encoder.encode(value).length <= approvalRequestIdLimit;
}

export const approvalKinds = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission"]);

export function offersApprovalDecision(options, decision) {
  return (decision === "accept" || decision === "decline") &&
    (options === undefined ||
      (Array.isArray(options) && options.some(option => option?.decision === decision)));
}

export function matchApproval(projection, { environmentId, projectId, threadId, requestId }) {
  if (!validApprovalRequestId(requestId)) return null;
  const thread = projection?.thread;
  if (!thread || thread.id !== threadId || thread.projectId !== projectId ||
      thread.archivedAt || thread.deletedAt ||
      !Array.isArray(projection.runtimeRequests) || !Array.isArray(projection.turnItems))
    return null;
  const requests = projection.runtimeRequests.filter((item) => item?.id === requestId);
  if (requests.length !== 1 || !requests[0].nodeId || !approvalKinds.has(requests[0].kind)) return null;
  const [request] = requests;
  const cards = projection.turnItems.filter((item) => item?.type === "approval_request" &&
    item.threadId === threadId && item.requestId === requestId &&
    item.nodeId === request.nodeId && item.requestKind === request.kind);
  if (cards.length !== 1 || typeof cards[0].id !== "string" || !cards[0].id) return null;
  const [card] = cards;
  return {
    environmentId, projectId, threadId, requestId, nodeId: request.nodeId, itemId: card.id,
    kind: request.kind, status: request.status, responseCapability: request.responseCapability,
    cardStatus: card.status, cardUpdatedAt: card.updatedAt,
    createdAt: request.createdAt, decision: request.decision,
    title: card.title, prompt: card.prompt, reason: card.reason, appName: card.appName, fullAccessOverride: card.fullAccessOverride,
    options: card.options,
    cardContent: JSON.stringify([card.title, card.prompt, card.reason, card.appName, card.fullAccessOverride, card.options]),
  };
}

export function approvalSnapshot(card) {
  return JSON.stringify([
    card.projectId, card.threadId, card.requestId, card.nodeId, card.itemId, card.kind,
    card.createdAt, card.cardUpdatedAt, card.responseCapability?.providerSessionId, card.cardContent,
  ]);
}

function hasActionDetail(value) {
  if (typeof value !== "string") return false;
  const detail = value.trim();
  return Boolean(detail) && !/^muse requests permission$/i.test(detail);
}

export function canChooseApproval(card, decision) {
  return card?.status === "pending" && card.cardStatus === "waiting" &&
    [card.title, card.prompt].some(hasActionDetail) &&
    typeof card.createdAt === "string" && Boolean(card.createdAt) &&
    typeof card.cardUpdatedAt === "string" && Boolean(card.cardUpdatedAt) &&
    card.responseCapability?.type === "live" && Boolean(card.responseCapability.providerSessionId) &&
    offersApprovalDecision(card.options, decision);
}
