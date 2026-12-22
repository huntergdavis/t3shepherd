import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import { t3SocketRequests } from "../lib/t3-socket.mjs";
import { eventText, exactHeadChecks, finishedBuilds, journalBuilds, localEventReaders, validateEventSources } from "../completion-events.mjs";
import { checksGreen } from "../lib/merge-broker.mjs";
import { completionInitialSnapshotTimeoutMs, createCompletionWake, followCompletionShell } from "../completion-shell-wake.mjs";

const environment = "fixture";
const project = "project-a";
const run = "run:worker:1";
const time = "2026-11-23T12:00:00.000Z";
const worker = (status, overrides) => ({ id: "worker", projectId: project, latestRunId: run, status, ...overrides });
const coordinator = { id: "coordinator", projectId: project };
const snapshot = (threads, snapshotSequence = 1) => [{
  kind: "snapshot", snapshot: { snapshotSequence, projects: [{ id: project }], threads },
}];
const update = (thread, sequence = 2) => [{ kind: "thread.updated", location: "active", sequence, thread }];
const result = {
  id: "assistant-result", threadId: "worker", runId: run, role: "assistant",
  streaming: false, createdAt: time, text: "Untrusted worker content must stay in the source lane.",
};

function fixture(t, db = new DatabaseSync(":memory:")) {
  const views = new Map([
    ["worker", {
      thread: worker("completed"), runs: [{ id: run, threadId: "worker", status: "completed", completedAt: time }],
      messages: [{ ...result, id: "different-run", runId: "other", createdAt: "2026-11-24" }, result,
        { ...result, id: "partial", streaming: true, createdAt: "2026-11-25" }],
    }],
    ["coordinator", { thread: coordinator, messages: [] }],
  ]);
  const roles = [
    { thread: "worker", project, role: "Reviewer 2" },
    { thread: "coordinator", project, role: "Coordinator" },
    { thread: "someone-else", project: "project-b", role: "Coordinator" },
  ];
  const sent = [], reads = [], logs = [];
  const control = {};
  const wake = (connection = db) => createCompletionWake({
    db: connection, environment, allowedProjects: control.projects ?? new Set([project]),
    eventSources: control.eventSources,
    wakeTriageFixture: control.wakeTriageFixture,
    now: () => control.now ?? Date.now(),
    readRoles: () => control.readRoles ? control.readRoles() : roles,
    withRoles: (_env, commit) => commit(roles), log: message => logs.push(message),
    async exchange(env, requests, signal) {
      assert.equal(env, environment);
      const values = [];
      for (const request of requests) {
        await control.beforeRequest?.(request);
        signal.throwIfAborted();
        let reply;
        if (request.tag === "orchestration.getThreadProjection") {
          reads.push(request.payload.threadId);
          reply = views.get(request.payload.threadId);
        } else {
          assert.equal(request.tag, "orchestration.dispatchCommand");
          request.onSendAttempt();
          sent.push(request.payload);
          reply = control.onSend?.(request.payload) ?? { sequence: 19 };
        }
        request.validate?.(reply);
        values.push(reply);
      }
      return values;
    },
  });
  const rows = () => db.prepare("SELECT * FROM completion_candidates").all();
  return { db, views, roles, sent, reads, logs, control, wake, rows };
}
const start = wake => wake.ingest(snapshot([worker("running"), coordinator]));

test("same-run completion wakes only the registered project Coordinator and sends only result identity once", async t => {
  const f = fixture(t);
  t.after(() => f.db.close());
  const w = f.wake();
  await start(w);
  assert.deepEqual(f.reads, []);
  await w.ingest(update(worker("completed")));
  await w.ingest(update(worker("completed")));
  assert.equal(f.sent.length, 1);
  const [sent] = f.sent;
  assert.equal(sent.threadId, "coordinator");
  assert.equal(sent.commandId, sent.messageId);
  assert.deepEqual(sent.dispatchMode, { type: "queue_after_active" });
  assert.match(sent.text, /project-a.*\nLane t3-thread:\/\/v2\/fixture\/worker\nRun ID "run:worker:1"\nResult message ID "assistant-result"/);
  assert.doesNotMatch(sent.text, /Untrusted worker content|different-run|partial/);
  assert.deepEqual(f.rows().map(row => row.status), ["accepted"]);
});

const incompleteWake = "incomplete_coverage_or_load_stall";
const predicateName = "actionable_for_coordinator";
const answer = (type, details) => ({ status: 200, body: { answers: [{ name: predicateName, type, ...details }] } });
const positiveAnswer = () => answer("predicate", { probability: 0.95 });

function inspectWake(f, {
  env = { T3SHEPHERD_DECISION_WAKE_TRIAGE: "1" }, targetRun = run, kind = "unconfirmed_delivery",
  decide = positiveAnswer,
} = {}) {
  const advice = [], requests = [];
  f.control.wakeTriageFixture = {
    project, source: "worker", run: targetRun, env,
    sample: {
      excerpt: { kind, verified: true, text: result.text },
      load: { state: "ok", stale: false, cpus: 8, load1: 2, load5: 3, load15: 4 },
      retriesRemaining: 1,
    },
    requestDecision(request, signal) {
      requests.push({ request, signal });
      return decide();
    },
    inspect(value) { advice.push(value); },
  };
  return { advice, requests };
}

function wakeAdvice(classification, source, reason, confidence, actionable = classification !== incompleteWake) {
  return {
    workflow: "wake_triage", advisory: true, classification, source, reason, confidence,
    actionable_for_coordinator: actionable,
  };
}

async function completionTrace(t, f, missingResult = false) {
  const wake = f.wake();
  t.after(() => { wake.stop(); f.db.close(); });
  await start(wake);
  if (missingResult) f.views.get("worker").messages = [];
  await wake.ingest(update(worker("completed")));
  const first = { status: f.rows()[0].status, sends: f.sent.length };
  f.views.get("worker").messages = [result];
  await wake.recheck();
  await wake.ingest(update(worker("completed"), 3));
  // Delivery latency is wall-clock time, so compare traces without it.
  const logs = f.logs.map(line => line.replace(/"latencyMs":\d+/, '"latencyMs":"elapsed"'));
  return { first, status: f.rows()[0].status, reads: f.reads, sent: f.sent, logs };
}

for (const [kind, classification, reason, missingResult] of [
  ["deliverable", "complete_deliverable", "verified-deliverable", false],
  ["coverage_gap", incompleteWake, "coverage-gap", true],
  ["retryable_read_failure", "needs_retry_bounded", "bounded-read-retry", true],
  ["authority_blocker", "needs_vp_or_owner", "authority-blocker", false],
]) {
  test(`completion wake inspects ${kind} with identical native delivery and recheck`, async t => {
    const f = fixture(t);
    const triage = inspectWake(f, { kind });
    const trace = await completionTrace(t, f, missingResult);
    const baseline = await completionTrace(t, fixture(t), missingResult);
    await settle();
    assert.deepEqual(trace, baseline);
    assert.deepEqual(trace.first, missingResult ? { status: "pending", sends: 0 } : { status: "accepted", sends: 1 });
    assert.equal(trace.status, "accepted");
    assert.equal(trace.sent.length, 1);
    assert.deepEqual(triage.requests, [], "verified evidence should use the rule before the predicate");
    assert.deepEqual(triage.advice, [wakeAdvice(classification, "rule", reason, 1)]);
  });
}

