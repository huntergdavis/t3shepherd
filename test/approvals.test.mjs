import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { approvalSnapshot, matchApproval } from "../public/native-approval.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { APPROVAL_SCHEMA, createApprovals, dispatchOverT3, PER_REQUEST_DECISIONS } from "../approvals.mjs";

for (const decision of ["accept", "decline"]) {
  test(`owner ${decision} verifies the environment on the sending socket`, async (t) => {
    const before = globalThis.WebSocket;
    const sockets = [];
    let identity, actualProject = "project";
    const command = { type: "runtime-request.respond", threadId: "shared-thread", requestId: "shared-request", decision };
    const request = { id: command.requestId, nodeId: "node", kind: "command", status: "pending",
      createdAt: "2026-11-21T12:00:00Z", responseCapability: { type: "live", providerSessionId: "provider" } };
    const card = { type: "approval_request", id: "card", nodeId: request.nodeId, threadId: command.threadId,
      requestId: request.id, requestKind: request.kind, status: "waiting", prompt: "Original prompt", updatedAt: request.createdAt };
    const projection = () => ({ thread: { id: command.threadId, projectId: actualProject }, runtimeRequests: [request], turnItems: [card] });
    const fingerprint = () => createHash("sha256").update(approvalSnapshot(matchApproval(projection(), {
      threadId: command.threadId, projectId: "project", requestId: request.id,
    }))).digest("hex");
    t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "fixture" }));
    globalThis.WebSocket = class {
      frames = [];
      constructor() { sockets.push(this); queueMicrotask(() => this.onopen?.()); }
      send(raw) {
        const frame = JSON.parse(raw);
        this.frames.push(frame);
        const value = frame.tag === "server.getConfig"
          ? { environment: { environmentId: identity } }
          : frame.tag === "orchestration.getThreadProjection" ? projection() : { sequence: 23 };
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
          _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value },
        }) }));
      }
      close() { this.closed = true; }
    };
    t.after(() => { globalThis.WebSocket = before; });
    const reviewed = fingerprint();
    const dispatch = (snapshot = reviewed) =>
      dispatchOverT3(new URL("http://127.0.0.1:3773"), "fixture-cookie", command, "expected", "project", snapshot);
    for (identity of ["foreign", undefined]) {
      await assert.rejects(dispatch, /T3 environment changed/);
      assert.deepEqual(sockets.at(-1).frames.map(frame => frame.tag), ["server.getConfig"]);
      assert.equal(sockets.at(-1).closed, true);
    }
    identity = "expected";
    const reads = ["server.getConfig", "orchestration.getThreadProjection"];
    actualProject = "replacement";
    await assert.rejects(dispatch, /no longer active in the reviewed project/);
    assert.deepEqual(sockets.at(-1).frames.map(frame => frame.tag), reads);
    actualProject = "project";
    for (const options of [[], [{ decision: decision === "accept" ? "decline" : "accept" }]]) {
      card.options = options;
      await assert.rejects(dispatch(fingerprint()), /card or its choices changed/);
      assert.deepEqual(sockets.at(-1).frames.map(frame => frame.tag), reads);
    }
    card.options = [{ decision }];
    await assert.rejects(dispatch(), /card or its choices changed/);
    assert.deepEqual(sockets.at(-1).frames.map(frame => frame.tag), reads);
    card.prompt = "Muse requests permission";
    await assert.rejects(dispatch(fingerprint()), /card or its choices changed/);
    assert.deepEqual(sockets.at(-1).frames.map(frame => frame.tag), reads);
    card.title = "Read the fixture file";
    assert.deepEqual(await dispatch(fingerprint()), { sequence: 23 });
    delete card.title;
    card.prompt = "Original prompt";
    assert.deepEqual(await dispatch(fingerprint()), { sequence: 23 });
    card.options = undefined;
    assert.deepEqual(await dispatch(), { sequence: 23 });
    assert.deepEqual(sockets.at(-1).frames.map(frame => [frame.tag, frame.payload]),
      [["server.getConfig", {}], ["orchestration.getThreadProjection", { threadId: command.threadId }],
        ["orchestration.dispatchCommand", command]]);
    assert.equal(sockets.at(-1).closed, true);
  });
}

const thread = { id: "worker", projectId: "project" };

