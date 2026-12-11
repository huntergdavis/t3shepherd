import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  exportDecisionOutcomes, projectDecisionCalibrationEvidence, projectKevOutcomeFixtures, summarizeDecisionCalibration,
  summarizeDecisionRuleCandidate,
} from "../lib/decision-learn.mjs";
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
const kevRevision = "6b719c3c3f367295f6ef336f4f751cf5ff970abc";
const kevCli = fileURLToPath(new URL("../scripts/decision-learn.mjs", import.meta.url));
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

  const candidate = summarizeDecisionRuleCandidate(rows, { ...scope, action: input.decision.action });
  assert.deepEqual(candidate, {
    schema_version: 1,
    review_only: true,
    status: "insufficient-data",
    minimum_sample_count: 10,
    minimum_support_rate: 0.95,
    sample_count: 2,
    support_count: 1,
    conflict_count: 1,
    source_counts: { rule: 1, gomodel: 1, fallback: 0 },
    support_rate: null,
  });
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

test("projects redacted synthetic outcomes into two independent Kev boolean labels", () => {
  const cases = [
    ["rule", 1, true, true],
    ["gomodel", 0.8, true, false],
    ["fallback", 0, false, true],
    ["gomodel", 0.2, false, false],
  ];
  const rows = cases.map(([source, confidence, success, agreement], index) => ({
    ...completed,
    id: cases.length - index,
    source,
    confidence,
    outcome_ok: Number(success),
    outcome_action: agreement ? completed.chosen_action : "fixture-private-other-choice",
    state_text: "fixture-private-state",
    questions_json: "fixture-private-questions",
    outcome_notes: "fixture-private-notes",
  }));
  const jsonl = projectKevOutcomeFixtures(exportDecisionOutcomes(rows, scope), kevRevision);
  assert.ok(jsonl.endsWith("\n"));
  assert.equal(jsonl.split("\n").length, cases.length + 1);
  assert.ok(!jsonl.includes("fixture-private"));
  assert.deepEqual(decode(jsonl), cases.map(([source, confidence, success, agreement]) => ({
    state: { source, confidence },
    questions: {
      outcome_ok: {
        type: "noul",
        instructions: "Did the decision have a successful recorded outcome?",
        label: success,
      },
      action_matches_outcome: {
        type: "noul",
        instructions: "Did the chosen action match the recorded outcome action?",
        label: agreement,
      },
    },
  })));
});

test("requires the pinned Kev source revision and exact redacted version 1 records", () => {
  for (const revision of [undefined, "main", "kev-1.0", kevRevision.slice(0, 7), "fixture-private-revision"]) {
    assert.throws(() => projectKevOutcomeFixtures(validLine, revision), {
      name: "TypeError", message: "Unsupported Kev training schema revision",
    });
  }
  const invalidLines = [
    validLine.replace('"schema_version":1', '"schema_version":2'),
    validLine.replace('}\n', ',"state":"fixture-private-state"}\n'),
    validLine.replace('"source":"fallback"', '"source":"fixture-private-source","source":"fallback"'),
    validLine.replace('"outcome_ok":false', '"outcome_ok":0'),
  ];
  for (const line of invalidLines) {
    assert.throws(() => projectKevOutcomeFixtures(validLine + line, kevRevision), {
      name: "TypeError", message: "Invalid version 1 redacted decision outcome record",
    });
  }
});

test("bounds the Kev fixture export and refuses an empty training file", () => {
  assert.equal(decode(projectKevOutcomeFixtures(validLine.repeat(100), kevRevision)).length, 100);
  assert.throws(() => projectKevOutcomeFixtures(validLine.repeat(101), kevRevision), /at most 100 redacted/);
  assert.throws(() => projectKevOutcomeFixtures("界".repeat(6_000), kevRevision), /at most 16 KiB/);
  assert.throws(() => projectKevOutcomeFixtures(validLine.trimEnd(), kevRevision), /LF-terminated/);
  assert.throws(() => projectKevOutcomeFixtures("", kevRevision), /at least one decision outcome/);
});

function kevCliDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "decision-learn-cli-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
}

function runKevCli(directory, input, args, nodeArgs = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, kevCli, "export-kev", ...args], {
    cwd: directory,
    input,
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, "");
  return result;
}

