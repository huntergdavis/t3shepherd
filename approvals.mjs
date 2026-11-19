// Per-request owner approval of pending native T3 runtime requests.
//
// The desk dispatches `runtime-request.respond` through the owner's own T3
// session, server-side, so no new credential exists and no approval can be
// granted outside a deliberate press. Every attempt - accepted, refused or
// failed - writes exactly one audit row, so there is no unaudited path here.
import { randomUUID } from "node:crypto";
import { confirmationSequence } from "./public/confirmation.js";

// Only per-request decisions. `acceptForSession` and `acceptAlways` are a
// different decision and must never leave this surface.
export const PER_REQUEST_DECISIONS = new Set(["accept", "decline"]);

export const APPROVAL_SCHEMA = `CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decided_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  source TEXT NOT NULL,
  project TEXT,
  thread TEXT,
  request TEXT,
  decision TEXT NOT NULL,
  outcome TEXT NOT NULL,
  attempt TEXT,
  detail TEXT
)`;

function dispatchError(exit) {
  if (!exit || exit._tag !== "Failure") return null;
  const cause = Array.isArray(exit.cause) ? exit.cause : [];
  for (const item of cause) {
    const error = item?.error;
    if (error?._tag === "OrchestrationV2DispatchCommandError")
      return error.detail || error.message || null;
  }
  for (const item of cause) if (typeof item?.defect === "string") return item.defect;
  return null;
}

// One request/exit exchange over the same authenticated orchestration channel the
// browser uses: a short-lived ticket, then the command.
export async function dispatchOverT3(t3, cookie, command, timeoutMs = 8000) {
  const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket/rpc", t3), {
    method: "POST",
    headers: {
      cookie: cookie || "",
      "content-type": "application/json",
      "x-t3-orchestration-protocol": "2",
    },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!ticketResponse.ok) throw new Error("T3 is unavailable for approvals.");
  const { ticket } = await ticketResponse.json();
  if (typeof ticket !== "string" || !ticket)
    throw new Error("T3 is unavailable for approvals.");
  const url = new URL("/ws", t3);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(
      () => finish(new Error("T3 did not confirm the decision.")),
      timeoutMs,
    );
    function finish(error, value) {
      clearTimeout(timer);
      socket.onopen = socket.onerror = socket.onclose = socket.onmessage = null;
      try {
        socket.close();
      } catch {
        // A socket that never opened cannot be closed politely.
      }
      if (error) reject(error);
      else resolve(value);
    }
    socket.onopen = () =>
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "orchestration.dispatchCommand",
          payload: command,
          headers: [],
        }),
      );
    socket.onerror = socket.onclose = () =>
      finish(new Error("T3 is unavailable for approvals."));
    socket.onmessage = ({ data }) => {
      try {
        const decoded = JSON.parse(data);
        for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
          if (frame?._tag !== "Exit" || String(frame.requestId) !== "1") continue;
          if (frame.exit?._tag === "Success") return finish(null, frame.exit.value);
          return finish(
            new Error(dispatchError(frame.exit) || "T3 declined the decision."),
          );
        }
      } catch {
        finish(new Error("T3 did not confirm the decision."));
      }
    };
  });
}

