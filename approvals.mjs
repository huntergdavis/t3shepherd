// Per-request owner approval of pending native T3 runtime requests.
//
// The desk dispatches `runtime-request.respond` through the owner's own T3
// session, server-side, so no new credential exists and no approval can be
// granted outside a deliberate press. The append-only audit records the
// intent, the durable send boundary, and any known outcome.
import { createHash, randomUUID } from "node:crypto";
import { confirmationSequence } from "./public/confirmation.js";
import { t3SocketRequests } from "./lib/t3-socket.mjs";
import { approvalSnapshot, canChooseApproval, matchApproval, validApprovalRequestId } from "./public/native-approval.js";

// Only per-request decisions. `acceptForSession` and `acceptAlways` are a
// different decision and must never leave this surface.
export const PER_REQUEST_DECISIONS = new Set(["accept", "decline"]);

export const APPROVAL_SCHEMA = `CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decided_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  source TEXT NOT NULL,
  environment_id TEXT,
  environment_verified INTEGER,
  send_attempted INTEGER,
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

export async function dispatchOverT3(t3, cookie, command, environmentId, projectId, reviewedCard, onIdentityVerified, onSendAttempt) {
  if (typeof projectId !== "string" || !projectId.trim())
    throw new Error("The originating T3 project is required.");
  const [, receipt] = await t3SocketRequests(t3, cookie, environmentId, [
    {
      tag: "orchestration.getThreadProjection",
      payload: { threadId: command.threadId },
      validate(projection) {
        const thread = projection?.thread;
        if (thread?.id !== command.threadId || thread.projectId !== projectId || thread.archivedAt || thread.deletedAt)
          throw new Error("The approval thread is no longer active in the reviewed project.");
        const approval = matchApproval(projection, {
          environmentId, projectId, threadId: command.threadId, requestId: command.requestId,
        });
        if (!canChooseApproval(approval, command.decision) ||
            createHash("sha256").update(approvalSnapshot(approval)).digest("hex") !== reviewedCard)
          throw new Error("The approval card or its choices changed. Review it again.");
      },
    },
    { tag: "orchestration.dispatchCommand", payload: command, rejection: dispatchError, onSendAttempt },
  ], { onIdentityVerified });
  return receipt;
}

export function createApprovals({ db, dispatch, now = () => new Date().toISOString() }) {
  db.exec(APPROVAL_SCHEMA);
  const columns = new Set(db.prepare("PRAGMA table_info(approvals)").all().map(column => column.name));
  if (!columns.has("environment_id")) db.exec("ALTER TABLE approvals ADD COLUMN environment_id TEXT");
  if (!columns.has("environment_verified")) db.exec("ALTER TABLE approvals ADD COLUMN environment_verified INTEGER");
  if (!columns.has("send_attempted")) db.exec("ALTER TABLE approvals ADD COLUMN send_attempted INTEGER");
  db.exec(`CREATE INDEX IF NOT EXISTS approvals_attempt_events ON approvals(attempt, id);
    CREATE INDEX IF NOT EXISTS approvals_request_events ON approvals(project,thread,request,id);`);
  // Recovery is append-only. Before the durable send flag, even a terminal
  // failure could mean the command reached T3 and only its receipt was lost.
  db.prepare(`INSERT INTO approvals(decided_at,actor,source,environment_id,environment_verified,send_attempted,
      project,thread,request,decision,outcome,attempt,detail)
    SELECT ?,a.actor,a.source,a.environment_id,a.environment_verified,a.send_attempted,
      a.project,a.thread,a.request,a.decision,
      CASE WHEN a.send_attempted=0 THEN 'failed' ELSE 'dispatch-unknown' END,a.attempt,
      CASE WHEN a.send_attempted=0 THEN 'Desk restarted before sending the decision.'
        WHEN a.outcome='failed' THEN 'The historical decision has no send evidence. Check the request in T3 Workspace.'
        ELSE 'The desk stopped without confirmation. Check the request in T3 Workspace before taking action.' END
    FROM approvals a WHERE a.attempt IS NOT NULL
      AND (a.outcome IN ('dispatching','send-pending') OR (a.outcome='failed' AND a.send_attempted IS NULL))
      AND a.id=(SELECT MAX(b.id) FROM approvals b WHERE b.attempt=a.attempt)`).run(now());
  const unresolved = db.prepare(`SELECT a.attempt FROM approvals a WHERE a.project=? AND a.thread=? AND a.request=?
      AND (a.environment_id=? OR a.environment_id IS NULL)
      AND a.outcome IN ('send-pending','dispatch-unknown')
      AND a.id=(SELECT MAX(b.id) FROM approvals b WHERE b.attempt=a.attempt) LIMIT 1`);
  // A request T3 already accepted is settled whichever decision is pressed next.
  // Legacy rows without an environment are treated as matching, like `unresolved`.
  const recorded = db.prepare(`SELECT 1 FROM approvals WHERE project=? AND thread=? AND request=?
      AND (environment_id=? OR environment_id IS NULL) AND outcome='accepted' LIMIT 1`);
  const latestAttempt = db.prepare("SELECT outcome FROM approvals WHERE attempt=? ORDER BY id DESC LIMIT 1");
  const insert = db.prepare(
    `INSERT INTO approvals(decided_at,actor,source,environment_id,environment_verified,send_attempted,project,thread,request,decision,outcome,attempt,detail)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const record = (row) =>
    Number(
      insert.run(
        row.decided_at,
        row.actor,
        row.source,
        row.environmentId ?? null,
        row.environmentId ? Number(Boolean(row.environmentVerified)) : null,
        row.sendAttempted == null ? null : Number(row.sendAttempted),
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
    async decide({ actor, source, cookie, environmentId, reviewedCard, threadId, requestId, decision, scope, resolveThread }) {
      const base = {
        decided_at: now(),
        actor,
        source,
        environmentId: typeof environmentId === "string" && environmentId.trim() ? environmentId : null,
        thread: typeof threadId === "string" ? threadId : null,
        request: validApprovalRequestId(requestId) ? requestId : null,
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
        return refuse("A thread ID and a valid approval request ID within the desk budget are required.");
      const key = JSON.stringify([environmentId, base.thread, base.request]);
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
        const retryBlocked = "A prior decision may have been sent. Check the request in T3 Workspace.";
        const alreadyRecorded = "A decision for this request was already recorded by T3; check it in T3.";
        if (unresolved.get(project, threadId, requestId, base.environmentId))
          return refuse(retryBlocked, project);
        if (recorded.get(project, threadId, requestId, base.environmentId))
          return refuse(alreadyRecorded, project);
        const attempt = randomUUID();
        base.sendAttempted = false;
        record({ ...base, project, outcome: "dispatching", attempt });
        function unconfirmed(detail) {
          const outcome = base.sendAttempted ? "dispatch-unknown" : "failed";
          if (base.sendAttempted)
            detail += " The decision may already have been sent. Check the request in T3 before retrying.";
          return { outcome, detail, project, attempt, sequence: null,
            auditId: record({ ...base, project, outcome, attempt, detail }) };
        }
        try {
          const result = await dispatch(
            {
              type: "runtime-request.respond",
              commandId: attempt,
              threadId,
              requestId,
              decision,
            },
            cookie,
            environmentId,
            project,
            reviewedCard,
            () => { base.environmentVerified = true; },
            () => {
              // Commit before invoking socket.send. A crash in the gap is
              // intentionally uncertain. Recheck under the writer lock so
              // another process cannot supersede this attempt or send first.
              db.exec("BEGIN IMMEDIATE");
              try {
                if (latestAttempt.get(attempt)?.outcome !== "dispatching" ||
                    unresolved.get(project, threadId, requestId, base.environmentId))
                  throw new Error(retryBlocked);
                // Same writer lock: another process may have recorded T3's acceptance.
                if (recorded.get(project, threadId, requestId, base.environmentId))
                  throw new Error(alreadyRecorded);
                record({ ...base, sendAttempted: true, project, outcome: "send-pending", attempt });
                db.exec("COMMIT");
              } catch (error) {
                db.exec("ROLLBACK");
                throw error;
              }
              base.sendAttempted = true;
            },
          );
          const sequence = confirmationSequence(result);
          if (sequence === null)
            return unconfirmed("T3 answered without a valid dispatch sequence; the decision is not confirmed and the request may still be pending. Check the thread in T3.");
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
          return unconfirmed(error?.message || "T3 did not confirm the decision.");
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