for (const [name, options, expected] of [
  ["disabled", { env: {} }, null],
  ["offline", { decide: () => ({ status: 503 }) }, wakeAdvice(incompleteWake, "fallback", "client-unavailable", 0)],
  ["refused", { decide: () => answer("refusal", { reason: "Fixture refusal detail" }) },
    wakeAdvice(incompleteWake, "fallback", "refusal", 0)],
  ["positive", {}, wakeAdvice(incompleteWake, "synthetic", "synthetic-predicate", 0.95, true)],
]) {
  test(`completion wake keeps the ${name} predicate path separate from its notice`, async t => {
    const f = fixture(t);
    const triage = inspectWake(f, options);
    const trace = await completionTrace(t, f);
    const baseline = await completionTrace(t, fixture(t));
    await settle();
    assert.deepEqual(trace, baseline);
    assert.equal(trace.status, "accepted");
    assert.equal(trace.sent.length, 1);
    assert.deepEqual(triage.advice, expected ? [expected] : []);
    assert.equal(triage.requests.length, expected ? 1 : 0);
    if (expected) {
      const [{ request: { body } }] = triage.requests;
      assert.deepEqual(body.questions.map(({ name, type }) => [name, type]), [[predicateName, "predicate"]]);
      assert.deepEqual(JSON.parse(body.input), {
        status: "completed", evidence: "unconfirmed_delivery", load: "below-capacity", retryAvailable: true,
      });
    }
  });
}

test("a slow wake predicate cannot hold the native recheck and a late answer cannot replace timeout advice", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delayed = Promise.withResolvers();
  const f = fixture(t);
  const triage = inspectWake(f, { decide: () => delayed.promise });
  const wake = f.wake();
  t.after(() => { wake.stop(); f.db.close(); });
  await start(wake);
  f.views.get("worker").messages = [];
  await wake.ingest(update(worker("completed")));
  await settle();
  assert.deepEqual(f.sent, []);
  assert.equal(f.rows()[0].status, "pending");
  assert.equal(triage.requests.length, 1);
  const [{ signal }] = triage.requests;

  f.views.get("worker").messages = [result];
  await wake.recheck();
  assert.equal(f.rows()[0].status, "accepted");
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.reads, ["coordinator", "worker", "coordinator", "worker"]);
  assert.deepEqual(triage.advice, []);
  assert.equal(signal.aborted, false);

  t.mock.timers.tick(500);
  await settle();
  assert.equal(signal.aborted, true);
  delayed.resolve(positiveAnswer());
  await settle();
  assert.deepEqual(triage.advice, [wakeAdvice(incompleteWake, "fallback", "timeout", 0)]);
  assert.equal(triage.requests.length, 1);
  assert.equal(f.sent.length, 1);
});

test("a new shell baseline drops in-flight fixture advice without replaying the completion", async t => {
  const delayed = Promise.withResolvers();
  const f = fixture(t);
  const triage = inspectWake(f, { decide: () => delayed.promise });
  const wake = f.wake();
  t.after(() => { wake.stop(); f.db.close(); });
  await start(wake);
  await wake.ingest(update(worker("completed")));
  await settle();
  assert.equal(triage.requests.length, 1);
  await wake.ingest(snapshot([worker("completed"), coordinator], 3));
  delayed.resolve(positiveAnswer());
  await settle();
  assert.deepEqual(triage.advice, []);
  assert.equal(triage.requests.length, 1);
  assert.equal(f.sent.length, 1);
});

// These shell rows carry no latestRunCompletedAt, so nothing can be staged from the shell.
// Staging with an end time (gap baseline and failed update) is covered in
// completion-wake-delivery.test.mjs (#413).
for (const transition of ["initial completed", "gap", "different run", "background wake", "delegated child", "failed"]) {
  test(`completion watcher sends nothing for ${transition}`, async t => {
    const f = fixture(t);
    t.after(() => f.db.close());
    const w = f.wake();
    if (transition === "initial completed") await w.ingest(snapshot([worker("completed"), coordinator]));
    else {
      await start(w);
      if (transition === "gap") { w.reset(); await w.ingest(snapshot([worker("completed"), coordinator], 3)); }
      else {
        const overrides = transition === "different run" ? { latestRunId: "run:worker:2" } :
          transition === "background wake" ? { latestRunBackgroundWake: true } :
          transition === "delegated child" ? { lineage: { relationshipToParent: "subagent" } } : {};
        await w.ingest(update(worker(transition === "failed" ? "failed" : "completed", overrides)));
      }
    }
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.rows(), []);
    assert.deepEqual(f.reads, []);
  });
}

for (const change of ["wrong project projection", "ambiguous registration", "role changes before claim", "source removed before claim"]) {
  test(`completion watcher fails closed after ${change}`, async t => {
    const f = fixture(t);
    t.after(() => f.db.close());
    const w = f.wake();
    await start(w);
    if (change === "wrong project projection") f.views.get("coordinator").thread = { ...coordinator, projectId: "other" };
    if (change === "ambiguous registration") f.roles.push({ thread: "other", project, role: "Coordinator" });
    f.control.beforeRequest = ({ tag }) => {
      if (tag !== "orchestration.dispatchCommand") return;
      if (change === "role changes before claim") f.roles[1] = { ...f.roles[1], role: "VP" };
      if (change === "source removed before claim") void w.ingest([{
        kind: "thread.removed", location: "archive", sequence: 3, threadId: "worker",
      }]);
    };
    await w.ingest(update(worker("completed")));
    assert.deepEqual(f.sent, []);
    assert.ok(f.rows().every(row => row.status === "pending"));
  });
}

