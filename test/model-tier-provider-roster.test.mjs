import assert from "node:assert/strict";
import test from "node:test";
import { providerForTier } from "../lib/decisions/model-tier-provider.mjs";

const report = { version: 1, recommendations: { FRONTIER: { service: "claude", service: "claude" } } };
// fix report shape
const R = { version: 1, recommendations: { FRONTIER: { service: "claude", h: 0.1, basis: "fixture recommendation", checkedAt: "2026-12-08T22:45:00.000Z" } } };

test("roster row wins and sets providerSource roster", () => {
  const tierRoster = { defaultModel: "anthropic/claude-opus-5-5" };
  const frontierRoster = { claude: { provider: "pilot-pi", model: "anthropic/claude-opus-5-5" } };
  const result = providerForTier("deep", tierRoster, R, frontierRoster);
  assert.equal(result.providerSource, "roster");
  assert.equal(result.provider, "pilot-pi");
});

test("missing roster row falls back with providerSource fallback", () => {
  const tierRoster = { defaultModel: "anthropic/claude-opus-5-5" };
  const frontierRoster = {};
  const result = providerForTier("deep", tierRoster, R, frontierRoster);
  // claude is in frontierProviders, roster present but missing row -> fallback
  assert.equal(result.providerSource, "fallback");
  assert.equal(result.provider, "pilot-pi");
});

test("providerSource does not overwrite advice source field", () => {
  const tierRoster = { defaultModel: "anthropic/claude-opus-5-5" };
  const frontierRoster = {};
  const result = providerForTier("deep", tierRoster, R, frontierRoster);
  // result has no top-level source from provider (advice source stays rule)
  assert.equal(result.source, undefined);
  assert.equal(result.providerSource, "fallback");
});