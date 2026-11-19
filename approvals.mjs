// Per-request owner approval of pending native T3 runtime requests.
//
// The desk dispatches `runtime-request.respond` through the owner's own T3
// session, server-side, so no new credential exists and no approval can be
// granted outside a deliberate press. Every attempt - accepted, refused or
// failed - writes exactly one audit row, so there is no unaudited path here.
import { randomUUID } from "node:crypto";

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
    `INSERT INTO approvals(decided_at,actor,source,project,thread,request,decision,outcome,detail)
     VALUES(?,?,?,?,?,?,?,?,?)`,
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
        row.detail ?? null,
      ).lastInsertRowid,
    );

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

      if (!PER_REQUEST_DECISIONS.has(decision))
        return refuse(
          "This surface sends only per-request accept or decline; session or always grants are a separate decision.",
        );
      if (!base.thread || !base.request)
        return refuse("A thread id and a request id are required.");

      let thread;
      try {
        thread = await resolveThread(threadId);
      } catch (error) {
        const detail = "Could not resolve the thread: " + (error?.message || "unknown error");
        return {
          outcome: "failed",
          detail,
          auditId: record({ ...base, outcome: "failed", detail }),
        };
      }
      if (!thread)
        return refuse("That thread is not in this desk's thread list.");
      const project = thread.projectId ?? null;
      const allowed = typeof scope === "function" ? await scope() : scope;
      if (!project || !(allowed instanceof Set) || !allowed.has(project))
        return refuse(
          "That thread's project is outside the acting identity's project scope.",
          project,
        );

      const command = {
        type: "runtime-request.respond",
        commandId: randomUUID(),
        threadId,
        requestId,
        decision,
      };
      try {
        const result = await dispatch(command, cookie);
        const sequence = Number.isSafeInteger(result?.sequence) ? result.sequence : null;
        return {
          outcome: "accepted",
          decision,
          project,
          sequence,
          auditId: record({
            ...base,
            project,
            outcome: "accepted",
            detail: sequence === null ? null : "sequence " + sequence,
          }),
        };
      } catch (error) {
        const detail = error?.message || "T3 did not confirm the decision.";
        return {
          outcome: "failed",
          detail,
          project,
          auditId: record({ ...base, project, outcome: "failed", detail }),
        };
      }
    },
    recent(limit = 20) {
      return db
        .prepare("SELECT * FROM approvals ORDER BY id DESC LIMIT ?")
        .all(Math.max(1, Math.min(200, Number(limit) || 20)));
    },
  };
}
