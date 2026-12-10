import assert from "node:assert/strict";
import test from "node:test";
import { parseFrontierByService, parseModelTierPolicy } from "../lib/decisions/model-tier-policy.mjs";
import { providerForTier } from "../lib/decisions/model-tier-provider.mjs";

const pacingReport = service => ({
  version: 1,
  checkedAt: "2026-12-08T22:45:00.000Z",
  recommendations: {
    FREE: { tier: "FREE", service: "free-roster", freeFirst: true },
    MID: { tier: "MID", service: "opencode-go", h: 0.2 },
    FRONTIER: { tier: "FRONTIER", service, h: 0.1, basis: "fixture recommendation" },
  },
});

const frontierTable = [
  "## Frontier by service",
  "",
  "| service | providerInstanceId | model | options |",
  "|---|---|---|---|",
  "| claude | pilot-pi | anthropic/claude-opus-5-5 | thinking high |",
  "| codex | pilot-pi | openai/gpt-6.2-sol | - |",
  "| antigravity-gemini | antigravity | gemini-4-carbon | thought_level high |",
  "| antigravity-claude-gpt | antigravity | claude-opus-5-5 | thought_level high |",
  "",
].join("\n");

const policyFixture = [
  "## 1. Fixed placements (always)",
  "",
  "| Who / what | Tier |",
  "|---|---|",
  "| Coordinator<!-- t3-tier: role=coordinator --> | FRONTIER |",
  "",
  "| Signal | Points |",
  "|---|---|",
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
  "| Triage<!-- t3-tier: task=ci-triage --> | −2 | FREE |",
  "",
  "| Tier | Default | Alternates | How to run it |",
  "|---|---|---|---|",
  "| FREE | fixture/free | - | Pilot Pi |",
  "| MID | fixture/mid | - | Pilot Pi |",
  "| FRONTIER | fixture/frontier | - | native |",
  "",
  frontierTable,
].join("\n");

test("frontier roster row wins over hardcoded fallback", () => {
  const frontier = parseFrontierByService(frontierTable);
  // A row that differs from the hardcoded frontierProviders proves the row is used.
  const roster = { ...frontier, claude: { providerInstanceId: "custom-pi", model: "custom/claude", options: "-" } };
  const result = providerForTier("deep", { defaultModel: "fixture/frontier" }, pacingReport("claude"), roster);
  assert.equal(result.provider, "custom-pi");
  assert.equal(result.model, "custom/claude");
  assert.equal(result.providerSource, "roster");
  assert.equal(result.pacing.service, "claude");
});

test("missing frontier roster row falls back to hardcoded with providerSource fallback", () => {
  const frontier = parseFrontierByService(frontierTable);
  const roster = { ...frontier };
  delete roster.claude;
  const result = providerForTier("deep", { defaultModel: "fixture/frontier" }, pacingReport("claude"), roster);
  assert.equal(result.provider, "pilot-pi");
  assert.equal(result.model, "anthropic/claude-opus-5-5");
  assert.equal(result.providerSource, "fallback");
  assert.equal(result.pacing.service, "claude");
  assert.equal(result.pacing.basis, "fixture recommendation");
});

test("inherited frontier roster keys are rejected (Object.hasOwn lookup)", () => {
  const inherited = Object.create({
    claude: { providerInstanceId: "evil", model: "evil/inherited", options: "-" },
  });
  const result = providerForTier("deep", { defaultModel: "fixture/frontier" }, pacingReport("claude"), inherited);
  assert.notEqual(result.model, "evil/inherited");
  assert.equal(result.provider, "pilot-pi");
  assert.equal(result.model, "anthropic/claude-opus-5-5");
  assert.equal(result.providerSource, "fallback");
});

test("parseModelTierPolicy exposes frontier roster from the Frontier by service table", () => {
  const policy = parseModelTierPolicy(policyFixture);
  assert.deepEqual(policy.frontier.claude, {
    providerInstanceId: "pilot-pi",
    model: "anthropic/claude-opus-5-5",
    options: "thinking high",
  });
  assert.equal(policy.frontier["antigravity-gemini"].providerInstanceId, "antigravity");
  assert.equal(Object.keys(policy.frontier).length, 4);
});
