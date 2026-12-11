import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCompletionWake } from "../completion-shell-wake.mjs";
import { captureQuotaRefusal, clearQuotaRefusal, readQuotaRefusals } from "../lib/quota-refusals.mjs";

// #437. Fixture only: no provider is called and no credential read.
const environment = "fixture";
const project = "project-a";
const run = "run:worker:1";
const time = "2026-11-23T12:00:00.000Z";
const sweepStart = Date.parse("2026-11-24T00:00:00Z");

const worker = (status, overrides) => ({ id: "worker", projectId: project, latestRunId: run, status, ...overrides });
const coordinator = { id: "coordinator", projectId: project };
const snapshot = (threads, snapshotSequence = 1) => [{
  kind: "snapshot", snapshot: { snapshotSequence, projects: [{ id: project }], threads },
}];
const update = (thread, sequence = 2) => [{ kind: "thread.updated", location: "active", sequence, thread }];

function liveFixture(t, { resultText, run: runRecord, captureRefusal }) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const result = {
    id: "assistant-result", threadId: "worker", runId: run, role: "assistant",
    streaming: false, createdAt: time, text: resultText,
  };
  const views = new Map([
    ["worker", {
      thread: worker("completed"),
      runs: [{ id: run, threadId: "worker", status: "completed", completedAt: time, ...runRecord }],
      messages: [result],
    }],
    ["coordinator", { thread: coordinator, messages: [] }],
  ]);
  const roles = [
    { thread: "worker", project, role: "Reviewer 2" },
    { thread: "coordinator", project, role: "Coordinator" },
  ];
  const sent = [];
  const wake = createCompletionWake({
    db, environment, allowedProjects: new Set([project]),
    readRoles: () => roles,
    withRoles: (_env, commit) => commit(roles),
    log: () => {},
    captureRefusal,
    async exchange(_env, requests) {
      const values = [];
      for (const request of requests) {
        let reply;
        if (request.tag === "orchestration.getThreadProjection") {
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
  return { db, wake, sent };
}

test("completed run with quota refusal text is NOT captured (Refs #437)", async t => {
  const dir = await mkdtemp(join(tmpdir(), "wake-refusal-437-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const refusalsPath = join(dir, "refusals.json");
  const captured = [];

  const f = liveFixture(t, {
    resultText: "Third-party quota reached for this model. Resets in 162h53m.",
    run: { modelSelection: { instanceId: "antigravity", model: "claude-opus-5-5" } },
    captureRefusal: async ({ message, run: runRecord }) => {
      captured.push(message);
      await captureQuotaRefusal(refusalsPath, {
        service: "antigravity-claude-gpt", message, observedAt: runRecord?.completedAt,
        source: "auto", runId: runRecord?.id, clampResetAt: "2026-12-16T16:40:00.000Z",
      }, Date.parse(time) + 1000);
    },
  });

  await f.wake.ingest(snapshot([worker("running"), coordinator]));
  await f.wake.ingest(update(worker("completed")));
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);

  assert.equal(f.sent.length, 1); // delivery still happens
  assert.deepEqual(captured, []); // but no capture
  await assert.rejects(readFile(refusalsPath, "utf8"));
});

test("failed run with quota refusal text is captured and clamped (Refs #437)", async t => {
  const dir = await mkdtemp(join(tmpdir(), "wake-refusal-437-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const refusalsPath = join(dir, "refusals.json");

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const failedRun = "run:worker:failed1";
  const refusalText = "Third-party quota reached for this model. Resets in 999999d.";
  const result = {
    id: "assistant-fail", threadId: "worker", runId: failedRun, role: "assistant",
    streaming: false, createdAt: new Date(sweepStart + 60_000).toISOString(), text: refusalText,
  };
  const views = new Map([
    ["worker", {
      thread: { id: "worker", projectId: project, latestRunId: failedRun, status: "failed", latestRunCompletedAt: new Date(sweepStart + 60_000).toISOString() },
      runs: [{ id: failedRun, threadId: "worker", status: "failed", completedAt: new Date(sweepStart + 60_000).toISOString(),
        modelSelection: { instanceId: "antigravity", model: "claude-opus-5-5" } }],
      messages: [result],
    }],
    ["coordinator", { thread: coordinator, messages: [] }],
  ]);
  const roles = [
    { thread: "worker", project, role: "Reviewer 2" },
    { thread: "coordinator", project, role: "Coordinator" },
  ];
  let now = sweepStart;
  let resolveCapture;
  const captureDone = new Promise(resolve => { resolveCapture = resolve; });
  const wake = createCompletionWake({
    db, environment, allowedProjects: new Set([project]),
    readRoles: () => roles,
    withRoles: (_env, commit) => commit(roles),
    log: () => {},
    now: () => now,
    captureRefusal: async ({ message, run: runRecord }) => {
      const { pacingServiceForModelSelection } = await import("../lib/quota-refusals.mjs");
      const service = pacingServiceForModelSelection(runRecord?.modelSelection);
      if (!service) return;
      // Simulated measured window reset from latest pacing read.
      await captureQuotaRefusal(refusalsPath, {
        service, message, observedAt: runRecord?.completedAt,
        source: "auto", runId: runRecord?.id, clampResetAt: "2026-11-24T06:00:00.000Z",
      }, now);
      resolveCapture();
    },
    async exchange(_env, requests) {
      const values = [];
      for (const request of requests) {
        let reply;
        if (request.tag === "orchestration.getThreadProjection") {
          reply = views.get(request.payload.threadId);
        } else {
          assert.equal(request.tag, "orchestration.dispatchCommand");
          request.onSendAttempt();
          reply = { sequence: 19 };
        }
        request.validate?.(reply);
        values.push(reply);
      }
      return values;
    },
  });

  await wake.ingest(snapshot([worker("running"), coordinator]));
  now += 120_000;
  await wake.sweep();
  await wake.idle();
  await captureDone;

  const stored = JSON.parse(await readFile(refusalsPath, "utf8"));
  assert.equal(stored.refusals.length, 1);
  assert.equal(stored.refusals[0].source, "auto");
  assert.equal(stored.refusals[0].runId, failedRun);
  // 999999d clamped to measured window reset (not unbounded).
  assert.equal(stored.refusals[0].resetsAt, "2026-11-24T06:00:00.000Z");
});

test("999999d reset is clamped to measured window reset (Refs #437)", async t => {
  const dir = await mkdtemp(join(tmpdir(), "wake-refusal-437-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "refusals.json");
  const now = Date.parse("2026-11-23T12:00:01.000Z");
  const kept = await captureQuotaRefusal(path, {
    service: "antigravity-claude-gpt",
    message: "Third-party quota reached. Resets in 999999d.",
    observedAt: "2026-11-23T12:00:00.000Z",
    source: "auto", runId: "run:1",
    clampResetAt: "2026-11-23T17:00:00.000Z",
  }, now);
  assert.ok(kept);
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.equal(stored.refusals[0].resetsAt, "2026-11-23T17:00:00.000Z");
  assert.equal(stored.refusals[0].source, "auto");
  assert.equal(stored.refusals[0].runId, "run:1");
});

test("failed run with no measured window is NOT auto-recorded (Refs #437)", async t => {
  const dir = await mkdtemp(join(tmpdir(), "wake-refusal-437-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "refusals.json");
  const now = Date.parse("2026-11-23T12:00:01.000Z");
  const kept = await captureQuotaRefusal(path, {
    service: "antigravity-claude-gpt",
    message: "Third-party quota reached. Resets in 2h.",
    observedAt: "2026-11-23T12:00:00.000Z",
    source: "auto", runId: "run:1",
    clampResetAt: null, // no measured window
  }, now);
  assert.equal(kept, null);
  await assert.rejects(readFile(path, "utf8"));
});

test("clear removes an auto-captured record (Refs #437)", async t => {
  const dir = await mkdtemp(join(tmpdir(), "wake-refusal-437-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "refusals.json");
  const now = Date.parse("2026-11-23T12:00:01.000Z");
  await captureQuotaRefusal(path, {
    service: "antigravity-claude-gpt",
    message: "Third-party quota reached. Resets in 2h.",
    observedAt: "2026-11-23T12:00:00.000Z",
    source: "auto", runId: "run:1",
    clampResetAt: "2026-11-23T17:00:00.000Z",
  }, now);
  const active = await readQuotaRefusals(path, now + 1000);
  assert.equal(active["antigravity-claude-gpt"]?.source, "auto");
  assert.equal(active["antigravity-claude-gpt"]?.runId, "run:1");
  await clearQuotaRefusal(path, { service: "antigravity-claude-gpt", reason: "manual clear" }, now + 2000);
  const cleared = await readQuotaRefusals(path, now + 3000);
  assert.equal(cleared["antigravity-claude-gpt"], undefined);
});

test("pacing card shows auto refusal source (Refs #437)", async () => {
  const { pacingCardLines } = await import("../public/provider-pacing-card.js");
  const report = {
    checkedAt: "2026-12-09T16:00:00Z",
    recommendations: { MID: { service: "opencode-go" }, FRONTIER: { service: "codex" } },
    services: [
      { service: "antigravity-claude-gpt", label: "Antigravity Claude/GPT pool", state: "reported",
        action: "capped (quota refusal)", stale: false, capped: true, ageMs: 30_000,
        binding: "weekly", primary: { window: "weekly", u: 0.5, h: -0.1 }, short: null, windows: [],
        quotaRefusal: { observedAt: "2026-12-09T21:47:00.000Z", resetsAt: "2026-12-16T16:40:00.000Z", source: "auto", runId: "run:1" } },
    ],
  };
  const lines = pacingCardLines(report).map(line => line.text);
  assert.ok(lines.some(line => line.includes("auto refusal")), lines.join("\n"));
});

test("a hanging refusal capture does not delay or change settlement (Refs #437)", async t => {
  // Failed run: the hook only fires for non-success runs.
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const failedRun = "run:worker:failhang";
  let now = sweepStart;
  const result = {
    id: "assistant-fail-hang", threadId: "worker", runId: failedRun, role: "assistant",
    streaming: false, createdAt: new Date(sweepStart + 60_000).toISOString(),
    text: "Third-party quota reached for this model. Resets in 162h53m.",
  };
  const views = new Map([
    ["worker", {
      thread: { id: "worker", projectId: project, latestRunId: failedRun, status: "failed", latestRunCompletedAt: new Date(sweepStart + 60_000).toISOString() },
      runs: [{ id: failedRun, threadId: "worker", status: "failed", completedAt: new Date(sweepStart + 60_000).toISOString(),
        modelSelection: { instanceId: "antigravity", model: "claude-opus-5-5" } }],
      messages: [result],
    }],
    ["coordinator", { thread: coordinator, messages: [] }],
  ]);
  const roles = [
    { thread: "worker", project, role: "Reviewer 2" },
    { thread: "coordinator", project, role: "Coordinator" },
  ];
  const sent = [];
  const wake = createCompletionWake({
    db, environment, allowedProjects: new Set([project]),
    readRoles: () => roles,
    withRoles: (_env, commit) => commit(roles),
    log: () => {},
    now: () => now,
    captureRefusal: () => new Promise(() => {}), // never resolves
    async exchange(_env, requests) {
      const values = [];
      for (const request of requests) {
        let reply;
        if (request.tag === "orchestration.getThreadProjection") {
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

  await wake.ingest(snapshot([worker("running"), coordinator]));
  now += 120_000;
  await wake.sweep();
  await wake.idle();

  // Settlement completed identically despite the hanging capture.
  assert.equal(sent.length, 1);
  assert.deepEqual(
    db.prepare("SELECT status FROM completion_candidates").all().map(r => r.status),
    ["accepted"],
  );
});

test("interrupted run is neither staged nor captured (same as main, Refs #437)", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const interruptedRun = "run:worker:int1";
  const result = {
    id: "assistant-int", threadId: "worker", runId: interruptedRun, role: "assistant",
    streaming: false, createdAt: time, text: "Third-party quota reached. Resets in 2h.",
  };
  const views = new Map([
    ["worker", {
      thread: { id: "worker", projectId: project, latestRunId: interruptedRun, status: "interrupted", latestRunCompletedAt: time },
      runs: [{ id: interruptedRun, threadId: "worker", status: "interrupted", completedAt: time,
        modelSelection: { instanceId: "antigravity", model: "claude-opus-5-5" } }],
      messages: [result],
    }],
    ["coordinator", { thread: coordinator, messages: [] }],
  ]);
  const roles = [
    { thread: "worker", project, role: "Reviewer 2" },
    { thread: "coordinator", project, role: "Coordinator" },
  ];
  let now = sweepStart;
  const sent = [];
  const captured = [];
  const wake = createCompletionWake({
    db, environment, allowedProjects: new Set([project]),
    readRoles: () => roles,
    withRoles: (_env, commit) => commit(roles),
    log: () => {},
    now: () => now,
    captureRefusal: async ({ message }) => { captured.push(message); },
    async exchange(_env, requests) {
      const values = [];
      for (const request of requests) {
        let reply;
        if (request.tag === "orchestration.getThreadProjection") {
          reply = views.get(request.payload.threadId);
        } else {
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

  await wake.ingest(snapshot([worker("running"), coordinator]));
  now += 120_000;
  await wake.ingest([{ kind: "thread.updated", location: "active", sequence: 2,
    thread: { id: "worker", projectId: project, latestRunId: interruptedRun, status: "interrupted", latestRunCompletedAt: time } }]);
  await wake.sweep();
  await wake.idle();
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);

  assert.deepEqual(sent, []);
  assert.deepEqual(captured, []);
  assert.deepEqual(db.prepare("SELECT * FROM completion_candidates").all(), []);
});
