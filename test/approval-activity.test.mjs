import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { approvalCheckInterval, createApprovalActivityPoller } from "../lib/approval-activity.mjs";

import { longApprovalId } from "./fixtures/long-approval-id.mjs";

const environmentId = "A";
const approverThreadId = "approver";
const binding = { role: "Approvals", project: "home", thread: approverThreadId, approvalAuthority: 1 };
const threads = [
  { id: approverThreadId, projectId: "home", role: "Approvals" },
  { id: "worker", projectId: "workers", role: "Writer" },
  { id: "coordinator", projectId: "coord", role: "Coordinator" },
  { id: "vp", projectId: "home", role: "VP" },
  { id: "unregistered", projectId: "workers" },
].map((thread) => ({ ...thread, pendingRuntimeRequest: { id: "request" } }));

function projection(thread, ids) {
  const createdAt = "2026-11-21T00:00:00Z";
  const runtimeRequests = ids.map(id => ({ id, nodeId: id, kind: "command", status: "pending", createdAt,
    responseCapability: { type: "live", providerSessionId: "synthetic" } }));
  const turnItems = runtimeRequests.map(({ id, nodeId, kind }) => ({
    id: "item-" + id, type: "approval_request", threadId: thread.id, requestId: id,
    nodeId, requestKind: kind, status: "waiting", updatedAt: createdAt, title: "Read fixture",
    options: id === "closed-choices" ? [] : [{ decision: "decline" }],
  }));
  return { thread, runtimeRequests, turnItems };
}

function fixture(t, path = ":memory:") {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const sends = [], reads = [];
  const state = { roles: [binding, ...threads.slice(1, 4).map(({ id, projectId, role }) => ({
    thread: id, project: projectId, role,
  }))] };
  const shell = { projects: ["home", "workers", "coord"].map(id => ({ id })), threads };
  const options = {
    db, environmentId, approverThreadId, readRoles: env => {
      assert.equal(env, environmentId);
      return state.roles;
    },
    async exchange(env, commands) {
      assert.equal(env, environmentId);
      const results = [];
      for (const command of commands) {
        if (state.foreignExecutor) throw new Error("Same-socket environment mismatch");
        let result;
        if (command.tag === "orchestration.subscribeShell") {
          await state.shellGate;
          result = shell;
        } else if (command.tag === "orchestration.getThreadProjection") {
          const thread = threads.find(thread => thread.id === command.payload.threadId);
          reads.push(thread.id);
          result = projection(thread, thread.id === "worker" ? state.workerIds ?? ["request", "second", "closed-choices"] : ["request"]);
        } else if (command.tag === "orchestration.dispatchCommand") {
          if (state.revokeAtSend) state.roles = [];
          command.onSendAttempt();
          sends.push(command.payload);
          if (state.loseReceipt) throw new Error("Receipt lost");
          result = { sequence: 4 };
        } else assert.fail(command.tag);
        command.validate?.(result);
        results.push(result);
      }
      return results;
    },
  };
  return { db, options, sends, reads, state };
}

test("one-minute Approvals checker delivers each eligible pending card to the exact lane and records each handoff once", async t => {
  const { db, options, sends, reads } = fixture(t);
  assert.equal(approvalCheckInterval, 60_000);
  assert.deepEqual(await createApprovalActivityPoller(options).check(), { recorded: 3, unavailable: 0 });
  assert.deepEqual(await createApprovalActivityPoller(options).check(), { recorded: 0, unavailable: 0 });
  assert.deepEqual([...new Set(reads)].sort(), ["approver", "coordinator", "worker"]);
  assert.ok(sends.every(message => message.type === "message.dispatch" && message.threadId === "approver"
    && message.decision === undefined && message.dispatchMode.type === "queue_after_active"));
  assert.equal(new Set(sends.map(message => message.commandId)).size, 3);
  const rows = db.prepare("SELECT project,thread,request,outcome,sequence FROM approval_activity_handoffs ORDER BY rowid").all();
  assert.deepEqual(rows.map(row => Object.values(row)), [
    ["workers", "worker", "request", "dispatch-recorded", 4],
    ["workers", "worker", "second", "dispatch-recorded", 4],
    ["coord", "coordinator", "request", "dispatch-recorded", 4],
  ]);
});

test("checker refuses another lane and foreign environment, rechecks revocation before sending and shares overlapping checks", async t => {
  const { options, sends, state, reads } = fixture(t);
  const wrongLane = createApprovalActivityPoller({ ...options, approverThreadId: "vp" });
  assert.deepEqual(await wrongLane.check(), { recorded: 0, unavailable: 0 });
  assert.deepEqual(reads, []);
  const poller = createApprovalActivityPoller(options);
  state.foreignExecutor = true;
  await assert.rejects(poller.check(), /environment mismatch/);
  state.foreignExecutor = false;
  const gate = Promise.withResolvers();
  state.shellGate = gate.promise;
  state.revokeAtSend = true;
  const first = poller.check();
  assert.equal(poller.check(), first);
  gate.resolve();
  assert.deepEqual(await first, { recorded: 0, unavailable: 1 });
  assert.deepEqual(sends, []);
});

test("checker retains an uncertain handoff without automated resend on restart", async t => {
  const { db, options, sends, state } = fixture(t);
  state.loseReceipt = true;
  assert.deepEqual(await createApprovalActivityPoller(options).check(), { recorded: 0, unavailable: 3 });
  state.loseReceipt = false;
  assert.deepEqual(await createApprovalActivityPoller(options).check(), { recorded: 0, unavailable: 0 });
  assert.equal(sends.length, 3);
  assert.equal(db.prepare("SELECT count(*) AS count FROM approval_activity_handoffs WHERE outcome='unconfirmed'").get().count, 3);
});

test("watcher delivers distinct long IDs losslessly and skips over-budget cards after reopening the ledger", async t => {
  const directory = mkdtempSync(join(tmpdir(), "t3-activity-id-"));
  const path = join(directory, "audit.db");
  const { options, sends, state } = fixture(t, path);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const ids = [longApprovalId("1"), longApprovalId("2")];
  state.workerIds = [...ids, "x".repeat(8193)];
  assert.deepEqual(await createApprovalActivityPoller(options).check(), { recorded: 3, unavailable: 0 });
  const reopened = new DatabaseSync(path);
  try {
    assert.deepEqual(await createApprovalActivityPoller({ ...options, db: reopened }).check(),
      { recorded: 0, unavailable: 0 });
    assert.deepEqual(reopened.prepare("SELECT request FROM approval_activity_handoffs WHERE thread='worker' ORDER BY rowid")
      .all().map(row => row.request), ids);
  } finally {
    reopened.close();
  }
  const messages = sends.map(message => JSON.parse(message.text.slice(message.text.indexOf("{"))));
  assert.deepEqual(messages.filter(message => message.threadId === "worker").map(message => message.requestId), ids);
  assert.notEqual(sends[0].commandId, sends[1].commandId);
});
