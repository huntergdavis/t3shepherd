// #405: completion wakes must reach the registered Coordinator within three minutes.
// Offline fixtures model T3's command receipts: one receipt per command ID, written
// with the message in one transaction, replayed for a repeated command ID.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCompletionWake, declinedReason, followCompletionShell, isRecordedRejection } from "../completion-shell-wake.mjs";
import { completionWakeReport } from "../lib/completion-wake-report.mjs";
import { createMergeBroker } from "../lib/merge-broker.mjs";
import { mergeReadiness } from "../lib/merge-readiness.mjs";
import { t3SocketRequests } from "../lib/t3-socket.mjs";

const environment = "env-405";
const project = "project-poolrad";
const writer = "team-f785c314f6b65ddb8b3501329b37fa32";
const reviewer = "team-2e221c3de5f92159d8cfed5173caae9c";
const coordinator = "team-778fae2acedd7a7307ce8252b24b95c5";
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const delegate = `thread:delegated-task:command%3Amcp%3A${uuid(1)}%3Adelegate-task%3A${uuid(2)}`;
const delegateNode = `node:delegated-task:command%3Amcp%3A${uuid(1)}%3Adelegate-task%3A${uuid(2)}`;
const threeMinutes = 180_000;
const roles = () => [
  { thread: writer, project, role: "Writer" },
  { thread: reviewer, project, role: "Reviewer 2" },
  { thread: coordinator, project, role: "Coordinator" },
];
const iso = ms => new Date(ms).toISOString();

// A stand-in for T3: projections plus a receipt store keyed by command ID.
function fakeT3() {
  const views = new Map();
  const receipts = new Map();
  const sends = [], commits = [];
  const control = { mode: () => "ok" };
  let sequence = 1000;
  const view = (id, overrides = {}) => views.set(id, {
    thread: { id, projectId: project, lineage: { relationshipToParent: null, parentThreadId: null } },
    runs: [], messages: [], ...overrides,
  }).get(id);
  view(coordinator);
  function dispatch(request) {
    const { payload } = request;
    sends.push(payload);
    const mode = control.mode(payload, sends.length);
    // The observed production failure: the socket closes before T3 records anything.
    if (mode === "drop") throw new Error("T3 connection closed before confirmation.");
    if (mode === "decline") throw new Error(request.rejection?.({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "OrchestratorCommandPreviouslyRejectedError" } }] }) ?? "T3 declined the request.");
    if (mode === "server-exit") throw new Error(request.rejection?.({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "SomeTransientServerError" } }] }) ?? "T3 server exited.");
    if (mode === "server-die") throw new Error(request.rejection?.({ _tag: "Failure", cause: [{ _tag: "Die", defect: "boom" }] }) ?? "T3 died.");
    const prior = receipts.get(payload.commandId);
    let reply;
    if (prior) {
      assert.equal(prior.threadId, payload.threadId);
      reply = { sequence: prior.sequence };
    } else {
      receipts.set(payload.commandId, { threadId: payload.threadId, sequence: ++sequence });
      views.get(payload.threadId).messages.push({ id: payload.messageId, threadId: payload.threadId,
        role: "user", text: payload.text, createdAt: iso(Date.now()) });
      reply = { sequence };
    }
    // T3 recorded the command but the confirmation never reached the watcher.
    if (mode === "lose") throw new Error("T3 did not confirm the request.");
    return reply;
  }
  async function exchange(env, requests, signal) {
    assert.equal(env, environment);
    const values = [];
    for (const request of requests) {
      await null;
      signal.throwIfAborted();
      let reply;
      if (request.tag === "orchestration.getThreadProjection") {
        await control.delay?.(request);
        signal.throwIfAborted();
        reply = structuredClone(views.get(request.payload.threadId));
      } else {
        assert.equal(request.tag, "orchestration.dispatchCommand");
        request.onSendAttempt?.();
        await control.delay?.(request);
        signal.throwIfAborted();
        reply = dispatch(request);
        commits.push({ at: Date.now(), commandId: request.payload.commandId });
      }
      request.validate?.(reply);
      values.push(reply);
    }
    return values;
  }
  const delivered = id => views.get(coordinator).messages.filter(message => message.id === id);
  return { views, view, receipts, sends, commits, control, exchange, delivered };
}

function setup(t, { db = new DatabaseSync(":memory:"), eventSources, bindings = roles(), t3 = fakeT3() } = {}) {
  const logs = [];
  const make = (connection = db) => createCompletionWake({
    db: connection, environment, allowedProjects: new Set([project]), exchange: t3.exchange,
    readRoles: () => bindings, withRoles: (_env, commit) => commit(bindings), eventSources,
    log: line => logs.push(line), now: () => Date.now(),
  });
  const rows = () => db.prepare("SELECT * FROM completion_candidates ORDER BY rowid").all();
  const ledger = () => db.prepare("SELECT * FROM completion_shell_ledger ORDER BY observed_at").all();
  const deliveries = () => logs.filter(line => line.startsWith("Completion wake delivery "))
    .map(line => JSON.parse(line.slice("Completion wake delivery ".length)));
  return { db, t3, logs, make, rows, ledger, deliveries, bindings };
}

const shellThread = (id, status, overrides = {}) => ({ id, projectId: project, status,
  lineage: { relationshipToParent: null, parentThreadId: null }, ...overrides });
const snapshot = (threads, snapshotSequence = 1) => [{
  kind: "snapshot", snapshot: { snapshotSequence, projects: [{ id: project }], threads },
}];
const update = (thread, sequence) => [{ kind: "thread.updated", location: "active", sequence, thread }];
const runOf = (thread, id, status, requested, completed) => ({ id, threadId: thread, status,
  requestedAt: iso(requested), ...(completed === undefined ? {} : { completedAt: iso(completed) }) });
const resultMessage = (thread, run, at) => ({ id: "result:" + run, threadId: thread, runId: run, role: "assistant",
  streaming: false, createdAt: iso(at), text: "Untrusted lane output stays in the lane." });

