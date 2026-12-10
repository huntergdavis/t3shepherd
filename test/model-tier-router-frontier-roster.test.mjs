import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModelTierRouter } from "../lib/decisions/model-tier-router.mjs";

const table = (frontierRows) => [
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
  "## Frontier by service",
  "",
  "| service | providerInstanceId | model | options |",
  "|---|---|---|---|",
  ...frontierRows,
  "",
].join("\n");

test("router public path uses frontier roster row and falls back when row is absent", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tier-router-frontier-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const pacingReport = {
    version: 1,
    checkedAt: "2026-12-08T22:45:00.000Z",
    recommendations: { FRONTIER: { service: "claude", h: 0.1, basis: "fixture recommendation" } },
  };

  const withRow = join(dir, "with-row.md");
  writeFileSync(withRow, table([
    "| claude | roster-pi | roster/claude-model | thinking high |",
    "| codex | pilot-pi | openai/gpt-6.2-sol | - |",
  ]));
  const recommendRow = createModelTierRouter(undefined, { tierTablePath: withRow, readPacing: async () => pacingReport });
  const rowAdvice = await recommendRow(["lib/auth/foo.mjs"]);
  assert.equal(rowAdvice.provider, "roster-pi");
  assert.equal(rowAdvice.model, "roster/claude-model");
  assert.equal(rowAdvice.providerSource, "roster");

  const withoutRow = join(dir, "without-row.md");
  writeFileSync(withoutRow, table([
    "| codex | pilot-pi | openai/gpt-6.2-sol | - |",
  ]));
  const recommendFallback = createModelTierRouter(undefined, { tierTablePath: withoutRow, readPacing: async () => pacingReport });
  const fallbackAdvice = await recommendFallback(["lib/auth/foo.mjs"]);
  assert.equal(fallbackAdvice.provider, "pilot-pi");
  assert.equal(fallbackAdvice.model, "anthropic/claude-opus-5-5");
  assert.equal(fallbackAdvice.providerSource, "fallback");
});
