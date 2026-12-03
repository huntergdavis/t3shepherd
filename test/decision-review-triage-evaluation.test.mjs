import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateReviewTriage } from "../lib/decisions/review-triage-evaluation.mjs";

const corpusUrl = new URL("./fixtures/review-triage-severity.json", import.meta.url);
const cases = JSON.parse(readFileSync(corpusUrl, "utf8"));
const script = fileURLToPath(new URL("../scripts/evaluate-review-triage.mjs", import.meta.url));

const expected = {
  schema_version: 1,
  synthetic_only: true,
  case_count: 20,
  labels: { blocker: 12, valid_followup: 4, drop_noise: 4 },
  offline: {
    false_blockers: 0,
    missed_blockers: 0,
    deferred_blockers: 4,
    human_review: 8,
    abstentions: 7,
    sources: { rule: 13, synthetic: 0, fallback: 7 },
  },
  scripted_predicate: {
    false_blockers: 0,
    missed_blockers: 0,
    deferred_blockers: 4,
    human_review: 8,
    abstentions: 7,
    sources: { rule: 13, synthetic: 5, fallback: 2 },
  },
};

test("the labeled corpus measures offline and confident scripted advice with fixed counts", async () => {
  assert.deepEqual(await evaluateReviewTriage(cases), expected);
  assert.deepEqual(await evaluateReviewTriage([...cases].reverse()), expected);
});

test("counts incorrect blocker advice, unattended misses and human referrals", async () => {
  const byId = new Map(cases.map(entry => [entry.id, entry]));
  // Deliberately swap labels on controls to exercise nonzero error counts.
  const controls = [
    { ...byId.get("changed-counter-behavior"), label: "valid_followup" },
    { ...byId.get("wording-only"), label: "blocker" },
    byId.get("blocker-with-unverified-evidence"),
    byId.get("blocker-at-round-cap"),
    { ...byId.get("blocker-at-round-cap"), id: "false-blocker-at-round-cap", label: "valid_followup" },
  ];
  const { offline, scripted_predicate: scripted } = await evaluateReviewTriage(controls);
  const counts = {
    false_blockers: 2, missed_blockers: 1, deferred_blockers: 1, human_review: 3, abstentions: 1,
  };
  assert.deepEqual(offline, { ...counts, sources: { rule: 4, synthetic: 0, fallback: 1 } });
  assert.deepEqual(scripted, { ...counts, sources: { rule: 4, synthetic: 1, fallback: 0 } });
});

test("rejects an oversized or malformed corpus and duplicate case IDs", async () => {
  const entry = cases[0];
  const maxCases = Array.from({ length: 32 }, (_, i) => ({ ...entry, id: `case-${i}` }));
  assert.equal((await evaluateReviewTriage(maxCases)).case_count, 32);
  for (const invalid of [null, [], [...maxCases, entry]]) {
    await assert.rejects(evaluateReviewTriage(invalid), /Expected 1 to 32/);
  }
  for (const invalid of [
    [null],
    [entry, entry],
    [{ ...entry, id: "x".repeat(49) }],
    [{ ...entry, label: "unknown" }],
    [{ ...entry, label: ["blocker"] }],
    [{ id: entry.id, label: entry.label }],
  ]) {
    await assert.rejects(evaluateReviewTriage(invalid), /Invalid synthetic review-triage case/);
  }
});

test("CLI uses only its checked-in corpus and emits one bounded JSON report", () => {
  const options = { cwd: tmpdir(), encoding: "utf8", timeout: 5_000 };
  const run = (args, input) => {
    const result = spawnSync(process.execPath, [script, ...args], { ...options, input });
    assert.ifError(result.error);
    return result;
  };
  const normal = run([]);
  const withStdin = run([], JSON.stringify([{ id: "external-case", label: "blocker" }]));
  const output = JSON.stringify(expected) + "\n";
  assert.equal(normal.status, 0);
  assert.equal(normal.stdout, output);
  assert.equal(normal.stderr, "");
  assert.equal(withStdin.status, 0);
  assert.equal(withStdin.stdout, output);
  assert.equal(withStdin.stderr, "");

  const unsupported = run(["external-corpus.json"]);
  assert.equal(unsupported.status, 2);
  assert.equal(unsupported.stdout, "");
  assert.match(unsupported.stderr, /^Usage:/);
});
