import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import { createCompletionWake } from "../completion-shell-wake.mjs";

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

function fixture(t, envValue) {
  const db = new DatabaseSync(":memory:");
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
  ];
  const sent = [], reads = [], logs = [];
  const control = {};
  const prev = process.env.T3SHEPHERD_DECISION_WAKE_TRIAGE;
  if (envValue === undefined) delete process.env.T3SHEPHERD_DECISION_WAKE_TRIAGE;
  else process.env.T3SHEPHERD_DECISION_WAKE_TRIAGE = envValue;
  t.after(() => {
    if (prev === undefined) delete process.env.T3SHEPHERD_DECISION_WAKE_TRIAGE;
    else process.env.T3SHEPHERD_DECISION_WAKE_TRIAGE = prev;
    db.close();
  });
  const wake = (extra = {}) => createCompletionWake({
    db, environment, allowedProjects: new Set([project]),
    wakeTriage: extra.wakeTriage,
    wakeTriageAudit: extra.wakeTriageAudit,
    now: () => Date.now(),
    readRoles: () => roles,
    withRoles: (_env, commit) => commit(roles),
    log: message => logs.push(message),
    async exchange(env, requests, signal) {
      const values = [];
      for (const request of requests) {
        signal.throwIfAborted();
        let reply;
        if (request.tag === "orchestration.getThreadProjection") {
          reads.push(request.payload.threadId);
          reply = views.get(request.payload.threadId);
        } else {
          assert.equal(request.tag, "orchestration.dispatchCommand");
          request.onSendAttempt();
          sent.push(request.payload);
          reply = { sequence: 19 };
        }
        request.validate?.(reply);
        values.push(reply);
      }
      return values;
    },
  });
  const start = w => w.ingest(snapshot([worker("running"), coordinator]));
  const trace = async (w) => {
    await start(w);
    await w.ingest(update(worker("completed")));
    await settle();
    return { sent: sent.length, logs: logs.map(l => l.replace(/"latencyMs":\d+/, '"latencyMs":"elapsed"')) };
  };
  return { db, views, sent, reads, logs, wake, start, trace, result };
}

test("real wake triage disabled records no advice and changes no decision", async t => {
  const f = fixture(t, undefined);
  const w = f.wake();
  await f.trace(w);
  assert.equal(f.sent.length, 1);
  assert.equal(f.logs.some(l => l.includes("Completion wake triage")), false);
});

test("real wake triage enabled with default requestDecision records fallback advice", async t => {
  const f = fixture(t, "1");
  const w = f.wake();
  await f.trace(w);
  await settle();
  assert.equal(f.sent.length, 1);
  assert.ok(f.logs.some(l => l.includes("Completion wake triage") && l.includes("client-unavailable")));
});

test("real wake triage injected throw leaves delivery trace identical", async t => {
  const f = fixture(t, "1");
  const baselineFixture = fixture(t, undefined);
  const baseline = await baselineFixture.trace(baselineFixture.wake());
  const throwing = f.wake({ wakeTriage: () => { throw new Error("boom"); } });
  const trace = await f.trace(throwing);
  await settle();
  assert.equal(trace.sent, baseline.sent);
  assert.equal(f.logs.some(l => l.includes("Completion wake triage")), false);
});

test("real wake triage injected hang leaves delivery trace identical and times out", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, "1");
  const baselineFixture = fixture(t, undefined);
  const baseline = await baselineFixture.trace(baselineFixture.wake());
  const hanging = f.wake({ wakeTriage: () => new Promise(() => {}) });
  const tracePromise = f.trace(hanging);
  t.mock.timers.tick(500);
  const trace = await tracePromise;
  await settle();
  assert.equal(trace.sent, baseline.sent);
});
