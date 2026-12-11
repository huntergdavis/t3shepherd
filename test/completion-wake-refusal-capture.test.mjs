import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCompletionWake } from "../completion-shell-wake.mjs";
import { captureQuotaRefusal } from "../lib/quota-refusals.mjs";

// #437. Fixture only: no provider is called and no credential read.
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

function fixture(t, { resultText, run: runRecord, captureRefusal }) {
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

test("completion wake exposes final agent result text to captureQuotaRefusal (Refs #437)", async t => {
  const dir = await mkdtemp(join(tmpdir(), "wake-refusal-437-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const refusalsPath = join(dir, "refusals.json");
  const captured = [];

  const f = fixture(t, {
    resultText: "Third-party quota reached for this model. Resets in 162h53m.",
    run: { modelSelection: { instanceId: "antigravity", model: "claude-opus-5-5" } },
    captureRefusal: async ({ message, item, run: runRecord }) => {
      await captureQuotaRefusal(refusalsPath, {
        service: "antigravity-claude-gpt", message, observedAt: runRecord?.completedAt,
      }, Date.parse(time) + 1000);
      captured.push({ message, source: item.source, runId: item.run, model: runRecord?.modelSelection?.model });
    },
  });

  await f.wake.ingest(snapshot([worker("running"), coordinator]));
  await f.wake.ingest(update(worker("completed")));
  for (let i = 0; i < 20 && captured.length === 0; i++) await new Promise(setImmediate);

  // The normal completion wake still delivers the result identity (no full text leak).
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /Result message ID "assistant-result"/);
  assert.doesNotMatch(f.sent[0].text, /Third-party quota reached/);

  // The hook saw the final agent text and captureQuotaRefusal recorded only the reset fragment.
  assert.deepEqual(captured, [{
    message: "Third-party quota reached for this model. Resets in 162h53m.",
    source: "worker",
    runId: "run:worker:1",
    model: "claude-opus-5-5",
  }]);
  const stored = JSON.parse(await readFile(refusalsPath, "utf8"));
  assert.equal(stored.refusals.length, 1);
  assert.equal(stored.refusals[0].service, "antigravity-claude-gpt");
  assert.equal(stored.refusals[0].resetText, "Resets in 162h53m");
  assert.doesNotMatch(await readFile(refusalsPath, "utf8"), /Third-party quota reached/);
});

test("completion wake passes non-refusal result text to the hook without recording", async t => {
  const dir = await mkdtemp(join(tmpdir(), "wake-refusal-437-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const refusalsPath = join(dir, "refusals.json");
  const calls = [];

  const f = fixture(t, {
    resultText: "All checks passed and the PR is ready for review.",
    run: { modelSelection: { instanceId: "pilot-pi", model: "openai/gpt-6.2-sol" } },
    captureRefusal: async ({ message }) => {
      await captureQuotaRefusal(refusalsPath, { service: "codex", message }, Date.parse(time) + 1000);
      calls.push(message);
    },
  });

  await f.wake.ingest(snapshot([worker("running"), coordinator]));
  await f.wake.ingest(update(worker("completed")));
  for (let i = 0; i < 20 && calls.length === 0; i++) await new Promise(setImmediate);

  assert.equal(f.sent.length, 1);
  assert.equal(calls.length, 1); // hook saw the text
  await assert.rejects(readFile(refusalsPath, "utf8")); // captureQuotaRefusal found no refusal
});

test("pacingServiceForModelSelection maps known selections conservatively (Refs #437)", async () => {
  const mod = await import("../lib/quota-refusals.mjs");
  assert.equal(typeof mod.pacingServiceForModelSelection, "function");
  const f = mod.pacingServiceForModelSelection;
  assert.equal(f({ instanceId: "pilot-pi", model: "openai/gpt-6.2-sol" }), "codex");
  assert.equal(f({ instanceId: "pilot-pi", model: "anthropic/claude-opus-5-5" }), "claude");
  assert.equal(f({ instanceId: "antigravity", model: "gemini-4-carbon" }), "antigravity-gemini-pro");
  assert.equal(f({ instanceId: "antigravity", model: "claude-opus-5-5" }), "antigravity-claude-gpt");
  assert.equal(f({ instanceId: "opencode-go", model: "opencode-go/qwen4-max" }), "opencode-go");
  assert.equal(f({ providerInstanceId: "pilot-pi", model: "openai/gpt-6.2-sol" }), "codex");
  assert.equal(f(null), null);
  assert.equal(f({}), null);
  assert.equal(f({ instanceId: "unknown", model: "mystery" }), null);
});

test("a hanging refusal capture does not delay or change settlement (Refs #437)", async t => {
  const f = fixture(t, {
    resultText: "Third-party quota reached for this model. Resets in 162h53m.",
    run: { modelSelection: { instanceId: "antigravity", model: "claude-opus-5-5" } },
    captureRefusal: () => new Promise(() => {}), // never resolves
  });

  await f.wake.ingest(snapshot([worker("running"), coordinator]));
  await f.wake.ingest(update(worker("completed")));

  // Settlement completed identically despite the hanging capture.
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /Result message ID "assistant-result"/);
  assert.deepEqual(
    f.db.prepare("SELECT status FROM completion_candidates").all().map(r => r.status),
    ["accepted"],
  );
});