export function createApprovals({ db, dispatch, now = () => new Date().toISOString() }) {
  db.exec(APPROVAL_SCHEMA);
  const insert = db.prepare(
    `INSERT INTO approvals(decided_at,actor,source,project,thread,request,decision,outcome,attempt,detail)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  );
  const record = (row) =>
    Number(
      insert.run(
        row.decided_at,
        row.actor,
        row.source,
        row.project ?? null,
        row.thread ?? null,
        row.request ?? null,
        row.decision,
        row.outcome,
        row.attempt ?? null,
        row.detail ?? null,
      ).lastInsertRowid,
    );

  // One decision per request at a time: a second tab or a replayed POST while a
  // dispatch is in flight is refused here rather than left to T3 to reject.
  const inFlight = new Set();

  return {
    // `scope` is the acting identity's project scope (a Set, or a function
    // returning one that is resolved lazily so a refused decision reads nothing)
    // and `resolveThread` returns the shell thread for its projectId, or null.
    // Both are structural today: the only acting identity is the owner session,
    // which holds every project, so this guard bites on unknown threads only.
    async decide({ actor, source, cookie, threadId, requestId, decision, scope, resolveThread }) {
      const base = {
        decided_at: now(),
        actor,
        source,
        thread: typeof threadId === "string" ? threadId : null,
        request: typeof requestId === "string" ? requestId : null,
        decision: typeof decision === "string" ? decision : "",
      };
      const refuse = (detail, project = null) => ({
        outcome: "refused",
        detail,
        project,
        auditId: record({ ...base, project, outcome: "refused", detail }),
      });
      const fail = (detail, project = null) => ({
        outcome: "failed",
        detail,
        project,
        auditId: record({ ...base, project, outcome: "failed", detail }),
      });

      if (!PER_REQUEST_DECISIONS.has(decision))
        return refuse(
          "This surface sends only per-request accept or decline; session or always grants are a separate decision.",
        );
      if (!base.thread || !base.request)
        return refuse("A thread id and a request id are required.");
      const key = base.thread + ":" + base.request;
      if (inFlight.has(key))
        return refuse(
          "A decision for this request is already in flight; its outcome is recorded when it settles.",
        );
      // Claimed before any T3 round trip. The resolver and scope reads are live T3
      // calls, so a guard added only around the dispatch lets two presses both
      // pass the check during that window.
      inFlight.add(key);
      try {
        let thread;
        try {
          thread = await resolveThread(threadId);
        } catch (error) {
          return fail(
            "Could not resolve the thread: " + (error?.message || "unknown error"),
          );
        }
        if (!thread) return refuse("That thread is not in this desk's thread list.");
        const project = thread.projectId ?? null;
        let allowed;
        try {
          allowed = typeof scope === "function" ? await scope() : scope;
        } catch (error) {
          // The scope read is a live T3 call; an outage here must still be audited.
          return fail(
            "Could not confirm the acting identity's project scope: " +
              (error?.message || "unknown error"),
            project,
          );
        }
        if (!project || !(allowed instanceof Set) || !allowed.has(project))
          return refuse(
            "That thread's project is outside the acting identity's project scope.",
            project,
          );

        // The intent row is written before the dispatch, so an action that happened
        // can never be missing from the trail; the outcome row follows it and both
        // carry the attempt id. Append-only: no row is ever updated.
        const attempt = randomUUID();
        record({ ...base, project, outcome: "dispatching", attempt });
        try {
          const result = await dispatch(
            {
              type: "runtime-request.respond",
              commandId: randomUUID(),
              threadId,
              requestId,
              decision,
            },
            cookie,
          );
          const sequence = confirmationSequence(result);
          if (sequence === null) {
            // A Success Exit without a sequence is not evidence that anything ran.
            const detail =
              "T3 answered without a valid dispatch sequence; the decision is not confirmed and the request may still be pending. Check the thread in T3.";
            return {
              outcome: "failed",
              detail,
              project,
              attempt,
              sequence: null,
              auditId: record({ ...base, project, outcome: "failed", attempt, detail }),
            };
          }
          return {
            outcome: "accepted",
            decision,
            project,
            attempt,
            sequence,
            auditId: record({
              ...base,
              project,
              outcome: "accepted",
              attempt,
              detail: "sequence " + sequence,
            }),
          };
        } catch (error) {
          const detail = error?.message || "T3 did not confirm the decision.";
          return {
            outcome: "failed",
            detail,
            project,
            attempt,
            auditId: record({ ...base, project, outcome: "failed", attempt, detail }),
          };
        }
      } finally {
        inFlight.delete(key);
      }
    },
    recent(limit = 20) {
      return db
        .prepare("SELECT * FROM approvals ORDER BY id DESC LIMIT ?")
        .all(Math.max(1, Math.min(200, Number(limit) || 20)));
    },
  };
}
