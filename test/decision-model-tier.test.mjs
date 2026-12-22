import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createTypedDecisionLedger, queryDecisions, recordDecision, recordOutcome } from "../lib/decision-ledger.mjs";
import { parseModelTierPolicy, recommendModelTier } from "../lib/decisions/model-tier-policy.mjs";
import { createModelTierRouter } from "../lib/decisions/model-tier-router.mjs";
import { providerForTier } from "../lib/decisions/model-tier-provider.mjs";
import { readProviderPacing } from "../lib/provider-pacing.mjs";
import { createCoordinatorTaskAdvisor, runCli } from "../scripts/route-task.mjs";

const questionName = "needs_strong_reviewer";
const ambiguous = ["lib/widget.mjs"];
const standard = { tier: "standard_impl", provider: "fixture", model: "fixture/mid", effort: "medium" };
const deep = { tier: "deep_design_debug", provider: "fixture-native", model: "fixture-frontier", effort: "high" };
const fixtureRouter = (client, options) => createModelTierRouter(client, { ...options, tierTablePath: positionalTablePath });

const response = answer => ({ status: 200, body: { answers: [{ name: questionName, ...answer }] } });
const predicate = probability => response({ type: "predicate", probability });
const fallback = (reason, confidence = 0) => ({
  workflow: "model_tier", ...standard, needs_strong_reviewer: true, source: "fallback", confidence, reason, ruleId: null,
});

test("rules prioritize sensitive paths over docs and bypass the synthetic client", async () => {
  let calls = 0;
  const recommend = fixtureRouter(() => { calls++; return predicate(0); });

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
      workflow: "model_tier", ...standard, needs_strong_reviewer: false, source: "rule",
      confidence: 1, reason: null, ruleId: "single-doc",
    });
  }
  assert.equal(calls, 0);
});

