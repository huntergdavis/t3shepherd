import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { queryDecisions, recordDecision, recordOutcome } from "../lib/decision-ledger.mjs";
import { createScopedDecisionOutcomeReader } from "../lib/decision-outcome-scope.mjs";

const scope = { environmentId: "env-a", projectId: "local-project", workflowId: "local-workflow" };
const labels = { project: "shared-project", workflow: "shared-workflow" };
test("requires the verified grant and exact registered scope before reading a snapshot", () => {
  let reads = 0;
  const read = createScopedDecisionOutcomeReader({ scope, ...labels, readSnapshot() { reads++; return []; } });
  for (const key of Object.keys(scope)) {
    const other = { ...scope, [key]: "other" };
    assert.equal(read(scope, other), undefined);
    assert.equal(read(other, scope), undefined);
    assert.equal(read(other, other), undefined);
  }

  assert.equal(read(undefined, scope), undefined);
  assert.equal(read(scope, { ...scope, path: "caller.sqlite" }), undefined);
  assert.equal(read(scope, { ...scope, ...labels }), undefined);
  assert.equal(read(scope, Object.create(scope)), undefined);
  assert.equal(read(scope, { ...scope, [Symbol("hidden")]: true }), undefined);
  assert.equal(read(scope, { ...scope, get environmentId() { assert.fail("read accessor"); } }), undefined);
  assert.equal(reads, 0);
});

test("isolates same-name ledgers with colliding local IDs before redaction", t => {
  const directory = mkdtempSync(join(tmpdir(), "decision-outcome-scope-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const other = { ...scope, environmentId: "env-b" };
  const bound = { ...scope };
  const reads = [];
  function register(binding, marker) {
    const path = join(directory, marker + ".sqlite");
    const id = recordDecision(path, {
      ...labels, stateText: "private-state",
      decision: { action: "private-action", source: "gomodel", confidence: 0.75 },
    });
    assert.equal(id, 1);
    assert.equal(recordOutcome(path, id, { action: "private-action", ok: true }), true);
    return createScopedDecisionOutcomeReader({
      scope: binding, ...labels,
      readSnapshot(options) {
        assert.deepEqual(options, labels);
        reads.push(marker);
        return queryDecisions(path, options);
      },
    });
  }

  const readA = register(bound, "a");
  const readB = register(other, "b");
  bound.environmentId = other.environmentId;
  assert.equal(readA(other, other), undefined);
  assert.equal(readB(scope, scope), undefined);
  assert.deepEqual(reads, []);

  const a = readA(scope, scope);
  const b = readB(other, other);
  assert.equal(a.calibration.sample_count, 1);
  assert.deepEqual(reads, ["a", "b"]);
  assert.deepEqual(a, b);
  assert.doesNotMatch(JSON.stringify(a), /private|env-a|shared/);
});

test("one bounded snapshot supplies only scoped completed outcomes to export and calibration", () => {
  const completed = Array.from({ length: 105 }, (_, index) => ({
    ...labels, id: index + 1, source: "gomodel",
    confidence: 0.75, chosen_action: "private-action", outcome_action: "private-action",
    outcome_ok: 1, outcome_at: "2026-12-01T00:00:00.000Z",
  }));
  completed[0].confidence = 0.01;
  const newer = Array.from({ length: 150 }, (_, index) => ({
    ...completed[1], id: 106 + index, outcome_at: null,
  }));
  let reads = 0;
  const read = createScopedDecisionOutcomeReader({
    scope, ...labels,
    readSnapshot() {
      reads++;
      return [...completed, ...newer, { ...completed[1], id: 256, workflow: "other-workflow" }];
    },
  });
  const { jsonl, calibration } = read(scope, scope);
  assert.equal(reads, 1);
  const records = jsonl.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(records.length, 100);
  assert.ok(records.every(record => record.confidence === 0.75));
  assert.equal(calibration.gomodel.brier_score, 0.0625);
  assert.equal(calibration.sample_count, 100);
  assert.doesNotMatch(JSON.stringify({ jsonl, calibration }), /private|cost|shared/);
});

test("rejects invalid registrations and fails closed on oversized or failed source reads", () => {
  for (const readSnapshot of [
    () => Array(257),
    () => { throw new Error("private ledger path"); },
  ]) {
    const read = createScopedDecisionOutcomeReader({ scope, ...labels, readSnapshot });
    assert.throws(() => read(scope, scope), { message: "Decision outcome snapshot unavailable" });
  }
  assert.throws(() => createScopedDecisionOutcomeReader({
    scope: { ...scope, workflowId: "" }, ...labels, readSnapshot: () => [],
  }), { message: "Invalid decision outcome binding" });
});