test("pending result and destination are rechecked after a new snapshot and competing database consumers send once", async t => {
  // Keep scratch outside /tmp and open the same file on separate connections.
  const directory = mkdtempSync(join(tmpdir(), "completion-fixture-"));
  const db1 = new DatabaseSync(join(directory, "outbox.db"));
  const db2 = new DatabaseSync(join(directory, "outbox.db"));
  t.after(() => {
    db1.close();
    db2.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const f = fixture(t, db1);
  const first = f.wake();
  await start(first);
  f.views.get("worker").messages = [];
  f.views.delete("coordinator");
  await first.ingest(update(worker("completed")));
  assert.equal(f.rows()[0].status, "pending");
  assert.deepEqual(f.sent, []);

  // New watcher instances both resume a previously observed candidate.
  f.views.set("coordinator", { thread: coordinator, messages: [] });
  await first.ingest(update(worker("completed"), 3));
  assert.equal(f.rows()[0].status, "pending");
  assert.deepEqual(f.sent, []);
  f.views.get("worker").messages = [result];
  const a = f.wake(), b = f.wake(db2);
  await Promise.all([a.ingest(snapshot([worker("completed"), coordinator], 3)),
    b.ingest(snapshot([worker("completed"), coordinator], 3))]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.rows()[0].status, "accepted");
});

test("legacy read-only receipt checks survive reopening the outbox and require an exact recipient message", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-readback-fixture-"));
  const path = join(directory, "outbox.db");
  const firstDb = new DatabaseSync(path), reopenedDb = new DatabaseSync(path);
  const f = fixture(t, firstDb);
  const first = f.wake();
  let firstOpen = true;
  t.after(() => {
    first.stop();
    if (firstOpen) firstDb.close();
    reopenedDb.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await start(first);
  f.control.onSend = () => { throw new Error("receipt lost"); };
  const claimedAfter = Date.now();
  await first.ingest(update(worker("completed")));
  first.stop();
  firstDb.close();
  firstOpen = false;
  const schedule = () => reopenedDb.prepare("SELECT attempts, due_at FROM completion_shell_readbacks").get();
  const status = () => reopenedDb.prepare("SELECT status FROM completion_candidates").get().status;
  const dueAt = schedule().due_at;
  assert.ok(dueAt >= claimedAfter + 20_000 && dueAt <= Date.now() + 20_000);
  // Model a row scheduled by a release before redelivery: it keeps two read-only checks.
  reopenedDb.exec("UPDATE completion_shell_readbacks SET redeliver = 0");
  assert.equal(status(), "uncertain");
  let now = dueAt - 1;
  t.mock.method(Date, "now", () => now);
  const replay = f.wake(reopenedDb);
  const [sent] = f.sent;
  const message = { id: sent.messageId, threadId: "coordinator", role: "user", text: sent.text };
  f.views.get("coordinator").messages = [{ ...message, text: "competing body" }];
  await replay.ingest(snapshot([worker("completed"), coordinator], 3));
  await replay.checkReadbacks();
  assert.deepEqual(f.reads, ["coordinator", "worker"]);
  assert.equal(schedule().attempts, 0);

  now = dueAt;
  await replay.checkReadbacks();
  assert.equal(status(), "uncertain");
  assert.equal(schedule().attempts, 1);
  assert.equal(schedule().due_at, dueAt + 90_000);
  f.views.get("coordinator").messages = [message];
  now = schedule().due_at - 1;
  await replay.checkReadbacks();
  assert.equal(status(), "uncertain");
  now++;
  await replay.checkReadbacks();
  assert.equal(status(), "accepted");
  assert.equal(schedule(), undefined);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.reads, ["coordinator", "worker", "coordinator", "coordinator"]);
});

test("legacy rows keep two absent recipient checks without another dispatch or further native reads", async t => {
  const f = fixture(t);
  const w = f.wake();
  t.after(() => { w.stop(); f.db.close(); });
  await start(w);
  f.control.onSend = () => { throw new Error("receipt lost"); };
  await w.ingest(update(worker("completed")));
  f.db.exec("UPDATE completion_shell_readbacks SET redeliver = 0");
  const schedule = () => f.db.prepare("SELECT attempts, due_at FROM completion_shell_readbacks").get();
  let now = schedule().due_at;
  t.mock.method(Date, "now", () => now);
  await w.checkReadbacks();
  now = schedule().due_at;
  await w.checkReadbacks();
  assert.equal(schedule().attempts, 2);
  now += 600_000;
  await w.ingest(snapshot([worker("completed"), coordinator], 3));
  await w.recheck();
  await w.checkReadbacks();
  assert.equal(f.rows()[0].status, "uncertain");
  assert.deepEqual(f.reads, ["coordinator", "worker", "coordinator", "coordinator"]);
  assert.equal(f.sent.length, 1);
});

test("shell subscriber re-baselines after snapshot-required and only dispatches an observed transition", async t => {
  const f = fixture(t);
  t.after(() => f.db.close());
  const stop = new AbortController();
  let receive;
  const ready = [Promise.withResolvers(), Promise.withResolvers()];
  let reads = 0;
  const task = followCompletionShell({ wake: f.wake(), signal: stop.signal, log() {},
    subscribe(onItems, signal) {
      receive = onItems;
      ready[reads++].resolve();
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  try {
    await ready[0].promise;
    receive(snapshot([worker("running"), coordinator]));
    receive([{ kind: "snapshot-required" }]);
    await ready[1].promise;
    receive(snapshot([worker("completed"), coordinator], 2));
    await settle();
    assert.deepEqual(f.sent, []);
    receive(update(worker("running"), 3));
    receive(update(worker("completed"), 4));
    await settle();
    assert.equal(f.sent.length, 1);
  } finally {
    stop.abort();
    await task;
  }
});


test("completion shell accepts an initial snapshot after 30 seconds without an inner cutoff", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "synthetic-ticket" }));
  const originalSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  t.after(() => Object.defineProperty(globalThis, "WebSocket", originalSocket));
  const stop = new AbortController(), received = [];
  let socket;
  function SlowSnapshotSocket() {
    socket = {
      sent: [],
      close() { socket.closed = true; },
      send(raw) {
        const frame = JSON.parse(raw);
        if (frame._tag === "Ack") return;
        socket.sent.push(frame);
        if (frame.tag === "server.getConfig") queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({
          _tag: "Exit", requestId: frame.id,
          exit: { _tag: "Success", value: { environment: { environmentId: environment } } },
        }) }));
        if (frame.tag === "orchestration.subscribeShell") setTimeout(() => socket.onmessage?.({ data: JSON.stringify({
          _tag: "Chunk", requestId: frame.id, values: snapshot([worker("running"), coordinator]),
        }) }), 34_700);
      },
    };
    queueMicrotask(() => socket.onopen?.());
    return socket;
  }
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: SlowSnapshotSocket });
  const pending = t3SocketRequests(new URL("http://127.0.0.1:3773"), undefined, environment,
    [{ tag: "orchestration.subscribeShell", payload: {}, snapshot: true,
      onShellItems: items => received.push(...items) }],
    { bearerToken: "synthetic", signal: stop.signal, timeoutMs: completionInitialSnapshotTimeoutMs });
  pending.catch(() => {});
  await settle();
  assert.equal(completionInitialSnapshotTimeoutMs, 120_000);
  t.mock.timers.tick(30_001);
  await settle();
  assert.equal(received.length, 0);
  assert.notEqual(socket.closed, true);
  t.mock.timers.tick(4699);
  await settle();
  assert.equal(received[0].kind, "snapshot");
  t.mock.timers.tick(120_001);
  await settle();
  assert.notEqual(socket.closed, true, "a validated stream snapshot clears the initial deadline");
  stop.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("completion reconnect backoff uses bounded jitter and resets after a validated snapshot", async () => {
  const stop = new AbortController(), waits = [];
  let attempts = 0;
  const wake = {
    checkReadbacks: async () => {}, sweep: async () => {}, recheck: async () => {}, ingest: async () => {},
    report() {}, reset() {}, stop() {}, idle: async () => {},
  };
  await followCompletionShell({
    wake, signal: stop.signal, log() {}, random: () => 0,
    subscribe(onItems) {
      attempts++;
      if (attempts === 2) onItems(snapshot([], 2));
      throw new Error("synthetic disconnect");
    },
    async sleep(ms) {
      waits.push(ms);
      if (waits.length === 3) stop.abort();
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [750, 750, 1500]);
});

test("one long-lived scoped shell socket triggers one native queue message on a verified send socket", async t => {
  const f = fixture(t);
  const sockets = [];
  const stop = new AbortController();
  t.after(() => f.db.close());
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, "http://127.0.0.1:3773/api/auth/websocket-ticket/rpc");
    assert.equal(options.headers.authorization, "Bearer synthetic-scope");
    return Response.json({ ticket: "synthetic-ticket" });
  });
  const originalSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  t.after(() => Object.defineProperty(globalThis, "WebSocket", originalSocket));
  function FixtureSocket() {
    const socket = {
      frames: [], close() {},
      send(raw) {
        const frame = JSON.parse(raw);
        if (frame._tag === "Ack") return;
        socket.frames.push(frame);
        let value;
        if (frame.tag === "server.getConfig") value = { environment: { environmentId: environment } };
        else if (frame.tag === "orchestration.subscribeShell") {
          queueMicrotask(() => socket.items(snapshot([worker("running"), coordinator])));
          return;
        } else if (frame.tag === "orchestration.getThreadProjection") value = f.views.get(frame.payload.threadId);
        else if (frame.tag === "orchestration.dispatchCommand") value = { sequence: 23 };
        else assert.fail(frame.tag);
        queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({
          _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value },
        }) }));
      },
      items(values) {
        socket.onmessage?.({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values }) });
      },
    };
    sockets.push(socket);
    queueMicrotask(() => socket.onopen?.());
    return socket;
  }
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: FixtureSocket });
  const rpc = (env, requests, signal) => t3SocketRequests(new URL("http://127.0.0.1:3773"), undefined, env,
    requests, { signal, bearerToken: "synthetic-scope" });
  const w = createCompletionWake({ db: f.db, environment, allowedProjects: new Set([project]), exchange: rpc,
    readRoles: () => f.roles, withRoles: (_, use) => use(f.roles),
  });
  const task = followCompletionShell({ wake: w, signal: stop.signal, subscribe: (onShellItems, signal) =>
    rpc(environment, [{ tag: "orchestration.subscribeShell", payload: {}, snapshot: true, onShellItems }], signal),
  });
  try {
    await settle();
    await w.idle();
    assert.equal(sockets.length, 2);
    assert.deepEqual(sockets[1].frames.map(frame => frame.tag), ["server.getConfig", "orchestration.getThreadProjection"]);
    sockets[0].items(update(worker("completed")));
    await w.idle();
    assert.equal(sockets.length, 3);
    assert.deepEqual(sockets[0].frames.map(frame => frame.tag), ["server.getConfig", "orchestration.subscribeShell"]);
    assert.deepEqual(sockets[2].frames.map(frame => frame.tag), ["server.getConfig",
      "orchestration.getThreadProjection", "orchestration.getThreadProjection", "orchestration.dispatchCommand"]);
    const { payload } = sockets[2].frames.at(-1);
    assert.equal(payload.threadId, "coordinator");
    assert.equal(payload.type, "message.dispatch");
    assert.equal(f.rows()[0].status, "accepted");
  } finally {
    stop.abort();
    await task;
  }
});