test("run-716 shape: a Writer run ends while the Coordinator is idle, the first send is lost, and redelivery lands once within three minutes", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const f = setup(t);
  t.after(() => f.db.close());
  const start = Date.now();
  const run = `run:thread:${writer}:ordinal:716`;
  const lane = f.t3.view(writer, { runs: [runOf(writer, run, "running", start - 85 * 60_000)] });
  // The first dispatch dies before T3 records it, as all 345 production uncertain rows did.
  f.t3.control.mode = (_payload, n) => n === 1 ? "drop" : "ok";
  const wake = f.make(), stop = new AbortController();
  let receive;
  const task = followCompletionShell({ wake, signal: stop.signal, log: () => {},
    subscribe(onItems, signal) {
      receive = onItems;
      onItems(snapshot([shellThread(writer, "running", { latestRunId: run }), shellThread(coordinator, "idle")]));
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  try {
    await wake.idle();
    const completedAt = Date.now();
    lane.runs = [runOf(writer, run, "completed", start - 85 * 60_000, completedAt)];
    lane.messages = [resultMessage(writer, run, completedAt)];
    receive(update(shellThread(writer, "completed", { latestRunId: run, latestRunCompletedAt: iso(completedAt) }), 2));
    await wake.idle();
    assert.equal(f.t3.sends.length, 1);
    assert.equal(f.t3.receipts.size, 0, "the lost send left no receipt");
    assert.deepEqual(f.rows().map(row => row.status), ["uncertain"]);
    assert.deepEqual(f.deliveries().map(entry => entry.outcome), ["retry-scheduled"]);

    for (let elapsed = 0; elapsed < threeMinutes && f.rows()[0].status !== "accepted"; elapsed += 15_000) {
      t.mock.timers.tick(15_000);
      await wake.idle();
    }
    const [row] = f.rows();
    assert.equal(row.status, "accepted");
    assert.equal(f.t3.sends.length, 2);
    assert.deepEqual(f.t3.sends[1], f.t3.sends[0], "the resend repeats the exact command, message ID and text");
    assert.equal(f.t3.sends[0].commandId, row.command_id);
    assert.equal(f.t3.delivered(row.command_id).length, 1);
    assert.equal(f.t3.sends[0].threadId, coordinator);
    assert.match(f.t3.sends[0].text, new RegExp(`Lane t3-thread://v2/${environment}/${writer}\\nRun ID "${run}"`));
    const [entry] = f.deliveries().filter(item => item.outcome !== "retry-scheduled");
    assert.equal(entry.outcome, "redelivered");
    assert.equal(entry.kind, "live");
    assert.equal(entry.sends, 2);
    assert.ok(entry.latencyMs <= threeMinutes, `delivered ${entry.latencyMs} ms after the run ended`);
    assert.ok(Date.now() - completedAt <= threeMinutes);
  } finally {
    stop.abort();
    await task;
  }
});

test("a Reviewer run whose running state the shell coalesced away is staged from the shell and delivered despite a lost first send", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const f = setup(t);
  t.after(() => f.db.close());
  const run = `run:thread:${reviewer}:ordinal:33`;
  const lane = f.t3.view(reviewer, { runs: [] });
  f.t3.control.mode = (_payload, n) => n === 1 ? "drop" : "ok";
  const wake = f.make(), stop = new AbortController();
  let receive;
  const task = followCompletionShell({ wake, signal: stop.signal, log: () => {},
    subscribe(onItems, signal) {
      receive = onItems;
      onItems(snapshot([shellThread(reviewer, "idle", { latestRunId: null }), shellThread(coordinator, "idle")]));
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  try {
    await wake.idle();
    t.mock.timers.tick(1_000);
    const completedAt = Date.now();
    // Coalescing hides the running state: the shell only ever shows the finished run.
    lane.runs = [runOf(reviewer, run, "completed", completedAt - 60_000, completedAt)];
    receive(update(shellThread(reviewer, "completed", { latestRunId: run, latestRunCompletedAt: iso(completedAt) }), 2));
    await wake.idle();
    assert.equal(f.t3.sends.length, 1, "staged from the shell at once, with no lane sweep");
    while (f.rows()[0]?.status !== "accepted" && Date.now() - completedAt < threeMinutes) {
      t.mock.timers.tick(15_000);
      await wake.idle();
    }
    assert.equal(f.rows()[0].status, "accepted");
    assert.equal(f.t3.sends.length, 2);
    assert.match(f.t3.sends[0].text, /A registered lane run completed\. Inspect the run/);
    assert.equal(f.t3.delivered(f.rows()[0].command_id).length, 1);
    const entry = f.deliveries().find(item => item.outcome === "redelivered");
    assert.equal(entry.kind, "shell");
    assert.ok(entry.latencyMs <= threeMinutes);
  } finally {
    stop.abort();
    await task;
  }
});

async function liveCompletion(f, wake, { mode } = {}) {
  const run = `run:thread:${writer}:ordinal:900`;
  const now = Date.now();
  const lane = f.t3.view(writer, { runs: [runOf(writer, run, "running", now - 1000)] });
  await wake.ingest(snapshot([shellThread(writer, "running", { latestRunId: run }), shellThread(coordinator, "idle")]));
  lane.runs = [runOf(writer, run, "completed", now - 1000, now)];
  lane.messages = [resultMessage(writer, run, now)];
  if (mode) f.t3.control.mode = mode;
  await wake.ingest(update(shellThread(writer, "completed", { latestRunId: run, latestRunCompletedAt: iso(now) }), 2));
  return run;
}
const dueAt = f => f.db.prepare("SELECT due_at FROM completion_shell_readbacks").get()?.due_at;

test("a committed send whose confirmation was lost is settled by read-back or receipt replay, never written twice", async t => {
  for (const visible of [true, false]) {
    const f = setup(t);
    const wake = f.make();
    let clock = Date.now();
    const restore = t.mock.method(Date, "now", () => clock);
    await liveCompletion(f, wake, { mode: (_payload, n) => n === 1 ? "lose" : "ok" });
    assert.equal(f.t3.receipts.size, 1, "T3 recorded the first send");
    assert.deepEqual(f.rows().map(row => row.status), ["uncertain"]);
    const [message] = f.t3.views.get(coordinator).messages;
    // A bounded projection can omit a message that did commit; the resend then replays the receipt.
    if (!visible) f.t3.views.get(coordinator).messages = [];
    clock = dueAt(f);
    await wake.checkReadbacks();
    assert.equal(f.rows()[0].status, "accepted");
    assert.equal(f.t3.sends.length, visible ? 1 : 2);
    assert.equal(f.t3.receipts.size, 1);
    if (!visible) f.t3.views.get(coordinator).messages = [message];
    assert.equal(f.t3.delivered(f.rows()[0].command_id).length, 1);
    assert.equal(f.deliveries().at(-1).outcome, visible ? "read-back" : "redelivered");
    wake.stop();
    restore.mock.restore();
    f.db.close();
  }
});

test("redelivery backs off while sends keep failing and stops as missed once the Coordinator binding changes", async t => {
  const f = setup(t);
  t.after(() => f.db.close());
  const wake = f.make();
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  await liveCompletion(f, wake, { mode: () => "drop" });
  const schedule = () => f.db.prepare("SELECT attempts, due_at FROM completion_shell_readbacks").get();
  const gaps = [];
  for (let n = 0; n < 4; n++) {
    clock = schedule().due_at;
    await wake.checkReadbacks();
    gaps.push(schedule().due_at - clock);
  }
  assert.deepEqual(gaps, [20_000, 40_000, 80_000, 160_000]);
  assert.equal(f.t3.sends.length, 5);
  assert.equal(new Set(f.t3.sends.map(send => send.commandId)).size, 1);
  assert.equal(f.rows()[0].status, "uncertain");
  // The registry now names another Coordinator: the old wake is not redirected.
  f.bindings.splice(2, 1, { thread: "team-ffffffffffffffffffffffffffffffff", project, role: "Coordinator" });
  clock = schedule().due_at;
  await wake.checkReadbacks();
  assert.equal(f.t3.sends.length, 5);
  assert.equal(f.rows()[0].status, "denied");
  assert.equal(schedule(), undefined);
  assert.equal(f.deliveries().at(-1).outcome, "missed:recipient-changed");
  const report = completionWakeReport(f.db);
  assert.deepEqual(report.kinds, { live: { "missed:recipient-changed": 1 } });
  assert.equal(report.open[0].run, f.rows()[0].run);
  assert.equal(report.open[0].sends, 5);
});

test("a declined send is recorded as missed and is not retried", async t => {
  const f = setup(t);
  t.after(() => f.db.close());
  const wake = f.make();
  await liveCompletion(f, wake, { mode: () => "decline" });
  assert.equal(f.rows()[0].status, "denied");
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM completion_shell_readbacks").get().n, 0);
  assert.equal(f.deliveries().at(-1).outcome, "missed:declined");
  await wake.checkReadbacks();
  assert.equal(f.t3.sends.length, 1);
});

test("a transient non-reject Failure exit leaves the row uncertain and retried (#412)", async t => {
  for (const mode of ["server-exit", "server-die"]) {
    const f = setup(t);
    t.after(() => f.db.close());
    const wake = f.make();
    await liveCompletion(f, wake, { mode: () => mode });
    assert.equal(f.rows()[0].status, "uncertain", mode);
    assert.equal(f.deliveries().filter(d => d.outcome === "missed:declined").length, 0, mode);
    await wake.checkReadbacks();
    assert.ok(f.t3.sends.length >= 1, mode);
  }
});

test("redelivery survives reopening the outbox and a different message under the wake's ID is not overwritten", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-reopen-"));
  const path = join(directory, "outbox.db");
  const first = new DatabaseSync(path), second = new DatabaseSync(path);
  t.after(() => { first.close(); second.close(); rmSync(directory, { recursive: true, force: true }); });
  const f = setup(t, { db: first });
  const w1 = f.make();
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  await liveCompletion(f, w1, { mode: () => "drop" });
  w1.stop();
  const f2 = setup(t, { db: second, t3: f.t3 });
  const w2 = f2.make();
  await w2.ingest(snapshot([shellThread(writer, "completed", { latestRunId: f.rows()[0].run }), shellThread(coordinator, "idle")], 5));
  f.t3.views.get(coordinator).messages = [{ id: f.rows()[0].command_id, threadId: coordinator, role: "user", text: "competing body" }];
  clock = dueAt(f2);
  await w2.checkReadbacks();
  assert.equal(f.t3.sends.length, 1);
  assert.equal(f2.rows()[0].status, "denied");
  assert.equal(f2.deliveries().at(-1).outcome, "missed:message-conflict");
});

test("rows scheduled before redelivery and uncertain legacy rows are never resent", async t => {
  const f = setup(t);
  t.after(() => f.db.close());
  const wake = f.make();
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  await liveCompletion(f, wake, { mode: () => "drop" });
  f.db.exec("UPDATE completion_shell_readbacks SET redeliver = 0");
  for (let n = 0; n < 3; n++) {
    clock = dueAt(f) ?? clock + 600_000;
    await wake.checkReadbacks();
  }
  assert.equal(f.t3.sends.length, 1);
  assert.equal(f.rows()[0].status, "uncertain");
  // A pre-ledger uncertain row is reported as unconfirmed legacy, not as delivered.
  f.db.exec("DELETE FROM completion_shell_ledger");
  assert.deepEqual(completionWakeReport(f.db).legacy, { uncertain: 1, pending: 0 });
});

test("upgrading an outbox keeps the trigger name and leaves exhausted legacy rows alone", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  // The schema an earlier release left behind, with one exhausted uncertain row.
  db.exec(`CREATE TABLE completion_shell_readbacks (command_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL, due_at INTEGER NOT NULL);
    INSERT INTO completion_shell_readbacks VALUES ('command:completion-candidate:legacy', 2, 1)`);
  setup(t, { db }).make().stop();
  const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%schedule%'").all();
  assert.deepEqual(triggers.map(row => row.name), ["completion_shell_schedule_readback"]);
  assert.deepEqual({ ...db.prepare("SELECT attempts, redeliver FROM completion_shell_readbacks").get() }, { attempts: 2, redeliver: 0 });
  setup(t, { db }).make().stop();
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%schedule%'").get().n, 1);
});

function delegateFixture(t, { parent = coordinator, nativeReport = false, finishedAgo = 31_000, id = delegate } = {}) {
  const f = setup(t);
  t.after(() => f.db.close());
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const wake = f.make();
  // The watcher started well before this delegate ran.
  clock += 600_000;
  const run = `run:thread:${encodeURIComponent(id)}:ordinal:1`;
  const requested = clock - 120_000, completed = clock - finishedAgo;
  const lineage = { relationshipToParent: "subagent", parentThreadId: parent, rootThreadId: coordinator };
  const forkedFrom = id === delegate ? { type: "node", nodeId: delegateNode } : null;
  f.t3.view(id, { thread: { id, projectId: project, lineage, forkedFrom },
    runs: [runOf(id, run, "completed", requested, completed)] });
  if (parent !== coordinator) f.t3.view(parent);
  if (nativeReport) f.t3.views.get(parent).messages.push({ id: "native-report", threadId: parent, role: "user",
    createdAt: iso(completed + 8_000), text: "Delegated task finished.",
    delegatedCompletion: { parentRunId: "parent-run", generation: 1, taskIds: [delegateNode] } });
  const threads = [shellThread(coordinator, "idle"), shellThread(writer, "idle", { latestRunId: null }),
    shellThread(id, "completed", { lineage, forkedFrom, latestRunId: run, latestRunRequestedAt: iso(requested), latestRunCompletedAt: iso(completed) })];
  return { ...f, wake, run, threads, advance: ms => { clock += ms; }, time: () => clock };
}

test("a delegate run of the Coordinator wakes it after the grace period when T3's own report is missing", async t => {
  const f = delegateFixture(t, { finishedAgo: 20_000 });
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.checkReadbacks(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0, "within the grace period the child is not staged");
  assert.deepEqual(f.rows(), []);
  f.advance(10_001);
  await f.wake.checkReadbacks(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 1);
  const [sent] = f.t3.sends;
  assert.equal(sent.threadId, coordinator);
  assert.match(sent.text, /^A delegated task run completed under a registered lane/);
  assert.ok(sent.text.includes(`Parent lane t3-thread://v2/${environment}/${coordinator}`));
  assert.ok(sent.text.includes(`Delegated thread ID ${JSON.stringify(delegate)}`));
  assert.ok(sent.text.includes(`Run ID ${JSON.stringify(f.run)}`));
  assert.equal(f.rows()[0].status, "accepted");
  const entry = f.deliveries().at(-1);
  assert.deepEqual([entry.outcome, entry.kind], ["delivered", "delegate"]);
  assert.ok(entry.latencyMs <= threeMinutes);
  await f.wake.sweep(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 1, "the outbox row dedupes later sweeps");
});

test("a delegate already reported natively to its Coordinator produces no wake", async t => {
  const f = delegateFixture(t, { nativeReport: true });
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.sweep(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0);
  assert.equal(f.rows()[0].status, "denied");
  assert.equal(f.deliveries().at(-1).outcome, "native-delivered");
  await f.wake.sweep(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0);
});

test("a delegate of a registered Writer wakes the Coordinator only when the Writer missed T3's report", async t => {
  for (const nativeReport of [false, true]) {
    await t.test(nativeReport ? "reported" : "missing", async t => {
      const f = delegateFixture(t, { parent: writer, nativeReport });
      await f.wake.ingest(snapshot(f.threads));
      await f.wake.sweep(); await f.wake.idle();
      assert.equal(f.t3.sends.length, nativeReport ? 0 : 1);
      if (!nativeReport) {
        assert.equal(f.t3.sends[0].threadId, coordinator);
        assert.ok(f.t3.sends[0].text.includes(`Parent lane t3-thread://v2/${environment}/${writer}`));
      }
    });
  }
});

test("a native in-run subagent without a delegate task is not a delegate wake", async t => {
  const native = delegateFixture(t, { id: "subagent-local-1" });
  await native.wake.ingest(snapshot(native.threads));
  await native.wake.sweep(); await native.wake.idle();
  assert.deepEqual(native.rows(), []);
});

test("a delegate of an unregistered parent is not a delegate wake", async t => {
  const orphan = delegateFixture(t, { parent: "team-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" });
  orphan.t3.view("team-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
  const reads = [];
  orphan.t3.control.delay = request => { reads.push(request.payload.threadId); };
  await orphan.wake.ingest(snapshot([...orphan.threads, shellThread("team-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "idle")]));
  await orphan.wake.sweep(); await orphan.wake.idle();
  await orphan.wake.checkReadbacks(); await orphan.wake.idle();
  assert.deepEqual(orphan.rows(), []);
  assert.ok(!reads.includes(delegate), "the run-task read is limited to routed delegates");
});

const repo = "huntergdavis/poolrad-decomp";
const headA = "a".repeat(40), headB = "b".repeat(40);
const author = "team-f785c314f6b65ddb8b3501329b37fa32";
const reviewers = ["team-11111111111111111111111111111111", "team-22222222222222222222222222222222"];

function readiness(t, directory) {
  const dbPath = join(directory, "merge.db");
  const broker = createMergeBroker({ dbPath });
  t.after(() => broker.close());
  // Exact-head check runs and commit statuses, as the broker reads them.
  const github = { head: headA, status: "in_progress", conclusion: null, statuses: [], reads: 0 };
  const eventSources = {
    repos: [{ project, repo }], units: [],
    readers: {
      async github(endpoint) {
        if (endpoint.includes("/pulls?")) return [{ number: 2165, state: "open", head: { sha: github.head } }];
        if (endpoint.includes("/check-suites?"))
          return { total_count: 1, check_suites: [{ head_sha: github.head, status: github.status, conclusion: github.conclusion }] };
        assert.ok(endpoint.includes(`/commits/${github.head}/`), endpoint);
        github.reads++;
        if (endpoint.includes("/check-runs?filter=latest&"))
          return { total_count: 1, check_runs: [{ name: "test", status: github.status, conclusion: github.conclusion }] };
        assert.match(endpoint, /\/status\?/);
        return { state: "success", total_count: github.statuses.length, statuses: github.statuses };
      },
    },
    readiness: mergeReadiness(dbPath),
  };
  const record = (head, index, verdict = "PASS", findings) =>
    broker.verdict({ repo, pr: 2165, head, verdict, reviewer: reviewers[index], author, findings });
  return { github, eventSources, record };
}

async function eventSweep(wake) { await wake.sweep(); await wake.idle(); }
const readyNotices = f => f.t3.sends.filter(send => /^CI is green and the required verdicts are recorded/.test(send.text));

test("exact-head readiness wakes once when the verdicts are recorded before CI turns green", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-ready-a-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const r = readiness(t, directory);
  const f = setup(t, { eventSources: r.eventSources });
  t.after(() => f.db.close());
  const wake = f.make();
  await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
  await eventSweep(wake);
  await r.record(headA, 0);
  await r.record(headA, 1);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0, "CI is still running");
  Object.assign(r.github, { status: "completed", conclusion: "success" });
  await eventSweep(wake);
  assert.deepEqual(f.t3.sends.map(send => send.text.split("\n")[0]), [
    "Completed CI for a watched pull request head.",
    "CI is green and the required verdicts are recorded at this pull request head. Inspect it, then run broker accept if it is still eligible. This notice is not an acceptance.",
  ]);
  const [ready] = readyNotices(f);
  assert.ok(ready.text.includes(`Pull request https://github.com/${repo}/pull/2165\nHead ${headA}\nRecorded PASS verdict IDs 1, 2`));
  assert.equal(ready.threadId, coordinator);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 1);
  assert.equal(f.deliveries().at(-1).kind, "ready");
});

test("exact-head readiness wakes once when CI turns green before the verdicts, across a reopened outbox", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-ready-b-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const r = readiness(t, directory);
  const outbox = join(directory, "outbox.db");
  const db = new DatabaseSync(outbox);
  const f = setup(t, { db, eventSources: r.eventSources });
  t.after(() => db.close());
  const wake = f.make();
  await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
  Object.assign(r.github, { status: "completed", conclusion: "success" });
  await eventSweep(wake);
  assert.equal(f.t3.sends.length, 1, "CI notice only");
  await r.record(headA, 0);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0, "one PASS is not enough");
  await r.record(headB, 1);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0, "a PASS at another head does not count");
  await r.record(headA, 1);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 1);
  wake.stop();
  const reopened = new DatabaseSync(outbox);
  t.after(() => reopened.close());
  const again = setup(t, { db: reopened, eventSources: r.eventSources, t3: f.t3 }).make();
  await again.ingest(snapshot([shellThread(coordinator, "idle")]));
  await eventSweep(again);
  assert.equal(readyNotices(f).length, 1, "the ready notice dedupes across restarts");
});