test("exports 100 bounded redacted lines through the CLI in the pinned Kev format", t => {
  const directory = kevCliDirectory(t);
  const input = validLine.repeat(100);
  const result = runKevCli(directory, input, ["--out", "kev.jsonl"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(readdirSync(directory), ["kev.jsonl"]);
  const path = join(directory, "kev.jsonl");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, "utf8"), projectKevOutcomeFixtures(input, kevRevision));
});

test("refuses to select a workflow or ledger through the offline CLI", t => {
  const directory = kevCliDirectory(t);
  for (const option of ["--workflow", "--ledger"]) {
    const result = runKevCli(directory, validLine, [option, "fixture-private", "--out", "kev.jsonl"]);
    assert.equal(result.status, 2);
    assert.equal(result.stderr,
      "Run node scripts/decision-learn.mjs export-kev --out <new-kev.jsonl> < redacted-v1.jsonl\n" +
      "export-kev reads one-scope redacted v1 JSONL on stdin; workflow/scope selection happens upstream (v1 records carry no workflow field).\n");
  }
  assert.deepEqual(readdirSync(directory), []);
});

test("usage text mentions the one-scope stdin contract", t => {
  const directory = kevCliDirectory(t);
  const result = runKevCli(directory, validLine, ["--out"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /one-scope redacted v1 JSONL on stdin/);
  assert.match(result.stderr, /workflow\/scope selection happens upstream/);
  assert.match(result.stderr, /v1 records carry no workflow field/);
});

test("refuses noncanonical or oversized stdin without publishing a partial export", t => {
  const directory = kevCliDirectory(t);
  const invalidInputs = [
    ["empty", ""],
    ["missing final LF", validLine.trimEnd()],
    ["unredacted second line", validLine + validLine.replace("}\n", ',"state":"fixture-private-state"}\n')],
    ["UTF-8 BOM", "\uFEFF" + validLine],
    ["invalid UTF-8", Buffer.concat([Buffer.from(validLine), Buffer.from([0xff, 0x0a])])],
    ["SQLite header", "SQLite format 3\0"],
    ["too many records", validLine.repeat(101)],
    ["too many bytes", validLine + "界".repeat(6_000) + "\n"],
  ];
  for (const [description, input] of invalidInputs) {
    const result = runKevCli(directory, input, ["--out", "kev.jsonl"]);
    assert.equal(result.status, 1, description);
    assert.equal(result.stderr, "Expected 1–100 canonical redacted v1 JSONL records on stdin, up to 16 KiB.\n");
    assert.deepEqual(readdirSync(directory), [], description);
  }
});

test("leaves existing outputs and symlinks intact and cleans up a failed publication", t => {
  const directory = kevCliDirectory(t);
  const existing = join(directory, "existing.jsonl");
  const symlink = join(directory, "link.jsonl");
  writeFileSync(existing, "prior contents");
  symlinkSync("missing-target.jsonl", symlink);

  for (const output of ["existing.jsonl", "link.jsonl", "missing-parent/kev.jsonl"]) {
    const result = runKevCli(directory, validLine, ["--out", output]);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "Could not publish the Kev export to a new file.\n");
  }
  assert.equal(readFileSync(existing, "utf8"), "prior contents");
  assert.equal(readlinkSync(symlink), "missing-target.jsonl");
  assert.deepEqual(readdirSync(directory).sort(), ["existing.jsonl", "link.jsonl"]);
});

test("removes staged bytes when a Kev file write fails partway through", t => {
  const directory = kevCliDirectory(t);
  writeFileSync(join(directory, "fail-write.mjs"), `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const { writeFile } = fs;
    fs.writeFile = async (path, contents, options) => {
      await writeFile(path, contents.slice(0, 10), options);
      throw new Error("fixture-private-write-error");
    };
    syncBuiltinESMExports();
  `);

  const result = runKevCli(directory, validLine, ["--out", "kev.jsonl"], ["--import", "./fail-write.mjs"]);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "Could not publish the Kev export to a new file.\n");
  assert.deepEqual(readdirSync(directory), ["fail-write.mjs"]);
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

function supportingRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    ...completed, id: index + 1, source: "gomodel", confidence: 0.9, outcome_ok: 1,
  }));
}

const candidateScope = { ...scope, action: completed.chosen_action };

