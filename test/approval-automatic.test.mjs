import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import { approvalDigest, createApprovalActivityPoller } from "../lib/approval-activity.mjs";
import { startApprovalShellWatcher } from "../lib/approval-shell-watcher.mjs";
import { createApprovalPrototype } from "../prototypes/approval-broker.mjs";
import { localT3ApprovalAdapter } from "../prototypes/approval-t3-adapter.mjs";
import { matchApproval } from "../public/native-approval.js";

const environmentId = "automatic-fixture";
const approverThreadId = "approver";
const timestamp = "2026-11-23T12:00:00Z";
const lanes = [
  { thread: approverThreadId, project: "approvals", role: "Approvals", approvalAuthority: 1 },
  { thread: "worker", project: "other-project", role: "Worker" },
  { thread: "coordinator", project: "coordinator-project", role: "Coordinator" },
  { thread: "vp", project: "vp-project", role: "VP" },
  { thread: "legacy-approvals", project: "legacy-project", role: "Approvals" },
];
const hint = ({ thread, project }, id = "request") =>
  ({ id: thread, projectId: project, pendingRuntimeRequest: { id, kind: "command" } });

function projection(thread, options = [{ decision: "accept" }, { decision: "decline" }]) {
  const { id } = thread.pendingRuntimeRequest;
  return {
    thread,
    runtimeRequests: [{ id, nodeId: "node", kind: "command", createdAt: timestamp, status: "pending",
      responseCapability: { type: "live", providerSessionId: "fixture-provider" } }],
    turnItems: [{ id: "item", type: "approval_request", threadId: thread.id, requestId: id, nodeId: "node",
      requestKind: "command", status: "waiting", updatedAt: timestamp, title: "Read a fixture", options }],
  };
}

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const responses = new Map(), frames = [], reads = [], roles = structuredClone(lanes);
  const state = { finalProjection: id => responses.get(id), finalEnvironment: environmentId, loseReceipt: false };
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(raw) {
      const frame = JSON.parse(raw);
      let value;
      if (frame.tag === "server.getConfig") value = { environment: { environmentId: state.finalEnvironment } };
      else if (frame.tag === "orchestration.getThreadProjection") {
        value = state.finalProjection(frame.payload.threadId);
      } else if (frame.tag === "orchestration.dispatchCommand") {
        frames.push(frame.payload);
        if (state.loseReceipt) { queueMicrotask(() => this.onclose?.()); return; }
        value = { sequence: 23 };
      } else assert.fail(frame.tag);
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
        _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value },
      }) }));
    }
    close() {}
  };
  const adapter = localT3ApprovalAdapter({ bearerToken: "synthetic", request: async () => Response.json({ ticket: "synthetic" }) });
  const readRoles = id => id === environmentId ? roles : [];
  const broker = createApprovalPrototype({ db, adapter, readRoles, withClaimRoles: (id, claim) => claim(readRoles(id)) });
  const createPoller = () => createApprovalActivityPoller({
    db, environmentId, approverThreadId, readRoles, automatic: broker,
    async exchange(id, commands, timeout) {
      assert.equal(id, environmentId);
      assert.equal(timeout, 4000);
      assert.equal(commands.length, 1);
      assert.equal(commands[0].tag, "orchestration.getThreadProjection");
      const { threadId } = commands[0].payload;
      reads.push(threadId);
      return [responses.get(threadId)];
    },
  });
  const audit = () => db.prepare("SELECT target,attempt,claimed_actor,decision,outcome,sequence FROM prototype_approval_audit ORDER BY id").all();
  return { db, responses, frames, reads, roles, audit, state, broker, createPoller };
}

test("new worker and Coordinator hints send one scoped accept per card and audit the exact digest", async t => {
  const f = fixture(t);
  const worker = hint(lanes[1]), coordinator = hint(lanes[2]);
  for (const thread of [worker, coordinator]) f.responses.set(thread.id, projection(thread));
  let update;
  const poller = f.createPoller();
  const stop = startApprovalShellWatcher({ poller, subscribe: (onItems, signal) => {
    update = onItems;
    return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  }, log() {} });
  try {
    update([{ kind: "snapshot", snapshot: { snapshotSequence: 1, threads: [] } }]);
    for (const [index, thread] of [worker, coordinator].entries()) {
      const item = { kind: "thread.updated", thread, location: "active", sequence: index + 2 };
      update([item, item]);
    }
    await settle();
    await poller.check([]);
    assert.deepEqual(f.reads, ["worker", "coordinator"]);
    for (const [index, thread] of [worker, coordinator].entries()) {
      const target = { environmentId, projectId: thread.projectId, threadId: thread.id, requestId: "request" };
      const matching = f.audit().filter(row => JSON.parse(row.target)[2] === thread.id);
      assert.deepEqual(matching.map(row => row.outcome), ["claimed", "dispatching", "dispatch-recorded"]);
      const [{ attempt }, , receipt] = matching;
      assert.equal(receipt.sequence, 23);
      assert.equal(receipt.claimed_actor, approverThreadId);
      assert.equal(receipt.attempt, attempt);
      assert.deepEqual(f.frames[index], { type: "runtime-request.respond", commandId: attempt,
        threadId: thread.id, requestId: "request", decision: "accept" });
      const saved = JSON.parse(f.db.prepare("SELECT approval FROM prototype_approval_observations WHERE attempt=?").get(attempt).approval);
      assert.equal(saved.source, "automatic-watcher");
      assert.equal(saved.reviewedCard, approvalDigest(matchApproval(f.responses.get(thread.id), target)));
    }
    await f.createPoller().check([worker, coordinator]);
    assert.equal(f.frames.length, 2);
    assert.equal(f.audit().length, 6);
  } finally { await stop(); }
});

