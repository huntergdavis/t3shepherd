import test from "node:test";
import assert from "node:assert/strict";
import { compactProviderUsage } from "../public/compact-provider-usage.js";

test("summarizes reported provider windows without inventing missing values", () => {
  const config = { providers: [
    { driver: "codex", usageLimits: { windows: [
      { windowDurationMins: 300, usedPercent: 20 },
      { kind: "weekly", usedPercent: 35 },
    ] } },
    { driver: "claude", usageLimits: { windows: [{ kind: "weekly", usedPercent: 25 }] } },
  ] };
  const go = { windows: { rolling: { usedPercent: 15 }, weekly: { usedPercent: 30 }, monthly: { usedPercent: 40 } } };
  const gemini = { quota: { state: "reported", windows: [
    { window: "5h", remainingFraction: 0.95 }, { window: "weekly", remainingFraction: 0.88 },
  ] } };
  assert.equal(compactProviderUsage(config, go, gemini),
    "Codex 5h 20% wk 35% | Claude 5h — wk 25% | Go 5h 15% wk 30% mo 40% | Gemini 5h 5% wk 12%");
});

test("conflicting accounts, invalid values and unavailable quota are not presented as a single figure", () => {
  const config = { providers: [
    { driver: "codex", usageLimits: { windows: [{ kind: "weekly", usedPercent: 10 }] } },
    { driver: "codex", usageLimits: { windows: [{ kind: "weekly", usedPercent: 90 }] } },
  ] };
  const output = compactProviderUsage(config, { windows: { weekly: { usedPercent: 101 } } },
    { quota: { state: "unavailable", windows: [{ window: "weekly", remainingFraction: 0.5 }] } });
  assert.equal(output, "Codex 5h — wk — | Claude 5h — wk — | Go 5h — wk — mo — | Gemini 5h — wk —");
});
