import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import { approvalDigest, createApprovalActivityPoller } from "../lib/approval-activity.mjs";
import { buildApprovalExceptionAdvisory } from "../lib/approval-exception-advisory.mjs";
import { startApprovalShellWatcher } from "../lib/approval-shell-watcher.mjs";
import { createWakeTriage } from "../lib/decisions/wake-triage.mjs";
import { createApprovalPrototype } from "../prototypes/approval-broker.mjs";
import { localT3ApprovalAdapter } from "../prototypes/approval-t3-adapter.mjs";
import { matchApproval } from "../public/native-approval.js";
import { createApprovalExceptionInspection } from "./fixtures/approval-exception-inspection.mjs";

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
    providerSessions: [{ id: "fixture-provider", status: "waiting" }],
    runtimeRequests: [{ id, nodeId: "node", kind: "command", createdAt: timestamp, status: "pending",
      responseCapability: { type: "live", providerSessionId: "fixture-provider" } }],
    turnItems: [{ id: "item", type: "approval_request", threadId: thread.id, requestId: id, nodeId: "node",
      requestKind: "command", status: "waiting", updatedAt: timestamp, title: "Read a fixture", options }],
  };
}

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const responses = new Map(), frames = [], reads = [], nativeReads = [], roles = structuredClone(lanes);
  const nativeThreads = new Map(lanes.map(({ thread, project }) => [thread, {
    id: thread, projectId: project, lineage: { parentThreadId: null, relationshipToParent: null },
  }]));
  const state = { finalProjection: id => responses.get(id), finalEnvironment: environmentId, loseReceipt: false };
  const checks = [];
  const waitForRecovery = (delayMs, _, { signal }) => new Promise((resolve, reject) => {
    checks.push({ delayMs, release() {
      signal.removeEventListener("abort", abort);
      resolve();
    } });
    function abort() { reject(signal.reason); }
    signal.addEventListener("abort", abort, { once: true });
  });
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(raw) {
      const frame = JSON.parse(raw);
      let value;
      if (frame.tag === "server.getConfig") value = { environment: { environmentId: state.finalEnvironment } };
      else if (frame.tag === "orchestration.getThreadProjection") {
        const id = frame.payload.threadId;
        nativeReads.push({ socket: this, id });
        value = ["actor", "parent"].includes(frame.id) ? { thread: nativeThreads.get(id) } : state.finalProjection(id);
      } else if (frame.tag === "orchestration.dispatchCommand") {
        frames.push(frame.payload);
        if (state.onDispatch) return state.onDispatch(this, frame);
        if (state.loseReceipt) { queueMicrotask(() => this.onclose?.()); return; }
        value = { sequence: 23 };
      } else assert.fail(frame.tag);
      Promise.resolve(value).then(projectionOrReceipt => this.onmessage?.({ data: JSON.stringify({
        _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: projectionOrReceipt },
      }) }));
    }
    close() {}
  };
  const adapter = localT3ApprovalAdapter({ bearerToken: "synthetic", request: async () => Response.json({ ticket: "synthetic" }) });
  const readRoles = id => id === environmentId ? roles : [];
  const broker = createApprovalPrototype({ db, adapter, readRoles, withClaimRoles: (id, claim) => claim(readRoles(id)), waitForRecovery,
    onDecisionRecorded: target => state.onDecisionRecorded?.(target),
  });
  t.after(broker.stopAutomaticRecovery);
  const createPoller = () => createApprovalActivityPoller({
    db, environmentId, approverThreadId, readRoles, automatic: broker,
    async exchange(id, commands, timeout) {
      assert.equal(id, environmentId);
      assert.equal(timeout, 4000);
      assert.equal(commands.length, 1);
      assert.equal(commands[0].tag, "orchestration.getThreadProjection");
      const { threadId } = commands[0].payload;
      reads.push(threadId);
      return [await (state.discoveryProjection ?? (id => responses.get(id)))(threadId)];
    },
  });
  const audit = () => db.prepare("SELECT target,attempt,claimed_actor,decision,outcome,sequence FROM prototype_approval_audit ORDER BY id").all();
  return { db, responses, frames, reads, roles, audit, state, broker, createPoller, checks, nativeThreads, nativeReads };
}