test("reserved roles, self-approval, a decline-only card and over-budget IDs are audited once without a decision", async t => {
  const f = fixture(t);
  const candidate = [hint(lanes[0]), hint(lanes[3]), hint(lanes[4]), hint(lanes[1]), hint(lanes[2], "r".repeat(8193))];
  for (const thread of candidate) f.responses.set(thread.id, projection(thread, [{ decision: "decline" }]));
  await f.createPoller().check(candidate);
  await f.createPoller().check(candidate);
  assert.deepEqual(f.frames, []);
  const rows = f.audit();
  assert.deepEqual(rows.map(row => row.outcome),
    ["auto-self-approval", "auto-owner-reserved", "auto-owner-reserved", "auto-accept-not-offered", "auto-request-id-out-of-budget"]);
  assert.ok(rows.every(row => row.attempt === null && row.sequence === null && row.decision === null));
  assert.match(JSON.parse(rows.at(-1).target)[3].sha256, /^[0-9a-f]{64}$/);
});

for (const condition of ["withdrawn choice", "different environment", "revoked actor", "previous denial", "native denial", "cleared hint"]) {
  test(`automatic approval makes no claim or send after ${condition}`, async t => {
    const f = fixture(t);
    const thread = hint(lanes[1]);
    let current = true;
    f.responses.set(thread.id, projection(thread));
    if (condition === "withdrawn choice") f.state.finalProjection = () => projection(thread, [{ decision: "decline" }]);
    if (condition === "different environment") f.state.finalEnvironment = "foreign";
    if (condition === "revoked actor") f.state.finalProjection = () => {
      f.roles[0] = { thread: approverThreadId, project: thread.projectId, role: "Coordinator" };
      return f.responses.get(thread.id);
    };
    if (condition === "native denial") f.state.finalProjection = () => {
      const denied = projection(thread);
      denied.runtimeRequests[0].decision = "decline";
      return denied;
    };
    if (condition === "cleared hint") f.state.finalProjection = () => {
      current = false;
      return f.responses.get(thread.id);
    };
    if (condition === "previous denial") {
      const target = { environmentId, projectId: thread.projectId, threadId: thread.id, requestId: "request" };
      const reviewedCard = approvalDigest(matchApproval(f.responses.get(thread.id), target));
      const denied = await f.broker.respond({ ...target, claimedActor: approverThreadId, reviewedCard, decision: "decline" });
      assert.equal(denied.outcome, "dispatch-recorded");
    }
    const previous = f.audit().filter(row => row.outcome === "claimed");
    await f.createPoller().check([thread], () => current);
    assert.deepEqual(f.frames.map(frame => frame.decision), condition === "previous denial" ? ["decline"] : []);
    assert.deepEqual(f.audit().filter(row => row.outcome === "claimed"), previous);
    if (condition === "withdrawn choice") assert.equal(f.audit().at(-1).outcome, "choice-withdrawn");
    if (condition === "revoked actor") assert.equal(f.audit().at(-1).outcome, "role-unresolved");
    if (["native denial", "cleared hint"].includes(condition)) assert.equal(f.audit().at(-1).outcome, "approval-changed");
  });
}

test("a lost automatic receipt keeps the claim and prevents a resend on a later scan", async t => {
  const f = fixture(t);
  const thread = hint(lanes[1]);
  f.responses.set(thread.id, projection(thread));
  f.state.loseReceipt = true;
  await f.createPoller().check([thread]);
  await f.createPoller().check([thread]);
  assert.equal(f.frames.length, 1);
  assert.deepEqual(f.audit().map(row => row.outcome), ["claimed", "dispatching", "dispatch-unknown"]);
});