test("refuses empty and sparse rule candidate evidence and admits 10 complete agreements for review", () => {
  const empty = summarizeDecisionRuleCandidate([], candidateScope);
  assert.equal(empty.status, "insufficient-data");
  assert.equal(empty.sample_count, 0);
  assert.equal(empty.support_count, 0);
  assert.equal(empty.conflict_count, 0);
  assert.equal(empty.support_rate, null);

  const rows = supportingRows(10);
  const partial = { ...rows[9], outcome_at: null };
  const malformed = { ...rows[9], id: 11, outcome_ok: true };
  const sparse = summarizeDecisionRuleCandidate([...rows.slice(0, 9), partial, malformed], candidateScope);
  assert.equal(sparse.status, "insufficient-data");
  assert.equal(sparse.sample_count, 9);
  assert.equal(sparse.support_count, 9);
  assert.equal(sparse.conflict_count, 0);
  assert.equal(sparse.support_rate, null);

  const eligible = summarizeDecisionRuleCandidate(rows, candidateScope);
  assert.equal(eligible.status, "eligible-for-human-review");
  assert.equal(eligible.review_only, true);
  assert.equal(eligible.sample_count, 10);
  assert.equal(eligible.support_count, 10);
  assert.equal(eligible.conflict_count, 0);
  assert.equal(eligible.support_rate, 1);
});

test("keeps failures, action disagreements and successful alternate actions as candidate conflicts", () => {
  const rows = supportingRows(10);
  const other = "fixture-private-alternate";
  rows.push(
    { ...completed, id: 11 },
    { ...completed, id: 12, source: "rule", confidence: 1, outcome_ok: 1, outcome_action: other },
    { ...completed, id: 13, outcome_ok: 1, chosen_action: other, outcome_action: other },
  );
  const summary = summarizeDecisionRuleCandidate(rows, candidateScope);
  assert.equal(summary.status, "below-support-threshold");
  assert.equal(summary.sample_count, 13);
  assert.equal(summary.support_count, 10);
  assert.equal(summary.conflict_count, 3);
  assert.equal(summary.support_rate, 10 / 13);
  assert.deepEqual(summary.source_counts, { rule: 1, gomodel: 10, fallback: 2 });

  const alternate = summarizeDecisionRuleCandidate(rows, { ...scope, action: other });
  assert.equal(alternate.support_count, 1);
  assert.equal(alternate.conflict_count, 12);
});

test("uses an inclusive 95 percent candidate support threshold without rounding up", () => {
  const rows = [...supportingRows(19), { ...completed, id: 20 }];
  const exact = summarizeDecisionRuleCandidate(rows, candidateScope);
  assert.equal(exact.status, "eligible-for-human-review");
  assert.equal(exact.support_count, 19);
  assert.equal(exact.conflict_count, 1);
  assert.equal(exact.support_rate, 0.95);

  const below = summarizeDecisionRuleCandidate(rows.slice(1), candidateScope);
  assert.equal(below.status, "below-support-threshold");
  assert.equal(below.support_rate, 18 / 19);
});

test("counts the full bounded candidate fixture and emits only deterministic aggregate evidence", () => {
  const rows = supportingRows(256);
  rows[0] = Object.freeze({
    ...rows[0], outcome_ok: 0,
    get state_text() { assert.fail("the candidate summary read private state"); },
    get questions_json() { assert.fail("the candidate summary read private questions"); },
    toJSON() { assert.fail("the candidate summary serialized a fixture row"); },
    outcome_notes: "fixture-private-notes",
    state_sha256: "fixture-private-hash",
    subject_ref: "fixture-private-subject",
  });
  Object.freeze(rows);
  const summary = summarizeDecisionRuleCandidate(rows, candidateScope);
  assert.equal(summary.sample_count, 256);
  assert.equal(summary.support_count, 255);
  assert.equal(summary.conflict_count, 1);
  assert.equal(summary.support_rate, 255 / 256);
  const evidence = JSON.stringify(summary);
  assert.equal(evidence, JSON.stringify(summarizeDecisionRuleCandidate(rows.toReversed(), candidateScope)));
  assert.ok(!evidence.includes("fixture-private"));
});