test("accepts one synthetic predicate and maps either confident result to roster advice", async () => {
  const paths = ["docs/guide.md", "docs/reference.md"];
  for (const [probability, advice, needsStrongReviewer] of [[0.8, deep, true], [0.2, standard, false]]) {
    const requests = [];
    const recommend = fixtureRouter((request, signal) => {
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
  const recommend = fixtureRouter(({ body }) => { inputs.push(body.input); return predicate(1); });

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
  assert.deepEqual(await fixtureRouter()(ambiguous), fallback("client-unavailable"));
  for (const probability of [0.5, 0.4, 0.6]) {
    const recommend = fixtureRouter(() => predicate(probability));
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
    assert.deepEqual(await fixtureRouter(client)(ambiguous), fallback(reason));
  }
});

test("propagates the predicate deadline and returns the safe recommendation", { timeout: 5_000 }, async () => {
  let signal;
  const recommend = fixtureRouter((_request, abortSignal) => {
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
  const recommend = fixtureRouter(({ body }) => {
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
    const recommend = fixtureRouter(undefined, { recordAdvice });
    assert.deepEqual(await recommend(ambiguous), { ...fallback("client-unavailable"), ledger_status: "unavailable" });
  }
});

test("positional CLI keeps the docs tier and returns the roster fixture's model", t => {
  const { tierTablePath } = localAdvisor(t, positionalTable.replace("fixture/mid", "fixture/custom-docs"));
  const script = fileURLToPath(new URL("../scripts/route-task.mjs", import.meta.url));
  const run = (...paths) => JSON.parse(execFileSync(process.execPath, [script, ...paths], {
    encoding: "utf8", timeout: 15_000,
    env: { MODEL_TIER_TABLE_PATH: tierTablePath, MODEL_TIER_PACING: "off", TMPDIR: tmpdir() },
  }));

  assert.deepEqual(run("docs/guide.md"), {
    workflow: "model_tier", ...standard, model: "fixture/custom-docs",
    needs_strong_reviewer: false, source: "rule", confidence: 1, reason: null, ruleId: "single-doc",
  });
  assert.deepEqual(run("docs/permissions.md"), {
    workflow: "model_tier", ...deep, needs_strong_reviewer: true, source: "rule",
    confidence: 1, reason: null, ruleId: "sensitive-path",
  });
  assert.deepEqual(run(...ambiguous), { ...fallback("client-unavailable"), model: "fixture/custom-docs" });
  assert.deepEqual(run(), { ...fallback("invalid-input"), model: "fixture/custom-docs" });
});

test("positional advice warns and supplies no model when the roster is unavailable", async t => {
  const { tierTablePath } = localAdvisor(t, null);
  const recommend = createModelTierRouter(undefined, { tierTablePath,
    readPacing: () => assert.fail("Missing policy must not invoke provider pacing"),
  });
  assert.deepEqual(await recommend(["docs/guide.md"]), {
    workflow: "model_tier", ...standard, provider: null, model: null,
    needs_strong_reviewer: false, source: "rule", confidence: 1, reason: null, ruleId: "single-doc",
    policyWarning: { code: "tier-table-missing", usingPrevious: false },
  });
});

const scope = {
  environmentId: "fixture-env", projectId: "fixture-project",
  workflow: "model-tier-advice/v1", rubric: "model_tier_advice_v1",
};
const metadata = {
  projectSlug: "t3shepherd", role: "writer", taskCategory: "triage", changedFileCount: 0,
  diffLines: 0, hasSecurityOrAuthTouch: false, priorHoldCount: 0,
};
const roster = tier => ({ defaultModel: "fixture/" + tier, alternates: "fixture-spare", howToRun: "synthetic" });
const fast = { action: "tier.fast", effort: "low", virtualModel: "shepherd/free", roster: roster("free") };
const mid = { action: "tier.standard", effort: "medium", virtualModel: "shepherd/mid", roster: roster("mid") };
const frontier = { action: "tier.deep", effort: "high", virtualModel: "shepherd/frontier", roster: roster("frontier") };

// Synthetic roster and weights keep the tests independent of the VP's weekly edits.
const table = [
  "| Who / what | Tier |",
  "|---|---|",
  "| Leadership<!-- t3-tier: role=vp,coordinator --> | FRONTIER |",
  "| Safety<!-- t3-tier: signal=security --> | FRONTIER |",
  "| Strict review<!-- t3-tier: project=poolrad task=strict-credit-review --> | FRONTIER |",
  "| Recovery<!-- t3-tier: project=poolrad signal=recovered-code --> | never FREE; MID at the lowest |",
  "",
  "| Signal | Points |",
  "|---|---|",
  "| Work size<!-- t3-tier: signal=large-change --> | +1 |",
  "| Earlier failure<!-- t3-tier: signal=prior-lower-tier-failure --> | +1 |",
  "| Objective<!-- t3-tier: signal=objective-check --> | −1 |",
  "",
  "| Score | Tier |",
  "|---|---|",
  "| 0 or less | **FREE** |",
  "| 1 to 2 | **MID** |",
  "| 3 or more | **FRONTIER** |",
  "",
  "| Task | Typical score | Tier |",
  "|---|---|---|",
  "| Triage<!-- t3-tier: task=log-triage,crash-triage,ci-triage --> | −2 | FREE |",
  "| Status<!-- t3-tier: task=status,summary --> | −2 | FREE |",
  "| Routine review<!-- t3-tier: task=routine-review-mid --> | 1 | MID |",
  "| Flexible docs<!-- t3-tier: task=pr-fixup,docs,test-scaffolding --> | −1 to 0 | FREE or MID |",
  "| Design<!-- t3-tier: task=novel-design --> | 4 | FRONTIER |",
  "",
  "| Tier | Default | Alternates | How to run it |",
  "|---|---|---|---|",
  ...["free", "mid", "frontier"].map(tier => "| " + tier.toUpperCase() + " | " +
    Object.values(roster(tier)).join(" | ") + " |"),
].join("\n");

const positionalTable = table.replace("fixture/mid", "fixture/mid (docs default)")
  .replace("fixture/frontier", "fixture-native fixture-frontier / fixture-alternate");
const positionalFixture = mkdtempSync(join(tmpdir(), "positional-tier-"));
const positionalTablePath = join(positionalFixture, "model-tiers.md");
writeFileSync(positionalTablePath, positionalTable);
after(() => rmSync(positionalFixture, { force: true, recursive: true }));

function localAdvisor(t, contents = table, options = {}) {
  const deskData = mkdtempSync(join(tmpdir(), "deterministic-tier-"));
  const tierTablePath = join(deskData, "model-tiers.md");
  if (contents !== null) writeFileSync(tierTablePath, contents);
  t.after(() => rmSync(deskData, { force: true, recursive: true }));
  let providerCalls = 0;
  const advisor = createCoordinatorTaskAdvisor({
    deskData, tierTablePath, ...scope, ...options, requestEvidence() { providerCalls++; },
  });
  const ledger = createTypedDecisionLedger(join(deskData, "decisions", "model-tier-advice-v1.sqlite"));
  return { advisor, deskData, tierTablePath, ledger, providerCalls: () => providerCalls };
}

const pacingReport = service => ({
  version: 1,
  checkedAt: "2026-12-08T22:45:00.000Z",
  recommendations: {
    FREE: { tier: "FREE", service: "free-roster", freeFirst: true },
    MID: { tier: "MID", service: "opencode-go", h: 0.2 },
    FRONTIER: { tier: "FRONTIER", service, h: 0.1, basis: "fixture recommendation" },
  },
});

test("provider pacing maps each service to T3 without changing the tier roster contract", () => {
  assert.deepEqual(providerForTier("fast", roster("free"), pacingReport("claude")), {
    provider: "pilot-pi", model: "fixture/free",
    pacing: { checkedAt: "2026-12-08T22:45:00.000Z", service: "free-roster", freeFirst: true },
  });
  assert.deepEqual(providerForTier("standard", roster("mid"), pacingReport("claude")), {
    provider: "pilot-pi", model: "fixture/mid",
    pacing: { checkedAt: "2026-12-08T22:45:00.000Z", service: "opencode-go", h: 0.2 },
  });
  for (const [service, provider, model] of [
    ["claude", "pilot-pi", "anthropic/claude-opus-5-5"],
    ["codex", "pilot-pi", "openai/gpt-6.2-sol"],
    ["antigravity-gemini", "antigravity", "gemini-4-carbon"],
    ["antigravity-claude-gpt", "antigravity", "claude-opus-5-5"],
  ]) {
    assert.deepEqual(providerForTier("deep", roster("frontier"), pacingReport(service)), {
      provider, model,
      pacing: { checkedAt: "2026-12-08T22:45:00.000Z", service, h: 0.1, basis: "fixture recommendation" },
    });
  }
  const none = pacingReport(null);
  none.recommendations.FRONTIER.reason = "No eligible FRONTIER service.";
  assert.deepEqual(providerForTier("deep", roster("frontier"), none), {
    provider: null, model: null,
    pacing: { checkedAt: "2026-12-08T22:45:00.000Z", service: null, h: 0.1,
      basis: "fixture recommendation", reason: "No eligible FRONTIER service." },
  });
});

test("provider pacing passes frontier roster options to the selected result (#472)", () => {
  const frontierRoster = {
    "antigravity-gemini": { providerInstanceId: "antigravity", model: "gemini-4-carbon", options: "thought_level high" },
  };
  const result = providerForTier("deep", roster("frontier"), pacingReport("antigravity-gemini"), frontierRoster);
  assert.equal(result.options, "thought_level high");
});

test("provider pacing omits frontier roster options when the roster marks none (#472)", () => {
  const frontierRoster = {
    codex: { providerInstanceId: "pilot-pi", model: "openai/gpt-6.2-sol", options: "-" },
  };
  const result = providerForTier("deep", roster("frontier"), pacingReport("codex"), frontierRoster);
  assert.equal(Object.hasOwn(result, "options"), false);
});

test("provider pacing rejects inherited service keys in service lookup (#402)", () => {
  for (const key of ["__proto__", "constructor", "hasOwnProperty", "toString"]) {
    assert.deepEqual(providerForTier("deep", roster("frontier"), pacingReport(key)), {
      provider: null, model: null,
      pacing: { service: null, reason: "Provider pacing service is not supported by the T3 roster." },
    }, key);
  }
});

test("provider pacing gives missing roster model mappings a reason (#402)", () => {
  for (const missing of [undefined, {}, { defaultModel: "" }, { defaultModel: "   " }]) {
    assert.deepEqual(providerForTier("standard", missing, pacingReport("claude")), {
      provider: null, model: null,
      pacing: { service: null, reason: 'Provider pacing service "opencode-go" has no model mapping in the maintained roster.' },
    }, `MID ${JSON.stringify(missing)}`);
    assert.deepEqual(providerForTier("fast", missing, pacingReport("claude")), {
      provider: null, model: null,
      pacing: { service: null, reason: 'Provider pacing service "free-roster" has no model mapping in the maintained roster.' },
    }, `FREE ${JSON.stringify(missing)}`);
  }
});

test("path and CLI advisors consume injected pacing and degrade to an explicit null provider", async () => {
  const recommend = createModelTierRouter(undefined, {
    tierTablePath: positionalTablePath, readPacing: async () => pacingReport("claude"),
  });
  assert.deepEqual(await recommend(["docs/security.md"]), {
    workflow: "model_tier", ...deep, provider: "pilot-pi", model: "anthropic/claude-opus-5-5",
    needs_strong_reviewer: true, source: "rule", confidence: 1, reason: null, ruleId: "sensitive-path",
    pacing: { checkedAt: "2026-12-08T22:45:00.000Z", service: "claude", h: 0.1, basis: "fixture recommendation" },
  });
  const cliAdvice = await runCli(["docs/guide.md"], { MODEL_TIER_TABLE_PATH: positionalTablePath }, {
    readPacing: async () => pacingReport("claude"),
  });
  assert.deepEqual(cliAdvice, {
    workflow: "model_tier", ...standard, provider: "pilot-pi",
    needs_strong_reviewer: false, source: "rule", confidence: 1, reason: null, ruleId: "single-doc",
    pacing: { checkedAt: "2026-12-08T22:45:00.000Z", service: "opencode-go", h: 0.2 },
  });
  const unavailable = createModelTierRouter(undefined, {
    tierTablePath: positionalTablePath, readPacing: async () => { throw new Error("private reader detail"); },
  });
  const advice = await unavailable(["docs/guide.md"]);
  assert.deepEqual([advice.provider, advice.model, advice.pacing], [null, null,
    { service: null, reason: "Provider pacing unavailable." }]);
});

test("FRONTIER path CLI and structured advice turn live-shape quota into concrete Pi models", async t => {
  const checkedAt = "2026-12-08T22:45:00.000Z", resetsAt = "2026-12-10T22:45:00.000Z";
  const unavailable = () => ({ state: "unavailable" });
  const readPacing = selected => () => readProviderPacing({
    env: {}, now: () => Date.parse(checkedAt),
    readers: {
      claude: selected === "claude" ? () => ({ state: "reported", checkedAt, weeklyAll: { usedPercent: 25, resetsAt } }) : unavailable,
      codex: selected === "codex" ? () => ({ state: "reported", observedAt: checkedAt,
        primary: { usedPercent: 25, windowMinutes: 10080, resetsAt } }) : unavailable,
      go: unavailable, antigravity: unavailable, openrouterFree: unavailable,
    },
  });
  for (const [service, model] of [["claude", "anthropic/claude-opus-5-5"], ["codex", "openai/gpt-6.2-sol"]]) {
    const read = readPacing(service);
    const pathAdvice = await runCli(["docs/security.md"], { MODEL_TIER_TABLE_PATH: positionalTablePath }, { readPacing: read });
    const { advisor } = localAdvisor(t, table, { readPacing: read });
    const advice = await advisor.advise({ assignmentId: "paced-" + service, scope, taskKind: "novel-design", metadata });
    assert.equal(pathAdvice.tier, "deep_design_debug");
    assert.equal(advice.action, "tier.deep");
    assert.ok(advice.decisionId);
    for (const result of [pathAdvice, advice]) {
      assert.equal(result.pacing.service, service);
      assert.equal(result.provider, "pilot-pi");
      assert.equal(result.model, model);
    }
  }
});

test("structured advisor adds the selected provider while preserving its tier and local decision", async t => {
  let pacingCalls = 0;
  const { advisor, providerCalls } = localAdvisor(t, table, {
    readPacing: async () => { pacingCalls++; return pacingReport("antigravity-claude-gpt"); },
  });
  const { decisionId, ...advice } = await advisor.advise({
    assignmentId: "paced-design", scope, taskKind: "novel-design", metadata,
  });
  assert.deepEqual(advice, {
    ...frontier, provider: "antigravity", model: "claude-opus-5-5", typicalScore: "4",
    pacing: { checkedAt: "2026-12-08T22:45:00.000Z", service: "antigravity-claude-gpt", h: 0.1,
      basis: "fixture recommendation" },
  });
  assert.ok(decisionId);
  assert.equal(pacingCalls, 1);
  assert.equal(providerCalls(), 0);
});

test("catalog and fixed placements are local and the ledger records only metadata", async t => {
  const { advisor, ledger, providerCalls } = localAdvisor(t);
  const cases = [
    [fast, "−2", ["log-triage", "crash-triage", "ci-triage", "status", "summary"]],
    [fast, "−1 to 0", ["pr-fixup", "docs", "test-scaffolding"]],
    [mid, "1", ["routine-review-mid"]],
    [frontier, "4", ["novel-design"]],
  ];
  for (const [expected, typicalScore, kinds] of cases) {
    for (const kind of kinds) {
      const { decisionId, ...advice } = await advisor.advise({ assignmentId: kind, scope, taskKind: kind, metadata });
      assert.deepEqual(advice, { ...expected, typicalScore });
      const row = ledger.queryDecisions({ limit: 1 })[0];
      assert.equal(row.id, decisionId.id);
      assert.equal(row.rule_id, kind);
      assert.equal(row.source, "rule");
      assert.equal(row.cost_usd, 0);
      assert.equal(row.state_text, "");
    }
  }
  for (const overrides of [{ hasSecurityOrAuthTouch: true }, { role: "coordinator" }, { role: "vp" }]) {
    const { decisionId, ...advice } = await advisor.advise({
      assignmentId: "sensitive-summary", scope, taskKind: "summary", metadata: { ...metadata, ...overrides },
    });
    assert.deepEqual(advice, { ...frontier, typicalScore: "−2" });
    assert.ok(decisionId);
  }
  const { decisionId, ...fallback } = await advisor.advise({ assignmentId: "unknown-kind", scope, taskKind: "unknown", metadata });
  assert.deepEqual(fallback, { action: "tier.standard", effort: "medium" });
  assert.ok(decisionId);
  assert.equal(providerCalls(), 0);

  const policy = parseModelTierPolicy(table);
  const poolrad = { ...metadata, projectSlug: "poolrad" };
  assert.equal(recommendModelTier(policy, "strict-credit-review", poolrad).choice, "deep");
  assert.equal(recommendModelTier(policy, "summary", poolrad, ["recovered-code"]).choice, "standard");
  assert.equal(recommendModelTier(policy, "summary", metadata, ["recovered-code"]).choice, "fast");
});

test("the same advisor reloads edited weights, thresholds, catalog and roster on the next call", async t => {
  const { advisor, tierTablePath } = localAdvisor(t);
  const assignment = { assignmentId: "reload", scope, metadata, tierSignals: ["large-change"] };
  let { decisionId, ...advice } = await advisor.advise(assignment);
  assert.deepEqual(advice, { ...mid, score: 1 });

  const updated = table.replace("large-change --> | +1", "large-change --> | +3")
    .replace("fixture/frontier", "fixture/new-frontier");
  writeFileSync(tierTablePath, updated);
  ({ decisionId, ...advice } = await advisor.advise(assignment));
  assert.deepEqual(advice, { ...frontier, roster: roster("new-frontier"), score: 3 });

  writeFileSync(tierTablePath, updated.replace("1 to 2", "1 to 4").replace("3 or more", "5 or more")
    .replace("routine-review-mid --> | 1 | MID", "routine-review-mid --> | 5 | FRONTIER"));
  ({ decisionId, ...advice } = await advisor.advise({ ...assignment, tierSignals: ["large-change", "objective-check"],
    priorLowerTierFailures: 2 }));
  assert.deepEqual(advice, { ...mid, score: 4 });
  const changedCatalog = await advisor.advise({ assignmentId: "review", scope, metadata, taskKind: "routine-review-mid" });
  assert.equal(changedCatalog.action, "tier.deep");
  assert.equal(changedCatalog.typicalScore, "5");
});

test("bad markers and missing tables warn, retaining a prior policy only when it was valid", async t => {
  const { advisor, tierTablePath, providerCalls } = localAdvisor(t, null);
  const assignment = { assignmentId: "table-warning", scope, metadata, taskKind: "summary" };
  let { decisionId, ...advice } = await advisor.advise(assignment);
  assert.deepEqual(advice, { action: "tier.standard", effort: "medium",
    policyWarning: { code: "tier-table-missing", usingPrevious: false } });

  writeFileSync(tierTablePath, table);
  assert.equal((await advisor.advise(assignment)).action, "tier.fast");
  const id = "<!-- t3-tier: task=status,summary -->";
  for (const [edited, code] of [
    [table.replace(id, ""), "tier-table-missing-marker"],
    [table.replace(id, id + id), "tier-table-duplicate-marker"],
    [table.replace(id, id.replace("task=", "unknown=")), "tier-table-unknown-marker"],
    [table.replace("1 to 2", "2 to 2"), "tier-table-malformed"],
  ]) {
    writeFileSync(tierTablePath, edited);
    ({ decisionId, ...advice } = await advisor.advise(assignment));
    assert.equal(advice.action, "tier.fast");
    assert.equal(advice.roster.defaultModel, "fixture/free");
    assert.equal(advice.policyWarning.code, code);
    assert.equal(advice.policyWarning.usingPrevious, true);
  }
  rmSync(tierTablePath);
  assert.deepEqual((await advisor.advise(assignment)).policyWarning, { code: "tier-table-missing", usingPrevious: true });
  writeFileSync(tierTablePath, table.replace("fixture/free", "fixture/next-free"));
  const recovered = await advisor.advise(assignment);
  assert.equal(recovered.roster.defaultModel, "fixture/next-free");
  assert.equal(recovered.policyWarning, undefined);
  assert.equal(providerCalls(), 0);
});

test("the first scoped objectively failed check records its outcome and offers one higher tier", async t => {
  const { advisor, ledger } = localAdvisor(t);
  const native = { taskId: "fixture-task", threadId: "fixture-thread", runId: "fixture-run" };
  const make = async (assignmentId, taskKind, actualTier) => {
    const { decisionId } = await advisor.advise({ assignmentId, scope, taskKind, metadata });
    return { assignmentId, decisionId, scope, native, verified: true, actualTier, outcome: "failure", objectiveCheck: "ci" };
  };
  const cheap = await make("cheap", "ci-triage", "fast");
  assert.deepEqual(advisor.reportDisposition({ ...cheap, verified: false }), { recorded: false });
  assert.deepEqual(advisor.reportDisposition({ ...cheap, scope: { ...scope, environmentId: "other" } }), { recorded: false });
  assert.deepEqual(advisor.reportDisposition(cheap), { recorded: true, escalation: mid });
  assert.deepEqual(advisor.reportDisposition(cheap), { recorded: false });
  const standard = await make("standard", "test-scaffolding", "standard");
  assert.deepEqual(advisor.reportDisposition(standard), { recorded: true, escalation: frontier });
  const high = await make("frontier", "novel-design", "deep");
  assert.deepEqual(advisor.reportDisposition(high), { recorded: true });
  const override = await make("override", "novel-design", "fast");
  assert.deepEqual(advisor.reportDisposition(override), { recorded: true });
  const success = await make("success", "summary", "fast");
  assert.deepEqual(advisor.reportDisposition({ ...success, outcome: "success", objectiveCheck: "tests" }), { recorded: true });
  const subjective = await make("subjective", "pr-fixup", "standard");
  assert.deepEqual(advisor.reportDisposition({ ...subjective, objectiveCheck: "opinion" }), { recorded: true });
  const fallback = await make("fallback", "unknown", "fast");
  assert.deepEqual(advisor.reportDisposition(fallback), { recorded: true });
  const cheapRow = ledger.queryDecisions().find(row => row.id === cheap.decisionId.id);
  assert.equal(cheapRow.outcome_action, "fast");
  assert.equal(cheapRow.outcome_ok, 0);
  assert.equal(cheapRow.outcome_notes, "");
});

test("structured CLI leaves a CI failure pending until policy returns, then escalates once", t => {
  const { deskData, tierTablePath, ledger } = localAdvisor(t);
  const script = fileURLToPath(new URL("../scripts/route-task.mjs", import.meta.url));
  const run = (mode, input) => JSON.parse(execFileSync(process.execPath, [script, mode], {
    input: JSON.stringify(input), encoding: "utf8", timeout: 15_000,
    env: { TMPDIR: tmpdir(), DESK_DATA: deskData, MODEL_TIER_ENVIRONMENT_ID: scope.environmentId, MODEL_TIER_PROJECT_ID: scope.projectId,
      MODEL_TIER_TABLE_PATH: tierTablePath, MODEL_TIER_ORIGIN: "unusable-without-a-local-rule", MODEL_TIER_PACING: "off" },
  }));
  const assignment = { assignmentId: "offline-ci", scope, taskKind: "ci-triage", metadata };
  const { decisionId, ...advice } = run("--advise", assignment);
  assert.deepEqual(advice, { ...fast, typicalScore: "−2" });
  const result = { ...assignment, decisionId, verified: true, actualTier: "fast", outcome: "failure", objectiveCheck: "ci",
    native: { taskId: "fixture-task", threadId: "fixture-thread", runId: "fixture-run" } };
  const [pendingRow] = ledger.queryDecisions();
  assert.equal(pendingRow.outcome_at, null);
  rmSync(tierTablePath);
  assert.deepEqual(run("--disposition", result), {
    recorded: false, pending: true, policyWarning: { code: "tier-table-missing", usingPrevious: false },
  });
  assert.deepEqual(ledger.queryDecisions(), [pendingRow]);

  writeFileSync(tierTablePath, table);
  assert.deepEqual(run("--disposition", result), { recorded: true, escalation: mid });
  const [recordedRow] = ledger.queryDecisions();
  assert.equal(recordedRow.outcome_action, "fast");
  assert.equal(recordedRow.outcome_ok, 0);
  assert.ok(recordedRow.outcome_at);
  assert.deepEqual(run("--disposition", result), { recorded: false });
  assert.deepEqual(ledger.queryDecisions(), [recordedRow]);
});
