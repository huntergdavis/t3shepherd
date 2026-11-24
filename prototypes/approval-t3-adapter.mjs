import { canChooseApproval, matchApproval, offersApprovalDecision, validApprovalRequestId } from "../public/native-approval.js";

import { delegatedApprovalParent } from "../lib/approval-delegation.mjs";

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

    let approval, parentId = target.parentId;
    function activeThread(value, id, project) {
      const thread = value?.thread;
      return thread?.id === id && !thread.archivedAt && !thread.deletedAt &&
        (project === undefined || thread.projectId === project) &&
        [null, "fork"].includes(thread.lineage?.relationshipToParent);
    }

    function send(id, tag, payload) {
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    }

    function readTarget() {
      phase = "projection";
      send("2", "orchestration.getThreadProjection", { threadId: target.threadId });
    }

    function readParent() {
      phase = "parent";
      send("parent", "orchestration.getThreadProjection", { threadId: parentId });
    }

    function readDecisionInputs() {
      // During dispatch the parent is already pinned. Read it before the
      // final target card so no extra network read separates card and claim.
      if (parentId) readParent();
      else readTarget();
    }

    function authorization() {
      if (!onApproval) return finish(null, approval);
      const next = onApproval(approval);
      if (!next.command) return finish(null, next);
      phase = "decision";
      send("3", "orchestration.dispatchCommand", next.command);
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
            if (target.claimedActor) {
              phase = "actor";
              send("actor", "orchestration.getThreadProjection", { threadId: target.claimedActor });
            } else readDecisionInputs();
          } else if (phase === "actor" && id === "actor") {
            if (frame.exit?._tag !== "Success") return fail();
            const actor = frame.exit.value;
            // Linked delegates have root lineage in this executor despite
            // being subagents of a thread in another environment.
            if (!activeThread(actor, target.claimedActor) || actor.thread.delegatedFrom != null)
              return finish(null, { refusal: "role-unresolved" });
            readDecisionInputs();
          } else if (phase === "projection" && id === "2") {
            if (frame.exit?._tag !== "Success") return fail();
            const projection = frame.exit.value;
            approval = matchApproval(projection, target);
            if (approval && target.requireLiveSession) {
              const sessions = Array.isArray(projection.providerSessions) ? projection.providerSessions : [];
              const matching = sessions.filter(session => session?.id === approval.responseCapability?.providerSessionId);
              approval.providerSessionActive = matching.length === 1 &&
                ["ready", "running", "waiting"].includes(matching[0].status);
            }
            if (!target.resolveDelegated && !target.parentId) return authorization();
            const observedParent = delegatedApprovalParent(projection?.thread);
            if (!approval || !observedParent || (target.parentId && observedParent !== target.parentId))
              return finish(null, { refusal: "role-unresolved" });
            if (target.parentId) return authorization();
            parentId = observedParent;
            readParent();
          } else if (phase === "parent" && id === "parent") {
            if (frame.exit?._tag !== "Success") return fail();
            if (!activeThread(frame.exit.value, parentId, target.projectId))
              return finish(null, { refusal: "role-unresolved" });
            if (target.parentId) readTarget();
            else {
              approval.delegatedParentId = parentId;
              authorization();
            }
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
    supportsDelegatedTargets: true,
    async readPending(target) {
      const approval = await openApproval(target);
      return approval?.refusal || approval?.cardStatus === "waiting" ? approval : null;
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
            ((expected.source === "automatic-watcher" || expected.parentId) && current.decision != null))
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
      return response?.refusal ? { outcome: response.refusal } : response ?? { outcome: "approval-changed" };
    },
    async readDecision(expected) {
      const approval = await openApproval(expected);
      return sameApproval(approval, expected) ? approval : null;
    },
    readDelivery: async () => null,
  };
}