test("a blocking HOLD, failed CI or a new head withholds readiness", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-ready-c-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const r = readiness(t, directory);
  const f = setup(t, { eventSources: r.eventSources });
  t.after(() => f.db.close());
  const wake = f.make();
  await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
  Object.assign(r.github, { status: "completed", conclusion: "failure" });
  await r.record(headA, 0);
  await r.record(headA, 1);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0, "failed CI is not green");
  Object.assign(r.github, { head: headB, status: "completed", conclusion: "success" });
  await r.record(headB, 0);
  await r.record(headB, 1, "HOLD", ["BLOCKER: reproduced regression"]);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0, "a blocking HOLD at the head");
  await r.record(headB, 1, "PASS");
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 1, "the reviewer's latest PASS replaces the HOLD");
  assert.ok(readyNotices(f)[0].text.includes(`Head ${headB}\nRecorded PASS verdict IDs 3, 5`));
});

test("without a verdict reader, readiness is not configured and no ready notice is sent", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-ready-d-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const r = readiness(t, directory);
  delete r.eventSources.readiness;
  const f = setup(t, { eventSources: r.eventSources });
  t.after(() => f.db.close());
  const wake = f.make();
  await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
  Object.assign(r.github, { status: "completed", conclusion: "success" });
  await r.record(headA, 0);
  await r.record(headA, 1);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0);
  assert.equal(f.t3.sends.length, 1);
});

test("the delivery report counts outcomes and latency per kind", async t => {
  const f = setup(t);
  t.after(() => f.db.close());
  const wake = f.make();
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  await liveCompletion(f, wake, { mode: (_payload, n) => n === 1 ? "drop" : "ok" });
  clock = dueAt(f);
  await wake.checkReadbacks();
  const report = completionWakeReport(f.db);
  assert.deepEqual(report.kinds, { live: { redelivered: 1 } });
  assert.equal(report.latency.live.count, 1);
  assert.ok(report.latency.live.maxMs >= 20_000 && report.latency.live.maxMs < threeMinutes, JSON.stringify(report.latency));
  assert.deepEqual(report.open, []);
  assert.equal(f.ledger()[0].sends, 2);
});

test("a per-request window lets the final send confirm after slow projection reads", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "synthetic-ticket" }));
  const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  t.after(() => Object.defineProperty(globalThis, "WebSocket", original));
  const pending = [];
  function SlowSocket() {
    const socket = {
      close() {},
      send(raw) {
        const frame = JSON.parse(raw);
        const value = frame.tag === "server.getConfig" ? { environment: { environmentId: environment } }
          : frame.tag === "orchestration.dispatchCommand" ? { sequence: 7 } : { thread: { id: "x" } };
        // Every reply arrives 10 s after its request, under a 15 s window.
        pending.push(() => socket.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value } }) }));
      },
    };
    queueMicrotask(() => socket.onopen?.());
    return socket;
  }
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: SlowSocket });
  const requests = () => [projection("a"), projection("b"), { tag: "orchestration.dispatchCommand", payload: {} }];
  const projection = threadId => ({ tag: "orchestration.getThreadProjection", payload: { threadId } });
  async function run(options) {
    const result = t3SocketRequests(new URL("http://127.0.0.1:3773"), undefined, environment, requests(),
      { bearerToken: "synthetic", timeoutMs: 15_000, ...options });
    result.catch(() => {});
    for (let n = 0; n < 4; n++) {
      for (let wait = 0; wait < 20 && !pending.length; wait++) await null;
      t.mock.timers.tick(10_000);
      pending.shift()?.();
      await null;
    }
    return result;
  }
  await assert.rejects(run({}), /did not confirm/, "one window for the whole exchange expires before the send");
  pending.length = 0;
  const values = await run({ requestTimeoutMs: 15_000 });
  assert.deepEqual(values.at(-1), { sequence: 7 });
});

