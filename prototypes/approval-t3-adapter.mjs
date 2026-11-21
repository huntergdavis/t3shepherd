// The owner credential is sent only to the fixed local T3 service.
const t3 = new URL("http://127.0.0.1:3773");

function readApprovalSocket(url, target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => fail(), timeoutMs);
    let settled = false;
    let phase = "connecting";

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
      if (error) reject(error);
      else resolve(result);
    }

    function fail() {
      finish(new Error("T3 could not verify the pending approval."));
    }

    function send(id, tag, payload) {
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    }

    socket.onopen = () => {
      try {
        phase = "identity";
        send("1", "server.getConfig", {});
      } catch {
        fail();
      }
    };
    socket.onerror = socket.onclose = fail;
    socket.onmessage = ({ data }) => {
      try {
        const decoded = JSON.parse(data);
        for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
          if (settled || frame?._tag !== "Exit") continue;
          const id = String(frame.requestId);
          if (phase === "identity" && id === "1") {
            if (frame.exit?._tag !== "Success") return fail();
            // Use the RPC server's descriptor, obtained on this connection.
            const identity = frame.exit.value?.environment?.environmentId;
            if (typeof identity !== "string" || !identity || identity !== target.environmentId)
              return finish(null, null);
            phase = "projection";
            send("2", "orchestration.getThreadProjection", { threadId: target.threadId });
          } else if (phase === "projection" && id === "2") {
            if (frame.exit?._tag !== "Success") return fail();
            return finish(null, matchApproval(frame.exit.value, target));
          }
        }
      } catch {
        fail();
      }
    };
  });
}

function matchApproval(projection, { environmentId, projectId, threadId, requestId }) {
  const thread = projection?.thread;
  if (thread?.id !== threadId || thread.projectId !== projectId ||
      thread.archivedAt || thread.deletedAt ||
      !Array.isArray(projection.runtimeRequests) || !Array.isArray(projection.turnItems))
    return null;
  const requests = projection.runtimeRequests.filter((item) => item?.id === requestId);
  if (requests.length !== 1 || !requests[0].nodeId) return null;
  const [request] = requests;
  const cards = projection.turnItems.filter((item) => item?.type === "approval_request" &&
    item.threadId === threadId && item.requestId === requestId &&
    item.nodeId === request.nodeId && item.requestKind === request.kind);
  if (cards.length !== 1 || cards[0].status !== "waiting" ||
      typeof cards[0].id !== "string" || !cards[0].id) return null;
  return {
    environmentId, projectId, threadId, requestId, nodeId: request.nodeId, itemId: cards[0].id,
    kind: request.kind, status: request.status, responseCapability: request.responseCapability,
    options: cards[0].options,
  };
}

export function localT3ApprovalAdapter({ cookie, request = fetch, timeoutMs = 6000 }) {
  return {
    async readPending(target) {
      const response = await request(new URL("/api/auth/websocket-ticket/rpc", t3), {
        method: "POST",
        headers: { cookie, "content-type": "application/json", "x-t3-orchestration-protocol": "2" },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error("T3 could not verify the pending approval.");
      const { ticket } = await response.json();
      if (typeof ticket !== "string" || !ticket) throw new Error("T3 did not issue an RPC ticket.");
      const url = new URL("/ws", t3);
      url.protocol = "ws:";
      url.searchParams.set("wsTicket", ticket);
      url.searchParams.set("orchestrationProtocol", "2");
      return readApprovalSocket(url, target, timeoutMs);
    },
    // The native command cannot require the observed choice at commit.
    environmentBoundDispatch: false,
    dispatch: async () => { throw new Error("Environment-bound dispatch unavailable."); },
    readDelivery: async () => null,
  };
}
