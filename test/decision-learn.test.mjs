import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportDecisionOutcomes, summarizeDecisionCalibration } from "../lib/decision-learn.mjs";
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
const insufficient = sampleCount => ({
  sample_count: sampleCount,
  status: "insufficient-data",
  mean_confidence: null,
  action_agreement_rate: null,
  brier_score: null,
});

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

  const summary = summarizeDecisionCalibration(jsonl);
  assert.deepEqual(summary.source_counts, { rule: 1, gomodel: 1, fallback: 0 });
  const { bins, ...model } = summary.gomodel;
  assert.deepEqual(model, insufficient(1));
  assert.deepEqual(bins.map(bin => bin.sample_count), [0, 0, 1, 0]);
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

test("scores action agreement and Brier error using only GoModel confidence", () => {
  const rows = [0.5, 0.625, 0.75, 0.875, 1].map((confidence, index) => ({
    ...completed, id: index + 1, source: "gomodel", confidence,
    outcome_ok: index % 2,
    outcome_action: index % 2 === 0 ? completed.chosen_action : "fixture-private-other-choice",
  }));
  rows.push({ ...completed, source: "rule", confidence: 1 }, { ...completed, id: 18, confidence: 0.9 });
  const summary = summarizeDecisionCalibration(exportDecisionOutcomes(rows, scope));
  const { bins, ...model } = summary.gomodel;
  assert.deepEqual({ ...summary, gomodel: model }, {
    schema_version: 1,
    sample_count: 7,
    source_counts: { rule: 1, gomodel: 5, fallback: 1 },
    minimum_sample_count: 5,
    gomodel: {
      sample_count: 5,
      status: "descriptive",
      mean_confidence: 0.75,
      action_agreement_rate: 0.6,
      brier_score: 0.29375,
    },
  });
  assert.deepEqual(bins.map(bin => bin.sample_count), [0, 2, 2, 1]);
  assert.ok(!JSON.stringify(summary).includes("fixture-private"));
});

test("uses fixed confidence bins with a separate sample minimum in each bin", () => {
  const rows = [0, 0.49, 0.5, 0.6, 0.699, 0.7, 0.8, 0.89, 0.9, 0.9, 0.95, 0.99, 1]
    .map((confidence, index) => ({ ...completed, id: index + 1, source: "gomodel", confidence }));
  const jsonl = exportDecisionOutcomes(rows, scope);
  const summary = summarizeDecisionCalibration(jsonl);
  const { bins } = summary.gomodel;
  assert.equal(bins.length, 4);
  assert.deepEqual(bins.slice(0, 3), [
    { lower_bound: 0, upper_bound: 0.5, ...insufficient(2) },
    { lower_bound: 0.5, upper_bound: 0.7, ...insufficient(3) },
    { lower_bound: 0.7, upper_bound: 0.9, ...insufficient(3) },
  ]);
  const { mean_confidence, brier_score, ...lastBin } = bins[3];
  assert.deepEqual(lastBin, {
    lower_bound: 0.9, upper_bound: 1, sample_count: 5, status: "descriptive", action_agreement_rate: 1,
  });
  assert.ok(Math.abs(mean_confidence - 0.948) < 1e-12);
  assert.ok(Math.abs(brier_score - 0.00452) < 1e-12);

  const reordered = jsonl.trimEnd().split("\n").reverse().join("\n") + "\n";
  assert.deepEqual(summarizeDecisionCalibration(reordered), summary);
});

test("reports insufficient data for empty and sparse model samples", () => {
  const empty = summarizeDecisionCalibration(exportDecisionOutcomes([], scope));
  assert.equal(empty.sample_count, 0);
  assert.deepEqual(empty.source_counts, { rule: 0, gomodel: 0, fallback: 0 });
  const { bins, ...model } = empty.gomodel;
  assert.deepEqual(model, insufficient(0));
  assert.deepEqual(bins.map(({ lower_bound, upper_bound, ...metrics }) => metrics), Array(4).fill(insufficient(0)));

  const modelLine = validLine.replace('"fallback"', '"gomodel"');
  const sparse = summarizeDecisionCalibration(modelLine.repeat(4));
  const { bins: sparseBins, ...sparseModel } = sparse.gomodel;
  assert.deepEqual(sparseModel, insufficient(4));
  assert.deepEqual(sparseBins[0], { lower_bound: 0, upper_bound: 0.5, ...insufficient(4) });
});

test("bounds input bytes and record counts without dropping observations", () => {
  const full = summarizeDecisionCalibration(validLine.repeat(100));
  assert.equal(full.sample_count, 100);
  assert.deepEqual(full.source_counts, { rule: 0, gomodel: 0, fallback: 100 });
  assert.equal(full.gomodel.status, "insufficient-data");
  assert.throws(() => summarizeDecisionCalibration(validLine.repeat(101)), /at most 100 redacted/);
  for (const input of [null, [], "x".repeat(16_385), "界".repeat(6_000)]) {
    assert.throws(() => summarizeDecisionCalibration(input), /of at most 16 KiB/);
  }
});

test("rejects malformed or unredacted JSONL with fixed error messages", () => {
  const invalidLines = [
    "\n", "null\n", "{}\n", '{fixture-private-payload\n',
    validLine.replace('"schema_version":1', '"schema_version":2'),
    validLine.replace('"fallback"', '"fixture-private-source"'),
    validLine.replace('"source":', '"source":"fixture-private-shadowed","source":'),
    validLine.replace('{', '{"project":"fixture-private-project",'),
    validLine.replace(',"action_matches_outcome":true', ''),
    validLine.replace('"action_matches_outcome":true', '"action_matches_outcome":1'),
    validLine.replace('"outcome_ok":false', '"outcome_ok":0'),
    ...["-0.1", "1.01", "1e400", '"0"', "null"].map(value => validLine.replace('"confidence":0', `"confidence":${value}`)),
  ];
  for (const line of invalidLines) {
    assert.throws(() => summarizeDecisionCalibration(validLine + line), {
      name: "TypeError", message: "Invalid version 1 redacted decision outcome record",
    });
  }
  assert.throws(() => summarizeDecisionCalibration(validLine.trimEnd()), {
    name: "TypeError", message: "Expected LF-terminated decision outcome JSONL",
  });
});