// Bounded timing proof for delegate wakes (#405 review B). Every RPC takes 14.9 s, just
// inside its 15 s window, the delegate's grace ends 1 ms after a scan tick, and the
// first send is lost. The successful send must still commit within three minutes.
for (const parentRole of ["Coordinator", "Writer"]) {
  test(`delegate wake worst case with a ${parentRole} parent commits within three minutes`, async t => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
    const boot = Date.now();
    const f = setup(t);
    t.after(() => f.db.close());
    const parent = parentRole === "Coordinator" ? coordinator : writer;
    if (parent === writer) f.t3.view(writer);
    const run = `run:thread:${encodeURIComponent(delegate)}:ordinal:1`;
    const lineage = { relationshipToParent: "subagent", parentThreadId: parent, rootThreadId: coordinator };
    const forkedFrom = { type: "node", nodeId: delegateNode };
    let completed;
    const child = status => shellThread(delegate, status, { lineage, forkedFrom, latestRunId: run,
      latestRunRequestedAt: iso(boot), ...(status === "completed" ? { latestRunCompletedAt: iso(completed) } : {}) });
    f.t3.view(delegate, { thread: { id: delegate, projectId: project, lineage, forkedFrom } });
    const childReads = [];
    f.t3.control.delay = request => {
      if (request.payload.threadId === delegate) childReads.push(Date.now());
      return new Promise(resolve => setTimeout(resolve, 14_900));
    };
    f.t3.control.mode = (_payload, n) => n === 1 ? "drop" : "ok";
    const wake = f.make(), stop = new AbortController();
    // Record the 15 s scan ticks so the run can end in their worst phase.
    const ticks = [], scan = wake.checkReadbacks;
    wake.checkReadbacks = () => { ticks.push(Date.now()); return scan(); };
    let receive;
    const task = followCompletionShell({ wake, signal: stop.signal, log: () => {},
      subscribe(onItems, signal) {
        receive = onItems;
        onItems(snapshot([child("running"), shellThread(coordinator, "idle"), shellThread(writer, "idle", { latestRunId: null })]));
        return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      },
    });
    const flush = async () => { for (let n = 0; n < 8; n++) await new Promise(resolve => setImmediate(resolve)); };
    try {
      await flush();
      while (!ticks.length) { t.mock.timers.tick(100); await flush(); }
      // The run ends one 100 ms step after a tick, so its 30 s grace ends just after a
      // later tick and staging waits a further 15 s. All delays are 100 ms multiples.
      t.mock.timers.tick(100);
      await flush();
      completed = Date.now();
      // #413 (7): the run carries its exact task, read once during the grace period.
      f.t3.views.get(delegate).runs = [{ ...runOf(delegate, run, "completed", boot, completed), delegatedTaskId: delegateNode }];
      receive(update(child("completed"), 2));
      await flush();
      while (!f.t3.commits.length && Date.now() - completed <= threeMinutes) {
        t.mock.timers.tick(100);
        await flush();
      }
      assert.equal(f.t3.sends.length, 2, "one lost send and one redelivery");
      assert.deepEqual(f.t3.sends[1], f.t3.sends[0]);
      assert.equal(f.t3.commits.length, 1);
      const elapsed = f.t3.commits[0].at - completed;
      t.diagnostic(`committed ${elapsed} ms after the run ended`);
      assert.ok(elapsed <= threeMinutes, `committed ${elapsed} ms after the delegate run ended`);
      // Staged 44,900 ms after the run ended. Coordinator parent: one 14.9 s read, a lost
      // send, redelivery due 20 s after the claim and taken at the next 15 s tick, one read
      // and the resend: 119,700 ms. A Writer parent adds one 14.9 s read per attempt: 149,600 ms.
      assert.equal(elapsed, parent === coordinator ? 119_700 : 149_600);
      // The run's task was read once, inside the grace period: the send path added no read.
      assert.equal(childReads.length, 1);
      assert.ok(childReads[0] - completed < 30_000, `read ${childReads[0] - completed} ms after the run ended`);
    } finally {
      stop.abort();
      t.mock.timers.tick(30_000);
      await flush();
      await task;
    }
  });
}

test("same-head CI reruns are read live: failure then success wakes, success then failure does not", async t => {
  for (const [first, latest, wakes] of [["failure", "success", 1], ["success", "failure", 0]]) {
    const directory = mkdtempSync(join(tmpdir(), "completion-405-rerun-"));
    const r = readiness(t, directory);
    const f = setup(t, { eventSources: r.eventSources });
    const wake = f.make();
    await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
    Object.assign(r.github, { status: "completed", conclusion: first });
    await eventSweep(wake);
    Object.assign(r.github, { conclusion: latest });
    await r.record(headA, 0);
    await r.record(headA, 1);
    for (let n = 0; n < 3; n++) await eventSweep(wake);
    assert.equal(readyNotices(f).length, wakes, `${first} -> ${latest}`);
    wake.stop();
    f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("readiness follows the broker's check semantics: pending or failing statuses and absent check runs withhold it", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-status-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const r = readiness(t, directory);
  const f = setup(t, { eventSources: r.eventSources });
  t.after(() => f.db.close());
  const wake = f.make();
  await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
  Object.assign(r.github, { status: "completed", conclusion: "success", statuses: [{ context: "deploy", state: "pending" }] });
  await r.record(headA, 0);
  await r.record(headA, 1);
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0, "pending commit status");
  r.github.statuses = [{ context: "deploy", state: "error" }];
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0, "failing commit status");
  Object.assign(r.github, { status: "completed", conclusion: "skipped", statuses: [] });
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0, "skipped is not success");
  r.github.conclusion = "success";
  r.github.statuses = [{ context: "deploy", state: "success" }];
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 1);
});

test("a ready notice superseded before any send requalifies with current verdict IDs", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-revive-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const r = readiness(t, directory);
  const real = r.eventSources.readiness;
  let withdrawn = false, calls = 0;
  // Verdicts qualify at offer time, then read as not eligible right before the send.
  r.eventSources.readiness = (...args) => (withdrawn && ++calls === 2 ? null : real(...args));
  const f = setup(t, { eventSources: r.eventSources });
  t.after(() => f.db.close());
  const wake = f.make();
  await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
  Object.assign(r.github, { status: "completed", conclusion: "success" });
  await r.record(headA, 0);
  await r.record(headA, 1);
  withdrawn = true;
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 0);
  assert.equal(f.ledger().find(row => row.kind === "ready").outcome, "missed:superseded");
  assert.equal(f.ledger().find(row => row.kind === "ready").sends, 0);
  withdrawn = false;
  await r.record(headA, 0);
  await eventSweep(wake);
  const notices = readyNotices(f);
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("Recorded PASS verdict IDs 2, 3"), "a never-sent row carries the current IDs");
  assert.ok(f.deliveries().some(entry => entry.outcome === "revived" && entry.sends === 0));
});

test("a ready notice superseded after a possibly committed send requalifies with its exact command and text", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-revive-sent-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const r = readiness(t, directory);
  const f = setup(t, { eventSources: r.eventSources });
  t.after(() => f.db.close());
  const wake = f.make();
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
  Object.assign(r.github, { status: "completed", conclusion: "success" });
  await r.record(headA, 0);
  await r.record(headA, 1);
  // The send commits in T3 but its confirmation is lost; the message is not yet visible.
  f.t3.control.mode = payload => /^CI is green/.test(payload.text) ? "lose" : "ok";
  await eventSweep(wake);
  const [first] = readyNotices(f);
  const committed = f.t3.views.get(coordinator).messages.filter(m => m.id === first.messageId);
  f.t3.views.get(coordinator).messages = f.t3.views.get(coordinator).messages.filter(m => m.id !== first.messageId);
  // A blocking HOLD now supersedes the uncertain row at its redelivery.
  await r.record(headA, 1, "HOLD", ["BLOCKER: regression"]);
  clock = dueAt(f);
  await wake.checkReadbacks();
  assert.equal(f.ledger().find(row => row.kind === "ready").outcome, "missed:superseded");
  f.t3.control.mode = () => "ok";
  await r.record(headA, 1, "PASS");
  await eventSweep(wake);
  const notices = readyNotices(f);
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[1], notices[0], "same command, message ID and text as the possibly committed send");
  assert.equal(f.t3.receipts.size, 2, "the CI notice and one ready receipt; the resend replayed");
  f.t3.views.get(coordinator).messages.push(...committed);
  assert.equal(f.t3.delivered(first.messageId).length, 1);
  assert.equal(f.rows().find(row => row.source === "event:ready").status, "accepted");
});

