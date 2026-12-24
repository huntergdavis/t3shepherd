import { matchApproval } from "../public/native-approval.js";
import { decodeApprovalRequestId, encodeApprovalRequestId } from "../lib/approval-request-token.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as settle } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { approvalActivityId, approvalDigest, deliverApprovalActivity, initialSnapshotTimeoutMs, createApprovalActivityPoller, formatApprovalActivity, matchesApprovalHandoff, reconcileApprovalHandoff, resolveApprovalHandoff } from "../lib/approval-activity.mjs";
import { startApprovalShellWatcher } from "../lib/approval-shell-watcher.mjs";
import { t3SocketRequests } from "../lib/t3-socket.mjs";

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
  const sends = [], reads = [], budgets = [];
  const state = { roles: [binding, ...threads.slice(1, 4).map(({ id, projectId, role }) => ({
    thread: id, project: projectId, role,
  }))] };
  const shell = { projects: ["home", "workers", "coord"].map(id => ({ id })), threads };
  const options = {
    db, environmentId, approverThreadId, readRoles: env => {
      assert.equal(env, environmentId);
      return state.roles;
    },
    async exchange(env, commands, timeout, afterSnapshotTimeout) {
      assert.equal(env, environmentId);
      budgets.push([commands[0].tag, timeout, afterSnapshotTimeout]);
      const results = [];
      for (const command of commands) {
        if (state.foreignExecutor) throw new Error("Same-socket environment mismatch");
        let result;
        if (command.tag === "orchestration.subscribeShell") {
          result = shell;
        } else if (command.tag === "orchestration.getThreadProjection") {
          await state.projectionGate;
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
  return { db, options, sends, reads, budgets, state };
}

test("Approvals checker delivers each eligible pending card to the exact lane and records each handoff once", async t => {
  const { db, options, sends, reads, budgets } = fixture(t);
  assert.deepEqual(await createApprovalActivityPoller(options).check(threads), { recorded: 3, unavailable: 0 });
  assert.deepEqual(await createApprovalActivityPoller(options).check(threads), { recorded: 0, unavailable: 0 });
  assert.deepEqual([...new Set(reads)].sort(), ["approver", "coordinator", "worker"]);
  assert.deepEqual(budgets.slice(0, 2), [
    ["orchestration.getThreadProjection", 4000, undefined],
    ["orchestration.subscribeShell", 120_000, 4000],
  ]);
  assert.ok(sends.every(message => message.type === "message.dispatch" && message.threadId === "approver"
    && message.decision === undefined && message.dispatchMode.type === "queue_after_active"));
  assert.equal(new Set(sends.map(message => message.commandId)).size, 3);
  for (const { text } of sends) {
    assert.match(text, /routes review activity as pending requests appear/);
    assert.match(text, /Exact claimedActor .* "approver"/);
    assert.match(text, /review-handoff 'approver' '[a-f0-9]{64}'/);
    assert.match(text, /respond-handoff 'approver' '[a-f0-9]{64}' '' ''/);
    assert.match(text, /unconfirmed or duplicate, do not replay/);
  }
  const rows = db.prepare("SELECT project,thread,request,outcome,sequence FROM approval_activity_handoffs ORDER BY rowid").all();
  assert.deepEqual(rows.map(row => Object.values(row)), [
    ["workers", "worker", "request", "dispatch-recorded", 4],
    ["workers", "worker", "second", "dispatch-recorded", 4],
    ["coord", "coordinator", "request", "dispatch-recorded", 4],
  ]);
});

test("manual delivery uses the deterministic activity id and differs across cards and requests", async t => {
  const { options, sends } = fixture(t);
  const deliver = (threadId, requestId, reviewedCard) => deliverApprovalActivity({
    expectedEnvironmentId: environmentId, projectId: threads.find(x => x.id === threadId).projectId,
    threadId, requestId, approverThreadId, reviewedCard }, options);
  const digest = (threadId, requestId) => {
    const thread = threads.find(x => x.id === threadId);
    return approvalDigest(matchApproval(projection(thread, [requestId]),
      { environmentId, projectId: thread.projectId, threadId, requestId }));
  };
  const workerRequest = digest("worker", "request"), workerSecond = digest("worker", "second");
  const coordinatorRequest = digest("coordinator", "request");
  await deliver("worker", "request", workerRequest);
  await deliver("worker", "request", workerRequest);
  const [first, repeat] = sends;
  assert.equal(first.commandId, first.messageId);
  assert.equal(first.commandId, repeat.commandId);
  assert.equal(first.messageId, repeat.messageId);
  assert.equal(first.commandId, approvalActivityId({ expectedEnvironmentId: environmentId, projectId: "workers",
    threadId: "worker", requestId: "request", approverThreadId, reviewedCard: workerRequest }));
  await deliver("worker", "second", workerSecond);
  await deliver("coordinator", "request", coordinatorRequest);
  assert.equal(new Set(sends.map(message => message.commandId)).size, 3, "different requests and cards differ");
  assert.ok(sends.every(message => message.commandId === message.messageId));
  assert.notEqual(first.commandId, approvalActivityId({ expectedEnvironmentId: environmentId, projectId: "workers",
    threadId: "worker", requestId: "request", approverThreadId, reviewedCard: workerSecond }), "a changed card differs");
});

function watcherSocketFixture(t, ticketResponse = () => Response.json({ ticket: "private-fixture-ticket" }),
  random = () => 1) {
  const { db, options, sends, reads, state } = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", ticketResponse);
  const sockets = [];
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    sent = [];
    constructor() { sockets.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    deliver(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
    close() { this.closed = true; }
  };
  const exchange = (env, requests, timeoutMs, afterSnapshotTimeoutMs) =>
    t3SocketRequests(new URL("http://fixture.invalid"), null, env, requests, {
      bearerToken: "private-fixture-bearer", timeoutMs, afterSnapshotTimeoutMs,
    });
  const poller = createApprovalActivityPoller(options);
  const logs = [];
  const start = () => {
    const { stop } = startApprovalShellWatcher({
      poller,
      log: line => logs.push(line),
      random,
      subscribe: (onShellItems, signal) => t3SocketRequests(new URL("http://fixture.invalid"), null,
        environmentId, [{ tag: "orchestration.subscribeShell", payload: {}, snapshot: true, onShellItems }],
        { bearerToken: "private-fixture-bearer", timeoutMs: initialSnapshotTimeoutMs, signal }),
    });
    t.after(stop);
  };
  const openSocket = async () => {
    await settle();
    const socket = sockets.at(-1);
    assert.ok(socket);
    socket.onopen();
    socket.deliver({ _tag: "Exit", requestId: "0", exit: { _tag: "Success", value: { environment: { environmentId } } } });
    assert.equal(socket.sent[1].tag, "orchestration.subscribeShell");
    return socket;
  };
  return { db, logs, exchange, openSocket, start, sockets, sends, reads, state };
}

const shellFrame = (...threads) => ({
  _tag: "Chunk", requestId: "1", values: [{ kind: "snapshot",
    snapshot: { snapshotSequence: 1, projects: [], threads } }],
});
const threadUpdate = (thread, sequence) => ({
  _tag: "Chunk", requestId: "1", values: [{ kind: "thread.updated", location: "active", sequence, thread }],
});

test("watcher accepts a 34.7-second snapshot and delivers a new eligible update on the same subscription", async t => {
  const { start, openSocket, sockets, sends, reads, state } = watcherSocketFixture(t);
  state.workerIds = ["request"];
  start();
  const socket = await openSocket();
  t.mock.timers.tick(34_700);
  assert.notEqual(socket.closed, true);
  socket.deliver(shellFrame({ ...threads[1], pendingRuntimeRequest: null }));
  assert.equal(socket.sent.at(-1)._tag, "Ack");
  t.mock.timers.tick(30_001);
  assert.notEqual(socket.closed, true);
  socket.deliver(threadUpdate(threads[4], 2));
  await settle();
  assert.deepEqual(reads, []);
  socket.deliver(threadUpdate(threads[1], 3));
  socket.deliver(threadUpdate(threads[1], 3));
  await settle();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].type, "message.dispatch");
  socket.deliver(threadUpdate(threads[1], 4));
  await settle();
  assert.equal(sends.length, 1);
  assert.equal(reads.filter(id => id === "worker").length, 2, "one discovery and one final verification");
  assert.equal(sockets.length, 1);
});

test("watcher reconnects with a fresh snapshot, finds missed work and does not resend a replayed hint", async t => {
  const { start, openSocket, sockets, logs, sends, state } = watcherSocketFixture(t);
  state.workerIds = ["request"];
  start();
  const first = await openSocket();
  first.deliver(shellFrame(threads[1]));
  await settle();
  assert.equal(sends.length, 1);
  first.onclose();
  await settle();
  assert.equal(first.closed, true);
  assert.deepEqual(logs.slice(-1), ["Approval activity shell subscription unavailable (socket)."]);
  t.mock.timers.tick(999);
  assert.equal(sockets.length, 1);
  t.mock.timers.tick(1);
  const second = await openSocket();
  assert.notEqual(second, first);
  second.deliver(shellFrame(threads[1], threads[2]));
  await settle();
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0].messageId, sends[1].messageId);
  t.mock.timers.tick(599_999);
  assert.notEqual(second.closed, true);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(second.closed, true);
  t.mock.timers.tick(1);
  const third = await openSocket();
  third.deliver(shellFrame(threads[1], threads[2]));
  await settle();
  assert.equal(sends.length, 2);
  assert.equal(sockets.length, 3);
});