test("new worker and Coordinator hints send one scoped accept per card and audit the exact digest", async t => {
  const f = fixture(t);
  const worker = hint(lanes[1]), coordinator = hint(lanes[2]);
  for (const thread of [worker, coordinator]) f.responses.set(thread.id, projection(thread));
  let update;
  const poller = f.createPoller();
  const { stop } = startApprovalShellWatcher({ poller, subscribe: (onItems, signal) => {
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

function streamFixture(t, f) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const poller = f.createPoller();
  let update;
  const watcher = startApprovalShellWatcher({ poller, environmentId, subscribe: (onItems, signal) => {
    update = onItems;
    return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  }, log() {} });
  const { stop } = watcher;
  f.state.onDecisionRecorded = watcher.afterDecision;
  t.after(stop);
  update([{ kind: "snapshot", snapshot: { snapshotSequence: 1, threads: [] } }]);
  return {
    stop,
    update(thread, sequence) { update([{ kind: "thread.updated", location: "active", sequence, thread }]); },
    async tick(ms) { t.mock.timers.tick(ms); await settle(); },
  };
}

test("the periodic scan accepts a hintless second card within 30 seconds while the lane still reports running", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  await stream.tick(5000);
  // Model the shell behavior observed for Claude in #142.
  const first = { ...hint(lanes[1], "first"), status: "running", runtimeMode: "approval-required" };
  f.responses.set(first.id, projection(first));
  stream.update(first, 2);
  await settle();
  assert.deepEqual(f.frames.map(frame => frame.requestId), ["first"]);
  // The shell clears the first hint and keeps reporting a running thread.
  stream.update({ ...first, pendingRuntimeRequest: null }, 3);
  f.responses.set(first.id, { thread: first, runtimeRequests: [], turnItems: [] });
  await stream.tick(1999);
  assert.deepEqual(f.reads, [first.id]);
  await stream.tick(1);
  assert.deepEqual(f.reads, [first.id, first.id]);
  await stream.tick(8000);
  assert.deepEqual(f.reads, [first.id, first.id, first.id]);
  await stream.tick(2000);
  f.responses.set(first.id, projection({ ...first, pendingRuntimeRequest: { id: "coalesced" } }));
  // The 30s periodic tick is 25s after the first decision, before its +30s probe.
  await stream.tick(12_999);
  assert.equal(f.frames.length, 1);
  await stream.tick(1);
  assert.deepEqual(f.frames.map(frame => [frame.requestId, frame.decision]), [["first", "accept"], ["coalesced", "accept"]]);
  assert.equal(f.audit().filter(row => row.outcome === "claimed").length, 2);
  assert.equal(f.audit().filter(row => row.outcome === "dispatch-recorded").length, 2);
  assert.notEqual(f.frames[0].commandId, f.frames[1].commandId);
});

test("a confirmed manual decline schedules a fresh read and never replays that decline", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const first = hint(lanes[1], "declined");
  f.responses.set(first.id, projection(first));
  stream.update({ ...first, pendingRuntimeRequest: null }, 2);
  assert.equal((await f.broker.respond({ environmentId, projectId: first.projectId, threadId: first.id,
    requestId: first.pendingRuntimeRequest.id, decision: "decline", claimedActor: lanes[3].thread })).outcome, "dispatch-recorded");
  const second = projection(hint(lanes[1], "later"));
  const prior = f.responses.get(first.id);
  f.responses.set(first.id, { ...second, runtimeRequests: [...prior.runtimeRequests, ...second.runtimeRequests],
    turnItems: [...prior.turnItems, ...second.turnItems] });
  await stream.tick(2000);
  assert.deepEqual(f.frames.map(frame => [frame.requestId, frame.decision]), [["declined", "decline"], ["later", "accept"]]);
});

test("the periodic scan reads an idle approval-required lane without sending a decision", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const { id, projectId } = hint(lanes[1]);
  const idle = { id, projectId, status: "idle", runtimeMode: "approval-required" };
  f.responses.set(id, { thread: idle, runtimeRequests: [], turnItems: [] });
  stream.update(idle, 2);
  stream.update({ ...hint(lanes[2]), pendingRuntimeRequest: null, status: "waiting", runtimeMode: "full-access" }, 3);
  await stream.tick(30_000);
  assert.deepEqual(f.reads, [id]);
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.audit(), []);
});

test("periodic discovery rotates through more than 16 eligible lanes across two sweeps", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const candidates = Array.from({ length: 20 }, (_, index) => ({
    id: "rotation-" + String(index).padStart(2, "0"), projectId: lanes[1].project,
    status: "idle", runtimeMode: "approval-required",
  }));
  for (const [index, thread] of candidates.entries()) {
    f.roles.push({ thread: thread.id, project: thread.projectId, role: "Worker" });
    f.responses.set(thread.id, { thread, runtimeRequests: [], turnItems: [] });
    stream.update(thread, index + 2);
  }
  await stream.tick(30_000);
  assert.equal(f.reads.length, 16);
  assert.equal(new Set(f.reads).size, 16);
  await stream.tick(30_000);
  assert.equal(f.reads.length, 32);
  assert.deepEqual([...new Set(f.reads)].sort(), candidates.map(thread => thread.id));
  assert.deepEqual(f.frames, []);
});

test("post-decision discovery runs at +2, +10, +30 and +60 seconds without replaying a card", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  // This fixture has no periodic-scan runtime mode, so only confirmed receipt timers can read it.
  const worker = hint(lanes[1], "recorded");
  f.responses.set(worker.id, projection(worker));
  stream.update(worker, 2);
  await settle();
  assert.deepEqual(f.frames.map(frame => frame.requestId), ["recorded"]);
  stream.update({ ...worker, pendingRuntimeRequest: null }, 3);
  for (const [index, interval] of [2000, 8000, 20_000, 30_000].entries()) {
    await stream.tick(interval - 1);
    assert.equal(f.reads.length, index + 1);
    await stream.tick(1);
    assert.equal(f.reads.length, index + 2);
  }
  assert.deepEqual(f.frames.map(frame => frame.requestId), ["recorded"]);
  assert.equal(f.audit().filter(row => row.outcome === "claimed").length, 1);
});

test("archive fences post-decision probes and a held periodic projection", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const worker = { ...hint(lanes[1]), status: "waiting", runtimeMode: "approval-required" };
  f.responses.set(worker.id, projection(worker));
  stream.update(worker, 2);
  await settle();
  assert.equal(f.frames.length, 1);
  stream.update({ ...worker, archivedAt: timestamp }, 3);
  await stream.tick(10_000);
  assert.deepEqual(f.reads, [worker.id]);
  stream.update({ ...worker, pendingRuntimeRequest: null }, 4);
  const gate = Promise.withResolvers();
  f.state.discoveryProjection = () => gate.promise;
  await stream.tick(20_000);
  assert.deepEqual(f.reads, [worker.id, worker.id]);
  stream.update({ ...worker, archivedAt: timestamp }, 5);
  gate.resolve(projection(hint(lanes[1], "coalesced")));
  await settle();
  assert.equal(f.frames.length, 1);
});

test("a periodic read held across a runtime mode change cannot dispatch a decision", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const card = { ...hint(lanes[1]), status: "running", runtimeMode: "approval-required" };
  const shell = { ...card, pendingRuntimeRequest: null };
  const held = Promise.withResolvers();
  f.state.discoveryProjection = () => held.promise;
  stream.update(shell, 2);
  await stream.tick(30_000);
  assert.deepEqual(f.reads, [card.id]);
  stream.update({ ...shell, runtimeMode: "full-access" }, 3);
  held.resolve(projection(card));
  await settle();
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.audit(), []);
  await stream.tick(30_000);
  assert.deepEqual(f.reads, [card.id]);
});