test("broker evidence with more than fifty PASS verdict IDs still wakes the Coordinator", async t => {
  const directory = mkdtempSync(join(tmpdir(), "completion-405-many-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const r = readiness(t, directory);
  r.eventSources.readiness = () => Array.from({ length: 51 }, (_, index) => index + 1);
  const f = setup(t, { eventSources: r.eventSources });
  t.after(() => f.db.close());
  const wake = f.make();
  await wake.ingest(snapshot([shellThread(coordinator, "idle")]));
  Object.assign(r.github, { status: "completed", conclusion: "success" });
  await eventSweep(wake);
  assert.equal(readyNotices(f).length, 1);
  assert.ok(readyNotices(f)[0].text.endsWith("Recorded PASS verdict IDs " + Array.from({ length: 51 }, (_, i) => i + 1).join(", ")));
});

// Review A (#411, verdict 936): when the parent already read the result in-run, T3 marks
// the task acknowledged and sends no report message. That must suppress the fallback too.
for (const state of ["acknowledged", "delivered", "disposed", "pending", "claimed"]) {
  test(`a delegate whose parent task record is ${state} ${["pending", "claimed"].includes(state) ? "still wakes" : "produces no wake"}`, async t => {
    const f = delegateFixture(t);
    f.t3.views.get(coordinator).subagents = [{ id: delegateNode, threadId: coordinator, childThreadId: delegate,
      origin: "app_owned", status: "completed", completionDelivery: { state, observedByRunId: "run:parent:1" } }];
    await f.wake.ingest(snapshot(f.threads));
    await f.wake.checkReadbacks(); await f.wake.idle();
    const suppressed = !["pending", "claimed"].includes(state);
    assert.equal(f.t3.sends.length, suppressed ? 0 : 1);
    assert.equal(f.deliveries().at(-1).outcome, suppressed ? "native-delivered" : "delivered");
  });
}

test("a task record for another delegate or another parent does not suppress the wake", async t => {
  const f = delegateFixture(t, { parent: writer });
  f.t3.views.get(writer).subagents = [
    { id: delegateNode + "-other", threadId: writer, completionDelivery: { state: "acknowledged" } },
    { id: delegateNode, threadId: coordinator, completionDelivery: { state: "acknowledged" } },
    { id: delegateNode, threadId: writer, childThreadId: "thread:delegated-task:other", completionDelivery: { state: "delivered" } },
  ];
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.checkReadbacks(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 1);
});

test("live Writer completion worst case with 14.9 s RPCs and a lost send commits within 95 s", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
  const f = setup(t);
  t.after(() => f.db.close());
  const run = `run:thread:${writer}:ordinal:716`;
  const lane = f.t3.view(writer, { runs: [runOf(writer, run, "running", Date.now())] });
  f.t3.control.delay = () => new Promise(resolve => setTimeout(resolve, 14_900));
  f.t3.control.mode = (_payload, n) => n === 1 ? "drop" : "ok";
  const wake = f.make(), stop = new AbortController();
  const ticks = [], scan = wake.checkReadbacks;
  wake.checkReadbacks = () => { ticks.push(Date.now()); return scan(); };
  let receive;
  const task = followCompletionShell({ wake, signal: stop.signal, log: () => {},
    subscribe(onItems, signal) {
      receive = onItems;
      onItems(snapshot([shellThread(writer, "running", { latestRunId: run }), shellThread(coordinator, "idle")]));
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  const flush = async () => { for (let n = 0; n < 8; n++) await new Promise(resolve => setImmediate(resolve)); };
  try {
    await flush();
    while (!ticks.length) { t.mock.timers.tick(100); await flush(); }
    t.mock.timers.tick(100);
    await flush();
    const completed = Date.now();
    lane.runs = [runOf(writer, run, "completed", completed - 60_000, completed)];
    lane.messages = [resultMessage(writer, run, completed)];
    receive(update(shellThread(writer, "completed", { latestRunId: run, latestRunCompletedAt: iso(completed) }), 2));
    await flush();
    while (!f.t3.commits.length && Date.now() - completed <= threeMinutes) { t.mock.timers.tick(100); await flush(); }
    assert.equal(f.t3.sends.length, 2);
    const elapsed = f.t3.commits[0].at - completed;
    t.diagnostic(`committed ${elapsed} ms after the run ended`);
    assert.ok(elapsed <= 95_000, `committed at ${elapsed} ms`);
  } finally {
    stop.abort();
    // Let any held 14.9 s fixture RPC finish so the aborted watcher can drain.
    t.mock.timers.tick(30_000);
    await flush();
    await task;
  }
});

// Shell-missed lane completions with ten registered lanes whose projection reads each take
// 14.9 s (#405 coordinator follow-up). Neither path waits for the serial 90 s safety sweep.
const tenLanes = Array.from({ length: 10 }, (_, n) => `team-${String(n).padStart(32, "a")}`);
function slowLanes(t) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
  const bindings = [...tenLanes.map((thread, n) => ({ thread, project, role: n % 2 ? "Reviewer 1" : "Worker" })),
    { thread: coordinator, project, role: "Coordinator" }];
  const f = setup(t, { bindings });
  t.after(() => f.db.close());
  for (const lane of tenLanes) f.t3.view(lane);
  f.t3.control.delay = () => new Promise(resolve => setTimeout(resolve, 14_900));
  f.t3.control.mode = (_payload, n) => n === 1 ? "drop" : "ok";
  const reads = [];
  const exchange = f.t3.exchange;
  f.t3.exchange = (env, requests, signal) => {
    for (const request of requests) if (request.tag === "orchestration.getThreadProjection") reads.push(request.payload.threadId);
    return exchange(env, requests, signal);
  };
  const flush = async () => { for (let n = 0; n < 8; n++) await new Promise(resolve => setImmediate(resolve)); };
  return { ...f, reads, flush };
}
async function runWatcher(t, f, threads, body) {
  const wake = createCompletionWake({ db: f.db, environment, allowedProjects: new Set([project]),
    exchange: (...args) => f.t3.exchange(...args), readRoles: () => f.bindings, withRoles: (_env, commit) => commit(f.bindings),
    log: () => {}, now: () => Date.now() });
  const stop = new AbortController();
  let receive;
  const task = followCompletionShell({ wake, signal: stop.signal, log: () => {},
    subscribe(onItems, signal) {
      receive = onItems;
      onItems(snapshot(threads));
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  try {
    await f.flush();
    await body(items => receive(items));
  } finally {
    stop.abort();
    for (let n = 0; n < 12; n++) { t.mock.timers.tick(15_000); await f.flush(); }
    await task;
  }
}
const advanceUntil = async (t, f, done, limit) => {
  const start = Date.now();
  while (!done() && Date.now() - start <= limit) { t.mock.timers.tick(100); await f.flush(); }
};

test("a coalesced completion among ten slow lanes commits within 95 s while the safety sweep is still reading", async t => {
  const f = slowLanes(t);
  const lane = tenLanes[7], run = `run:thread:${lane}:ordinal:5`;
  await runWatcher(t, f, [...tenLanes.map(id => shellThread(id, "idle", { latestRunId: null })), shellThread(coordinator, "idle")], async receive => {
    t.mock.timers.tick(1_000);
    await f.flush();
    assert.ok(f.reads.length >= 1, "the baseline safety sweep is reading lanes serially");
    const completed = Date.now();
    f.t3.views.get(lane).runs = [runOf(lane, run, "completed", completed - 60_000, completed)];
    receive(update(shellThread(lane, "completed", { latestRunId: run, latestRunCompletedAt: iso(completed) }), 2));
    await f.flush();
    await advanceUntil(t, f, () => f.t3.commits.length, threeMinutes);
    const elapsed = f.t3.commits[0].at - completed;
    t.diagnostic(`committed ${elapsed} ms after the run ended; ${f.reads.length} projection reads so far`);
    assert.equal(f.t3.sends.length, 2, "one lost send and one redelivery");
    assert.ok(elapsed <= 95_000, `committed at ${elapsed} ms`);
  });
});

test("an obscured run among ten slow, obscured lanes commits within 125 s: the scan reads all lanes at once", async t => {
  const f = slowLanes(t);
  const runs = tenLanes.map(lane => `run:thread:${lane}:ordinal:9`);
  for (const [n, lane] of tenLanes.entries()) f.t3.views.get(lane).runs = [runOf(lane, runs[n], "running", Date.now() - 1_000)];
  await runWatcher(t, f, [...tenLanes.map((id, n) => shellThread(id, "running", { latestRunId: runs[n] })), shellThread(coordinator, "idle")], async receive => {
    // Each lane's queued follow-up replaces its running run in the shell.
    for (const [n, lane] of tenLanes.entries())
      receive(update(shellThread(lane, "running", { latestRunId: runs[n] + "-follow-up" }), 2 + n));
    await f.flush();
    // One obscured run ends 100 ms after a scan tick; the shell never shows it.
    const ticks = f.reads.length;
    await advanceUntil(t, f, () => f.reads.length > ticks + 9, 30_000);
    t.mock.timers.tick(100);
    const completed = Date.now();
    f.t3.views.get(tenLanes[3]).runs = [runOf(tenLanes[3], runs[3], "completed", completed - 60_000, completed),
      runOf(tenLanes[3], runs[3] + "-follow-up", "running", completed - 30_000)];
    await advanceUntil(t, f, () => f.t3.commits.length, threeMinutes);
    const elapsed = f.t3.commits[0].at - completed;
    t.diagnostic(`committed ${elapsed} ms after the obscured run ended`);
    assert.equal(f.t3.sends.length, 2);
    assert.match(f.t3.sends[0].text, new RegExp(`Lane t3-thread://v2/${environment}/${tenLanes[3]}\\nRun ID "${runs[3]}"`));
    assert.ok(elapsed <= 125_000, `committed at ${elapsed} ms`);
  });
});

// #411 reviews 939/940 (VP: BLOCKER). A follow-up run on a finished delegate child gets
// its own task record (same childThreadId, new ID); forkedFrom still names the original
// task. The run's own task decides suppression, in both directions and for both parents.
const followNode = `node:delegated-task:command%3Amcp%3A${uuid(9)}%3Asend%3A${uuid(10)}`;
const heldNode = `node:delegated-task:command%3Amcp%3A${uuid(11)}%3Asend%3A${uuid(12)}`;
function followUp(t, { parent, original = "delivered", follow, startedAt = true, report = false, laterFollow = false,
  originalReport = false, held, childUnreadable = false }) {
  const f = delegateFixture(t, { parent });
  const now = f.time();
  const ended = Date.parse(f.threads[2].latestRunCompletedAt);
  const record = (id, state, started) => ({ id, threadId: parent, childThreadId: delegate, origin: "app_owned",
    status: "completed", ...(startedAt ? { startedAt: iso(started) } : {}), completionDelivery: { state, observedByRunId: null } });
  let threads = f.threads;
  if (laterFollow) {
    // The original run is the one being woken; a follow-up started only after it ended.
    f.t3.views.get(parent).subagents = [record(delegateNode, original, now - 120_000), record(followNode, follow, ended + 5_000)];
  } else {
    const run2 = f.run.replace(/ordinal:1$/, "ordinal:2"), req2 = now - 100_000, done2 = now - 40_000;
    f.t3.views.get(delegate).runs.push({ ...runOf(delegate, run2, "completed", req2, done2), delegatedTaskId: followNode });
    f.t3.views.get(parent).subagents = [record(delegateNode, original, now - 300_000), record(followNode, follow, req2)];
    if (report) f.t3.views.get(parent).messages.push({ id: "native-followup", threadId: parent, role: "user",
      createdAt: iso(done2 + 8_000), text: "Delegated task finished.",
      delegatedCompletion: { parentRunId: "parent-run", generation: 2, taskIds: [followNode] } });
    // #413 (6): the original task's own report, posted after this follow-up run was requested.
    if (originalReport) f.t3.views.get(parent).messages.push({ id: "native-original", threadId: parent, role: "user",
      createdAt: iso(req2 + 10_000), text: "Delegated task finished.",
      delegatedCompletion: { parentRunId: "parent-run", generation: 1, taskIds: [delegateNode] } });
    // #413 (7): a newer held-queue follow-up created while this run was still running.
    if (held) f.t3.views.get(parent).subagents.push(record(heldNode, held, done2 - 10_000));
    if (childUnreadable) f.t3.control.delay = request => {
      if (request.tag === "orchestration.getThreadProjection" && request.payload.threadId === delegate)
        throw new Error("T3 connection closed before confirmation.");
    };
    threads = f.threads.map(thread => thread.id !== delegate ? thread
      : { ...thread, latestRunId: run2, latestRunRequestedAt: iso(req2), latestRunCompletedAt: iso(done2) });
  }
  return { ...f, threads };
}
for (const parentRole of ["Coordinator", "Writer"]) {
  const parent = parentRole === "Coordinator" ? coordinator : writer;
  for (const [name, options, wakes] of [
    ["original acknowledged, follow-up pending, no report", { original: "acknowledged", follow: "pending" }, true],
    ["original delivered, follow-up pending, no report", { original: "delivered", follow: "pending" }, true],
    ["original delivered, follow-up record without a start time (review probes)", { original: "delivered", follow: "pending", startedAt: false }, true],
    ["follow-up acknowledged in-run", { original: "delivered", follow: "acknowledged" }, false],
    ["follow-up reported natively", { original: "delivered", follow: "delivered", report: true }, false],
    ["follow-up reported natively, record still pending", { original: "acknowledged", follow: "pending", report: true }, false],
    ["original run pending, a later follow-up acknowledged", { original: "pending", follow: "acknowledged", laterFollow: true }, true],
    // #413 (8): the original-task rule would wake these (reviewer PROBE2).
    ["original pending, follow-up acknowledged in-run", { original: "pending", follow: "acknowledged" }, false],
    ["original claimed, follow-up acknowledged in-run", { original: "claimed", follow: "acknowledged" }, false],
    // #413 (6): only the resolved task's report counts (reviewer LATE-ORIGINAL).
    ["follow-up pending, a later report for the original task only", { original: "delivered", follow: "pending", originalReport: true }, true],
    // #413 (7): the run's native delegatedTaskId decides over the start-time rule.
    ["run's own task acknowledged, a newer held follow-up pending", { original: "delivered", follow: "acknowledged", held: "pending" }, false],
    ["run's own task pending, a newer held follow-up acknowledged", { original: "delivered", follow: "pending", held: "acknowledged" }, true],
    ["run's own task acknowledged, a newer held follow-up pending, child unreadable (start-time rule)",
      { original: "delivered", follow: "acknowledged", held: "pending", childUnreadable: true }, true],
    // #415 review B: the ambiguous mapping (a record without a start time), without the native task.
    ["ambiguous mapping, child unreadable, no report",
      { original: "delivered", follow: "pending", startedAt: false, childUnreadable: true }, true],
    ["ambiguous mapping, child unreadable, a report for the original task",
      { original: "delivered", follow: "pending", startedAt: false, childUnreadable: true, originalReport: true }, false],
  ]) {
    test(`follow-up delegate (${parentRole} parent): ${name} ${wakes ? "wakes" : "does not wake"}`, async t => {
      const f = followUp(t, { parent, ...options });
      await f.wake.ingest(snapshot(f.threads));
      await f.wake.checkReadbacks(); await f.wake.idle();
      assert.equal(f.t3.sends.length, wakes ? 1 : 0);
      assert.equal(f.deliveries().at(-1).outcome, wakes ? "delivered" : "native-delivered");
      if (wakes) assert.ok(f.t3.sends[0].text.includes(`Parent lane t3-thread://v2/${environment}/${parent}`));
    });
  }
}

// #413: shell staging. A registered lane's ended run named only by the shell, through a
// coalesced update, a failed update or a reconnect baseline, with its end time.
const shellRun = `run:thread:${reviewer}:ordinal:41`;
function shellStaging(t) {
  const f = setup(t);
  t.after(() => f.db.close());
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const reads = [];
  f.t3.control.delay = request => {
    if (request.tag === "orchestration.getThreadProjection") reads.push(request.payload.threadId);
  };
  const wake = f.make();
  clock += 1_000;
  const lane = f.t3.view(reviewer, { runs: [] });
  return { ...f, wake, lane, reads, sourceReads: () => reads.filter(thread => thread === reviewer).length,
    time: () => clock, advance: ms => { clock += ms; } };
}
const idleShell = () => snapshot([shellThread(reviewer, "idle", { latestRunId: null }), shellThread(coordinator, "idle")]);
const endedShell = (status, completed, overrides = {}) => shellThread(reviewer, status,
  { latestRunId: shellRun, latestRunCompletedAt: iso(completed), ...overrides });

for (const [name, change] of [
  ["a delegated-task run", run => ({ ...run, delegatedTaskId: "task-413" })],
  ["a background progress wake", run => ({ ...run, userMessageId: "wake-413" })],
  ["a run owned by another thread", run => ({ ...run, threadId: writer })],
]) {
  test(`a shell-staged run the source projection shows as ${name} settles as missed:ineligible and is not re-read`, async t => {
    const f = shellStaging(t);
    await f.wake.ingest(idleShell());
    const ended = f.time();
    f.lane.runs = [change(runOf(reviewer, shellRun, "completed", ended - 60_000, ended))];
    if (name === "a background progress wake") f.lane.messages = [{ id: "wake-413", threadId: reviewer, role: "user",
      createdAt: iso(ended - 60_000), text: "Background task updated.",
      notification: { outcome: "updated", source: { kind: "background_task" } } }];
    await f.wake.ingest(update(endedShell("completed", ended), 2));
    assert.equal(f.t3.sends.length, 0);
    assert.deepEqual(f.rows().map(row => row.status), ["denied"]);
    assert.deepEqual(f.ledger().map(row => [row.kind, row.outcome, row.sends]), [["shell", "missed:ineligible", 0]]);
    assert.deepEqual(f.deliveries().map(entry => [entry.kind, entry.outcome]), [["shell", "missed:ineligible"]]);
    const reads = f.sourceReads();
    assert.equal(reads, 1);
    // Later drains no longer read the source lane for this row.
    await f.wake.recheck();
    await f.wake.ingest(update(shellThread(reviewer, "completed", { latestRunId: shellRun,
      latestRunCompletedAt: iso(ended), title: "renamed" }), 3));
    await f.wake.checkReadbacks(); await f.wake.idle();
    assert.equal(f.sourceReads(), reads);
    assert.equal(f.t3.sends.length, 0);
    assert.equal(completionWakeReport(f.db).kinds.shell["missed:ineligible"], 1);
  });
}

test("a shell-staged row whose run aged past the sweep window while unreadable settles as missed:ineligible", async t => {
  const f = shellStaging(t);
  await f.wake.ingest(idleShell());
  const ended = f.time();
  // The projection does not show the run yet: the row stays pending.
  await f.wake.ingest(update(endedShell("completed", ended), 2));
  assert.deepEqual(f.rows().map(row => row.status), ["pending"]);
  f.advance(6 * 60 * 60_000 + 1);
  f.lane.runs = [runOf(reviewer, shellRun, "completed", ended - 60_000, ended)];
  await f.wake.recheck();
  assert.equal(f.t3.sends.length, 0);
  assert.deepEqual(f.ledger().map(row => [row.kind, row.outcome]), [["shell", "missed:ineligible"]]);
});

// #413 (9): an end time is required before a refusal is final.
test("a shell-staged run the projection shows ended without an end time stays pending, then is delivered once", async t => {
  const f = shellStaging(t);
  await f.wake.ingest(idleShell());
  const ended = f.time();
  f.lane.runs = [runOf(reviewer, shellRun, "completed", ended - 60_000)];
  await f.wake.ingest(update(endedShell("completed", ended), 2));
  await f.wake.recheck();
  assert.equal(f.t3.sends.length, 0);
  assert.deepEqual(f.rows().map(row => row.status), ["pending"]);
  assert.deepEqual(f.ledger().map(row => row.outcome), [null]);
  f.lane.runs = [runOf(reviewer, shellRun, "completed", ended - 60_000, ended)];
  await f.wake.recheck();
  assert.equal(f.t3.sends.length, 1);
  assert.deepEqual(f.ledger().map(row => [row.kind, row.outcome]), [["shell", "delivered"]]);
});

// #413 (10): the settle needs the active source thread itself, in the row's project.
for (const [name, change] of [
  ["archived", thread => ({ ...thread, archivedAt: iso(Date.now()) })],
  ["another thread", thread => ({ ...thread, id: writer })],
  ["in another project", thread => ({ ...thread, projectId: "project-other" })],
]) {
  test(`a shell-staged row is not settled when the source projection's thread is ${name}`, async t => {
    const f = shellStaging(t);
    await f.wake.ingest(idleShell());
    const ended = f.time();
    f.lane.runs = [runOf(reviewer, shellRun, "completed", ended - 60_000, ended)];
    f.lane.thread = change(f.lane.thread);
    await f.wake.ingest(update(endedShell("completed", ended), 2));
    await f.wake.recheck();
    assert.equal(f.t3.sends.length, 0);
    assert.deepEqual(f.rows().map(row => row.status), ["pending"]);
    assert.deepEqual(f.ledger().map(row => [row.kind, row.outcome]), [["shell", null]]);
  });
}

// #413: a sweep-staged row was eligible when staged. A later refusal settles it only once
// the run is past the sweep window, which no later read can undo; until then it stays pending.
test("a sweep-staged row refused at send stays pending until its run ages past the window, then settles", async t => {
  const f = shellStaging(t);
  await f.wake.ingest(idleShell());
  const ended = f.time();
  f.lane.runs = [runOf(reviewer, shellRun, "completed", ended - 60_000, ended)];
  // The Coordinator's projection is unavailable, so the staged row cannot be sent yet.
  const recipient = f.t3.views.get(coordinator);
  recipient.thread = { ...recipient.thread, archivedAt: iso(ended) };
  await f.wake.sweep(); await f.wake.idle();
  assert.deepEqual(f.ledger().map(row => [row.kind, row.outcome]), [["sweep", null]]);
  delete recipient.thread.archivedAt;
  // Refused for a reason other than age (the shell-kind guard): still pending.
  f.lane.runs = [{ ...runOf(reviewer, shellRun, "completed", ended - 60_000, ended), delegatedTaskId: "task-413" }];
  await f.wake.recheck();
  assert.deepEqual(f.rows().map(row => row.status), ["pending"]);
  assert.deepEqual(f.ledger().map(row => row.outcome), [null]);
  // Past the window, the same refusal is final.
  f.advance(6 * 60 * 60_000 + 1);
  await f.wake.recheck();
  assert.equal(f.t3.sends.length, 0);
  assert.deepEqual(f.rows().map(row => row.status), ["denied"]);
  assert.deepEqual(f.ledger().map(row => [row.kind, row.outcome]), [["sweep", "missed:ineligible"]]);
  const reads = f.sourceReads();
  await f.wake.recheck();
  assert.equal(f.sourceReads(), reads);
});

test("a sweep-staged row whose send was deferred past the window settles as missed:ineligible", async t => {
  const f = shellStaging(t);
  await f.wake.ingest(idleShell());
  const ended = f.time();
  f.lane.runs = [runOf(reviewer, shellRun, "failed", ended - 60_000, ended)];
  const recipient = f.t3.views.get(coordinator);
  recipient.thread = { ...recipient.thread, archivedAt: iso(ended) };
  await f.wake.sweep(); await f.wake.idle();
  f.advance(6 * 60 * 60_000 + 1);
  await f.wake.recheck();
  assert.deepEqual(f.rows().map(row => row.status), ["pending"], "the recipient is still unavailable");
  delete recipient.thread.archivedAt;
  await f.wake.recheck();
  assert.equal(f.t3.sends.length, 0);
  assert.deepEqual(f.ledger().map(row => [row.kind, row.outcome]), [["sweep", "missed:ineligible"]]);
  assert.equal(completionWakeReport(f.db).kinds.sweep["missed:ineligible"], 1);
});

for (const status of ["completed", "failed"]) {
  test(`a shell-staged ${status} run stays pending while the projection lags, then is delivered once`, async t => {
    const f = shellStaging(t);
    await f.wake.ingest(idleShell());
    const ended = f.time();
    // Absent, still running, then ending in the future (clock skew): none settles the row.
    await f.wake.ingest(update(endedShell(status, ended), 2));
    f.lane.runs = [runOf(reviewer, shellRun, "running", ended - 60_000)];
    await f.wake.recheck();
    f.lane.runs = [runOf(reviewer, shellRun, status, ended - 60_000, ended + 60_000)];
    await f.wake.recheck();
    assert.equal(f.t3.sends.length, 0);
    assert.deepEqual(f.rows().map(row => row.status), ["pending"]);
    assert.deepEqual(f.ledger().map(row => row.outcome), [null]);
    assert.equal(f.sourceReads(), 3);
    f.lane.runs = [runOf(reviewer, shellRun, status, ended - 60_000, ended)];
    await f.wake.recheck();
    assert.equal(f.t3.sends.length, 1);
    assert.match(f.t3.sends[0].text, new RegExp(`^A registered lane run ${status}\\. Inspect the run`));
    assert.deepEqual(f.ledger().map(row => [row.kind, row.outcome]), [["shell", "delivered"]]);
  });
}

test("a failed update stages the ended run from the shell, observed running or not, and sends once", async t => {
  for (const observed of [true, false]) {
    const f = shellStaging(t);
    await f.wake.ingest(observed
      ? snapshot([shellThread(reviewer, "running", { latestRunId: shellRun }), shellThread(coordinator, "idle")])
      : idleShell());
    f.advance(30_000);
    const ended = f.time();
    f.lane.runs = [runOf(reviewer, shellRun, "failed", ended - 60_000, ended)];
    await f.wake.ingest(update(endedShell("failed", ended), 2));
    await f.wake.ingest(update(endedShell("failed", ended), 3));
    assert.equal(f.t3.sends.length, 1, `observed running: ${observed}`);
    assert.equal(f.t3.sends[0].threadId, coordinator);
    assert.match(f.t3.sends[0].text, new RegExp(`^A registered lane run failed\\. Inspect the run[^]*Run ID "${shellRun}"$`));
    assert.doesNotMatch(f.t3.sends[0].text, /Result message ID/);
    const [row] = f.rows();
    assert.equal(f.db.prepare("SELECT sweep_status FROM completion_shell_swept WHERE command_id = ?").get(row.command_id).sweep_status, "failed");
    assert.deepEqual(f.ledger().map(entry => [entry.kind, entry.terminal_at, entry.outcome]), [["shell", ended, "delivered"]]);
    f.wake.stop();
  }
});

test("a failed update without a shell end time, or ending before the first start, is not staged", async t => {
  const f = shellStaging(t);
  await f.wake.ingest(snapshot([shellThread(reviewer, "running", { latestRunId: shellRun }), shellThread(coordinator, "idle")]));
  f.lane.runs = [runOf(reviewer, shellRun, "failed", f.time() - 60_000, f.time())];
  await f.wake.ingest(update(shellThread(reviewer, "failed", { latestRunId: shellRun }), 2));
  await f.wake.ingest(update(endedShell("failed", f.time() - 2_000, { title: "earlier end" }), 3));
  assert.equal(f.t3.sends.length, 0);
  assert.deepEqual(f.rows(), []);
});

for (const status of ["completed", "failed"]) {
  test(`a reconnect baseline stages a ${status} run that ended while the watcher was disconnected, once`, async t => {
    const f = shellStaging(t);
    await f.wake.ingest(snapshot([shellThread(reviewer, "running", { latestRunId: shellRun }), shellThread(coordinator, "idle")]));
    f.wake.reset();
    f.advance(45_000);
    const ended = f.time();
    f.lane.runs = [runOf(reviewer, shellRun, status, ended - 120_000, ended)];
    f.advance(10_000);
    const baseline = sequence => snapshot([endedShell(status, ended), shellThread(coordinator, "idle")], sequence);
    await f.wake.ingest(baseline(7));
    assert.equal(f.t3.sends.length, 1);
    assert.match(f.t3.sends[0].text, new RegExp(`^A registered lane run ${status}\\. Inspect the run`));
    assert.deepEqual(f.ledger().map(entry => [entry.kind, entry.terminal_at, entry.outcome]), [["shell", ended, "delivered"]]);
    // A second reconnect names the same ended run: the outbox row dedupes it.
    f.wake.reset();
    await f.wake.ingest(baseline(9));
    await f.wake.recheck();
    assert.equal(f.t3.sends.length, 1);
    assert.equal(f.rows().length, 1);
  });
}

test("a reconnect baseline does not stage a run that ended before the first start or without an end time", async t => {
  const f = shellStaging(t);
  const ended = f.time() - 2_000;
  f.lane.runs = [runOf(reviewer, shellRun, "completed", ended - 60_000, ended)];
  await f.wake.ingest(snapshot([endedShell("completed", ended), shellThread(coordinator, "idle")]));
  f.wake.reset();
  await f.wake.ingest(snapshot([shellThread(reviewer, "failed", { latestRunId: shellRun }), shellThread(coordinator, "idle")], 3));
  assert.equal(f.t3.sends.length, 0);
  assert.deepEqual(f.rows(), []);
});

// #419: false fallback wakes for delegates whose native report already reached the parent.
// T3's getThreadProjection is a bounded window: an old delegate's task record and report
// message fall outside it, so the parent's projection shows neither.
const childOf = n => ({
  id: `thread:delegated-task:command%3Amcp%3A${uuid(n)}%3Adelegate-task%3A${uuid(n + 1)}`,
  node: `node:delegated-task:command%3Amcp%3A${uuid(n)}%3Adelegate-task%3A${uuid(n + 1)}`,
});
function burstFixture(t, children, { record } = {}) {
  const f = setup(t);
  t.after(() => f.db.close());
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  // An earlier watcher started sweeping long before; firstStart persists in the outbox.
  f.make().stop();
  clock += 3 * 3_600_000;
  const lineage = { relationshipToParent: "subagent", parentThreadId: coordinator, rootThreadId: coordinator };
  const threads = [shellThread(coordinator, "idle")];
  const subagents = [];
  children.forEach(({ id, node }, index) => {
    const run = `run:thread:${encodeURIComponent(id)}:ordinal:1`;
    // Each run ended while no watcher was running, hours before this restart, inside the sweep window.
    const requested = clock - 2 * 3_600_000 - index * 60_000, completed = requested + 600_000;
    const forkedFrom = { type: "node", nodeId: node };
    f.t3.view(id, { thread: { id, projectId: project, lineage, forkedFrom }, runs: [runOf(id, run, "completed", requested, completed)] });
    threads.push(shellThread(id, "completed", { lineage, forkedFrom, latestRunId: run,
      latestRunRequestedAt: iso(requested), latestRunCompletedAt: iso(completed) }));
    if (record) subagents.push({ id: node, threadId: coordinator, childThreadId: id, origin: "app_owned", status: "completed",
      startedAt: iso(requested), completionDelivery: { state: record(index), observedByRunId: null } });
  });
  if (subagents.length) f.t3.views.get(coordinator).subagents = subagents;
  clock += 1_000;
  const wake = f.make();
  t.after(() => wake.stop());
  return { ...f, wake, threads };
}

test("#416/#417 startup burst: delegates already reported before a watcher restart are not re-woken", async t => {
  // #416 review B (06cce222), #416 review A (f7057132), #417 Opus B (b7f364ae): native reports
  // delivered hours earlier, outside the parent's projection window.
  const f = burstFixture(t, [childOf(20), childOf(22), childOf(24)]);
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.sweep(); await f.wake.idle();
  await f.wake.checkReadbacks(); await f.wake.idle();
  assert.equal(f.rows().length, 3, "the backlog is staged and deduped as before");
  assert.equal(f.t3.sends.length, 0);
  assert.deepEqual(f.deliveries().map(entry => entry.outcome), ["native-prestart", "native-prestart", "native-prestart"]);
  await f.wake.sweep(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0, "settled rows are not re-examined");
});

test("#439 native-prestart suppression reports volume (lost report before restart, record outside projection)", async t => {
  // A run that ended before the watcher restart, with no parent record in the bounded projection:
  // delivery is unknown, so the row settles native-prestart without a wake. The suppression must be
  // counted so silent volume is visible (#439).
  const f = burstFixture(t, [childOf(50), childOf(52), childOf(54)]);
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.sweep(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0);
  f.wake.report();
  const counters = JSON.parse(f.logs.findLast(line => line.startsWith("Completion wake counters ")).slice("Completion wake counters ".length));
  assert.equal(counters["suppressed.native-prestart"], 3);
  assert.equal(counters["suppressed.native-prestart.unknown-delivery"], 3);
  assert.equal(counters["outcome.native-prestart"], 3);
});

test("#419 startup backlog: a visibly owed delivery still wakes once, a settled one does not", async t => {
  const f = burstFixture(t, [childOf(30), childOf(32)], { record: index => index === 0 ? "pending" : "delivered" });
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.sweep(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 1, "the lost report wakes the Coordinator");
  assert.ok(f.t3.sends[0].text.includes(`Delegated thread ID ${JSON.stringify(childOf(30).id)}`));
  assert.deepEqual(f.deliveries().map(entry => entry.outcome).sort(), ["delivered", "native-delivered"]);
});

test("#419 a delegate run ending after the watcher started still wakes when no report is visible", async t => {
  const f = delegateFixture(t);
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.sweep(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 1);
  assert.equal(f.deliveries().at(-1).outcome, "delivered");
});

// #436 DELTA Opus A (task 34d478cd), watcher running: the run ended while the Coordinator was
// mid-run, so T3 held its report (completionWake settled_only) behind that run, and the
// fallback went out before T3's own report.
function busyParent(t, parent) {
  const f = delegateFixture(t, { parent });
  const view = f.t3.views.get(parent);
  const record = { id: delegateNode, threadId: parent, childThreadId: delegate, origin: "app_owned", status: "completed",
    completionWake: "settled_only", startedAt: iso(f.time() - 120_000), completionDelivery: { state: "pending", observedByRunId: null } };
  view.subagents = [record];
  const parentRun = { id: `run:thread:${parent}:ordinal:7`, threadId: parent, status: "running", requestedAt: iso(f.time() - 300_000) };
  view.runs = [parentRun];
  const parentIdle = async () => {
    await f.wake.ingest(update(shellThread(parent, "idle", { latestRunId: null }), 2));
    await f.wake.idle();
  };
  return { ...f, record, parentRun, view, parentIdle };
}
for (const parentRole of ["Coordinator", "Writer"]) {
  const parent = parentRole === "Coordinator" ? coordinator : writer;
  test(`#436 34d478cd (${parentRole} parent): no fallback while the parent runs with T3's report pending, none after T3 reports`, async t => {
    const f = busyParent(t, parent);
    await f.wake.ingest(snapshot(f.threads));
    await f.wake.sweep(); await f.wake.idle();
    await f.wake.checkReadbacks(); await f.wake.idle();
    assert.equal(f.t3.sends.length, 0, "the wake waits for the parent's run");
    assert.equal(f.rows()[0].status, "pending");
    // The parent's run ends and T3 delivers its own report on the task record.
    f.advance(60_000);
    f.parentRun.status = "completed"; f.parentRun.completedAt = iso(f.time() - 5_000);
    f.record.completionDelivery = { state: "delivered", observedByRunId: null };
    f.view.messages.push({ id: "native-34d478cd", threadId: parent, role: "user", createdAt: iso(f.time() - 4_000),
      text: "Delegated task finished.", delegatedCompletion: { parentRunId: f.parentRun.id, generation: 1, taskIds: [delegateNode] } });
    await f.parentIdle();
    assert.equal(f.t3.sends.length, 0);
    assert.equal(f.deliveries().at(-1).outcome, "native-delivered");
  });

  test(`#419 lost report (${parentRole} parent): once the parent is idle with the delivery still owed, one wake`, async t => {
    const f = busyParent(t, parent);
    await f.wake.ingest(snapshot(f.threads));
    await f.wake.sweep(); await f.wake.idle();
    assert.equal(f.t3.sends.length, 0);
    f.advance(60_000);
    f.parentRun.status = "completed"; f.parentRun.completedAt = iso(f.time() - 5_000);
    // The parent's shell update re-examines the waiting row.
    await f.parentIdle();
    assert.equal(f.t3.sends.length, 1);
    assert.equal(f.t3.sends[0].threadId, coordinator);
    assert.equal(f.deliveries().at(-1).outcome, "delivered");
    await f.wake.sweep(); await f.wake.idle();
    // A Writer parent's own ended run may wake the Coordinator separately; the delegate wake is not repeated.
    assert.equal(f.t3.sends.filter(send => /^A delegated task run/.test(send.text)).length, 1);
  });
}

// A forked or continuation task: the parent's only record for this child has another ID than
// forkedFrom names and no start time. The child's latest app-owned record decides.
const continuationNode = `node:delegated-task:provider-continuation%3Amessage%3A${uuid(40)}`;
for (const [state, wakes] of [["acknowledged", false], ["delivered", false], ["pending", true]]) {
  test(`#419 a forked delegate whose only parent record (another ID, no start time) is ${state} ${wakes ? "wakes" : "does not wake"}`, async t => {
    const f = delegateFixture(t);
    f.t3.views.get(coordinator).subagents = [{ id: continuationNode, threadId: coordinator, childThreadId: delegate,
      origin: "app_owned", status: "completed", startedAt: null, completionDelivery: { state, observedByRunId: null } }];
    await f.wake.ingest(snapshot(f.threads));
    await f.wake.sweep(); await f.wake.idle();
    assert.equal(f.t3.sends.length, wakes ? 1 : 0);
    assert.equal(f.deliveries().at(-1).outcome, wakes ? "delivered" : "native-delivered");
  });
}

test("#439 parent-active deferral uses its own reason, not defer.exchange", async t => {
  const f = busyParent(t, coordinator);
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.sweep(); await f.wake.idle();
  f.wake.report();
  const counters = JSON.parse(f.logs.findLast(line => line.startsWith("Completion wake counters ")).slice("Completion wake counters ".length));
  assert.equal(counters["defer.delegate-parent-active"], 1);
  assert.equal(counters["defer.exchange"], undefined);
  assert.ok(f.logs.some(line => line.includes("Completion wake deferred: delegate parent is running with T3's own report pending.")));
  assert.ok(!f.logs.includes("Completion wake result unavailable or dispatch unconfirmed."));
});

test("#439 parent-active deferral is bounded by the sweep window (6 h) so a long-busy parent does not block forever", async t => {
  const f = busyParent(t, coordinator);
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.sweep(); await f.wake.idle();
  await f.wake.checkReadbacks(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0, "the wake waits while the parent runs with a pending record");
  assert.equal(f.rows()[0].status, "pending");

  // The parent stays active with a stuck pending record. The 6 h sweep window is the existing
  // run-age bound; before it expires the deferral holds (T3 may still report after the run).
  const age = 31_000; // delegateFixture default finishedAgo
  f.advance(6 * 60 * 60_000 - age - 1);
  await f.wake.recheck(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0, "deferral still holds inside the sweep window");

  // Past the 6 h sweep window the fallback wakes once even though the parent is still active.
  f.advance(2);
  await f.wake.recheck(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 1, "deferral expires after the sweep window");
  assert.equal(f.t3.sends[0].threadId, coordinator);
  assert.equal(f.deliveries().at(-1).outcome, "delivered");
  f.wake.report();
  const counters = JSON.parse(f.logs.findLast(line => line.startsWith("Completion wake counters ")).slice("Completion wake counters ".length));
  assert.equal(counters["defer.delegate-parent-active-expired"], 1);
});

test("#454 parent-active deferral is bounded by the sweep window when delegate_completed_at is missing (uses row creation time)", async t => {
  const f = busyParent(t, coordinator);
  await f.wake.ingest(snapshot(f.threads));
  await f.wake.sweep(); await f.wake.idle();
  await f.wake.checkReadbacks(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0, "the wake waits while the parent runs with a pending record");
  const [row] = f.rows();
  assert.equal(row.status, "pending");
  // Simulate a timestamp-less row: terminal_at missing, so delegate_completed_at is non-finite.
  // The bound must still use a stored reference time (ledger observed_at, the row creation time).
  f.db.prepare("UPDATE completion_shell_ledger SET terminal_at = NULL WHERE command_id = ?").run(row.command_id);

  // Before the 6 h sweep window expires the deferral holds.
  const observedAt = f.db.prepare("SELECT observed_at FROM completion_shell_ledger WHERE command_id = ?").get(row.command_id).observed_at;
  const age = f.time() - observedAt;
  f.advance(6 * 60 * 60_000 - age - 1);
  await f.wake.recheck(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 0, "deferral still holds inside the sweep window");

  // Past the 6 h sweep window the fallback wakes once even without delegate_completed_at.
  f.advance(2);
  await f.wake.recheck(); await f.wake.idle();
  assert.equal(f.t3.sends.length, 1, "deferral expires after the sweep window");
  assert.equal(f.t3.sends[0].threadId, coordinator);
  assert.equal(f.deliveries().at(-1).outcome, "delivered");
  f.wake.report();
  const counters = JSON.parse(f.logs.findLast(line => line.startsWith("Completion wake counters ")).slice("Completion wake counters ".length));
  assert.equal(counters["defer.delegate-parent-active-expired"], 1);
});


test("isRecordedRejection is false for missing exits (#412)", async t => {
  assert.equal(isRecordedRejection(undefined), false);
  assert.equal(isRecordedRejection(), false);
  assert.equal(isRecordedRejection(null), false);
});