test("a cleared hint fences its held projection while a different pending thread stays queued", async t => {
  const { start, openSocket, reads, sends, state } = watcherSocketFixture(t);
  const gate = Promise.withResolvers();
  state.projectionGate = gate.promise;
  start();
  const socket = await openSocket();
  socket.deliver(shellFrame());
  socket.deliver(threadUpdate(threads[1], 2));
  socket.deliver(threadUpdate(threads[2], 3));
  socket.deliver(threadUpdate({ ...threads[1], pendingRuntimeRequest: null }, 4));
  socket.deliver(threadUpdate(threads[1], 2));
  gate.resolve();
  await settle();
  assert.equal(reads.filter(id => id === "worker").length, 1, "no final verification for the cleared worker");
  assert.deepEqual(sends.map(message => JSON.parse(message.text.slice(message.text.indexOf("{"))).threadId), ["coordinator"]);
});

for (const hadSnapshot of [false, true]) {
  test(`snapshot-required reconnects without backoff ${hadSnapshot ? "after" : "before"} the first snapshot`, async t => {
    const { start, openSocket, sends, reads, state } = watcherSocketFixture(t);
    const gate = Promise.withResolvers();
    state.projectionGate = gate.promise;
    state.workerIds = ["request"];
    start();
    const first = await openSocket();
    if (hadSnapshot) first.deliver(shellFrame(threads[1], threads[2]));
    try {
      first.deliver({ _tag: "Chunk", requestId: "1", values: [{ kind: "snapshot-required" }] });
      assert.equal(first.closed, true);
      await settle();
      t.mock.timers.tick(1);
      const second = await openSocket();
      assert.notEqual(second, first);
      second.deliver(shellFrame(threads[1]));
    } finally {
      gate.resolve();
    }
    await settle();
    assert.equal(sends.length, 1);
    assert.equal(reads.includes("coordinator"), false);
  });
}