test("an unavailable hint projection retries after two seconds and records one exact accept", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const worker = hint(lanes[1]), card = projection(worker);
  const another = projection(hint(lanes[1], "another-request"));
  f.responses.set(worker.id, {
    ...card, runtimeRequests: [...card.runtimeRequests, ...another.runtimeRequests],
    turnItems: [...card.turnItems, ...another.turnItems],
  });
  f.state.discoveryProjection = id => {
    if (f.reads.length === 1) throw new Error("fixture projection unavailable");
    return f.responses.get(id);
  };
  stream.update(worker, 2);
  await settle();
  assert.deepEqual(f.reads, [worker.id]);
  assert.deepEqual(f.audit(), []);
  await stream.tick(1999);
  stream.update(worker, 3);
  await settle();
  assert.deepEqual(f.reads, [worker.id], "a repeated hint cannot bypass the two-second delay");
  await stream.tick(1);
  assert.deepEqual(f.reads, [worker.id, worker.id]);
  assert.deepEqual(f.frames.map(({ threadId, requestId, decision }) => [threadId, requestId, decision]),
    [[worker.id, "request", "accept"]]);
  assert.deepEqual(f.audit().map(({ outcome }) => outcome), ["claimed", "dispatching", "dispatch-recorded"]);
  f.responses.set(worker.id, { thread: worker, runtimeRequests: [], turnItems: [] });
  await stream.tick(25_000);
  assert.equal(f.reads.length, 4, "only the two post-decision reads follow the successful retry");
  assert.equal(f.frames.length, 1);
});

test("unavailable reads exhaust the short retry budget while another thread can be accepted", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const worker = hint(lanes[1]), coordinator = hint(lanes[2]);
  f.responses.set(coordinator.id, projection(coordinator));
  f.state.discoveryProjection = id => {
    if (id === worker.id) throw new Error("fixture projection unavailable");
    return f.responses.get(id);
  };
  stream.update(worker, 2);
  await settle();
  stream.update(coordinator, 3);
  await settle();
  assert.deepEqual(f.frames.map(frame => frame.threadId), [coordinator.id]);
  for (const [i, delay] of [2000, 5000, 15000].entries()) {
    await stream.tick(delay - 1);
    assert.equal(f.reads.filter(id => id === worker.id).length, i + 1);
    await stream.tick(1);
    assert.equal(f.reads.filter(id => id === worker.id).length, i + 2);
  }
  await stream.tick(30_000);
  assert.equal(f.reads.filter(id => id === worker.id).length, 4);
  assert.deepEqual(f.frames.map(frame => frame.threadId), [coordinator.id]);
});

for (const change of ["clear", "replace", "stop"]) {
  test(`a ${change} cancels the previous hint's scheduled projection retry`, async t => {
    const f = fixture(t);
    const stream = streamFixture(t, f);
    const worker = hint(lanes[1]), replacement = hint(lanes[1], "replacement");
    f.responses.set(worker.id, projection(replacement));
    f.state.discoveryProjection = id => {
      if (f.reads.length === 1) throw new Error("fixture projection unavailable");
      return f.responses.get(id);
    };
    stream.update(worker, 2);
    await settle();
    if (change === "stop") await stream.stop();
    else stream.update(change === "replace" ? replacement : { ...worker, pendingRuntimeRequest: null }, 3);
    await settle();
    await stream.tick(25_000);
    assert.deepEqual(f.reads, change === "replace" ? Array(4).fill(worker.id) : [worker.id],
      "replacement discovery and its two post-decision reads must not revive the old retry");
    assert.deepEqual(f.frames.map(frame => frame.requestId), change === "replace" ? ["replacement"] : []);
  });
}

test("an uncertain decision does not schedule another discovery read", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const worker = hint(lanes[1]);
  f.responses.set(worker.id, projection(worker));
  f.state.loseReceipt = true;
  stream.update(worker, 2);
  await settle();
  assert.deepEqual(f.audit().map(({ outcome }) => outcome), ["claimed", "dispatching", "dispatch-unknown"]);
  await stream.tick(25_000);
  assert.deepEqual(f.reads, [worker.id]);
  assert.equal(f.frames.length, 1);
});

const childHint = (project, parentThreadId) => ({
  ...hint({ thread: "delegated-reviewer", project }),
  lineage: { relationshipToParent: "subagent", parentThreadId },
});

test("a Coordinator's unbound child receives one automatic accept with the child request and parent in the audit", async t => {
  const f = fixture(t);
  const stream = streamFixture(t, f);
  const child = childHint(lanes[2].project, lanes[2].thread);
  f.responses.set(child.id, projection(child));
  stream.update(child, 2);
  await settle();
  assert.deepEqual(f.frames.map(({ threadId, requestId, decision }) => [threadId, requestId, decision]),
    [[child.id, child.pendingRuntimeRequest.id, "accept"]]);
  const audit = f.audit();
  assert.deepEqual(audit.map(row => row.outcome), ["claimed", "dispatching", "dispatch-recorded"]);
  assert.ok(audit.every(row => row.claimed_actor === approverThreadId));
  assert.deepEqual(JSON.parse(audit[0].target), [environmentId, child.projectId, child.id, child.pendingRuntimeRequest.id]);
  const saved = JSON.parse(f.db.prepare("SELECT approval FROM prototype_approval_observations").get().approval);
  assert.equal(saved.parentId, lanes[2].thread);
  assert.deepEqual(f.nativeReads.map(({id}) => id), [approverThreadId, lanes[2].thread, child.id]);
  assert.ok(f.nativeReads.every(read => read.socket === f.nativeReads[0].socket));
  stream.update(child, 3);
  await settle();
  assert.equal(f.frames.length, 1);
});

