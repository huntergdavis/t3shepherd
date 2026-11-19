import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createApprovals, PER_REQUEST_DECISIONS } from "../approvals.mjs";

const thread = { id: "worker", projectId: "project" };

function setup({ fail = false } = {}) {
  const db = new DatabaseSync(":memory:");
  const dispatched = [];
  const approvals = createApprovals({
    db,
    now: () => "2026-11-19T10:00:00.000Z",
    dispatch: async (command, cookie) => {
      dispatched.push({ command, cookie });
      if (fail) throw new Error("T3 declined the decision. Check the thread in Workspace.");
      return { sequence: 12 };
    },
  });
  const rows = () => db.prepare("SELECT * FROM approvals ORDER BY id").all();
  return { db, dispatched, approvals, rows };
}

const decide = (approvals, over = {}) =>
  approvals.decide({
    actor: "owner-desk-session",
    source: "desk-approval",
    cookie: "cookie=owner",
    threadId: thread.id,
    requestId: "request-1",
    decision: "accept",
    scope: new Set(["project"]),
    resolveThread: async (id) => (id === thread.id ? thread : null),
    ...over,
  });

test("an approval sends one runtime-request.respond with accept and audits it", async (t) => {
  const { approvals, dispatched, rows } = setup();
  const result = await decide(approvals);
  assert.equal(result.outcome, "accepted");
  assert.equal(dispatched.length, 1, "exactly one dispatch");
  const [{ command, cookie }] = dispatched;
  assert.equal(cookie, "cookie=owner");
  assert.equal(command.type, "runtime-request.respond");
  assert.equal(command.threadId, "worker");
  assert.equal(command.requestId, "request-1");
  assert.equal(command.decision, "accept");
  assert.match(command.commandId, /^[0-9a-f-]{36}$/);
  const [row] = rows();
  assert.deepEqual(
    {
      actor: row.actor, source: row.source, project: row.project, thread: row.thread,
      request: row.request, decision: row.decision, outcome: row.outcome,
      decided_at: row.decided_at,
    },
    {
      actor: "owner-desk-session", source: "desk-approval", project: "project",
      thread: "worker", request: "request-1", decision: "accept",
      outcome: "accepted", decided_at: "2026-11-19T10:00:00.000Z",
    },
  );
  assert.equal(row.detail, "sequence 12");
  assert.equal(result.auditId, row.id);
});

test("a denial sends decline and audits the denial", async (t) => {
  const { approvals, dispatched, rows } = setup();
  const result = await decide(approvals, { decision: "decline" });
  assert.equal(result.outcome, "accepted");
  assert.equal(dispatched[0].command.decision, "decline");
  assert.equal(rows()[0].decision, "decline");
});

test("session-wide and always grants are refused and never dispatched", async (t) => {
  for (const decision of ["acceptForSession", "acceptAlways", "cancel", "ACCEPT", ""]) {
    const { approvals, dispatched, rows } = setup();
    const result = await decide(approvals, { decision });
    assert.equal(result.outcome, "refused", decision);
    assert.equal(dispatched.length, 0, "nothing may be dispatched for " + decision);
    assert.equal(rows().length, 1, "the refusal is audited");
    assert.equal(rows()[0].outcome, "refused");
    assert.equal(rows()[0].decision, decision);
  }
  assert.deepEqual([...PER_REQUEST_DECISIONS].sort(), ["accept", "decline"]);
});

test("a thread outside the acting project scope is refused before dispatch", async (t) => {
  const { approvals, dispatched, rows } = setup();
  const result = await decide(approvals, { scope: new Set(["another-project"]) });
  assert.equal(result.outcome, "refused");
  assert.match(result.detail, /outside the acting identity's project scope/);
  assert.equal(dispatched.length, 0);
  assert.equal(rows()[0].project, "project", "the audit names the project it refused");
  assert.equal(rows()[0].outcome, "refused");
});

test("a thread the desk does not list is refused and audited", async (t) => {
  const { approvals, dispatched, rows } = setup();
  const result = await decide(approvals, { resolveThread: async () => null });
  assert.equal(result.outcome, "refused");
  assert.match(result.detail, /not in this desk's thread list/);
  assert.equal(dispatched.length, 0);
  assert.equal(rows().length, 1);
});

test("a failed dispatch is audited as failed with the reason, and claims no acceptance", async (t) => {
  const { approvals, dispatched, rows } = setup({ fail: true });
  const result = await decide(approvals);
  assert.equal(result.outcome, "failed");
  assert.match(result.detail, /T3 declined the decision/);
  assert.equal(dispatched.length, 1);
  assert.equal(rows()[0].outcome, "failed");
  assert.equal(rows()[0].detail, "T3 declined the decision. Check the thread in Workspace.");
});

test("every attempt writes exactly one audit row and nothing else does", async (t) => {
  const { approvals, rows } = setup();
  const attempts = [
    { decision: "accept" },
    { decision: "decline" },
    { decision: "acceptAlways" },
    { decision: "accept", threadId: "missing" },
    { decision: "accept", scope: new Set() },
    { decision: "accept", threadId: "" },
  ];
  for (const over of attempts) await decide(approvals, over);
  const audit = rows();
  assert.equal(audit.length, attempts.length);
  assert.deepEqual(audit.map((row) => row.outcome), [
    "accepted", "accepted", "refused", "refused", "refused", "refused",
  ]);
  assert.deepEqual(approvals.recent(3).map((row) => row.id), [6, 5, 4]);
});
