// A request T3 already accepted can never be decided again (#578).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApprovals } from "../approvals.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "approval-repeat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "desk.db");
  const open = (dispatch) => {
    const db = new DatabaseSync(file);
    t.after(() => { try { db.close(); } catch {} });
    return { db, service: createApprovals({ db, dispatch }) };
  };
  return open;
}
const decide = (service, extra = {}) => service.decide({
  actor: "owner-desk-session", source: "desk-approval", cookie: "c", environmentId: "env", reviewedCard: "a".repeat(64),
  threadId: "thread", requestId: "request", decision: "accept",
  scope: new Set(["project"]), resolveThread: async () => ({ projectId: "project" }), ...extra,
});
const sends = [];
const ok = async (command, _c, _e, _p, _r, verified, attempted) => { verified(); attempted(); sends.push(command.requestId + ":" + command.decision); return { sequence: 7 }; };
test.beforeEach(() => { sends.length = 0; });

test("late success, then a still-pending repeat of either decision sends exactly once", async (t) => {
  const { service } = setup(t)(ok);
  assert.equal((await decide(service)).outcome, "accepted");
  for (const decision of ["accept", "decline"]) {
    const repeat = await decide(service, { decision });
    assert.equal(repeat.outcome, "refused", decision);
    assert.equal(repeat.detail, "A decision for this request was already recorded by T3; check it in T3.");
  }
  assert.equal(sends.length, 1);
});

test("a restarted service on the same database still refuses", async (t) => {
  const open = setup(t);
  const { service } = open(ok);
  assert.equal((await decide(service)).outcome, "accepted");
  const { service: restarted } = open(ok);
  assert.equal((await decide(restarted, { decision: "decline" })).outcome, "refused");
  assert.equal(sends.length, 1);
});

test("a different request on the same thread is still allowed", async (t) => {
  const { service } = setup(t)(ok);
  assert.equal((await decide(service)).outcome, "accepted");
  assert.equal((await decide(service, { requestId: "other" })).outcome, "accepted");
  assert.deepEqual(sends, ["request:accept", "other:accept"]);
});

test("a failure before any send may be retried", async (t) => {
  let calls = 0;
  const { service } = setup(t)(async (...args) => {
    if (++calls === 1) throw new Error("T3 ticket request timed out.");
    return ok(...args);
  });
  assert.equal((await decide(service)).outcome, "failed");
  assert.equal((await decide(service)).outcome, "accepted");
  assert.equal(sends.length, 1);
});

test("a legacy acceptance without an environment still blocks", async (t) => {
  const { db, service } = setup(t)(ok);
  db.prepare(`INSERT INTO approvals(decided_at,actor,source,project,thread,request,decision,outcome,attempt)
    VALUES('t','a','desk-approval','project','thread','request','accept','accepted','old')`).run();
  assert.equal((await decide(service)).outcome, "refused");
  assert.equal(sends.length, 0);
});

test("an acceptance recorded after the early check but before the send is caught under the writer lock", async (t) => {
  const { db, service } = setup(t)(async (command, _c, _e, _p, _r, verified, attempted) => {
    verified();
    // Another process records T3's acceptance while this one is between checks.
    db.prepare(`INSERT INTO approvals(decided_at,actor,source,environment_id,project,thread,request,decision,outcome,attempt)
      VALUES('t','a','desk-approval','env','project','thread','request','accept','accepted','racer')`).run();
    attempted();
    sends.push("sent");
    return { sequence: 1 };
  });
  const result = await decide(service);
  assert.equal(result.outcome, "failed");
  assert.match(result.detail, /already recorded by T3/);
  assert.equal(sends.length, 0);
});