for (const [condition, label] of [
  ["unbound", "an unbound parent"], ["different registry project", "a cross-project registry binding"],
  ["different native project", "a cross-project native parent"], ["VP", "a VP parent"],
  ["reparented", "a different parent on the final socket"], ["nested", "a local subagent parent"],
  ["external", "only linked-environment parent metadata"],
]) {
  test(`accept is refused for a delegated target with ${label}`, async t => {
    const f = fixture(t);
    const parent = condition === "unbound" ? "unbound" : condition === "VP" ? lanes[3].thread : lanes[2].thread;
    const child = childHint(condition === "VP" ? lanes[3].project : lanes[2].project, parent);
    if (condition === "external") {
      child.lineage = { relationshipToParent: null, parentThreadId: null };
      child.delegatedFrom = { environmentId: "remote", threadId: parent, title: "Remote parent" };
    }
    f.responses.set(child.id, projection(child));
    if (condition === "nested") {
      f.nativeThreads.get(parent).lineage = { relationshipToParent: "subagent", parentThreadId: "other-parent" };
    }
    if (condition === "unbound") f.nativeThreads.set(parent, {
      id: parent, projectId: child.projectId, lineage: { relationshipToParent: null },
    });
    if (condition === "different registry project") f.roles[2].project = "foreign";
    if (condition === "different native project") f.nativeThreads.get(parent).projectId = "foreign";
    if (condition === "reparented") {
      let targetReads = 0;
      f.state.finalProjection = () => ++targetReads === 1 ? projection(child)
        : projection(childHint(child.projectId, "different-parent"));
    }
    const input = { environmentId, projectId: child.projectId, threadId: child.id, requestId: child.pendingRuntimeRequest.id,
      claimedActor: condition === "VP" || condition === "different registry project" ? approverThreadId : lanes[2].thread,
      decision: "accept", parentId: lanes[2].thread };
    const outcome = condition === "VP" ? "owner-required" : "role-unresolved";
    assert.equal((await f.broker.respond(input)).outcome, outcome);
    assert.deepEqual(f.frames, []);
    assert.deepEqual(f.audit().map(row => row.outcome), [outcome]);
  });
}

test("a native subagent is refused as caller even with a privileged registry binding", async t => {
  const f = fixture(t);
  const worker = hint(lanes[1]);
  f.responses.set(worker.id, projection(worker));
  const actor = lanes[3].thread;
  f.nativeThreads.get(actor).lineage = { relationshipToParent: "subagent", parentThreadId: lanes[2].thread };
  const input = { environmentId, projectId: worker.projectId, threadId: worker.id, requestId: worker.pendingRuntimeRequest.id,
    claimedActor: actor, decision: "accept" };
  assert.equal((await f.broker.review(input)).outcome, "role-unresolved");
  assert.equal((await f.broker.respond(input)).outcome, "role-unresolved");
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.audit().map(row => row.outcome), ["role-unresolved"]);
});

test("a linked delegate is refused as caller even with a privileged registry binding", async t => {
  const f = fixture(t);
  const worker = hint(lanes[1]);
  f.responses.set(worker.id, projection(worker));
  const actor = lanes[3].thread;
  f.nativeThreads.get(actor).delegatedFrom = { environmentId: "remote", threadId: "remote-parent", title: "Remote parent" };
  const input = { environmentId, projectId: worker.projectId, threadId: worker.id, requestId: worker.pendingRuntimeRequest.id,
    claimedActor: actor, decision: "accept" };
  assert.equal((await f.broker.review(input)).outcome, "role-unresolved");
  assert.equal((await f.broker.respond(input)).outcome, "role-unresolved");
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.audit().map(row => row.outcome), ["role-unresolved"]);
});

test("the final delegated claim honors a parent registration revoked after discovery", async t => {
  const f = fixture(t);
  const child = childHint(lanes[2].project, lanes[2].thread);
  f.responses.set(child.id, projection(child));
  f.state.finalProjection = () => {
    f.roles.splice(f.roles.findIndex(({ thread }) => thread === lanes[2].thread), 1);
    return projection(child);
  };
  await f.createPoller().check([child]);
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.audit().map(row => row.outcome), ["role-unresolved"]);
});

test("a Coordinator's recorded decline for an exact child request blocks automatic acceptance", async t => {
  const f = fixture(t);
  const child = childHint(lanes[2].project, lanes[2].thread);
  f.responses.set(child.id, projection(child));
  const input = { environmentId, projectId: child.projectId, threadId: child.id, requestId: child.pendingRuntimeRequest.id,
    claimedActor: lanes[2].thread, decision: "decline" };
  assert.equal((await f.broker.respond(input)).outcome, "dispatch-recorded");
  await f.createPoller().check([child]);
  assert.deepEqual(f.frames.map(({ threadId, requestId, decision }) => [threadId, requestId, decision]),
    [[child.id, child.pendingRuntimeRequest.id, "decline"]]);
  assert.deepEqual(f.audit().map(row => row.outcome), ["claimed", "dispatching", "dispatch-recorded"]);
});