test("repeated snapshot-required gaps use bounded jitter and an accepted snapshot resets recovery", async t => {
  const { start, openSocket, sockets } = watcherSocketFixture(t, undefined, () => 0);
  const gap = { _tag: "Chunk", requestId: "1", values: [{ kind: "snapshot-required" }] };
  start();
  let socket = await openSocket();
  async function reconnectAfter(delay) {
    const count = sockets.length;
    socket.deliver(gap);
    assert.equal(socket.closed, true);
    await settle();
    if (delay > 0) {
      t.mock.timers.tick(delay - 1);
      await settle();
      assert.equal(sockets.length, count, `reconnect must wait the full ${delay} ms`);
    }
    t.mock.timers.tick(1);
    socket = await openSocket();
    assert.equal(sockets.length, count + 1);
  }

  for (const delay of [0, 750, 1500, 3000, 6000, 12_000, 22_500, 22_500]) await reconnectAfter(delay);
  socket.deliver(shellFrame());
  await reconnectAfter(0);
  await reconnectAfter(750);
});

for (const kind of ["thread.updated", "thread.removed"]) {
  test(`archive ${kind} clears its pending hint before any queued projection read`, async t => {
    const { start, openSocket, sends, reads, state } = watcherSocketFixture(t);
    const gate = Promise.withResolvers();
    state.projectionGate = gate.promise;
    state.workerIds = ["request"];
    start();
    const socket = await openSocket();
    socket.deliver(shellFrame(threads[1]));
    socket.deliver(threadUpdate(threads[2], 2));
    socket.deliver({ _tag: "Chunk", requestId: "1", values: [{
      kind, location: "archive", sequence: 3,
      ...(kind === "thread.updated" ? { thread: threads[2] } : { threadId: threads[2].id }),
    }] });
    gate.resolve();
    await settle();
    assert.equal(sends.length, 1);
    assert.equal(reads.includes("coordinator"), false);
  });
}

