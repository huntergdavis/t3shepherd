import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { queryDecisions, recordDecision, recordOutcome } from "../lib/decision-ledger.mjs";
import { createModelTierRouter } from "../lib/decisions/model-tier-router.mjs";

const questionName = "needs_strong_reviewer";
const ambiguous = ["lib/widget.mjs"];
const standard = { tier: "standard_impl", provider: "codex", model: "gpt-6.2-sol", effort: "medium" };
const deep = { tier: "deep_design_debug", provider: "codex", model: "gpt-6.2-astra", effort: "high" };
const mechanical = { tier: "mechanical_cheap", provider: "codex", model: "gpt-6.1-terra", effort: "low" };

const response = answer => ({ status: 200, body: { answers: [{ name: questionName, ...answer }] } });
const predicate = probability => response({ type: "predicate", probability });
const fallback = (reason, confidence = 0) => ({
  workflow: "model_tier", ...standard, needs_strong_reviewer: true, source: "fallback", confidence, reason, ruleId: null,
});

test("rules prioritize sensitive paths over cheap docs and bypass the synthetic client", async () => {
  let calls = 0;
  const recommend = createModelTierRouter(() => { calls++; return predicate(0); });

  for (const paths of [
    ["docs/security.md"],
    ["README.md", "lib/approval-broker.mjs"],
    ["src/Auth/session.mjs"],
    ["db/migrations/001.sql"],
    ["src/socket-broker.mjs"],
  ]) {
    assert.deepEqual(await recommend(paths), {
      workflow: "model_tier", ...deep, needs_strong_reviewer: true, source: "rule",
      confidence: 1, reason: null, ruleId: "sensitive-path",
    });
  }

  for (const path of ["README.md", "docs/guide/install.md"]) {
    assert.deepEqual(await recommend([path]), {
      workflow: "model_tier", ...mechanical, needs_strong_reviewer: false, source: "rule",
      confidence: 1, reason: null, ruleId: "single-doc",
    });
  }
  assert.equal(calls, 0);
});

test("accepts one synthetic predicate and maps either confident result to local Codex advice", async () => {
  const paths = ["docs/guide.md", "docs/reference.md"];
  for (const [probability, advice, needsStrongReviewer] of [[0.8, deep, true], [0.2, standard, false]]) {
    const requests = [];
    const recommend = createModelTierRouter((request, signal) => {
      requests.push({ request, signal });
      const reply = response({
        type: "predicate", probability, tier: "mechanical_cheap", model: "synthetic-provider-value",
      });
      reply.body.decisionId = "synthetic-untrusted-id";
      return reply;
    });

    assert.deepEqual(await recommend(paths), {
      workflow: "model_tier", ...advice, needs_strong_reviewer: needsStrongReviewer,
      source: "synthetic", confidence: 0.8, reason: null, ruleId: null,
    });
    assert.equal(requests.length, 1);
    const [{ request, signal }] = requests;
    assert.ok(signal instanceof AbortSignal);
    const { method, path, body } = request;
    assert.deepEqual([method, path, body.model, body.input], ["POST", "/v1/decisions", "shepherd/decision", paths.join("\n")]);
    assert.equal(body.questions.length, 1);
    assert.equal(body.questions[0].name, questionName);
    assert.equal(body.questions[0].type, "predicate");
  }
});

test("bounds input before rules or the predicate without dropping the tail of a valid plan", async () => {
  const paths = Array.from({ length: 16 }, (_, index) => String(index).padStart(3, "0") + "x".repeat(252));
  const inputs = [];
  const recommend = createModelTierRouter(({ body }) => { inputs.push(body.input); return predicate(1); });

  for (const invalid of [
    undefined, "README.md", [], new Array(1), ["README.md", null], ["README.md", "/lib/auth.mjs"],
    ["docs/../README.md"], ["./docs/guide.md"], ["docs//guide.md"], ["docs/guide.md\nlib/auth.mjs"],
    ["docs\\auth.md"], ["docs/\0auth.md"], [...paths, "lib/approval-broker.mjs"], [paths[0] + "x"],
  ]) {
    assert.deepEqual(await recommend(invalid), fallback("invalid-input"));
  }
  assert.deepEqual(inputs, []);
  assert.equal((await recommend(paths)).tier, "deep_design_debug");
  assert.deepEqual(inputs, [paths.join("\n")]);
});

test("uses the strong-review fallback for offline, low-confidence and rejected predicate inputs", async () => {
  assert.deepEqual(await createModelTierRouter()(ambiguous), fallback("client-unavailable"));
  for (const probability of [0.5, 0.4, 0.6]) {
    const recommend = createModelTierRouter(() => predicate(probability));
    assert.deepEqual(await recommend(ambiguous), fallback("low-confidence", Math.max(probability, 1 - probability)));
  }

  const privateDetail = "synthetic error detail";
  for (const [client, reason] of [
    [() => response({ type: "refusal", reason: privateDetail }), "refusal"],
    [() => response({ type: "choice", probability: 1 }), "invalid-response"],
    [() => response({ type: "score", probability: 1 }), "invalid-response"],
    [() => response({ name: "other", type: "predicate", probability: 1 }), "invalid-response"],
    [() => predicate("0.9"), "invalid-response"],
    [() => { throw new Error(privateDetail); }, "client-unavailable"],
  ]) {
    assert.deepEqual(await createModelTierRouter(client)(ambiguous), fallback(reason));
  }
});

