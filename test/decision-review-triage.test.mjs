import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { queryDecisions, recordDecision } from "../lib/decision-ledger.mjs";
import { createReviewTriage } from "../lib/decisions/review-triage.mjs";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/review-triage.json", import.meta.url), "utf8"));
const { confirmedBug, uncoveredMainPath, nonblockingData, ancillaryCoverage, unverifiedSecurity } = fixtures;
const question = "has_reproduced_evidence";
const predicate = probability => ({ status: 200, body: { answers: [{ name: question, type: "predicate", probability }] } });
const withKind = (kind, evidenceKind) => ({
  kind, evidence: { ...confirmedBug.evidence, kind: evidenceKind },
});

test("deterministic rules require evidence matching the owner's blocker criteria", async () => {
  let calls = 0;
  const triage = createReviewTriage({ requestDecision: () => { calls++; return predicate(0); } });
  for (const [finding, reason] of [
    [confirmedBug, "confirmed-defect"],
    [withKind("security_flaw", "defect_trace"), "confirmed-defect"],
    [withKind("permission_flaw", "defect_trace"), "confirmed-defect"],
    [withKind("regression", "reproduction"), "confirmed-defect"],
    [withKind("data_loss", "failing_test"), "confirmed-defect"],
    [withKind("unmet_owner_requirement", "requirement_check"), "unmet-owner-requirement"],
    [uncoveredMainPath, "untested-main-change"],
  ]) {
    assert.deepEqual(await triage(finding), {
      workflow: "review_triage", advisory: true, disposition: "blocker", source: "rule",
      confidence: 1, has_reproduced_evidence_probability: null, reason,
      non_blocking_reason: null, needs_human_review: false, needs_vp_ruling: false,
    });
  }
  assert.equal(calls, 0);
});

test("only supported correctness, data and security concerns receive final follow-up advice", async () => {
  const triage = createReviewTriage();
  for (const kind of ["correctness", "data", "security"]) {
    const advice = await triage({ ...nonblockingData, kind });
    assert.equal(advice.disposition, "valid_followup");
    assert.equal(advice.source, "rule");
    assert.equal(advice.reason, "nonblocking-impact");
    assert.equal(advice.needs_human_review, false);
    assert.match(advice.non_blocking_reason, new RegExp(`^The verified ${kind} concern [^\\n]+\\.$`));
  }
});

test("clear cosmetic or ancillary coverage findings receive visible noise advice", async () => {
  const triage = createReviewTriage();
  for (const kind of ["polish", "comments", "wording", "style"]) {
    const advice = await triage(withKind(kind, "scope_check"));
    assert.equal(advice.disposition, "drop_noise");
    assert.equal(advice.source, "rule");
    assert.equal(advice.reason, "cosmetic-only");
  }
  const advice = await triage(ancillaryCoverage);
  assert.equal(advice.disposition, "drop_noise");
  assert.equal(advice.source, "rule");
  assert.equal(advice.reason, "ancillary-coverage-only");
});

test("incomplete or contradictory evidence stays provisional even with a confident answer", async () => {
  const triage = createReviewTriage({ requestDecision: () => predicate(1) });
  for (const finding of [
    { kind: confirmedBug.kind, disposition: "blocker", evidence: "failing test" },
    unverifiedSecurity,
    { ...confirmedBug, evidence: { ...confirmedBug.evidence, verified: "true" } },
    { ...confirmedBug, evidence: { ...confirmedBug.evidence, ref: "unsourced" } },
    { ...confirmedBug, evidence: { ...confirmedBug.evidence, ref: "/lib/file.mjs:1" } },
    { ...confirmedBug, evidence: { ...confirmedBug.evidence, ref: "lib/../file.mjs:1" } },
    { ...confirmedBug, evidence: { ...confirmedBug.evidence, ref: "lib/file.mjs:0" } },
    { ...confirmedBug, evidence: { ...confirmedBug.evidence, ref: "a".repeat(256) + ":1" } },
    withKind("coverage_only", "main_path_coverage_gap"),
    withKind("untested_main_changed_path", "ancillary_coverage_gap"),
    withKind("correctness", "failing_test"),
    withKind("polish", "failing_test"),
    { kind: "wording" },
  ]) {
    assert.deepEqual(await triage(finding), {
      workflow: "review_triage", advisory: true, disposition: "valid_followup", source: "synthetic",
      confidence: 1, has_reproduced_evidence_probability: 1, reason: "synthetic-evidence-assessment",
      non_blocking_reason: null, needs_human_review: true, needs_vp_ruling: false,
    });
  }
});