for (const fault of ["outbox locked", "roles unavailable", "roles revoked before retry", "roles remain unavailable"]) {
  test(`an observed completion is retained fail-closed while ${fault}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const directory = mkdtempSync(join(tmpdir(), "completion-fixture-"));
    const path = join(directory, "outbox.db");
    const db = new DatabaseSync(path), other = new DatabaseSync(path);
    const f = fixture(t, db);
    const w = f.wake();
    t.after(() => {
      w.stop?.();
      other.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    });
    await start(w);
    if (fault === "outbox locked") other.exec("BEGIN IMMEDIATE");
    else f.control.readRoles = () => { throw new Error("fixture private role error"); };
    try {
      await w.ingest(update(worker("completed")));
      await w.ingest(update(worker("completed")));
      assert.deepEqual(f.rows(), []);
      assert.deepEqual(f.sent, []);
      assert.ok(f.logs.some(message => message.includes("retrying")));
      assert.ok(f.logs.every(message => !message.includes("fixture private")));
    } finally {
      if (fault === "outbox locked") other.exec("ROLLBACK");
    }
    if (fault !== "roles remain unavailable") delete f.control.readRoles;
    if (fault === "roles revoked before retry") f.roles.splice(1, 1);
    for (const step of [100, 500, 2000]) {
      t.mock.timers.tick(step);
      await w.idle();
    }
    const expected = ["outbox locked", "roles unavailable"].includes(fault) ? 1 : 0;
    assert.equal(f.sent.length, expected);
    assert.deepEqual(f.rows().map(row => row.status), expected ? ["accepted"] : []);
    if (fault === "roles remain unavailable") {
      assert.ok(f.logs.some(message => message.includes("retry budget exhausted")));
      delete f.control.readRoles;
    }
    await w.ingest(update(worker("completed"), 3));
    await w.ingest(snapshot([worker("completed"), coordinator], 4));
    assert.equal(f.sent.length, expected);
  });
}

test("a fresh snapshot preserves observed completion order during outbox contention", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = mkdtempSync(join(tmpdir(), "completion-fixture-"));
  const path = join(directory, "outbox.db");
  const db = new DatabaseSync(path), other = new DatabaseSync(path);
  const f = fixture(t, db);
  const w = f.wake();
  t.after(() => {
    w.stop();
    other.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const later = "a-later-run";
  const laterRun = worker("completed", { latestRunId: later });
  f.views.get("worker").runs.push({ ...f.views.get("worker").runs[0], id: later });
  f.views.get("worker").messages.push({ ...result, id: "later-result", runId: later });

  await start(w);
  other.exec("BEGIN IMMEDIATE");
  try {
    await w.ingest(update(worker("completed"), 2));
    await w.ingest(update({ ...laterRun, status: "running" }, 3));
    await w.ingest(update(laterRun, 4));
    for (let seq = 5; seq < 9; seq++) await w.ingest(snapshot([laterRun, coordinator], seq));
    assert.deepEqual(f.rows(), []);
    assert.deepEqual(f.sent, []);
  } finally {
    other.exec("ROLLBACK");
  }
  w.reset();
  await w.ingest(snapshot([laterRun, coordinator], 9));
  assert.deepEqual(f.sent, []);
  t.mock.timers.tick(100);
  await w.idle();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[0].text, /Run ID "run:worker:1"/);
  assert.match(f.sent[1].text, /Run ID "a-later-run"/);
  await w.ingest(update(laterRun, 10));
  assert.equal(f.sent.length, 2);
});


test("a held exchange on one lane cannot expire another lane's observed completion", async t => {
  const f = fixture(t);
  const w = f.wake();
  const held = Promise.withResolvers(), entered = Promise.withResolvers();
  let first;
  t.after(async () => {
    held.resolve();
    w.stop();
    await first;
    f.db.close();
  });
  const second = worker("running", { id: "second", latestRunId: "run:second:1" });
  const completed = { ...second, status: "completed" };
  f.roles.push({ thread: second.id, project, role: "Worker" });
  f.views.set(second.id, {
    thread: completed, runs: [{ id: second.latestRunId, threadId: second.id, status: "completed", completedAt: time }],
    messages: [{ ...result, id: "second-result", threadId: second.id, runId: second.latestRunId }],
  });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  await w.ingest(snapshot([worker("running"), second, coordinator]));
  f.control.beforeRequest = async request => {
    if (request.payload.threadId === coordinator.id) {
      entered.resolve();
      await held.promise;
    }
  };
  first = w.ingest(update(worker("completed"), 2));
  await entered.promise;
  void w.ingest(update(completed, 3));
  const writtenWhileHeld = f.rows().map(row => [row.source, row.status]);
  assert.deepEqual(f.sent, []);
  elapsed += 12_000;
  held.resolve();
  await first;
  assert.deepEqual(writtenWhileHeld, [["worker", "pending"], ["second", "pending"]]);
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[0].text, /Run ID "run:worker:1"/);
  assert.match(f.sent[1].text, /Run ID "run:second:1"/);
  await w.ingest(snapshot([worker("completed"), completed, coordinator], 4));
  assert.equal(f.sent.length, 2);
});

test("a failed outbox read preserves dispatch work for the next wake", async t => {
  const db = new DatabaseSync(":memory:");
  let fail = false, reads = 0;
  const wrapped = {
    exec: sql => db.exec(sql),
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.includes("c.rowid AS observation_order")) return statement;
      return { all(...parameters) {
        reads++;
        if (fail) throw new Error("fixture private outbox error");
        return statement.all(...parameters);
      } };
    },
  };
  const f = fixture(t, wrapped);
  const w = f.wake();
  t.after(() => { w.stop(); db.close(); });
  await start(w);
  fail = true;
  await w.ingest(update(worker("completed")));
  const blockedReads = reads;
  await settle();
  assert.equal(reads, blockedReads, "the outbox must not spin on errors");
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.rows().map(row => row.status), ["pending"]);
  assert.ok(f.logs.some(message => message.includes("outbox")));
  assert.ok(f.logs.every(message => !message.includes("fixture private")));
  fail = false;
  await w.ingest([]);
  assert.equal(f.sent.length, 1, "retained work can drain without a new thread event");
  assert.deepEqual(f.rows().map(row => row.status), ["accepted"]);
});

for (const [lane, running, waiting, completed] of [
  ["Writer", 703921, 705118, 705340],
  ["Reviewer 2", 704731, 706388, 706420],
]) {
  test(`the observed ${lane} run still wakes after T3 moves it through waiting`, async t => {
    const f = fixture(t);
    const w = f.wake();
    t.after(() => { w.stop(); f.db.close(); });
    f.roles[0].role = lane;
    await w.ingest(snapshot([worker("starting"), coordinator], running - 1));
    await w.ingest(update(worker("running"), running));
    await w.ingest(update(worker("waiting"), waiting));
    assert.deepEqual(f.sent, []);
    await w.ingest(update(worker("completed"), completed));
    await w.ingest(update(worker("completed"), completed + 1));
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /Run ID "run:worker:1"/);
    assert.equal(f.rows()[0].status, "accepted");
  });
}

for (const boundary of ["waiting-only baseline", "replacement run", "reconnect during waiting", "archive during waiting"]) {
  test(`waiting cannot authorize a wake across ${boundary}`, async t => {
    const f = fixture(t);
    const w = f.wake();
    t.after(() => { w.stop(); f.db.close(); });
    const replacement = boundary === "replacement run" ? { latestRunId: "replacement" } : {};
    await w.ingest(snapshot([worker(boundary === "waiting-only baseline" ? "waiting" : "running"), coordinator]));
    await w.ingest(update(worker("waiting", replacement), 2));
    if (boundary === "reconnect during waiting")
      await w.ingest(snapshot([worker("waiting"), coordinator], 3));
    if (boundary === "archive during waiting")
      await w.ingest([{ kind: "thread.removed", sequence: 3, location: "archive", threadId: "worker" }]);
    await w.ingest(update(worker("completed", replacement), 4));
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.rows(), []);
    w.report();
    const counters = JSON.parse(f.logs.at(-1).slice("Completion wake counters ".length));
    assert.equal(counters["drop.no-running-observation"], 1);
  });
}

test("completion counters distinguish missing scope and report only fixed labels and numbers", async t => {
  const f = fixture(t);
  const w = f.wake();
  t.after(() => { w.stop(); f.db.close(); });
  const foreign = worker("running", { id: "private-foreign-lane", projectId: "private-foreign-project" });
  await w.ingest(snapshot([worker("running"), foreign, coordinator]));
  f.roles.length = 0;
  await w.ingest(update({ ...foreign, status: "completed" }, 2));
  await w.ingest(update(worker("completed"), 3));
  w.report();
  assert.deepEqual(JSON.parse(f.logs.at(-1).slice("Completion wake counters ".length)), {
    "shell-snapshots": 1, "thread-updates": 2, "completed-updates": 2,
    "drop.project-not-allowed": 1, "drop.role-binding-unavailable": 1, "drop.source-unregistered": 1,
  });
  assert.doesNotMatch(f.logs.join("\n"), /private-foreign|fixture/);
  assert.deepEqual(f.sent, []);
});

test("scoped lane diagnostics distinguish absent, ineligible and ambiguous registrations from delegation", async t => {
  const f = fixture(t);
  const w = f.wake();
  t.after(() => { w.stop(); f.db.close(); });
  const lanes = ["unregistered", "ineligible", "ambiguous", "delegated"];
  const threads = lanes.map(id => worker("running", { id, delegatedFrom: id === "delegated" ? "private-parent" : undefined }));
  f.roles.push(
    { thread: "ineligible", project, role: "private-role" },
    { thread: "ambiguous", project, role: "Reviewer 1" },
    { thread: "ambiguous", project, role: "Reviewer 2" },
    { thread: "delegated", project, role: "Reviewer 1" },
  );
  await w.ingest(snapshot([...threads, coordinator]));
  await w.ingest(threads.flatMap(thread => update({ ...thread, status: "completed" })));
  w.report();
  const line = f.logs.find(line => line.startsWith("Completion wake lane drops "));
  const reasons = JSON.parse(line.slice("Completion wake lane drops ".length));
  assert.deepEqual(reasons.map(({ thread, reason, count }) => [thread, reason, count]).sort(), [
    ["ambiguous", "source-ambiguous", 1], ["delegated", "delegated-lane", 1],
    ["ineligible", "source-role-ineligible", 1], ["unregistered", "source-unregistered", 1],
  ]);
  assert.doesNotMatch(line, /private-|project-a|run:worker/);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.reads, []);
  w.report();
  assert.equal(f.logs.filter(entry => entry.startsWith("Completion wake lane drops ")).length, 1);
});

test("legacy uncertain rows receive no new dispatch or automatic read-back", async t => {
  const f = fixture(t);
  const w = f.wake();
  t.after(() => { w.stop(); f.db.close(); });
  await start(w);
  f.control.onSend = () => { throw new Error("receipt lost"); };
  await w.ingest(update(worker("completed")));
  // Model an uncertain row created before the durable read-back schedule existed.
  f.db.exec("DELETE FROM completion_shell_readbacks");
  const before = [...f.reads];
  const reopened = f.wake();
  await reopened.ingest(snapshot([worker("completed"), coordinator], 3));
  await reopened.checkReadbacks();
  await reopened.recheck();
  assert.deepEqual(f.reads, before);
  assert.equal(f.sent.length, 1);
  assert.equal(f.rows()[0].status, "uncertain");
});

const sweepStart = Date.parse("2026-11-24T00:00:00Z");
const terminalRun = (id, status = "completed", finished = sweepStart + 60_000) => ({
  id, threadId: "worker", status, completedAt: new Date(finished).toISOString(),
});

test("startup sweep recovers an offline completion and a failed run after the persisted start", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-sweep-fixture-"));
  const path = join(directory, "outbox.db");
  const first = new DatabaseSync(path);
  const reopened = new DatabaseSync(path);
  const f = fixture(t, reopened);
  t.after(() => {
    first.close();
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  });
  f.control.now = sweepStart - 7 * 60 * 60_000;
  f.wake(first).stop();
  f.control.now = sweepStart + 120_000;
  f.views.get("worker").runs = [
    terminalRun("outside-window", "completed", sweepStart - 6.5 * 60 * 60_000),
    terminalRun("before-first-start", "completed", sweepStart - 7.5 * 60 * 60_000),
    terminalRun(run), terminalRun("failed-offline", "failed"),
  ];
  f.views.get("worker").messages = [];
  const triage = inspectWake(f, { targetRun: "failed-offline" });
  const wake = f.wake();
  const stop = new AbortController();
  const task = followCompletionShell({ wake, signal: stop.signal,
    subscribe(receive, signal) {
      receive(snapshot([worker("completed"), coordinator], 8));
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  try {
    await wake.idle();
    assert.deepEqual(f.rows().map(row => [row.run, row.status]), [[run, "accepted"], ["failed-offline", "accepted"]]);
    assert.match(f.sent[1].text, /run failed/);
    assert.match(f.sent[1].text, /Run ID "failed-offline"/);
    assert.equal(f.sent[0].commandId, f.sent[0].messageId);
    assert.ok(f.logs.some(line => /Completion wake sweep .*"candidates":2/.test(line)));
    await settle();
    assert.equal(triage.requests.length, 1);
    assert.equal(JSON.parse(triage.requests[0].request.body.input).status, "failed");
    assert.deepEqual(triage.advice, [wakeAdvice(incompleteWake, "synthetic", "synthetic-predicate", 0.95, true)]);
  } finally {
    stop.abort();
    await task;
  }
});

test("the 15 s scan wakes a retained completed run obscured by a newer shell run", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture(t);
  t.after(() => f.db.close());
  f.control.now = sweepStart;
  const wake = f.wake(), stop = new AbortController();
  let receive;
  const task = followCompletionShell({ wake, signal: stop.signal,
    subscribe(update, signal) {
      receive = update;
      receive(snapshot([worker("running"), coordinator]));
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  try {
    await wake.idle();
    f.control.now += 120_000;
    f.views.get("worker").runs = [terminalRun(run), terminalRun("follow-up", "running")];
    receive(update(worker("running", { latestRunId: "follow-up" }), 4));
    await wake.idle();
    t.mock.timers.tick(14_999);
    await wake.idle();
    assert.deepEqual(f.sent, []);
    t.mock.timers.tick(1);
    await wake.idle();
    assert.deepEqual(f.rows().map(row => row.run), [run]);
    assert.match(f.sent[0].text, /Run ID "run:worker:1"/);
  } finally {
    stop.abort();
    await task;
  }
});

for (const lostReceipt of [false, true]) {
  test(`sweep does not dispatch a second wake after a live ${lostReceipt ? "uncertain claim" : "wake"}`, async t => {
    const f = fixture(t);
    t.after(() => f.db.close());
    f.control.now = sweepStart;
    const wake = f.wake();
    await start(wake);
    f.control.now += 120_000;
    f.views.get("worker").runs = [terminalRun(run)];
    if (lostReceipt) f.control.onSend = () => { throw new Error("fixture lost receipt"); };
    await wake.ingest(update(worker("completed")));
    assert.equal(f.sent.length, 1);
    await wake.sweep();
    await wake.idle();
    assert.equal(f.sent.length, 1);
    assert.deepEqual(f.rows().map(row => row.status), [lostReceipt ? "uncertain" : "accepted"]);
  });
}

test("sweep skips unbound lanes and the coordinator", async t => {
  const f = fixture(t);
  t.after(() => f.db.close());
  f.control.now = sweepStart;
  const wake = f.wake();
  f.roles.shift();
  await start(wake);
  f.control.now += 120_000;
  f.views.get("worker").runs = [terminalRun(run)];
  await wake.sweep();
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.sent, []);
});

test("sweep never admits a run completed within six hours but at or before first startup", async t => {
  const f = fixture(t);
  t.after(() => f.db.close());
  f.control.now = sweepStart;
  const wake = f.wake();
  await start(wake);
  f.control.now += 120_000;
  f.views.get("worker").runs = [
    terminalRun("before", "completed", sweepStart - 1),
    terminalRun("equal", "failed", sweepStart),
    terminalRun("after", "completed", sweepStart + 1),
  ];
  await wake.sweep();
  await wake.idle();
  assert.deepEqual(f.rows().map(row => row.run), ["after"]);
  assert.equal(f.sent.length, 1);
});

const repo = "example/widget";
const prefix = "issue118-build-";
const headA = "a".repeat(40);
const headB = "b".repeat(40);
const invocation = "c".repeat(32);
const epoch = Date.parse(time);
const completedBuild = `Id=${prefix}check.service
ActiveState=active
SubState=exited
InvocationID=${invocation}
Result=exit-code
ExecMainExitTimestamp=@${epoch / 1000 + 1}
ExecMainStartTimestampMonotonic=100
ExecMainExitTimestampMonotonic=200
ExecMainCode=1
ExecMainStatus=2`;

function events(t, db) {
  const f = fixture(t, db);
  f.control.now = Date.parse(time);
  let view = [worker("waiting", { pendingRuntimeRequest: { id: "fixture%253A/a" } }), coordinator];
  let head = headA, ci = "in_progress", build = "", journal = "";
  const projection = f.views.get("worker");
  Object.assign(projection, {
    runtimeRequests: [{
      id: view[0].pendingRuntimeRequest.id, kind: "command", status: "pending",
      createdAt: new Date(f.control.now - 180_000).toISOString(), prompt: "Never put this in a notice.",
    }],
  });
  const reads = [], decisions = new Set(), pages = [];
  const blocks = () => build.split("\n\n").map(text => {
    const unit = /^Id=(.*)$/m.exec(text)?.[1];
    const active = /^ActiveState=(.*)$/m.exec(text)?.[1];
    const sub = /^SubState=(.*)$/m.exec(text)?.[1];
    return { text, unit, active, sub };
  });
  f.control.eventSources = {
    repos: [{ project, repo }], units: [{ project, prefix }],
    wasDecided: (_env, _project, _thread, request) => decisions.has(request),
    readers: {
      async github(endpoint) {
        reads.push(endpoint);
        if (endpoint.includes("/pulls?")) return [{ number: 6, state: "open", head: { sha: head } }];
        assert.match(endpoint, new RegExp(head));
        return { total_count: 1, check_suites: [{ head_sha: head, status: ci, conclusion: "failure" }] };
      },
      async buildJournal() { return journal; },
      async unitNames(configuredPrefix) {
        reads.push(configuredPrefix);
        return blocks().map(({ unit, active, sub }) => ({ unit, active, sub }));
      },
      async units(names) {
        pages.push(names);
        return blocks().filter(block => names.includes(block.unit)).map(block => block.text).join("\n\n");
      },
    },
  };
  async function sweep(wake) { await wake.sweep(); await wake.idle(); }
  return { ...f, reads, decisions, projection, pages,
    start: async wake => wake.ingest(snapshot(view)),
    sweep, change: options => {
      if (options.head) head = options.head;
      if (options.ci) ci = options.ci;
      if (options.build != null) build = options.build;
      if (options.journal != null) journal = options.journal;
      if (options.view) view = options.view;
    },
  };
}

test("a bound undecided approval wakes only after three minutes with its exact request identity", async t => {
  const f = events(t);
  const triage = inspectWake(f);
  t.after(() => f.db.close());
  f.projection.runtimeRequests.push(
    { ...f.projection.runtimeRequests[0], id: "previous-decision", createdAt: "2026-11-23T11:55:00Z" },
    { ...f.projection.runtimeRequests[0], id: "owner-denied", decision: "decline", createdAt: "2026-11-23T11:55:00Z" },
    { ...f.projection.runtimeRequests[0], id: "user-input", kind: "user_input", createdAt: "2026-11-23T11:55:00Z" },
    { ...f.projection.runtimeRequests[0], id: "malformed-time", createdAt: "2026-11-23T11:55:00Z (untrusted text)" },
  );
  f.decisions.add("previous-decision");
  const wake = f.wake();
  await f.start(wake);
  await f.sweep(wake);
  assert.deepEqual(f.sent, [], "the threshold is strictly more than three minutes");
  f.control.now++;
  await f.sweep(wake);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].threadId, "coordinator");
  assert.match(f.sent[0].text, /Lane t3-thread:\/\/v2\/fixture\/worker\nRequest ID "fixture%253A\/a"/);
  assert.doesNotMatch(f.sent[0].text, /Never put this|owner-denied|previous-decision|user-input/);
  await settle();
  assert.deepEqual(triage, { advice: [], requests: [] });
});

test("a configured PR head change and completed same-head CI produce separate deterministic notices", async t => {
  const f = events(t);
  t.after(() => f.db.close());
  const wake = f.wake();
  await f.start(wake);
  await f.sweep(wake);
  assert.deepEqual(f.sent, []);
  f.change({ head: headB });
  await f.sweep(wake);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /changed head/);
  assert.match(f.sent[0].text, new RegExp(headB));
  f.change({ ci: "completed" });
  await f.sweep(wake);
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /Check suite conclusions failure/);
  assert.equal(new Set(f.sent.map(m => m.commandId)).size, 2);
  assert.ok(f.sent.every(m => m.commandId === m.messageId && m.threadId === "coordinator"));
});

test("a finished configured unit sends one notice carrying the exact invocation, exit and journal selector", async t => {
  const f = events(t);
  t.after(() => f.db.close());
  const wake = f.wake();
  await f.start(wake);
  f.change({ build: completedBuild.replace("SubState=exited", "SubState=running") });
  await f.sweep(wake);
  assert.deepEqual(f.sent, []);
  f.control.now = epoch + 2000;
  f.decisions.add("fixture%253A/a");
  f.change({ build: completedBuild + "\n\n" + completedBuild.replace(prefix, "unconfigured-") });
  await f.sweep(wake);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /Exit status 2 \(exit-code\)/);
  assert.ok(f.sent[0].text.includes("_SYSTEMD_INVOCATION_ID=" + invocation));
  assert.doesNotMatch(f.sent[0].text, /unconfigured-/);
});

test("approval, PR head, CI and build IDs dedupe across a closed and reopened outbox", async t => {
  const dir = mkdtempSync(join(tmpdir(), "completion-event-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.db");
  const first = events(t, new DatabaseSync(path));
  const initial = first.wake();
  await first.start(initial);
  await first.sweep(initial);
  first.control.now = epoch + 2000;
  first.change({ build: completedBuild, head: headB, ci: "completed" });
  await first.sweep(initial);
  assert.equal(first.sent.length, 4);
  initial.stop();
  first.db.close();
  const next = events(t, new DatabaseSync(path));
  t.after(() => next.db.close());
  const restarted = next.wake();
  next.control.now = epoch + 3000;
  next.change({ build: completedBuild, head: headB, ci: "completed" });
  await next.start(restarted);
  await next.sweep(restarted);
  assert.deepEqual(next.sent, []);
  assert.deepEqual(next.rows().map(row => row.status), Array(4).fill("accepted"));
  assert.ok(!next.reads.some(path => path.includes("/check-suites")));
});

test("external sources with the wrong project binding and registrations revoked before send are refused", async t => {
  const f = events(t);
  t.after(() => f.db.close());
  f.control.projects = new Set([project, "unbound"]);
  f.control.eventSources.repos.push({ project: "unbound", repo: "example/unbound" });
  f.control.eventSources.units.push({ project: "unbound", prefix: "unbound-" });
  f.control.now++;
  const wake = f.wake();
  await f.start(wake);
  f.change({ build: completedBuild });
  f.control.beforeRequest = request => {
    if (request.tag === "orchestration.dispatchCommand") f.roles.splice(1, 1);
  };
  await f.sweep(wake);
  assert.ok(f.reads.length, "registered source readers ran");
  assert.ok(!f.reads.some(request => request.includes("unbound")));
  assert.equal(f.sent.length, 0);
  assert.ok(f.rows().every(row => row.status === "pending"));
});

test("an approval resolved between the sweep and final projection produces no notice", async t => {
  const f = events(t);
  t.after(() => f.db.close());
  f.control.now++;
  const wake = f.wake();
  await f.start(wake);
  f.control.beforeRequest = request => {
    if (request.payload?.threadId === "coordinator") f.projection.runtimeRequests[0].status = "resolved";
  };
  await f.sweep(wake);
  assert.equal(f.rows().length, 1, "the sweep observed and persisted the card");
  assert.equal(f.rows()[0].status, "pending");
  assert.deepEqual(f.sent, []);
});

test("unscoped and overlapping operator source configuration fails closed", () => {
  const allowed = new Set([project]);
  assert.throws(() => validateEventSources({ repositories: [{ project: "foreign", repo }] }, allowed), /repository scope/);
  assert.throws(() => validateEventSources({ unitPrefixes: [
    { project, prefix: "build-" }, { project, prefix: "build-extra-" },
  ] }, allowed), /overlapping/);
  assert.deepEqual(validateEventSources({ repositories: [{ project, repo: "GitHub/Widget" }] }, allowed).repos,
    [{ project, repo: "github/widget" }]);
  assert.deepEqual(finishedBuilds(completedBuild.replace(invocation, "0".repeat(32)), { project, prefix }, epoch, epoch + 2000), []);
});

test("truncated CI check suites are not treated as a completed head", async t => {
  const f = events(t);
  t.after(() => f.db.close());
  const wake = f.wake();
  await f.start(wake);
  const original = f.control.eventSources.readers.github;
  f.control.eventSources.readers.github = async endpoint => {
    const payload = await original(endpoint);
    return endpoint.includes("check-suites") ? { ...payload, total_count: 2 } : payload;
  };
  f.change({ ci: "completed" });
  await f.sweep(wake);
  assert.deepEqual(f.sent, []);
});

test("rotates bounded retained-unit detail reads beyond 20 without announcing historical invocations", async t => {
  const f = events(t);
  t.after(() => f.db.close());
  f.decisions.add("fixture%253A/a");
  const wake = f.wake();
  await f.start(wake);
  const build = Array.from({ length: 25 }, (_, i) => completedBuild
    .replace("check.service", String(i).padStart(2, "0") + ".service")
    .replace(invocation, String(i + 1).padStart(32, "0"))).join("\n\n");
  const old = completedBuild.replace("check.service", "old.service")
    .replace("@" + (epoch / 1000 + 1), "@" + (epoch / 1000 - 1000));
  f.change({ build: old });
  await f.sweep(wake);
  assert.deepEqual(f.sent, [], "first sweep baselines the retained history");
  f.change({ build: build + "\n\n" + old });
  f.control.now = epoch + 2000;
  for (let n = 0; n < 4; n++) await f.sweep(wake);
  assert.equal(f.sent.length, 25);
  assert.equal(new Set(f.sent.map(message => message.commandId)).size, 25);
  assert.ok(f.sent.every(message => !message.text.includes("old.service")));
  assert.ok(f.pages.every(page => page.length > 0 && page.length <= 20));
  assert.ok(f.pages.some(page => page.includes(prefix + "24.service")));
});

function journalRecord(unit, run, at, message = { type: "completion-build-exit-v1", result: "success", code: "exited", status: "0" }) {
  return JSON.stringify({ _SYSTEMD_USER_UNIT: unit, _SYSTEMD_INVOCATION_ID: run,
    __REALTIME_TIMESTAMP: String(at * 1000), MESSAGE: JSON.stringify(message) });
}

test("a collected success from the invocation journal wakes once even when no retained unit exists", async t => {
  const f = events(t);
  t.after(() => f.db.close());
  f.decisions.add("fixture%253A/a");
  const wake = f.wake();
  await f.start(wake);
  await f.sweep(wake);
  f.control.now = epoch + 2000;
  const unit = prefix + "check.service";
  f.change({ journal: [
    journalRecord(unit, invocation, epoch + 1000),
    journalRecord("unconfigured.service", "d".repeat(32), epoch + 1000),
    journalRecord(unit, "e".repeat(32), epoch - 1000),
    journalRecord(unit, "0".repeat(32), epoch + 1000),
  ].join("\n") });
  await f.sweep(wake);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /Exit status 0 \(success\)/);
  assert.equal(f.pages.length, 0);
  f.change({ build: completedBuild });
  await f.sweep(wake);
  assert.equal(f.sent.length, 1, "the journal and manager share one invocation identity");
});

test("signal and core-dump terminations are distinguished from exit status", () => {
  const retained = completedBuild.replace("ExecMainCode=1", "ExecMainCode=2")
    .replace("ExecMainStatus=2", "ExecMainStatus=15");
  const [killed] = finishedBuilds(retained, { project, prefix }, epoch, epoch + 2000);
  assert.match(eventText(killed, environment), /Terminated by signal 15/);
  const [dumped] = journalBuilds(journalRecord(prefix + "check.service", invocation, epoch + 1000,
    { type: "completion-build-exit-v1", result: "core-dump", code: "dumped", status: "SEGV" }),
  { project, prefix }, epoch, epoch + 2000);
  assert.match(eventText(dumped, environment), /Terminated by signal SEGV \(core dumped\)/);
});

test("stuck Coordinator cards do not notify themselves and reserved-role notices stay in project", async t => {
  const f = events(t);
  t.after(() => f.db.close());
  const lanes = [[coordinator.id, "Coordinator"], ["vp", "VP"], ["approver", "Approvals"]];
  const hints = lanes.map(([id, role]) => {
    const thread = { id, projectId: project, status: "waiting", pendingRuntimeRequest: { id: id + "-request" } };
    if (id !== coordinator.id) f.roles.push({ thread: id, project, role });
    f.views.set(id, { thread, runtimeRequests: [{ id: id + "-request", kind: "command", status: "pending",
      createdAt: new Date(epoch - 360_000).toISOString() }] });
    return thread;
  });
  f.change({ view: hints });
  const wake = f.wake();
  await f.start(wake);
  await f.sweep(wake);
  assert.equal(f.sent.length, 2);
  assert.ok(f.sent.every(message => message.threadId === coordinator.id));
  assert.deepEqual(f.sent.map(message => /Request ID "([^"]+)"/.exec(message.text)[1]).sort(),
    ["approver-request", "vp-request"]);
  assert.equal(f.rows().length, 2);
});

test("GitHub CLI projects oversized pull and check-suite pages before the child output cap", async () => {
  const pullEndpoint = "repos/example/widget/pulls?state=open&sort=updated&direction=desc&per_page=20";
  const suiteEndpoint = `repos/example/widget/commits/${headA}/check-suites?per_page=20`;
  const pulls = Array.from({ length: 20 }, (_, number) => ({
    number: number + 1, state: "open", head: { sha: headA },
  }));
  const suites = { total_count: 1, check_suites: [{ head_sha: headA, status: "completed", conclusion: "success" }] };
  const rawPulls = pulls.map(pull => ({ ...pull, body: "long PR description ".repeat(2000) }));
  const rawSuites = { ...suites, check_suites: suites.check_suites.map(suite => ({
    ...suite, app: { description: "metadata".repeat(30_000) },
  })) };
  const readers = localEventReaders({
    async runGitHub(binary, args, { maxBuffer, timeout }) {
      assert.equal(binary, "/usr/bin/gh");
      assert.deepEqual(args.slice(0, 5), ["api", "--hostname", "github.com", "--method", "GET"]);
      assert.equal(timeout, 5000);
      const pullRead = args.at(-1) === pullEndpoint;
      assert.ok(pullRead || args.at(-1) === suiteEndpoint);
      assert.ok(Buffer.byteLength(JSON.stringify(pullRead ? rawPulls : rawSuites)) > maxBuffer);
      assert.deepEqual(args.slice(5, -1), ["--jq", pullRead
        ? "map({number, state, head: {sha: .head.sha}})"
        : "{total_count, check_suites: [.check_suites[] | {head_sha, status, conclusion}]}"]);
      const stdout = JSON.stringify(pullRead ? pulls : suites);
      assert.ok(Buffer.byteLength(stdout) < maxBuffer);
      return { stdout };
    },
  });
  assert.deepEqual(await readers.github(pullEndpoint), pulls);
  assert.deepEqual(await readers.github(suiteEndpoint), suites);
});

// #413: the exact-head reader pages check runs and statuses through `gh --paginate`,
// which prints one projected page per line. Every page is merged; anything short of a
// complete, well-formed page set fails closed.
const checkRunsEndpoint = `repos/example/widget/commits/${headA}/check-runs?filter=latest&per_page=100`;
const statusEndpoint = `repos/example/widget/commits/${headA}/status?per_page=100`;
const checkRunsJq = "{total_count, check_runs: [.check_runs[] | {name, status, conclusion}]}";
const statusJq = "{state, total_count, statuses: [.statuses[] | {context, state}]}";
const checkRun = n => ({ name: `check-${n}`, status: "completed", conclusion: "success" });
const commitStatus = n => ({ context: `status-${n}`, state: "success" });
const pagesOf = (list, key, total, extra = {}) => list.map(items => JSON.stringify({ ...extra, total_count: total, [key]: items })).join("\n") + "\n";
function pagedReader(output) {
  const calls = [];
  const readers = localEventReaders({
    async runGitHub(binary, args, { maxBuffer, timeout }) {
      assert.equal(binary, "/usr/bin/gh");
      assert.equal(timeout, 5000);
      assert.ok(maxBuffer > 0);
      const endpoint = args.at(-1);
      calls.push(endpoint);
      assert.deepEqual(args.slice(0, -1), ["api", "--hostname", "github.com", "--method", "GET", "--paginate",
        "--jq", endpoint === checkRunsEndpoint ? checkRunsJq : statusJq]);
      const stdout = output(endpoint);
      if (stdout instanceof Error) throw stdout;
      return { stdout };
    },
  });
  return { calls, read: () => exactHeadChecks("example/widget", headA, readers.github) };
}

test("paginated exact-head check runs and statuses merge every page before classification", async () => {
  const runs = Array.from({ length: 101 }, (_, n) => checkRun(n));
  const statuses = Array.from({ length: 3 }, (_, n) => commitStatus(n));
  const reader = pagedReader(endpoint => endpoint === checkRunsEndpoint
    ? pagesOf([runs.slice(0, 100), runs.slice(100)], "check_runs", 101)
    : pagesOf([statuses.slice(0, 2), statuses.slice(2)], "statuses", 3, { state: "success" }));
  const checks = await reader.read();
  assert.deepEqual(reader.calls, [checkRunsEndpoint, statusEndpoint]);
  assert.deepEqual(checks.checkRuns, runs);
  assert.deepEqual(checks.commitStatuses, statuses);
  assert.equal(checks.combinedState, "success");
  assert.deepEqual([checks.pending, checks.failing], [[], []]);
  assert.equal(checksGreen(checks), true);

  // A failing run or pending status on a later page is not lost by the merge.
  const failing = pagedReader(endpoint => endpoint === checkRunsEndpoint
    ? pagesOf([runs.slice(0, 100), [{ ...checkRun(100), conclusion: "failure" }]], "check_runs", 101)
    : pagesOf([statuses.slice(0, 2), [{ context: "status-2", state: "pending" }]], "statuses", 3, { state: "pending" }));
  const failed = await failing.read();
  assert.deepEqual([failed.failing, failed.pending], [["check-100"], ["status-2"]]);
  assert.equal(checksGreen(failed), false);
});

test("a paginated exact-head read that is incomplete, malformed or failed fails closed", async () => {
  const runs = Array.from({ length: 101 }, (_, n) => checkRun(n));
  const fullRuns = pagesOf([runs.slice(0, 100), runs.slice(100)], "check_runs", 101);
  const fullStatus = pagesOf([[commitStatus(0)]], "statuses", 1, { state: "success" });
  for (const [name, runsOutput, statusOutput, error] of [
    ["a missing check-run page", pagesOf([runs.slice(0, 100)], "check_runs", 101), fullStatus, /Incomplete check read/],
    ["a missing status page", fullRuns, pagesOf([[commitStatus(0)]], "statuses", 2, { state: "success" }), /Incomplete check read/],
    ["a page without its list", fullRuns.replace(/\n$/, "\n{\"total_count\":101}\n"), fullStatus, /Invalid GitHub page set/],
    ["a page with a non-array list", fullRuns, fullStatus + JSON.stringify({ total_count: 1, statuses: {} }) + "\n", /Invalid GitHub page set/],
    ["no output", "", fullStatus, /Invalid GitHub page set/],
    ["a truncated page", fullRuns.slice(0, -20), fullStatus, SyntaxError],
    ["a failed gh call", new Error("gh: HTTP 502"), fullStatus, /HTTP 502/],
    ["a failed later read", fullRuns, new Error("gh: rate limited"), /rate limited/],
  ]) {
    const reader = pagedReader(endpoint => endpoint === checkRunsEndpoint ? runsOutput : statusOutput);
    await assert.rejects(reader.read(), error, name);
  }
  await assert.rejects(exactHeadChecks("example/widget", "HEAD", () => assert.fail("no read")), /Invalid head/);
  await assert.rejects(localEventReaders({ runGitHub: () => assert.fail("no gh call") })
    .github(`repos/example/widget/commits/${headA}/statuses?per_page=100`), /Unsupported GitHub event read/);
});
