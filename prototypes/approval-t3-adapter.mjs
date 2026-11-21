import { dispatchOverT3 } from "../approvals.mjs";

// Keep the owner session at a fixed loopback T3 service. No caller-selected URL.
const t3 = new URL("http://127.0.0.1:3773");

export function localT3ApprovalAdapter({ cookie, request = fetch, dispatch = dispatchOverT3 }) {
  async function read(path) {
    const response = await request(new URL(path, t3), {
      headers: { cookie, "x-t3-orchestration-protocol": "2" },
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error("T3 could not verify the pending request.");
    return response.json();
  }

  return {
    async readPending({ threadId, requestId }) {
      if (threadId === "." || threadId === "..") return null;
      const [{ environmentId }, { projection }] = await Promise.all([
        read("/.well-known/t3/environment"),
        read("/api/orchestration/threads/" + encodeURIComponent(threadId)),
      ]);
      const request = projection?.runtimeRequests?.find(({ id }) => id === requestId);
      if (!request || projection.thread?.archivedAt || projection.thread?.deletedAt) return null;
      const items = (projection.turnItems ?? []).filter((item) =>
        item.type === "approval_request" &&
        item.threadId === threadId &&
        item.requestId === request.id &&
        item.nodeId === request.nodeId &&
        item.requestKind === request.kind,
      );
      if (!request.nodeId || items.length !== 1) return null;
      return {
        environmentId,
        projectId: projection.thread?.projectId,
        threadId: projection.thread?.id,
        requestId: request.id,
        kind: request.kind,
        status: request.status,
        responseCapability: request.responseCapability,
        options: items[0].options,
      };
    },
    dispatch: (command) => dispatch(t3, cookie, command),
    // This transport records dispatch only, with no provider-delivery evidence.
    readDelivery: async () => null,
  };
}
