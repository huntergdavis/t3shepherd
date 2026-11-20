import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { approvalSocket, sendApproval } from "../prototypes/approval-socket.mjs";
import { localT3ApprovalAdapter } from "../prototypes/approval-t3-adapter.mjs";
import { createApprovalPrototype } from "../prototypes/approval-broker.mjs";

const target = { environmentId: "fixture", projectId: "project", threadId: "thread", requestId: "request", claimedActor: "registered-vp" };
const bindings = [
  { project: "vp-project", role: "VP", thread: target.claimedActor },
  { project: target.projectId, role: "Coordinator", thread: target.threadId },
];
const capability = { type: "live", providerSessionId: "disposable-provider" };
const pending = { ...target, kind: "command", status: "pending", responseCapability: capability };

function fixture(t, overrides = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const calls = [];
  const adapter = {
    readPending: async () => pending,
    dispatch: async (command) => { calls.push(command); return { sequence: 0 }; },
    readDelivery: async () => null,
    ...overrides,
  };
  return {
    broker: createApprovalPrototype({ db, adapter, readRoles: () => bindings }), calls,
    rows: () => db.prepare("SELECT * FROM prototype_approval_audit ORDER BY id").all(),
  };
}

for (const decision of ["accept", "decline"]) {
  test(`prototype sends exact installed T3 command shape for ${decision}`, async (t) => {
    const { broker, calls, rows } = fixture(t);
    const result = await broker.respond({ ...target, decision });
    assert.equal(result.outcome, "dispatch-recorded");
    assert.equal(result.identityVerified, false);
    assert.deepEqual(calls, [{
      type: "runtime-request.respond", commandId: result.attempt,
      threadId: target.threadId, requestId: target.requestId, decision,
    }]);
    assert.deepEqual(rows().map(({ outcome, sequence }) => [outcome, sequence]),
      [["claimed", null], ["dispatching", null], ["dispatch-recorded", 0]]);
    assert.ok(rows().every(({ claimed_actor }) => claimed_actor === "registered-vp"));
    assert.equal(await broker.observeDelivery(result.attempt), "unverified");
  });
}

test("prototype refuses mismatched, stale and unsupported requests without dispatch", async (t) => {
  for (const state of [
    { ...pending, environmentId: "other" }, { ...pending, projectId: "other" }, { ...pending, threadId: "other" },
    { ...pending, requestId: "other" }, { ...pending, status: "resolved", decision: "decline" },
    { ...pending, responseCapability: { type: "not_resumable" } },
    { ...pending, responseCapability: { type: "live" } }, { ...pending, kind: "user_input" }, null,
  ]) {
    const { broker, calls } = fixture(t, { readPending: async () => state });
    assert.equal((await broker.respond({ ...target, decision: "accept" })).outcome, "not-actionable");
    assert.deepEqual(calls, []);
  }
  const { broker, calls } = fixture(t);
  for (const decision of ["acceptForSession", "acceptAlways", "cancel"])
    assert.equal((await broker.respond({ ...target, decision })).outcome, "invalid-request");
  assert.deepEqual(calls, []);
});

test("prototype claims a denial before a concurrent accept and preserves it across database reopen", async (t) => {
  const directory = mkdtempSync("prototype-approval-");
  const path = join(directory, "audit.db");
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const commands = [];
  const adapter = {
    async readPending() { return pending; },
    async dispatch(command) {
      commands.push(command);
      if (command.decision === "decline") {
        entered.resolve();
        await waiting.promise;
      }
      return { sequence: 7 };
    },
  };
  const first = createApprovalPrototype({ db, adapter, readRoles: () => bindings });
  const deny = first.respond({ ...target, decision: "decline" });
  await entered.promise;
  try {
    const accept = await createApprovalPrototype({ db, adapter, readRoles: () => bindings }).respond({ ...target, decision: "accept" });
    assert.equal(accept.outcome, "duplicate");
  } finally {
    waiting.resolve(pending);
    await deny;
  }
  assert.equal((await deny).outcome, "dispatch-recorded");
  db.close();
  db = new DatabaseSync(path);
  assert.equal((await createApprovalPrototype({ db, adapter, readRoles: () => bindings }).respond({ ...target, decision: "accept" })).outcome, "duplicate");
  assert.deepEqual(commands.map(({ decision }) => decision), ["decline"]);
});

test("prototype audits missing confirmation as unknown and never issues a fresh replay", async (t) => {
  for (const invalid of [{}, { sequence: -1 }, { sequence: "7" }]) {
    const { broker, rows } = fixture(t, { dispatch: async () => invalid });
    const result = await broker.respond({ ...target, decision: "accept" });
    assert.equal(result.outcome, "dispatch-unknown");
    assert.equal((await broker.respond({ ...target, decision: "accept" })).outcome, "duplicate");
    assert.ok(!rows().some(({ outcome }) => outcome === "dispatch-recorded"));
  }
});

test("prototype audits correlated provider delivery separately from recorded dispatch", async (t) => {
  let evidence;
  const { broker, rows } = fixture(t, { readDelivery: async () => evidence });
  const result = await broker.respond({ ...target, decision: "accept" });
  evidence = { attempt: result.attempt, sequence: 1, outcome: "provider-delivered" };
  assert.equal(await broker.observeDelivery(result.attempt), "unverified");
  evidence = { ...evidence, sequence: 0, outcome: "provider-delivery-failed" };
  assert.equal(await broker.observeDelivery(result.attempt), "provider-delivery-failed");
  assert.equal(await broker.observeDelivery(result.attempt), "provider-delivery-failed");
  assert.deepEqual(rows().map(({ outcome }) => outcome),
    ["claimed", "dispatching", "dispatch-recorded", "provider-delivery-failed"]);
});