test("a VP's child stays owner-reserved in the automatic watcher", async t => {
  const f = fixture(t);
  const child = childHint(lanes[3].project, lanes[3].thread);
  f.responses.set(child.id, projection(child));
  f.nativeThreads.get(lanes[3].thread).archivedAt = timestamp;
  await f.createPoller().check([child]);
  assert.deepEqual(f.nativeReads, [], "the exception audit does not verify the parent on a decision socket");
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.audit().map(row => row.outcome), ["auto-owner-reserved"]);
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

test("unavailable and slow synthetic Decisions leave routine approvals and exceptions unchanged", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const [worker, coordinator, reserved] = lanes.slice(1, 4).map(lane => hint(lane));
  for (const thread of [worker, coordinator, reserved]) f.responses.set(thread.id, projection(thread));
  const poller = f.createPoller();
  const env = { T3SHEPHERD_DECISION_WAKE_TRIAGE: "1" };
  const sample = { status: "quiet" };

  assert.equal((await createWakeTriage({ env })(sample)).reason, "client-unavailable");
  assert.deepEqual(await poller.check([worker]), { recorded: 1, unavailable: 0 });

  let slowSignal;
  const inFlight = createWakeTriage({ env, requestDecision(_, signal) {
    slowSignal = signal;
    return new Promise(() => {});
  } })(sample);
  assert.deepEqual(await poller.check([coordinator, reserved]), { recorded: 1, unavailable: 0 });
  assert.equal(slowSignal.aborted, false);

  const rows = f.db.prepare("SELECT * FROM prototype_approval_audit ORDER BY id").all();
  assert.deepEqual(rows.map(row => row.outcome), [
    "claimed", "dispatching", "dispatch-recorded", "claimed", "dispatching", "dispatch-recorded", "auto-owner-reserved",
  ]);
  assert.equal(buildApprovalExceptionAdvisory(rows[2], { pending: true }), null);
  assert.equal(buildApprovalExceptionAdvisory(rows[5], { pending: true }), null);
  assert.equal(buildApprovalExceptionAdvisory(rows[6], { pending: true }).recommendedAction, "inspect_owner_reservation");

  t.mock.timers.tick(500);
  assert.equal((await inFlight).reason, "timeout");
  assert.deepEqual(f.db.prepare("SELECT * FROM prototype_approval_audit ORDER BY id").all(), rows);
  assert.deepEqual(f.frames.map(({ threadId, decision }) => [threadId, decision]),
    [[worker.id, "accept"], [coordinator.id, "accept"]]);
});

function exceptionPredicate(type = "predicate", probability = 0.95) {
  return {
    status: 200,
    body: {
      answers: [{ name: "show_exception_for_inspection", type, probability, decision: "accept" }],
      decisionId: "untrusted fixture response identifier",
      command: { type: "runtime-request.respond", decision: "decline" },
    },
  };
}

function inspectionFixture(f, { enabled = true, reply = () => exceptionPredicate() } = {}) {
  const requests = [], pendingReads = [];
  const inspect = createApprovalExceptionInspection({
    enabled, environmentId,
    readProjection(id, threadId) {
      assert.equal(id, environmentId);
      pendingReads.push(threadId);
      return f.responses.get(threadId);
    },
    requestDecision: reply && ((request, signal) => {
      requests.push({ request, signal });
      return reply();
    }),
  });
  return { inspect, requests, pendingReads };
}

function approvalBaseline(f) {
  return structuredClone({
    rows: f.db.prepare("SELECT * FROM prototype_approval_audit ORDER BY id").all(),
    frames: f.frames,
    cards: f.responses,
    reads: f.reads,
    nativeReads: f.nativeReads.map(({ id }) => id),
  });
}

test("routine worker and Coordinator approvals never enter exception inspection", async t => {
  const f = fixture(t);
  const threads = lanes.slice(1, 3).map(lane => hint(lane));
  for (const thread of threads) f.responses.set(thread.id, projection(thread));
  assert.deepEqual(await f.createPoller().check(threads), { recorded: 2, unavailable: 0 });
  const baseline = approvalBaseline(f);
  const { inspect, requests, pendingReads } = inspectionFixture(f);
  assert.deepEqual(await inspect(baseline.rows), []);
  assert.deepEqual(pendingReads, []);
  assert.deepEqual(requests, []);
  assert.deepEqual(baseline.frames.map(({ threadId, decision }) => [threadId, decision]),
    [["worker", "accept"], ["coordinator", "accept"]]);
  assert.deepEqual(approvalBaseline(f), baseline);
});

test("only recognized pending exceptions produce sanitized inspection advice", async t => {
  const f = fixture(t);
  const declineOnly = { ...lanes[1], thread: "decline-only" };
  const oversized = { ...lanes[1], thread: "oversized" };
  f.roles.push(declineOnly, oversized);
  const worker = hint(lanes[1]);
  const exceptions = [hint(lanes[0]), hint(lanes[3]), hint(declineOnly), hint(oversized, "🧪".repeat(4097))];
  for (const thread of [worker, ...exceptions]) {
    const card = projection(thread, thread.id === declineOnly.thread ? [{ decision: "decline" }] : undefined);
    card.turnItems[0].prompt = "private synthetic card text";
    f.responses.set(thread.id, card);
  }
  assert.deepEqual(await f.createPoller().check([worker, ...exceptions]), { recorded: 1, unavailable: 0 });
  const baseline = approvalBaseline(f);
  const routineOutcomes = ["claimed", "dispatching", "dispatch-recorded"];
  const expected = [
    ["auto-self-approval", "inspect_independent_authority", 1],
    ["auto-owner-reserved", "inspect_owner_reservation", 1],
    ["auto-accept-not-offered", "inspect_offered_choices", 0.5],
    ["auto-request-id-out-of-budget", "inspect_request_id_budget", 0.5],
  ];
  assert.deepEqual(baseline.rows.map(row => row.outcome), [...routineOutcomes, ...expected.map(([outcome]) => outcome)]);
  const { inspect, requests, pendingReads } = inspectionFixture(f);
  const advice = await inspect(baseline.rows);
  assert.deepEqual(advice, expected.map(([, recommendedAction, riskScore], index) => ({
    workflow: "approval_exception", advisory: true, recommendedAction, riskScore, confidence: 1,
    decisionId: "approval-exception:" + baseline.rows[routineOutcomes.length + index].id,
  })));
  assert.deepEqual(pendingReads, [...exceptions, ...exceptions].map(({ id }) => id));
  assert.deepEqual(requests.map(({ request }) => request.body.input), expected.map(([outcome]) => outcome));
  for (const { request } of requests) {
    assert.equal(request.path, "/v1/decisions");
    assert.deepEqual(request.body.questions, [{
      name: "show_exception_for_inspection", type: "predicate",
      instructions: "Should the synthetic exception category be shown for human inspection?",
    }]);
  }
  assert.deepEqual(baseline.frames.map(({ threadId, decision }) => [threadId, decision]), [["worker", "accept"]]);
  assert.deepEqual(approvalBaseline(f), baseline);
});