test("rejects oversized candidate fixtures, duplicate IDs and invalid scope without echoing evidence", () => {
  for (const rows of [null, "fixture-private.sqlite", Array(257)]) {
    assert.throws(() => summarizeDecisionRuleCandidate(rows, candidateScope), {
      name: "TypeError", message: "Expected an array of at most 256 decision fixture rows",
    });
  }
  assert.throws(() => summarizeDecisionRuleCandidate([completed, { ...completed, outcome_ok: 1 }], candidateScope), {
    name: "TypeError", message: "Duplicate decision outcome export row ID",
  });
  for (const field of ["project", "workflow", "action"]) {
    assert.throws(() => summarizeDecisionRuleCandidate([completed], { ...candidateScope, [field]: "fixture private" }), {
      name: "TypeError", message: "Expected a 1–64 character attribution slug",
    });
  }
});

const calendarDates = { startDate: "2024-02-27", endDate: "2024-03-04" };
const calendarScope = { ...scope, ...calendarDates };
const usageReport = {
  status: "ok",
  errors: [],
  scope: "/projects/" + scope.project,
  window: { days: 7, kind: "calendar", timeZone: "UTC", ...calendarDates },
  totals: {
    requests: 18, inputTokens: 70, outputTokens: 30, tokens: 100,
    uncachedInputTokens: 65, cachedInputTokens: 5, cacheWriteInputTokens: 0,
    providerCost: 2.5, billedCost: 2.75,
  },
};

function calendarOutcome(id, fields = {}) {
  return {
    ...completed, id,
    created_at: "2024-02-29T03:00:00.000Z", outcome_at: "2024-02-29T04:00:00.000Z",
    ...fields,
  };
}

test("projects project usage beside bounded workflow calibration for the matching UTC dates", () => {
  const model = Array.from({ length: 5 }, (_, index) => calendarOutcome(index + 1, {
    source: "gomodel", confidence: 0.5,
    outcome_action: index < 3 ? completed.chosen_action : "fixture-private-other-choice",
    outcome_ok: index % 2,
  }));
  model[0].created_at = model[0].outcome_at = "2024-02-27T00:00:00.000Z";
  model[4].outcome_at = "2024-03-04T23:59:59.999Z";
  const rows = [
    ...model,
    calendarOutcome(6, { source: "rule", confidence: 1, cost_usd: 0 }),
    {
      ...calendarOutcome(7),
      get cost_usd() { assert.fail("the projection read a per-decision cost"); },
      outcome_notes: "fixture-private-outcome",
    },
    calendarOutcome(1, { project: "other-project" }),
    calendarOutcome(2, { workflow: "other-workflow" }),
    calendarOutcome(8, { created_at: "2024-02-26T23:59:59.999Z" }),
    calendarOutcome(9, { outcome_at: "2024-03-05T00:00:00.000Z" }),
    calendarOutcome(10, { created_at: "2024-03-05T00:00:00.000Z", outcome_at: "2024-03-05T00:00:00.000Z" }),
    calendarOutcome(11, { outcome_at: "2024-02-29T02:59:59.999Z" }),
    calendarOutcome(12, { created_at: "2024-02-30T03:00:00.000Z", outcome_at: "2024-03-01T04:00:00.000Z" }),
    calendarOutcome(13, { created_at: null }),
    calendarOutcome(14, { outcome_at: null }),
  ];
  const { workflow_calibration: calibration, ...context } =
    projectDecisionCalibrationEvidence(rows, usageReport, calendarScope);
  assert.deepEqual(context, {
    schema_version: 1,
    alignment: "calendar-dates-only",
    window: usageReport.window,
    project_usage: { status: "available", totals: { requests: 18, providerCost: 2.5, billedCost: 2.75 } },
  });
  assert.equal(calibration.eligible_outcome_count, 7);
  assert.equal(calibration.sample_count, 7);
  assert.deepEqual(calibration.source_counts, { rule: 1, gomodel: 5, fallback: 1 });
  const { bins, ...overall } = calibration.gomodel;
  assert.deepEqual(overall, {
    sample_count: 5, status: "descriptive", mean_confidence: 0.5, action_agreement_rate: 0.6, brier_score: 0.25,
  });
  assert.deepEqual(bins.map(bin => bin.sample_count), [0, 5, 0, 0]);
  assert.doesNotMatch(JSON.stringify({ context, calibration }), /fixture-private/);
});