test("an unregistered claim or revoked registration cannot dispatch", async (t) => {
  const { broker, calls, rows } = fixture(t);
  assert.equal((await broker.respond({ ...target, claimedActor: "worker", decision: "accept" })).outcome,
    "role-unresolved");
  assert.equal(rows()[0].claimed_actor, "worker");
  assert.deepEqual(calls, []);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let granted = true;
  const revocable = createApprovalPrototype({
    db, readRoles: () => granted ? bindings : [],
    adapter: {
      async readPending() { granted = false; return pending; },
      async dispatch(command) { calls.push(command); return { sequence: 1 }; },
    },
  });
  assert.equal((await revocable.respond({ ...target, decision: "decline" })).outcome, "role-unresolved");
  assert.deepEqual(calls, []);
});

test("the procedural hierarchy restricts coordinators to their own workers and reserves VPs for the owner", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const roles = [...bindings, { project: "project", role: "Reviewer 2", thread: "worker" }];
  const calls = [];
  const broker = createApprovalPrototype({
    db, readRoles: () => roles,
    adapter: {
      async readPending(exact) { return { ...pending, ...exact }; },
      async dispatch(command) { calls.push(command); return { sequence: 5 }; },
    },
  });
  const subordinate = { ...target, threadId: "worker", claimedActor: target.threadId, decision: "decline" };
  for (const [input, reason] of [
    [{ ...subordinate, projectId: "other" }, "role-unresolved"],
    [{ ...subordinate, claimedActor: "worker" }, "self-approval"],
    [{ ...subordinate, threadId: target.claimedActor, projectId: "vp-project" }, "owner-required"],
  ]) assert.equal((await broker.respond(input)).outcome, reason);
  roles.push({ project: "project", role: "Writer", thread: "worker" });
  assert.equal((await broker.respond(subordinate)).outcome, "role-unresolved");
  roles.pop();
  assert.deepEqual(calls, []);
  assert.equal((await broker.respond(subordinate)).outcome, "dispatch-recorded");
  const remoteWorker = { ...target, projectId: "remote", threadId: "remote-worker", decision: "accept" };
  roles.push({ project: "remote", role: "Worker", thread: remoteWorker.threadId });
  assert.equal((await broker.respond({ ...remoteWorker, claimedActor: target.threadId })).outcome, "outside-role-scope");
  assert.equal((await broker.respond(remoteWorker)).outcome, "dispatch-recorded");
  assert.deepEqual(calls.map(({ threadId, decision }) => [threadId, decision]),
    [["worker", "decline"], ["remote-worker", "accept"]]);
});

test("the local command relays only approval data to a disposable broker", async (t) => {
  const directory = mkdtempSync(resolve("prototype-approval-socket-"));
  const path = join(directory, "broker.sock");
  const { broker, calls } = fixture(t);
  const server = approvalSocket(broker.respond);
  server.listen(path);
  await once(server, "listening");
  try {
    const reply = await sendApproval(path, { ...target, decision: "decline" });
    assert.equal(reply.outcome, "dispatch-recorded");
    assert.equal(reply.identityVerified, false);
    assert.equal(calls[0].decision, "decline");
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the loopback adapter reads exact T3 projection and uses the existing ticket and dispatch RPC", async (t) => {
  const cookie = "disposable-cookie";
  const requests = [];
  const frames = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(url.pathname);
    assert.equal(url.origin, "http://127.0.0.1:3773");
    assert.equal(options.headers.cookie, cookie);
    if (url.pathname === "/.well-known/t3/environment") return Response.json({ environmentId: target.environmentId });
    if (url.pathname === "/api/orchestration/threads/thread") return Response.json({
      projection: {
        thread: { id: target.threadId, projectId: target.projectId },
        runtimeRequests: [{ id: "unrelated", status: "pending" }, { ...pending, id: target.requestId }],
      },
    });
    assert.equal(url.pathname, "/api/auth/websocket-ticket/rpc");
    return Response.json({ ticket: "disposable-ticket" });
  });
  const originalSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalSocket; });
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen()); }
    send(message) {
      frames.push(JSON.parse(message));
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({
        _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { sequence: 6 } },
      }) }));
    }
    close() {}
  };
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter: localT3ApprovalAdapter({ cookie }) });
  const result = await broker.respond({ ...target, decision: "decline" });
  assert.equal(result.sequence, 6);
  assert.deepEqual(requests, [
    "/.well-known/t3/environment", "/api/orchestration/threads/thread", "/api/auth/websocket-ticket/rpc",
  ]);
  assert.deepEqual(frames, [{
    _tag: "Request", id: "1", tag: "orchestration.dispatchCommand",
    payload: { type: "runtime-request.respond", commandId: result.attempt, threadId: "thread", requestId: "request", decision: "decline" },
    headers: [],
  }]);
  assert.equal(await broker.observeDelivery(result.attempt), "unverified");
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM prototype_approval_audit").all()).includes(cookie));
});