test("inspection skips unknown or malformed rows and stale or ambiguous pending targets", async t => {
  const f = fixture(t);
  const reserved = hint(lanes[3]);
  const current = projection(reserved);
  f.responses.set(reserved.id, current);
  await f.createPoller().check([reserved]);
  const [row] = approvalBaseline(f).rows;
  const { inspect, requests, pendingReads } = inspectionFixture(f);
  assert.deepEqual(await inspect([
    { ...row, outcome: "auto-unknown" },
    { ...row, attempt: "fixture-attempt" },
    { ...row, target: "malformed" },
    { ...row, target: JSON.stringify(["other-environment", reserved.projectId, reserved.id, "request"]) },
  ]), []);
  assert.deepEqual(pendingReads, []);

  for (const change of [
    view => { view.thread.projectId = "other-project"; },
    view => { view.thread.id = "other-thread"; },
    view => { view.runtimeRequests[0].id = "replacement-request"; },
    view => { view.runtimeRequests[0].status = "resolved"; },
    view => { view.runtimeRequests[0].decision = "decline"; },
    view => { view.runtimeRequests.push(view.runtimeRequests[0]); },
    view => { view.turnItems[0].status = "completed"; },
    view => { view.turnItems.push(view.turnItems[0]); },
  ]) {
    const changed = structuredClone(current);
    change(changed);
    f.responses.set(reserved.id, changed);
    assert.deepEqual(await inspect([row]), []);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(f.frames, []);
  assert.deepEqual(approvalBaseline(f).rows, [row]);
});

for (const [mode, options, calls] of [
  ["disabled", { enabled: "true" }, 0],
  ["no injected predicate", { reply: null }, 0],
  ["offline", { reply: () => ({ status: 503 }) }, 1],
  ["refused", { reply: () => exceptionPredicate("refusal") }, 1],
  ["negative", { reply: () => exceptionPredicate("predicate", 0.05) }, 1],
  ["low confidence", { reply: () => exceptionPredicate("predicate", 0.7) }, 1],
]) test(`exception inspection leaves the broker baseline intact (${mode})`, async t => {
  const f = fixture(t);
  const [worker, reserved] = [lanes[1], lanes[3]].map(lane => hint(lane));
  for (const thread of [worker, reserved]) f.responses.set(thread.id, projection(thread));
  assert.deepEqual(await f.createPoller().check([worker, reserved]), { recorded: 1, unavailable: 0 });
  const baseline = approvalBaseline(f);
  const { inspect, requests, pendingReads } = inspectionFixture(f, options);
  assert.deepEqual(await inspect(baseline.rows), []);
  assert.equal(requests.length, calls);
  assert.deepEqual(pendingReads, calls ? [reserved.id] : []);
  assert.deepEqual(approvalBaseline(f), baseline);
});

test("a slow exception predicate leaves routine dispatch free and discards a late answer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const [worker, reserved] = [lanes[1], lanes[3]].map(lane => hint(lane));
  for (const thread of [worker, reserved]) f.responses.set(thread.id, projection(thread));
  const poller = f.createPoller();
  assert.deepEqual(await poller.check([reserved]), { recorded: 0, unavailable: 0 });
  const delayed = Promise.withResolvers();
  const { inspect, requests, pendingReads } = inspectionFixture(f, { reply: () => delayed.promise });
  const flight = inspect(approvalBaseline(f).rows);
  assert.equal(requests.length, 1);
  const [{ signal }] = requests;
  assert.deepEqual(await poller.check([worker]), { recorded: 1, unavailable: 0 });
  const baseline = approvalBaseline(f);
  assert.equal(signal.aborted, false);
  assert.deepEqual(baseline.rows.map(row => row.outcome),
    ["auto-owner-reserved", "claimed", "dispatching", "dispatch-recorded"]);
  assert.deepEqual(baseline.frames.map(({ threadId, decision }) => [threadId, decision]), [[worker.id, "accept"]]);
  t.mock.timers.tick(500);
  const advice = await flight;
  assert.equal(signal.aborted, true);
  delayed.resolve(exceptionPredicate());
  await settle();
  assert.deepEqual(advice, []);
  assert.deepEqual(pendingReads, [reserved.id]);
  assert.deepEqual(approvalBaseline(f), baseline);
});

test("inspection drops resolved and revised cards before returning the batch", async t => {
  const f = fixture(t);
  const threads = [lanes[0], lanes[3], lanes[4]].map(lane => hint(lane));
  const cards = threads.map(thread => projection(thread));
  for (const card of cards) f.responses.set(card.thread.id, card);
  assert.deepEqual(await f.createPoller().check(threads), { recorded: 0, unavailable: 0 });
  const delayed = Promise.withResolvers();
  const { inspect, requests, pendingReads } = inspectionFixture(f, {
    reply: () => requests.length === threads.length ? delayed.promise : exceptionPredicate(),
  });
  const flight = inspect(approvalBaseline(f).rows);
  await settle();
  assert.equal(requests.length, threads.length);
  cards[0].runtimeRequests[0].status = "resolved";
  cards[1].turnItems[0].updatedAt = "2026-11-23T12:00:01Z";
  const baseline = approvalBaseline(f);
  delayed.resolve(exceptionPredicate());
  assert.deepEqual((await flight).map(({ decisionId }) => decisionId),
    ["approval-exception:" + baseline.rows[2].id]);
  assert.deepEqual(pendingReads, [...threads, ...threads].map(({ id }) => id));
  assert.deepEqual(approvalBaseline(f), baseline);
  assert.deepEqual(f.frames, []);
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


test("automatic decision confirmation after the old 6-second deadline is accepted", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const worker = hint(lanes[1]);
  f.responses.set(worker.id, projection(worker));
  f.state.onDispatch = (socket, frame) => {
    setTimeout(() => socket.onmessage?.({ data: JSON.stringify({
      _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: { sequence: 39 } },
    }) }), 12_000);
  };
  const flight = f.createPoller().check([worker]);
  await settle();
  assert.equal(f.frames.length, 1);
  t.mock.timers.tick(12_000);
  assert.deepEqual(await flight, { recorded: 1, unavailable: 0 });
  assert.deepEqual(f.audit().map(row => row.outcome), ["claimed", "dispatching", "dispatch-recorded"]);
  assert.equal(f.audit().at(-1).sequence, 39);
  assert.equal(f.checks.length, 0);
});