function setup({ fail = false, gate } = {}) {
  const db = new DatabaseSync(":memory:");
  const dispatched = [];
  let snapshotAtDispatch = null;
  const approvals = createApprovals({
    db,
    now: () => "2026-11-19T10:00:00.000Z",
    dispatch: async (command, cookie) => {
      snapshotAtDispatch = db.prepare("SELECT * FROM approvals ORDER BY id").all();
      dispatched.push({ command, cookie });
      if (gate) await gate;
      if (fail) throw new Error("T3 declined the decision. Check the thread in Workspace.");
      return { sequence: 12 };
    },
  });
  const rows = () => db.prepare("SELECT * FROM approvals ORDER BY id").all();
  return {
    db, dispatched, approvals, rows,
    rowsAtDispatch: () => snapshotAtDispatch,
  };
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

test("owner audit preserves legacy unknowns and distinguishes verified origins after reopen", async (t) => {
  const directory = mkdtempSync("/tmp/t3-owner-audit-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "audit.db");
  let database = new DatabaseSync(file);
  database.exec(APPROVAL_SCHEMA.replace(/^  (?:environment_id|environment_verified|send_attempted).*\n/gm, ""));
  database.exec("INSERT INTO approvals(decided_at,actor,source,decision,outcome) VALUES('old','owner','desk','decline','accepted')");
  const sent = [];
  const approvals = createApprovals({ db: database, dispatch: async (command, _cookie, environmentId, _project, _reviewed, verified, attempted) => {
    if (environmentId === "foreign") throw new Error("T3 environment changed");
    verified();
    if (environmentId === "rejected-card") throw new Error("Card changed before send");
    attempted();
    if (environmentId === "lost-receipt") throw new Error("Connection closed after send");
    sent.push(command);
    return { sequence: 3 };
  } });
  const a = await decide(approvals, { environmentId: "A" });
  const b = await decide(approvals, { environmentId: "B", decision: "decline" });
  const refused = await decide(approvals, { environmentId: "foreign" });
  const rejectedCard = await decide(approvals, { environmentId: "rejected-card" });
  const lostReceipt = await decide(approvals, { environmentId: "lost-receipt" });
  assert.equal(refused.outcome, "failed");
  assert.equal(rejectedCard.outcome, "failed");
  assert.equal(lostReceipt.outcome, "dispatch-unknown");
  assert.match(lostReceipt.detail, /Check the request in T3 before retrying/);
  database.close();
  database = new DatabaseSync(file);
  t.after(() => database.close());
  const rows = database.prepare(`SELECT environment_id,environment_verified,send_attempted,attempt FROM approvals
    WHERE outcome IN ('accepted', 'failed', 'dispatch-unknown') ORDER BY id`).all().map(Object.values);
  assert.deepEqual(rows, [[null, null, null, null], ["A", 1, 1, a.attempt], ["B", 1, 1, b.attempt],
    ["foreign", 0, 0, refused.attempt], ["rejected-card", 1, 0, rejectedCard.attempt], ["lost-receipt", 1, 1, lostReceipt.attempt]]);
  assert.deepEqual(sent.map(command => command.commandId), [a.attempt, b.attempt]);
});

test("an approval writes its intent row, then one accept dispatch, then the outcome", async (t) => {
  const { approvals, dispatched, rows, rowsAtDispatch } = setup();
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
  // The intent row is on disk before the command leaves the desk.
  const before = rowsAtDispatch();
  assert.equal(before.length, 1);
  assert.equal(before[0].outcome, "dispatching");
  assert.equal(before[0].attempt, result.attempt);
  assert.equal(command.commandId, result.attempt);
  assert.equal(before[0].decision, "accept");
  // Then the outcome row, same attempt, append-only.
  const audit = rows();
  assert.deepEqual(audit.map((row) => row.outcome), ["dispatching", "accepted"]);
  assert.equal(audit[1].attempt, audit[0].attempt);
  assert.equal(audit[1].detail, "sequence 12");
  assert.equal(audit[1].actor, "owner-desk-session");
  assert.equal(audit[1].source, "desk-approval");
  assert.equal(audit[1].project, "project");
  assert.equal(audit[1].thread, "worker");
  assert.equal(audit[1].request, "request-1");
  assert.equal(audit[1].decided_at, "2026-11-19T10:00:00.000Z");
  assert.equal(result.auditId, audit[1].id);
});

test("a denial sends decline and audits the denial", async (t) => {
  const { approvals, dispatched, rows } = setup();
  const result = await decide(approvals, { decision: "decline" });
  assert.equal(result.outcome, "accepted");
  assert.equal(dispatched[0].command.decision, "decline");
  assert.deepEqual(rows().map((row) => [row.outcome, row.decision]), [
    ["dispatching", "decline"],
    ["accepted", "decline"],
  ]);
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
    assert.equal(rows()[0].attempt, null, "a refused decision never began an attempt");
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

test("a throwing thread resolver is audited as failed and dispatches nothing", async (t) => {
  const { approvals, dispatched, rows } = setup();
  const result = await decide(approvals, {
    resolveThread: async () => {
      throw new Error("T3 project access is unavailable.");
    },
  });
  assert.equal(result.outcome, "failed");
  assert.match(result.detail, /Could not resolve the thread: T3 project access is unavailable/);
  assert.equal(dispatched.length, 0);
  assert.deepEqual(rows().map((row) => row.outcome), ["failed"]);
});

test("a throwing scope read is audited as failed and dispatches nothing", async (t) => {
  // In production the scope callback is the live T3 shell fetch, so a restart or
  // outage during a press lands here. It must still leave a row.
  const { approvals, dispatched, rows } = setup();
  const result = await decide(approvals, {
    scope: async () => {
      throw new Error("T3 project access is unavailable.");
    },
  });
  assert.equal(result.outcome, "failed");
  assert.match(
    result.detail,
    /Could not confirm the acting identity's project scope: T3 project access is unavailable/,
  );
  assert.equal(dispatched.length, 0, "no dispatch without a confirmed scope");
  const audit = rows();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].outcome, "failed");
  assert.equal(audit[0].project, "project");
  assert.equal(result.auditId, audit[0].id);
});

test("a failed dispatch leaves the intent row, then a failed outcome row", async (t) => {
  const { approvals, dispatched, rows } = setup({ fail: true });
  const result = await decide(approvals);
  assert.equal(result.outcome, "failed");
  assert.match(result.detail, /T3 declined the decision/);
  assert.equal(dispatched.length, 1);
  assert.deepEqual(rows().map((row) => row.outcome), ["dispatching", "failed"]);
  assert.equal(rows()[1].detail, "T3 declined the decision. Check the thread in Workspace.");
});

test("a second decision for the same request while one is in flight is refused, not dispatched", async (t) => {
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  const { approvals, dispatched, rows } = setup({ gate });
  const first = decide(approvals);
  await Promise.resolve();
  const second = await decide(approvals);
  assert.equal(second.outcome, "refused");
  assert.match(second.detail, /already in flight/);
  assert.equal(dispatched.length, 1, "the duplicate never reaches T3");
  open();
  assert.equal((await first).outcome, "accepted");
  // The first attempt's intent precedes the duplicate's refusal; the refusal
  // itself begins no attempt.
  const audit = rows();
  assert.deepEqual(audit.map((row) => row.outcome), [
    "dispatching",
    "refused",
    "accepted",
  ]);
  assert.equal(audit[1].attempt, null);
  // The in-flight guard clears, so a later deliberate decision is not blocked.
  const { approvals: fresh, dispatched: later } = setup();
  assert.equal((await decide(fresh)).outcome, "accepted");
  assert.equal(later.length, 1);
});

test("a Success reply without a valid sequence is recorded as failed, never accepted", async (t) => {
  const db = new DatabaseSync(":memory:");
  const dispatched = [];
  const approvals = createApprovals({
    db,
    now: () => "2026-11-19T10:00:00.000Z",
    dispatch: async (command) => {
      dispatched.push(command);
      return {}; // a Success Exit whose payload carries no sequence
    },
  });
  const result = await approvals.decide({
    actor: "owner-desk-session",
    source: "desk-approval",
    cookie: "cookie=owner",
    threadId: "worker",
    requestId: "request-1",
    decision: "accept",
    scope: new Set(["project"]),
    resolveThread: async () => thread,
  });
  assert.equal(result.outcome, "failed");
  assert.equal(result.sequence, null);
  assert.match(result.detail, /without a valid dispatch sequence/);
  assert.equal(dispatched.length, 1, "the command was sent once");
  const rows = db.prepare("SELECT outcome, detail FROM approvals ORDER BY id").all();
  assert.deepEqual(rows.map((row) => row.outcome), ["dispatching", "failed"]);
  assert.ok(!rows.some((row) => row.outcome === "accepted"), "no accepted row exists");
  assert.match(rows[1].detail, /without a valid dispatch sequence/);
  assert.equal(result.auditId, 2);
});

test("a second decision while the first is still resolving the thread is refused", async (t) => {
  // The resolver and the scope read are live T3 calls. A guard claimed only around
  // the dispatch lets two presses both pass the check during that window.
  let release;
  const resolving = new Promise((resolve) => (release = resolve));
  const { approvals, dispatched, rows } = setup();
  let calls = 0;
  const resolveThread = async (id) => {
    if (calls++ === 0) await resolving;
    return thread;
  };
  const first = decide(approvals, { resolveThread });
  const second = await decide(approvals);
  assert.equal(second.outcome, "refused");
  assert.match(second.detail, /already in flight/);
  assert.equal(dispatched.length, 0, "nothing is dispatched while the first resolves");
  assert.deepEqual(rows().map((row) => row.outcome), ["refused"]);
  assert.equal(rows()[0].attempt, null);
  release();
  assert.equal((await first).outcome, "accepted");
  assert.equal(dispatched.length, 1, "the first press dispatches exactly once");
  assert.deepEqual(rows().map((row) => row.outcome), [
    "refused",
    "dispatching",
    "accepted",
  ]);
});

test("every attempt writes its own rows and nothing else does", async (t) => {
  const { approvals, rows } = setup();
  const attempts = [
    { decision: "accept" },              // intent + outcome
    { decision: "decline", requestId: "other-request" }, // intent + outcome (a different request)
    { decision: "acceptAlways" },        // refused
    { decision: "accept", threadId: "missing" }, // refused
    { decision: "accept", scope: new Set() },    // refused
    { decision: "accept", threadId: "" },        // refused
  ];
  for (const over of attempts) await decide(approvals, over);
  const audit = rows();
  assert.equal(audit.length, 8);
  assert.deepEqual(audit.map((row) => row.outcome), [
    "dispatching", "accepted",
    "dispatching", "accepted",
    "refused", "refused", "refused", "refused",
  ]);
  assert.deepEqual(approvals.recent(3).map((row) => row.outcome), [
    "refused", "refused", "refused",
  ]);
});