test("preserves reported zero requests and nullable provider and billed costs independently", () => {
  const calendar = { ...calendarScope, startDate: "2024-02-04" };
  for (const [providerCost, billedCost] of [[null, null], [null, 0], [0, null], [0, 0]]) {
    const report = {
      ...usageReport,
      window: { ...usageReport.window, days: 30, startDate: calendar.startDate },
      totals: { requests: 0, providerCost, billedCost },
    };
    const result = projectDecisionCalibrationEvidence([], report, calendar);
    assert.deepEqual(result.project_usage, { status: "available", totals: { requests: 0, providerCost, billedCost } });
    assert.equal(result.workflow_calibration.eligible_outcome_count, 0);
    const { bins, ...overall } = result.workflow_calibration.gomodel;
    assert.deepEqual(overall, insufficient(0));
  }
});

test("withholds unavailable, mismatched and invalid usage while retaining workflow evidence", () => {
  const day = { ...calendarScope, startDate: "2024-02-29", endDate: "2024-02-29" };
  const reportForDay = {
    ...usageReport, window: { days: 1, kind: "calendar", timeZone: "UTC", startDate: day.startDate, endDate: day.endDate },
  };
  const rows = [calendarOutcome(1)];
  assert.equal(projectDecisionCalibrationEvidence(rows, reportForDay, day).project_usage.status, "available");
  const reports = [
    [undefined, "unavailable"],
    [{
      status: "degraded", errors: ["usage_unavailable"], scope: reportForDay.scope,
      window: { ...reportForDay.window, startDate: null, endDate: null }, totals: null,
    }, "unavailable"],
    [{ ...reportForDay, scope: "/projects/other-project" }, "scope-mismatch"],
    [{ ...reportForDay, scope: reportForDay.scope + "/roles/decision-router" }, "scope-mismatch"],
    ...[
      { timeZone: "America/Los_Angeles" },
      { kind: "rolling" },
      { days: 30 },
      { startDate: "2024-03-01", endDate: "2024-03-01" },
    ].map(fields => [{ ...reportForDay, window: { ...reportForDay.window, ...fields } }, "window-mismatch"]),
    [Object.create(null), "invalid-report"],
    ...[
      { requests: -1 },
      { requests: "0" },
      { providerCost: undefined },
      { billedCost: Infinity },
    ].map(fields => [{ ...reportForDay, totals: { ...reportForDay.totals, ...fields } }, "invalid-report"]),
  ];
  for (const [report, status] of reports) {
    const result = projectDecisionCalibrationEvidence(rows, report, day);
    assert.deepEqual(result.project_usage, { status, totals: null });
    assert.equal(result.workflow_calibration.eligible_outcome_count, 1);
    assert.equal(result.workflow_calibration.sample_count, 1);
  }
});

test("makes the newest-100 sample cap explicit after counting bounded eligible outcomes", () => {
  const rows = Array.from({ length: 256 }, (_, index) =>
    calendarOutcome(index + 1, { source: index >= 156 ? "rule" : "fallback" }));
  const evidence = projectDecisionCalibrationEvidence(rows, usageReport, calendarScope);
  const calibration = evidence.workflow_calibration;
  assert.equal(calibration.eligible_outcome_count, 256);
  assert.equal(calibration.sample_count, 100);
  assert.deepEqual(calibration.source_counts, { rule: 100, gomodel: 0, fallback: 0 });
  assert.deepEqual(projectDecisionCalibrationEvidence(rows.toReversed(), usageReport, calendarScope), evidence);
  assert.throws(() => projectDecisionCalibrationEvidence([...rows, calendarOutcome(257)], usageReport, calendarScope),
    /Expected an array of at most 256 decision fixture rows/);
});

test("rejects ambiguous dates, unsupported calendar lengths and duplicate eligible IDs", () => {
  for (const startDate of [null, "2024-02-30", "2024-02-28", "2024-03-05", "2024-02-27T00:00:00.000Z"]) {
    assert.throws(() => projectDecisionCalibrationEvidence([], usageReport, { ...calendarScope, startDate }),
      /Expected a 1, 7, or 30 day UTC calendar window/);
  }
  assert.throws(() => projectDecisionCalibrationEvidence([calendarOutcome(1), calendarOutcome(1)], usageReport, calendarScope),
    /Duplicate decision outcome export row ID/);
});