test("an unchanged pending card gets one linked resend using the original native command ID", async t => {
  const f = fixture(t);
  const worker = hint(lanes[1]);
  f.responses.set(worker.id, projection(worker));
  f.state.loseReceipt = true;
  const poller = f.createPoller();
  await poller.check([worker]);
  assert.deepEqual(f.checks.map(check => check.delayMs), [30_000]);
  f.checks[0].release();
  await settle();
  assert.equal(f.frames.length, 1, "the first check only observes");
  assert.deepEqual(f.checks.map(check => check.delayMs), [30_000, 90_000]);
  f.checks[1].release();
  await settle();
  assert.equal(f.frames.length, 2);
  assert.deepEqual(f.frames[1], f.frames[0], "a late first frame must retain the same T3 idempotency key");
  const original = f.frames[0].commandId;
  const rows = f.audit();
  const retry = rows.at(-1).attempt;
  assert.notEqual(retry, original);
  assert.deepEqual(rows.map(row => [row.attempt, row.outcome]), [
    [original, "claimed"], [original, "dispatching"], [original, "dispatch-unknown"],
    [original, "dispatch-not-delivered"], [retry, "retry-claimed"], [retry, "dispatching"], [retry, "dispatch-unknown"],
  ]);
  assert.deepEqual((await f.broker.inspect({ attempt: original, claimedActor: approverThreadId })).retry,
    { attempt: retry, outcome: "dispatch-unknown", sequence: null });
  await f.createPoller().check([worker]);
  assert.equal(f.frames.length, 2);
  assert.equal(f.checks.length, 2, "a retry with no receipt must not schedule a second retry");
});

for (const [change, expected] of [
  ["accepted", "dispatch-confirmed-late"],
  ["denied", "dispatch-closed-late"],
  ["closed", "dispatch-closed-late"],
  ["new digest", "dispatch-recovery-card-changed"],
  ["new provider session", "dispatch-recovery-card-changed"],
  ["stopped provider session", "dispatch-recovery-card-changed"],
  ["stopped after re-verification", "dispatch-recovery-not-sent"],
  ["changed after re-verification", "dispatch-recovery-not-sent"],
  ["revoked inside final claim", "dispatch-recovery-not-sent"],
  ["unreadable environment", "dispatch-recovery-unverified"],
]) test(`automatic recovery does not resend when the card is ${change}`, async t => {
  const f = fixture(t);
  const worker = hint(lanes[1]);
  const card = projection(worker);
  f.responses.set(worker.id, card);
  f.state.loseReceipt = true;
  await f.createPoller().check([worker]);
  if (change === "accepted") card.runtimeRequests[0].decision = "accept";
  if (change === "denied") card.runtimeRequests[0].decision = "decline";
  if (change === "closed") card.runtimeRequests[0].status = "resolved";
  if (change === "new digest") card.turnItems[0].title = "Review different work";
  if (change === "new provider session") card.runtimeRequests[0].responseCapability.providerSessionId = "replacement";
  if (change === "stopped provider session") card.providerSessions[0].status = "stopped";
  if (change === "unreadable environment") f.state.finalEnvironment = "changed";
  let checks = 0;
  if (change.endsWith("after re-verification") || change === "revoked inside final claim")
    f.state.finalProjection = () => {
      if (++checks !== 3) return card;
      if (change === "changed after re-verification") card.turnItems[0].title = "Changed at final check";
      else if (change === "stopped after re-verification") card.providerSessions[0].status = "stopped";
      else f.roles[0].approvalAuthority = 0;
      return card;
    };
  f.checks[0].release();
  await settle();
  f.checks[1]?.release();
  await settle();
  assert.equal(f.frames.length, 1);
  assert.equal(f.audit().at(-1).outcome, expected);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM prototype_approval_retries").get().n, 0);
});

test("a linked automatic resend records its own receipt and keeps the original claim", async t => {
  const f = fixture(t);
  const worker = hint(lanes[1]);
  f.responses.set(worker.id, projection(worker));
  f.state.loseReceipt = true;
  await f.createPoller().check([worker]);
  const original = f.frames[0].commandId;
  f.checks[0].release();
  await settle();
  f.state.loseReceipt = false;
  f.checks[1].release();
  await settle();
  const info = await f.broker.inspect({ attempt: original, claimedActor: approverThreadId });
  assert.deepEqual(f.frames, [f.frames[0], f.frames[0]]);
  assert.equal(info.retry.outcome, "dispatch-recorded");
  assert.equal(info.retry.sequence, 23);
  assert.equal(f.audit().filter(row => row.outcome === "claimed").length, 1);
});

test("stopping the broker cancels a scheduled automatic recheck and retains uncertainty", async t => {
  const f = fixture(t);
  const worker = hint(lanes[1]);
  f.responses.set(worker.id, projection(worker));
  f.state.loseReceipt = true;
  await f.createPoller().check([worker]);
  let readsAfterStop = 0;
  f.state.finalProjection = id => {
    readsAfterStop++;
    return f.responses.get(id);
  };
  f.broker.stopAutomaticRecovery();
  f.checks[0].release();
  await settle();
  assert.equal(readsAfterStop, 0);
  assert.equal(f.frames.length, 1);
  assert.deepEqual(f.audit().map(row => row.outcome), ["claimed", "dispatching", "dispatch-unknown"]);
});

