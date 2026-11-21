// The owner credential is sent only to the fixed local T3 service.
const t3 = new URL("http://127.0.0.1:3773");

export function offersApprovalDecision(options, decision) {
  return (decision === "accept" || decision === "decline") &&
    (options === undefined ||
      (Array.isArray(options) && options.some(option => option?.decision === decision)));
}

function approvalSocketExchange(url, target, timeoutMs, onApproval) {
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
      try { socket.close(); } catch {}
      if (error) reject(error);
      else resolve(result);
    }

    function fail() {
      finish(new Error("T3 approval RPC did not complete."));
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
            const approval = matchApproval(frame.exit.value, target);
            if (!onApproval) return finish(null, approval);
            const next = onApproval(approval);
            if (!next.command) return finish(null, next);
            phase = "decision";
            send("3", "orchestration.dispatchCommand", next.command);
          } else if (phase === "decision" && id === "3") {
            if (frame.exit?._tag !== "Success") return fail();
            return finish(null, frame.exit.value);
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
  if (cards.length !== 1 || typeof cards[0].id !== "string" || !cards[0].id) return null;
  const [card] = cards;
  return {
    environmentId, projectId, threadId, requestId, nodeId: request.nodeId, itemId: card.id,
    kind: request.kind, status: request.status, responseCapability: request.responseCapability,
    cardStatus: card.status, cardUpdatedAt: card.updatedAt,
    createdAt: request.createdAt, decision: request.decision,
    options: card.options,
    cardContent: JSON.stringify([card.prompt, card.reason, card.appName, card.fullAccessOverride, card.options]),
  };
}

function sameApproval(approval, expected) {
  return approval && typeof expected.createdAt === "string" &&
    approval.nodeId === expected.nodeId && approval.itemId === expected.itemId &&
    approval.kind === expected.kind && approval.createdAt === expected.createdAt;
}

export function localT3ApprovalAdapter({ cookie, request = fetch, timeoutMs = 6000 }) {
  async function openApproval(target, onApproval) {
    const response = await request(new URL("/api/auth/websocket-ticket/rpc", t3), {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-t3-orchestration-protocol": "2" },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error("T3 approval RPC did not complete.");
    const { ticket } = await response.json();
    if (typeof ticket !== "string" || !ticket) throw new Error("T3 did not issue an RPC ticket.");
    const url = new URL("/ws", t3);
    url.protocol = "ws:";
    url.searchParams.set("wsTicket", ticket);
    url.searchParams.set("orchestrationProtocol", "2");
    return approvalSocketExchange(url, target, timeoutMs, onApproval);
  }

  return {
    async readPending(target) {
      const approval = await openApproval(target);
      return approval?.cardStatus === "waiting" ? approval : null;
    },
    async dispatchVerified(command, expected, beforeSend) {
      if (command.type !== "runtime-request.respond" || command.threadId !== expected.threadId ||
          command.requestId !== expected.requestId || command.decision !== expected.decision ||
          typeof expected.cardUpdatedAt !== "string" ||
          !offersApprovalDecision(expected.options, command.decision))
        return { outcome: "approval-changed" };
      const response = await openApproval(expected, current => {
        if (!sameApproval(current, expected) || current.status !== "pending" ||
            current.cardStatus !== "waiting" || current.responseCapability?.type !== "live" ||
            current.responseCapability.providerSessionId !== expected.providerSessionId)
          return { outcome: "approval-changed" };
        if (!offersApprovalDecision(current.options, command.decision))
          return { outcome: "choice-withdrawn" };
        if (current.cardUpdatedAt !== expected.cardUpdatedAt || current.cardContent !== expected.cardContent)
          return { outcome: "approval-changed" };
        // Recheck scope and write the durable claim synchronously on the same
        // socket turn as the send. Native T3 checks pending state at dispatch.
        const refusal = beforeSend();
        return refusal ? { outcome: refusal } : { command };
      });
      return response ?? { outcome: "approval-changed" };
    },
    async readDecision(expected) {
      const approval = await openApproval(expected);
      return sameApproval(approval, expected) ? approval : null;
    },
    readDelivery: async () => null,
  };
}