test("propagates the predicate deadline and returns the safe recommendation", { timeout: 5_000 }, async () => {
  let signal;
  const recommend = createModelTierRouter((_request, abortSignal) => {
    signal = abortSignal;
    return new Promise(() => {});
  });
  assert.deepEqual(await recommend(ambiguous), fallback("timeout"));
  assert.equal(signal.aborted, true);
});

test("a local decision ID binds advice to a separately supplied synthetic outcome", async t => {
  const directory = mkdtempSync(join(tmpdir(), "model-tier-ledger-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const ledgerPath = join(directory, "decisions.sqlite");
  const project = "synthetic-model-tier";
  const readRows = () => queryDecisions(ledgerPath, { project, workflow: "model_tier" }).map(row => ({ ...row }));
  const token = "ghp_fixture_model_tier_0123456789";
  const upstreamId = "untrusted-fixture-decision-id";
  const plannedPath = `lib/${token}.mjs`;
  const requested = [];
  const recommend = createModelTierRouter(({ body }) => {
    requested.push(body.input);
    const reply = predicate(body.input === plannedPath ? 0.9 : 0.6);
    reply.body.decisionId = upstreamId;
    reply.body.usage = { input_tokens: 7, output_tokens: 3 };
    return reply;
  }, { recordAdvice: entry => recordDecision(ledgerPath, { ...entry, project }) });

  const rule = await recommend(["docs/security.md"]);
  assert.deepEqual(requested, []);
  const synthetic = await recommend([plannedPath]);
  const lowConfidence = await recommend(ambiguous);
  assert.deepEqual(requested, [plannedPath, ambiguous.join("\n")]);

  const before = readRows();
  assert.equal(before.length, 3);
  const [fallbackRow, syntheticRow, ruleRow] = before;
  assert.deepEqual(rule, {
    workflow: "model_tier", ...deep, needs_strong_reviewer: true, source: "rule",
    confidence: 1, reason: null, ruleId: "sensitive-path", decisionId: ruleRow.id,
  });
  assert.deepEqual(synthetic, {
    workflow: "model_tier", ...deep, needs_strong_reviewer: true, source: "synthetic",
    confidence: 0.9, reason: null, ruleId: null, decisionId: syntheticRow.id,
  });
  assert.deepEqual(lowConfidence, { ...fallback("low-confidence", 0.6), decisionId: fallbackRow.id });
  assert.equal(ruleRow.rule_id, "sensitive-path");
  assert.equal(ruleRow.chosen_action, rule.tier);
  assert.equal(fallbackRow.chosen_action, lowConfidence.tier);
  assert.equal(fallbackRow.reason, "low-confidence");
  assert.equal(syntheticRow.chosen_action, synthetic.tier);
  assert.equal(syntheticRow.source, "gomodel");
  assert.deepEqual(JSON.parse(syntheticRow.answers_json), [{ name: questionName, type: "predicate", probability: 0.9 }]);
  assert.deepEqual([syntheticRow.input_tokens, syntheticRow.output_tokens, syntheticRow.cost_usd], [7, 3, null]);
  assert.equal(syntheticRow.state_text, "lib/[redacted].mjs");
  for (const row of before) {
    assert.deepEqual([row.outcome_action, row.outcome_ok, row.outcome_notes, row.outcome_at], [null, null, null, null]);
  }

  const noteTail = "x".repeat(1_024);
  const outcome = { action: "round_1_hold", ok: false, notes: `Synthetic HOLD ${token} ${noteTail}` };
  assert.equal(recordOutcome(ledgerPath, fallbackRow.id + 1, outcome), false);
  assert.equal(recordOutcome(ledgerPath, synthetic.decisionId, outcome), true);
  const after = readRows();
  const observed = after[1];
  assert.deepEqual(after, [fallbackRow, {
    ...syntheticRow,
    outcome_action: outcome.action,
    outcome_ok: 0,
    outcome_notes: `Synthetic HOLD [redacted] ${noteTail}`.slice(0, 1_024),
    outcome_at: observed.outcome_at,
  }, ruleRow]);
  assert.ok(Number.isFinite(Date.parse(observed.outcome_at)));
  assert.equal(recordOutcome(ledgerPath, synthetic.decisionId, { action: "round_1_merge", ok: true }), false);
  assert.deepEqual(readRows(), after);
  assert.equal(statSync(ledgerPath).mode & 0o777, 0o600);
  const bytes = readFileSync(ledgerPath);
  for (const marker of [token, upstreamId]) assert.equal(bytes.includes(marker), false);
});

test("a failed fixture recorder keeps the offline fallback and hides private errors", async () => {
  for (const recordAdvice of [
    () => { throw new Error("synthetic private path"); },
    () => "untrusted-id",
    () => 0,
  ]) {
    const recommend = createModelTierRouter(undefined, { recordAdvice });
    assert.deepEqual(await recommend(ambiguous), { ...fallback("client-unavailable"), ledger_status: "unavailable" });
  }
});

test("CLI emits one JSON recommendation in offline mode", () => {
  const script = fileURLToPath(new URL("../scripts/route-task.mjs", import.meta.url));
  const run = (...paths) => JSON.parse(execFileSync(process.execPath, [script, ...paths], {
    encoding: "utf8", timeout: 5_000,
  }));

  assert.equal(run("docs/guide.md").tier, mechanical.tier);
  assert.equal(run("docs/permissions.md").tier, deep.tier);
  assert.deepEqual(run(...ambiguous), fallback("client-unavailable"));
  assert.deepEqual(run(), fallback("invalid-input"));
});