for (const change of ["same card", "different request", "different project", "removed card", "no replacement snapshot"]) {
  test(`automatic recovery across a shell reconnect with ${change}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t);
    const worker = hint(lanes[1]);
    f.responses.set(worker.id, projection(worker));
    f.state.loseReceipt = true;
    let update, connections = 0;
    const poller = f.createPoller();
    const { stop } = startApprovalShellWatcher({ poller, subscribe: (onItems, signal) => {
      connections++;
      update = onItems;
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    }, log() {} });
    const snapshot = (snapshotSequence, threads) =>
      update([{ kind: "snapshot", snapshot: { snapshotSequence, threads } }]);

    try {
      snapshot(1, [worker]);
      await settle();
      await poller.check([]);
      assert.equal(f.frames.length, 1);
      f.checks[0].release();
      await settle();
      assert.equal(f.checks.length, 2);

      update([{ kind: "snapshot-required" }]);
      await settle();
      t.mock.timers.tick(0);
      assert.equal(connections, 2);
      if (change !== "no replacement snapshot") {
        const replacement = hint(lanes[1], change === "different request" ? "replacement" : "request");
        if (change === "different project") replacement.projectId = "replacement-project";
        snapshot(2, change === "removed card" ? [] : [replacement]);
        await settle();
        await poller.check([]);
        assert.equal(f.frames.length, 1, "the new snapshot must not send the previous claim on its own");
      }

      // T3's final socket still sees the exact original pending card in
      // every case. Only the current subscription hint differs.
      f.checks[1].release();
      await settle();
      const original = f.frames[0];
      if (change === "same card") {
        assert.deepEqual(f.frames, [original, original]);
        const { retry } = await f.broker.inspect({ attempt: original.commandId, claimedActor: approverThreadId });
        assert.ok(retry);
        assert.notEqual(retry.attempt, original.commandId);
        assert.equal(retry.outcome, "dispatch-unknown");
      } else {
        assert.deepEqual(f.frames, [original]);
        assert.equal(f.audit().at(-1).outcome, "dispatch-recovery-not-sent");
        assert.equal(f.db.prepare("SELECT count(*) AS n FROM prototype_approval_retries").get().n, 0);
      }
      assert.equal(f.checks.length, 2);
    } finally {
      await stop();
    }
  });
}


for (const unreadable of [0, 1]) test(
  `automatic recovery refuses a resend when only recheck ${2 - unreadable} is readable`,
  async t => {
    const f = fixture(t);
    const worker = hint(lanes[1]);
    f.responses.set(worker.id, projection(worker));
    f.state.loseReceipt = true;
    await f.createPoller().check([worker]);
    for (const index of [0, 1]) {
      f.state.finalEnvironment = index === unreadable ? "wrong-environment" : environmentId;
      f.checks[index].release();
      await settle();
    }
    assert.equal(f.frames.length, 1);
    assert.deepEqual(f.audit().map(row => row.outcome),
      ["claimed", "dispatching", "dispatch-unknown", "dispatch-recovery-unverified"]);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM prototype_approval_retries").get().n, 0);
  },
);

test("a reconnect gap during the final recovery projection blocks the resend", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const worker = hint(lanes[1]);
  const card = projection(worker);
  f.responses.set(worker.id, card);
  f.state.loseReceipt = true;
  const finalRead = Promise.withResolvers();
  let update, connections = 0;
  const poller = f.createPoller();
  const { stop } = startApprovalShellWatcher({ poller, subscribe: (onItems, signal) => {
    connections++;
    update = onItems;
    return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  }, log() {} });
  const snapshot = sequence =>
    update([{ kind: "snapshot", snapshot: { snapshotSequence: sequence, threads: [hint(lanes[1])] } }]);
  try {
    snapshot(1);
    await settle();
    await poller.check([]);
    assert.equal(f.frames.length, 1);

    let recoveryReads = 0;
    f.state.finalProjection = () => ++recoveryReads === 3 ? finalRead.promise : card;
    f.checks[0].release();
    await settle();
    f.checks[1].release();
    await settle();
    assert.equal(recoveryReads, 3, "both rechecks finished and the final projection is held");
    assert.equal(f.audit().at(-1).outcome, "dispatch-unknown");

    update([{ kind: "snapshot-required" }]);
    await settle();
    t.mock.timers.tick(0);
    assert.equal(connections, 2);
    finalRead.resolve(card);
    await settle();
    assert.deepEqual(f.audit().map(row => row.outcome),
      ["claimed", "dispatching", "dispatch-unknown", "dispatch-recovery-not-sent"]);
    snapshot(2);
    await settle();
    await poller.check([]);
    assert.equal(f.frames.length, 1);
    assert.equal(f.checks.length, 2);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM prototype_approval_retries").get().n, 0);
  } finally {
    finalRead.resolve(card);
    await stop();
  }
});

test("a registered VP binding with approval authority is the single automatic approver", async t => {
  const f = fixture(t);
  f.roles.find(r => r.thread === approverThreadId).approvalAuthority = 0;
  f.roles.find(r => r.thread === "vp").approvalAuthority = 1;
  const worker = hint(lanes[1]), coordinator = hint(lanes[2]), own = hint(lanes[3]);
  for (const thread of [worker, coordinator, own]) f.responses.set(thread.id, projection(thread));
  const poller = createApprovalActivityPoller({
    db: f.db, environmentId, approverThreadId: "vp", readRoles: id => id === environmentId ? f.roles : [],
    automatic: f.broker,
    async exchange(_, commands) { return [f.responses.get(commands[0].payload.threadId)]; },
  });
  await poller.check([worker, coordinator, own]);
  const accepted = f.audit().filter(row => row.outcome === "dispatch-recorded");
  assert.deepEqual(accepted.map(row => JSON.parse(row.target)[2]).sort(), ["coordinator", "worker"]);
  assert.ok(accepted.every(row => row.claimed_actor === "vp"));
  assert.equal(f.frames.filter(frame => frame.threadId === "vp").length, 0);
});

test("two bindings holding approval authority leave automatic approval unresolved", async t => {
  const f = fixture(t);
  f.roles.find(r => r.thread === "vp").approvalAuthority = 1;
  const worker = hint(lanes[1]);
  f.responses.set(worker.id, projection(worker));
  await f.createPoller().check([worker]);
  assert.equal(f.frames.length, 0);
});