test("projects one predicate request and keeps both polarities advisory", async () => {
  for (const [probability, source, reason] of [
    [0.8, "synthetic", "synthetic-evidence-assessment"],
    [0.2, "synthetic", "synthetic-evidence-assessment"],
    [0.6, "fallback", "low-confidence"],
    [0.4, "fallback", "low-confidence"],
    [0.5, "fallback", "low-confidence"],
  ]) {
    const requests = [];
    const triage = createReviewTriage({ requestDecision(request, signal) {
      assert.ok(signal instanceof AbortSignal);
      requests.push(request);
      const reply = predicate(probability);
      reply.body.answers[0].disposition = "drop_noise";
      return reply;
    } });
    const advice = await triage({ ...unverifiedSecurity, note: "synthetic private input detail" });
    assert.equal(requests.length, 1);
    const [{ method, path, body }] = requests;
    assert.deepEqual([method, path, body.model, body.input], [
      "POST", "/v1/decisions", "shepherd/decision", "security_flaw:unverified",
    ]);
    assert.deepEqual(body.questions.map(({ name, type }) => [name, type]), [[question, "predicate"]]);
    assert.equal(advice.source, source);
    assert.equal(advice.reason, reason);
    assert.equal(advice.confidence, Math.max(probability, 1 - probability));
    assert.equal(advice.has_reproduced_evidence_probability, probability);
    assert.equal(advice.disposition, "valid_followup");
    assert.equal(advice.needs_human_review, true);
  }
});

test("offline, refused, malformed and failed predicate responses preserve the finding", async () => {
  for (const [requestDecision, reason] of [
    [undefined, "client-unavailable"],
    [() => ({ status: 200, body: { answers: [{ name: question, type: "refusal", reason: "synthetic private refusal" }] } }), "refusal"],
    [() => predicate("0.9"), "invalid-response"],
    [() => { throw new Error("synthetic private client error"); }, "client-unavailable"],
  ]) {
    const triage = createReviewTriage({ requestDecision });
    assert.deepEqual(await triage(unverifiedSecurity), {
      workflow: "review_triage", advisory: true, disposition: "valid_followup", source: "fallback",
      confidence: 0, has_reproduced_evidence_probability: null, reason,
      non_blocking_reason: null, needs_human_review: true, needs_vp_ruling: false,
    });
  }
});

test("disputes and the two-HOLD cap produce a human ruling cue independent of probability", async () => {
  let calls = 0;
  const triage = createReviewTriage({ requestDecision: () => { calls++; return predicate(1); } });
  const disputed = await triage({ ...confirmedBug, disputed: true });
  assert.equal(disputed.reason, "disputed-finding");
  assert.equal(disputed.disposition, "valid_followup");
  assert.equal(disputed.needs_human_review, true);
  assert.equal(disputed.needs_vp_ruling, true);
  assert.equal((await triage({ ...confirmedBug, holdRounds: 1 })).needs_vp_ruling, false);
  for (const holdRounds of [2, 3]) {
    const capped = await triage({ ...confirmedBug, holdRounds });
    assert.equal(capped.disposition, "blocker");
    assert.equal(capped.needs_vp_ruling, true);
    assert.equal(capped.needs_human_review, true);
  }
  for (const finding of [
    undefined, [], { kind: "unknown" }, { ...confirmedBug, holdRounds: "2" },
    { ...confirmedBug, holdRounds: -1 }, { ...confirmedBug, disputed: 1 },
  ]) {
    const invalid = await triage(finding);
    assert.equal(invalid.reason, "invalid-input");
    assert.equal(invalid.disposition, "valid_followup");
    assert.equal(invalid.needs_human_review, true);
    assert.equal(invalid.needs_vp_ruling, false);
  }
  assert.equal((await triage({ kind: "unknown", holdRounds: 2 })).needs_vp_ruling, true);
  assert.equal((await triage({ ...confirmedBug, disputed: true, holdRounds: null })).needs_vp_ruling, true);
  assert.equal(calls, 0);
});

