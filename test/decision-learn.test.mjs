import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportDecisionOutcomes } from "../lib/decision-learn.mjs";
import { queryDecisions, recordDecision, recordOutcome } from "../lib/decision-ledger.mjs";

const scope = { project: "fixture-private-project", workflow: "fixture-private-workflow" };
const completed = {
  ...scope,
  id: 17,
  source: "fallback",
  confidence: 0,
  chosen_action: "fixture-private-choice",
  outcome_action: "fixture-private-choice",
  outcome_ok: 0,
  outcome_at: "2026-01-02T03:04:05.006Z",
};
const validLine = '{"schema_version":1,"source":"fallback","confidence":0,"outcome_ok":false,"action_matches_outcome":true}\n';
const decode = jsonl => jsonl.trimEnd().split("\n").map(line => JSON.parse(line));

test("exports only allowlisted evidence from completed synthetic SQLite outcomes in scope", t => {
  const directory = mkdtempSync(join(tmpdir(), "decision-learn-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const path = join(directory, "fixture.sqlite");
  const input = {
    ...scope,
    subjectRef: "fixture-private-subject",
    stateText: 'fixture-private-state\n"quoted"',
    decision: { source: "rule", confidence: 1, action: "fixture-private-choice", ruleId: "fixture-private-rule", costUsd: 0 },
  };
  const finish = (id, action, ok) => {
    assert.equal(recordOutcome(path, id, { action, ok, notes: "fixture-private-notes" }), true);
  };
  finish(recordDecision(path, input), input.decision.action, true);
  const predicate = { name: "queue", type: "predicate", instructions: "fixture-private-instructions" };
  finish(recordDecision(path, { ...input, decision: {
    source: "gomodel", confidence: 0.8, action: "fixture-private-choice",
    question: predicate, answer: { name: predicate.name, type: predicate.type, probability: 0.8 },
    model: "shepherd/decision", inputTokens: 29, outputTokens: 3,
  } }), "fixture-private-other-choice", false);
  recordDecision(path, input);
  finish(recordDecision(path, { ...input, project: "other-fixture-project" }), input.decision.action, true);
  finish(recordDecision(path, { ...input, workflow: "other-fixture-workflow" }), input.decision.action, true);

  const rows = queryDecisions(path);
  assert.equal(rows.length, 5);
  assert.equal(rows[3].state_text, input.stateText);
  assert.equal(JSON.parse(rows[3].questions_json)[0].instructions, predicate.instructions);
  assert.equal(rows[3].outcome_notes, "fixture-private-notes");

  const jsonl = exportDecisionOutcomes(rows, { ...scope, project: scope.project.toUpperCase() });
  assert.equal(jsonl,
    '{"schema_version":1,"source":"gomodel","confidence":0.8,"outcome_ok":false,"action_matches_outcome":false}\n' +
    '{"schema_version":1,"source":"rule","confidence":1,"outcome_ok":true,"action_matches_outcome":true}\n');
  assert.ok(!jsonl.includes("fixture-private"));
  assert.ok(!jsonl.includes(rows[3].state_sha256));
  assert.equal(exportDecisionOutcomes(rows, { ...scope, workflow: "no-matching-workflow" }), "");
});

test("skips missing, partial and malformed outcomes and malformed projected fields", () => {
  const { outcome_ok: ok, ...withoutOutcomeOk } = completed;
  const invalidRows = [
    null,
    withoutOutcomeOk,
    Object.assign(Object.create({ outcome_ok: ok }), withoutOutcomeOk),
    { ...completed, outcome_action: null, outcome_ok: null, outcome_at: null },
    ...[null, undefined, "0", false, 2, -1, NaN].map(outcome_ok => ({ ...completed, outcome_ok })),
    ...[null, "", "NO", "has space", "a..b", "x".repeat(65)].map(outcome_action => ({ ...completed, outcome_action })),
    ...[null, "", 0, "2026-02-30T03:04:05.006Z", "2026-01-02T03:04:05Z", "2026-01-02T04:04:05.006+01:00"]
      .map(outcome_at => ({ ...completed, outcome_at })),
    { ...completed, chosen_action: "" },
    { ...completed, source: "fixture-private-source" },
    ...[NaN, 1.01, -0.01, Infinity, "0.8", null].map(confidence => ({ ...completed, confidence })),
    ...[0, 1.5, "17", Number.MAX_SAFE_INTEGER + 1].map(id => ({ ...completed, id })),
  ];
  assert.equal(exportDecisionOutcomes(invalidRows, scope), "");
  assert.equal(exportDecisionOutcomes([...invalidRows, completed], scope), validLine);
});

test("ignores unknown fields and does not serialize or inspect private fixture payloads", () => {
  const row = {
    ...completed,
    get state_text() { assert.fail("the exporter read private state"); },
    get questions_json() { assert.fail("the exporter read private questions"); },
    toJSON() { assert.fail("the exporter serialized the input row"); },
    raw: { note: "fixture-private-raw", credential: "fixture-private-credential" },
    outcome_notes: "fixture-private-outcome-notes",
  };
  assert.equal(exportDecisionOutcomes([row], scope), validLine);
});

test("applies the line limit after filtering and orders by descending ID without mutating rows", () => {
  const rows = Object.freeze(Array.from({ length: 256 }, (_, index) => Object.freeze({
    ...completed, id: index + 1, confidence: index / 256, outcome_ok: index < 100 ? 1 : null,
  })));
  const full = exportDecisionOutcomes(rows, { ...scope, limit: 100 });
  const lines = decode(full);
  assert.deepEqual(lines.map(line => line.confidence), Array.from({ length: 100 }, (_, index) => (99 - index) / 256));
  assert.equal(exportDecisionOutcomes(rows.toReversed(), { ...scope, limit: 100 }), full);
  assert.deepEqual(decode(exportDecisionOutcomes(rows, scope)), lines.slice(0, 50));
  assert.deepEqual(decode(exportDecisionOutcomes(rows, { ...scope, limit: 1 })), lines.slice(0, 1));
  assert.equal(exportDecisionOutcomes([], scope), "");
});

test("rejects invalid scope, limits, unbounded input and duplicate eligible IDs", () => {
  for (const limit of [0, -1, 1.5, 101, Infinity, NaN, "1", null]) {
    assert.throws(() => exportDecisionOutcomes([completed], { ...scope, limit }), /Invalid decision outcome export limit/);
  }
  for (const missingScope of [{}, { workflow: scope.workflow }, { project: scope.project }, { ...scope, workflow: "*" }]) {
    assert.throws(() => exportDecisionOutcomes([completed], missingScope), /Expected a 1–64 character attribution slug/);
  }
  for (const rows of [null, "fixture.sqlite", { length: 1, 0: completed }, Array(257)]) {
    assert.throws(() => exportDecisionOutcomes(rows, scope), /Expected an array of at most 256 decision fixture rows/);
  }
  assert.throws(() => exportDecisionOutcomes([completed, { ...completed, outcome_ok: 1 }], scope),
    /Duplicate decision outcome export row ID/);
});
