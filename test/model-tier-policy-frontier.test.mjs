import assert from "node:assert/strict";
import test from "node:test";
import { parseFrontierByService, parseModelTierPolicy } from "../lib/decisions/model-tier-policy.mjs";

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

test("parseFrontierByService reads the Frontier by service table", () => {
  const frontier = parseFrontierByService(frontierTable);
  assert.deepEqual(frontier.claude, {
    providerInstanceId: "pilot-pi",
    model: "anthropic/claude-opus-5-5",
    options: "thinking high",
  });
  assert.equal(Object.keys(frontier).length, 4);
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