test("the opt-in ledger receives only the sanitized projection and records no outcome", async t => {
  const directory = mkdtempSync(join(tmpdir(), "review-triage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "test-ledger.sqlite");
  const privateFixture = "synthetic-private-marker";
  const triage = createReviewTriage({
    requestDecision: () => ({ ...predicate(0.6), privateFixture }),
    recordAdvice: entry => recordDecision(path, entry),
  });
  const finding = {
    ...unverifiedSecurity,
    evidence: { ...unverifiedSecurity.evidence, ref: `lib/${privateFixture}.mjs:51` },
    project: privateFixture,
    detail: privateFixture,
  };
  const fallback = await triage(finding);
  const rule = await triage(confirmedBug);
  const [ruleRow, fallbackRow] = queryDecisions(path, { project: "synthetic-review-triage", workflow: "review_triage" });
  assert.equal(ruleRow.id, rule.decision_id);
  assert.equal(ruleRow.chosen_action, "blocker");
  assert.equal(ruleRow.source, "rule");
  assert.equal(ruleRow.outcome_action, null);
  assert.equal(fallbackRow.id, fallback.decision_id);
  assert.equal(fallbackRow.source, "fallback");
  assert.equal(fallbackRow.chosen_action, "valid_followup");
  assert.equal(fallbackRow.reason, "low-confidence");
  assert.deepEqual(JSON.parse(fallbackRow.state_text), {
    kind: "security_flaw", evidenceKind: null, holdRounds: 0, disputed: false,
  });
  assert.deepEqual(JSON.parse(fallbackRow.answers_json), [{ name: question, type: "predicate", probability: 0.6 }]);
  assert.equal(fallbackRow.outcome_action, null);
  assert.equal(String(readFileSync(path)).includes(privateFixture), false);

  const failingSink = createReviewTriage({ recordAdvice() { throw new Error(privateFixture); } });
  assert.deepEqual(await failingSink(confirmedBug), {
    ...await createReviewTriage()(confirmedBug), ledger_status: "unavailable",
  });
});

test("CLI emits one sanitized JSON advisory for a checked-in fixture or malformed input", () => {
  const script = fileURLToPath(new URL("../scripts/triage-finding.mjs", import.meta.url));
  const run = input => {
    const result = spawnSync(process.execPath, [script], { input, encoding: "utf8", timeout: 5_000 });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trimEnd().split("\n").length, 1);
    assert.equal(result.stdout.includes("synthetic-private"), false);
    return JSON.parse(result.stdout);
  };
  const advice = run(JSON.stringify({ ...confirmedBug, note: "synthetic-private" }));
  assert.equal(advice.source, "rule");
  assert.equal(advice.disposition, "blocker");
  assert.equal(run(JSON.stringify(unverifiedSecurity)).reason, "client-unavailable");
  for (const input of [
    "not JSON synthetic-private",
    JSON.stringify({ ...confirmedBug, note: "x".repeat(8_193) }),
    Buffer.from([0x7b, 0x22, 0xc0, 0x22, 0x3a, 0x31, 0x7d]),
  ]) {
    const invalid = run(input);
    assert.equal(invalid.advisory, true);
    assert.equal(invalid.disposition, "valid_followup");
    assert.equal(invalid.reason, "invalid-input");
    assert.equal(invalid.needs_human_review, true);
  }
});

const dispositionReply = (answer) => ({ status: 200, body: { answers: { disposition: answer } } });

test("typed fixture choices stay visible and provisional regardless of the suggested disposition", async () => {
  const choices = ["blocker", "valid_followup", "drop_noise"];
  for (const choice of choices) {
    const probabilities = Object.fromEntries(choices.map(value => [value, value === choice ? 0.9 : 0.05]));
    const triage = createReviewTriage({
      requestSyntheticDisposition({ body }) {
        assert.equal(body.input, "security_flaw:unverified");
        const [rubric] = body.questions;
        assert.equal(rubric.name, "disposition");
        assert.equal(rubric.type, "choice");
        assert.deepEqual(rubric.choices.map(({ value }) => value), choices);
        return dispositionReply({ type: "choice", choice, confidence: 0.9, probabilities });
      },
      recordAdvice({ decision, stateText }) {
        assert.equal(decision.action, "valid_followup");
        assert.equal(decision.probabilities, undefined);
        assert.equal(decision.typed, undefined);
        assert.equal(stateText.includes("private excerpt"), false);
        return 1;
      },
    });
    const advice = await triage({ ...unverifiedSecurity, note: "private excerpt", holdRounds: 2 });
    assert.equal(advice.disposition, "valid_followup");
    assert.equal(advice.advisory, true);
    assert.equal(advice.source, "synthetic");
    assert.equal(advice.has_reproduced_evidence_probability, null);
    assert.equal(advice.needs_human_review, true);
    assert.equal(advice.needs_vp_ruling, true);
    assert.deepEqual(advice.synthetic_disposition, { choice, confidence: 0.9, probabilities });
    assert.equal(advice.decision_id, 1);
  }
});

test("typed fixtures cannot bypass evidence rules or dispute handling", async () => {
  let calls = 0;
  const triage = createReviewTriage({ requestSyntheticDisposition: () => { calls++; } });
  for (const [finding, disposition, source, needsVp] of [
    [confirmedBug, "blocker", "rule", false],
    [nonblockingData, "valid_followup", "rule", false],
    [ancillaryCoverage, "drop_noise", "rule", false],
    [{ ...confirmedBug, disputed: true }, "valid_followup", "fallback", true],
    [{ ...confirmedBug, holdRounds: -1 }, "valid_followup", "fallback", false],
  ]) {
    const advice = await triage(finding);
    assert.equal(advice.disposition, disposition);
    assert.equal(advice.source, source);
    assert.equal(advice.needs_vp_ruling, needsVp);
    assert.equal(advice.synthetic_disposition, null);
  }
  assert.equal(calls, 0);
});


test("CLI --help prints advisory-only usage text", () => {
  const script = fileURLToPath(new URL("../scripts/triage-finding.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8", timeout: 5_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /ADVISORY-ONLY/);
  assert.match(result.stdout, /never labels, blocks, approves, or merges/i);
  assert.match(result.stdout, /Input \(stdin/);
  assert.match(result.stdout, /Output \(stdout/);
});

test("typed disposition rejects incomplete, normalized and low-confidence fixture replies", async () => {
  const answer = {
    type: "choice", choice: "blocker", confidence: 0.9,
    probabilities: { blocker: 0.9, valid_followup: 0.1, drop_noise: 0 },
  };
  for (const [reply, reason] of [
    [dispositionReply({ ...answer, probabilities: { blocker: 0.9, valid_followup: 0.1 } }), "invalid-response"],
    [dispositionReply({ ...answer, probabilities: { ...answer.probabilities, drop_noise: 0.2 } }), "invalid-response"],
    [dispositionReply({ ...answer, choice: "unknown" }), "invalid-response"],
    [{ status: 200, body: { answers: [{ name: "disposition", ...answer }] } }, "invalid-response"],
    [dispositionReply({ ...answer, confidence: 0.79 }), "low-confidence"],
    [dispositionReply({ type: "refusal" }), "refusal"],
    [{ status: 503 }, "client-unavailable"],
  ]) {
    const triage = createReviewTriage({ requestSyntheticDisposition: () => reply });
    const advice = await triage(unverifiedSecurity);
    assert.equal(advice.source, "fallback");
    assert.equal(advice.reason, reason);
    assert.equal(advice.disposition, "valid_followup");
    assert.equal(advice.synthetic_disposition, null);
    assert.equal(advice.needs_human_review, true);
  }
});
