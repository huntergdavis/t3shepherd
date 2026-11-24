import { canChooseApproval, matchApproval, offersApprovalDecision, validApprovalRequestId } from "../public/native-approval.js";

export const approvalDispatchTimeoutMs = 30_000;

// The owner credential is sent only to the fixed local T3 service.
const t3 = new URL("http://127.0.0.1:3773");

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
          if (settled) return;
          if (frame?._tag === "Ping") {
            socket.send(JSON.stringify({ _tag: "Pong" }));
            continue;
          }
          if (frame?._tag !== "Exit") continue;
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
            const projection = frame.exit.value;
            const approval = matchApproval(projection, target);
            if (approval && target.requireLiveSession) {
              const sessions = Array.isArray(projection.providerSessions) ? projection.providerSessions : [];
              const matching = sessions.filter(session => session?.id === approval.responseCapability?.providerSessionId);
              approval.providerSessionActive = matching.length === 1 &&
                ["ready", "running", "waiting"].includes(matching[0].status);
            }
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

function sameApproval(approval, expected) {
  return approval && typeof expected.createdAt === "string" &&
    approval.nodeId === expected.nodeId && approval.itemId === expected.itemId &&
    approval.kind === expected.kind && approval.createdAt === expected.createdAt;
}

export function localT3ApprovalAdapter({ cookie, bearerToken, request = fetch, timeoutMs = 6000, dispatchTimeoutMs = approvalDispatchTimeoutMs }) {
  if (Boolean(cookie) === Boolean(bearerToken)) throw new Error("Provide exactly one T3 session credential.");
  async function openApproval(target, onApproval, socketTimeoutMs = timeoutMs) {
    if (!validApprovalRequestId(target.requestId)) return null;
    const response = await request(new URL("/api/auth/websocket-ticket/rpc", t3), {
      method: "POST",
      headers: { ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : { cookie }), "content-type": "application/json", "x-t3-orchestration-protocol": "2" },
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
    return approvalSocketExchange(url, target, socketTimeoutMs, onApproval);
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
            current.responseCapability.providerSessionId !== expected.providerSessionId ||
            (expected.requireLiveSession && !current.providerSessionActive) ||
            (expected.source === "automatic-watcher" && current.decision != null))
          return { outcome: "approval-changed" };
        if (!offersApprovalDecision(current.options, command.decision))
          return { outcome: "choice-withdrawn" };
        if (!canChooseApproval(current, command.decision) ||
            current.cardUpdatedAt !== expected.cardUpdatedAt || current.cardContent !== expected.cardContent)
          return { outcome: "approval-changed" };
        // Recheck scope and write the durable claim synchronously on the same
        // socket turn as the send. Native T3 checks pending state at dispatch.
        const refusal = beforeSend();
        return refusal ? { outcome: refusal } : { command };
      }, dispatchTimeoutMs);
      return response ?? { outcome: "approval-changed" };
    },
    async readDecision(expected) {
      const approval = await openApproval(expected);
      return sameApproval(approval, expected) ? approval : null;
    },
    readDelivery: async () => null,
  };
}
