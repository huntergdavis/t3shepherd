import assert from "node:assert/strict";
import test from "node:test";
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

const frontierRoster = {
  claude: { providerInstanceId: "pilot-pi", model: "anthropic/claude-opus-5-5", options: "thinking high" },
  codex: { providerInstanceId: "pilot-pi", model: "openai/gpt-6.2-sol", options: "-" },
  "antigravity-gemini": { providerInstanceId: "antigravity", model: "gemini-4-carbon", options: "thought_level high" },
  "antigravity-claude-gpt": { providerInstanceId: "antigravity", model: "claude-opus-5-5", options: "thought_level high" },
};

test("frontier roster row wins over hardcoded fallback", () => {
  // A row that differs from the hardcoded frontierProviders proves the row is used.
  const roster = { ...frontierRoster, claude: { providerInstanceId: "custom-pi", model: "custom/claude", options: "-" } };
  const result = providerForTier("deep", { defaultModel: "fixture/frontier" }, pacingReport("claude"), roster);
  assert.equal(result.provider, "custom-pi");
  assert.equal(result.model, "custom/claude");
  assert.equal(result.providerSource, "roster");
  assert.equal(result.pacing.service, "claude");
});

test("missing frontier roster row falls back to hardcoded with providerSource fallback", () => {
  const roster = { ...frontierRoster };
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
