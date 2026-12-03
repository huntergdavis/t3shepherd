import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