test("watcher logs a typed timeout when the initial snapshot never arrives within 120 seconds", async t => {
  const { db, logs, openSocket, start } = watcherSocketFixture(t);
  start();
  const socket = await openSocket();
  t.mock.timers.tick(119_999);
  assert.notEqual(socket.closed, true);
  t.mock.timers.tick(2);
  socket.deliver(shellFrame());
  await settle();
  assert.equal(socket.closed, true);
  assert.deepEqual(logs, ["Approval activity shell subscription unavailable (timeout)."]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM approval_activity_handoffs").get().count, 0);
  assert.equal(socket.sent.length, 2);
});

test("the handoff socket allows a slow shell but closes after four further seconds waiting for a card", async t => {
  const { exchange, openSocket } = watcherSocketFixture(t);
  const read = exchange(environmentId, [
    { tag: "orchestration.subscribeShell", payload: {}, snapshot: true },
    { tag: "orchestration.getThreadProjection", payload: { threadId: "worker" } },
  ], 120_000, 4000);
  const timedOut = assert.rejects(read, { kind: "timeout" });
  const socket = await openSocket();
  t.mock.timers.tick(34_700);
  socket.deliver(shellFrame());
  assert.equal(socket.sent.at(-1).tag, "orchestration.getThreadProjection");
  t.mock.timers.tick(3999);
  assert.notEqual(socket.closed, true);
  t.mock.timers.tick(2);
  await timedOut;
  assert.equal(socket.closed, true);
});

for (const kind of ["auth", "socket", "parse"]) {
  test(`watcher logs only the ${kind} category for a failed initial snapshot`, async t => {
    const { logs, openSocket, start } = watcherSocketFixture(t, kind === "auth"
      ? () => new Response("private-fixture-bearer", { status: 403 }) : undefined);
    start();
    if (kind !== "auth") {
      const socket = await openSocket();
      if (kind === "parse") socket.onmessage({ data: "invalid JSON with a private-fixture-ticket" });
      else socket.onerror(new Error("private-fixture-ticket"));
    }
    await settle();
    assert.deepEqual(logs, [`Approval activity shell subscription unavailable (${kind}).`]);
  });
}

test("checker refuses another lane and foreign environment, rechecks revocation before sending and shares overlapping checks", async t => {
  const { options, sends, state, reads } = fixture(t);
  const wrongLane = createApprovalActivityPoller({ ...options, approverThreadId: "vp" });
  assert.deepEqual(await wrongLane.check(threads), { recorded: 0, unavailable: 0 });
  assert.deepEqual(reads, []);
  const poller = createApprovalActivityPoller(options);
  state.foreignExecutor = true;
  assert.deepEqual(await poller.check(threads), { recorded: 0, unavailable: 2 });
  state.foreignExecutor = false;
  const gate = Promise.withResolvers();
  state.projectionGate = gate.promise;
  state.revokeAtSend = true;
  const first = poller.check(threads);
  assert.equal(poller.check(threads), first);
  gate.resolve();
  assert.deepEqual(await first, { recorded: 0, unavailable: 1 });
  assert.deepEqual(sends, []);
});

test("checker retains an uncertain handoff without automated resend on restart", async t => {
  const { db, options, sends, state } = fixture(t);
  state.loseReceipt = true;
  assert.deepEqual(await createApprovalActivityPoller(options).check(threads), { recorded: 0, unavailable: 3 });
  state.loseReceipt = false;
  assert.deepEqual(await createApprovalActivityPoller(options).check(threads), { recorded: 0, unavailable: 0 });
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
  assert.deepEqual(await createApprovalActivityPoller(options).check(threads), { recorded: 3, unavailable: 0 });
  const reopened = new DatabaseSync(path);
  try {
    assert.deepEqual(await createApprovalActivityPoller({ ...options, db: reopened }).check(threads),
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

test("single-line review, respond and inspect preserve percent escapes and exact argv in separate shells", t => {
  const directory = mkdtempSync(join(tmpdir(), "approval-activity-command-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = join(directory, "stub's broker.mjs");
  const deskData = join(directory, "desk $literal");
  const digest = "a".repeat(64);
  writeFileSync(script, `
    const argv = process.argv.slice(2);
    const reply = { args: [process.env.DESK_DATA, ...argv] };
    if (argv[0] === "review-v1") Object.assign(reply, { outcome: "review-ready", choices: ["decline"], reviewedCard: "${digest}" });
    console.log(JSON.stringify(reply));
  `);
  const approverThreadId = "bound'approver";
  const environmentId = "environment $literal";
  const projectId = "project;literal";
  const threadId = "thread$(false)";
  const requestId = longApprovalId() + "%253A%25253A" + "'\\literal";
  const message = formatApprovalActivity({ approverThreadId, expectedEnvironmentId: environmentId,
    projectId, threadId, requestId }, { script, deskData });
  const [review, respond, inspect] = [...message.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(match => match[1]);
  assert.equal(JSON.parse(message.slice(message.indexOf("{"))).requestId, requestId);
  assert.match(message, /VP and Approvals targets go to the owner/);
  assert.match(message, /Preserve explicit denials/);
  assert.match(message, /dispatch sequence alone does not establish provider delivery/);
  const run = command => spawnSync("/bin/sh", ["-eu", "-c", command], {
    encoding: "utf8", env: { ...process.env, DECISION: "accept", REVIEWED_CARD: "stale", ATTEMPT: "old" },
  });
  const emptyResponse = run(respond);
  for (const command of [review, respond, inspect]) {
    assert.equal(command.split("\n").length, 1);
    assert.doesNotMatch(command, /set --|\$@/);
  }
  assert.deepEqual(JSON.parse(emptyResponse.stdout).args.slice(-2), ["", ""]);
  const reviewed = run(review);
  assert.equal(reviewed.status, 0, reviewed.stderr);
  const reviewReply = JSON.parse(reviewed.stdout);
  const target = [approverThreadId, environmentId, projectId, threadId, encodeApprovalRequestId(requestId)];
  assert.deepEqual(reviewReply, {
    args: [deskData, "review-v1", ...target], outcome: "review-ready", choices: ["decline"], reviewedCard: digest,
  });
  assert.equal(decodeApprovalRequestId(reviewReply.args.at(-1)), requestId);
  const response = run(respond.replace(/'' ''$/, "'" + reviewReply.choices[0] + "' '" + reviewReply.reviewedCard + "'"));
  assert.equal(response.status, 0, response.stderr);
  assert.deepEqual(JSON.parse(response.stdout).args, [deskData, "respond-v1", ...target, "decline", digest]);
  const inspection = run(inspect.replace(/''$/, "'fixture-attempt'"));
  assert.equal(inspection.status, 0, inspection.stderr);
  assert.deepEqual(JSON.parse(inspection.stdout).args, [deskData, "inspect", approverThreadId, "fixture-attempt"]);
});

test("versioned approval token rejects malformed, oversized and noncanonical UTF-8 encodings", () => {
  assert.equal(decodeApprovalRequestId(encodeApprovalRequestId("é%253A")), "é%253A");
  assert.equal(decodeApprovalRequestId(encodeApprovalRequestId("é".repeat(4096))).length, 4096);
  const token = encodeApprovalRequestId("a");
  const checksum = token.split(".")[1];
  for (const invalid of ["", "YQ==", "YR", "a", "_w", "AA", "a".repeat(10924),
    "Yg." + checksum, "YR." + checksum, token + "="]) {
    assert.throws(() => decodeApprovalRequestId(invalid));
  }
});

test("short reference resolves the canonical long target and binds the original card digest", async t => {
  const { db, options, sends, state } = fixture(t);
  const requestId = longApprovalId() + "%253A%25253A";
  state.workerIds = [requestId];
  await createApprovalActivityPoller(options).check(threads);
  const [message] = sends;
  const reference = message.commandId.slice("approval-activity-".length);
  assert.match(message.text, new RegExp("review-handoff 'approver' '" + reference + "'"));
  const target = resolveApprovalHandoff(db, options.readRoles, { handoffReference: reference, claimedActor: "approver" });
  assert.deepEqual(target, { environmentId: "A", projectId: "workers", threadId: "worker", requestId, claimedActor: "approver" });
  const digest = approvalDigest(matchApproval(projection(threads[1], [requestId]), target));
  assert.equal(matchesApprovalHandoff(reference, target, digest), true);
  assert.equal(matchesApprovalHandoff(reference, target, "b".repeat(64)), false);
  assert.equal(matchesApprovalHandoff(reference, { ...target, requestId: requestId + "%25" }, digest), false);
  assert.equal(resolveApprovalHandoff(db, options.readRoles, { handoffReference: reference, claimedActor: "vp" }), null);
  assert.equal(resolveApprovalHandoff(db, options.readRoles, { handoffReference: "b".repeat(64), claimedActor: "approver" }), null);
  db.prepare("UPDATE approval_activity_handoffs SET outcome='unconfirmed' WHERE id=?").run(message.commandId);
  assert.equal(resolveApprovalHandoff(db, options.readRoles, { handoffReference: reference, claimedActor: "approver" }), null);
  db.prepare("UPDATE approval_activity_handoffs SET outcome='dispatch-recorded' WHERE id=?").run(message.commandId);
  state.roles = state.roles.filter(role => role.thread !== "approver");
  assert.equal(resolveApprovalHandoff(db, options.readRoles, { handoffReference: reference, claimedActor: "approver" }), null);
});

const referenceFor = message => ({
  handoffReference: message.messageId.slice("approval-activity-".length), claimedActor: "approver",
});
const projectedDelivery = (message) => ({
  thread: { id: "approver", projectId: "home" },
  messages: [{ id: message.messageId, threadId: "approver", role: "user", text: message.text }],
});
function readDelivery(projection) {
  return async (env, requests) => {
    assert.equal(env, "A");
    assert.deepEqual(requests, [{ tag: "orchestration.getThreadProjection", payload: { threadId: "approver" } }]);
    return [projection];
  };
}

test("exact recipient message unlocks the reference before the sender receives its sequence", async t => {
  const { db, options } = fixture(t);
  const exchange = options.exchange;
  let duringDelivery;
  options.exchange = async (env, commands) => {
    const result = await exchange(env, commands);
    const message = commands.find(command => command.tag === "orchestration.dispatchCommand")?.payload;
    if (message && !duringDelivery) {
      const input = referenceFor(message);
      assert.equal(resolveApprovalHandoff(db, options.readRoles, input), null);
      duringDelivery = await reconcileApprovalHandoff(db, options.readRoles, input, readDelivery(projectedDelivery(message)));
      assert.ok(duringDelivery, "the exact persisted message is independently readable before the sequence");
      assert.deepEqual({ ...db.prepare("SELECT outcome,sequence FROM approval_activity_handoffs WHERE id=?").get(message.messageId) },
        { outcome: "message-observed", sequence: null });
    }
    return result;
  };
  assert.equal((await createApprovalActivityPoller(options).check(threads)).recorded, 3);
  assert.equal(duringDelivery.requestId, "request");
  assert.equal(db.prepare("SELECT count(*) AS count FROM approval_activity_handoffs WHERE outcome='dispatch-recorded'").get().count, 3);
});

test("lost receipt reconciles only from the exact message and role, without re-sending", async t => {
  const { db, options, sends, state } = fixture(t);
  state.loseReceipt = true;
  await createApprovalActivityPoller(options).check(threads);
  const [message] = sends;
  const input = referenceFor(message);
  const reconcile = read => reconcileApprovalHandoff(db, options.readRoles, input, read);
  for (const patch of [
    delivery => { delivery.messages.length = 0; },
    delivery => { delivery.messages[0].text += " altered"; },
    delivery => { delivery.messages[0].threadId = "vp"; },
    delivery => { delivery.messages[0].role = "assistant"; },
    delivery => { delivery.messages[0].id = "other"; },
    delivery => { delivery.messages.push(delivery.messages[0]); },
    delivery => { delivery.thread.projectId = "workers"; },
    delivery => { delivery.thread.archivedAt = "2026-11-22"; },
  ]) {
    const delivery = projectedDelivery(message);
    patch(delivery);
    assert.equal(await reconcile(readDelivery(delivery)), null);
  }
  assert.equal(await reconcile(async () => { throw Error("Fixture environment mismatch"); }), null);
  assert.equal(await reconcile(async () => {
    state.roles = state.roles.filter(role => role.thread !== "approver");
    return [projectedDelivery(message)];
  }), null);
  state.roles.unshift(binding);
  const target = await reconcile(readDelivery(projectedDelivery(message)));
  assert.equal(target.requestId, "request");
  assert.equal(db.prepare("SELECT sequence FROM approval_activity_handoffs WHERE id=?").get(message.messageId).sequence, null);
  const count = sends.length;
  await createApprovalActivityPoller(options).check(threads);
  assert.equal(sends.length, count);
  assert.deepEqual(resolveApprovalHandoff(db, options.readRoles, input), target);
});

test("claim and message proof are atomic when proof storage fails", async t => {
  const { db, options, sends } = fixture(t);
  const watcher = createApprovalActivityPoller(options);
  db.exec("CREATE TRIGGER fail_message_proof BEFORE INSERT ON approval_activity_message_proofs BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  assert.equal((await watcher.check(threads)).recorded, 0);
  assert.equal(sends.length, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM approval_activity_handoffs").get().count, 0);
});
