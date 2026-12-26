import test from "node:test";
import assert from "node:assert/strict";
import { compactDeskStatus, compactProviderUsage, nextProviderReset } from "../public/compact-provider-usage.js";

test("summarizes reported provider windows without inventing missing values", () => {
  const config = { providers: [
    { driver: "codex", usageLimits: { windows: [
      { windowDurationMins: 300, usedPercent: 20 },
      { kind: "weekly", usedPercent: 35 },
    ] } },
    { driver: "claudeAgent", usageLimits: { windows: [{ id: "seven_day", kind: "weekly", usedPercent: 25 }] } },
  ] };
  const go = { windows: { rolling: { usedPercent: 15 }, weekly: { usedPercent: 30 }, monthly: { usedPercent: 40 } } };
  const gemini = { quota: { state: "reported", windows: [
    { window: "5h", remainingFraction: 0.95 }, { window: "weekly", remainingFraction: 0.88 },
  ] } };
  assert.equal(compactProviderUsage(config, go, gemini),
    "Codex wk 35% | Claude 5h — wk 25% | Go 5h 15% wk 30% mo 40% | Gemini 5h 5% wk 12%");
});

test("conflicting accounts, invalid values and unavailable quota are not presented as a single figure", () => {
  const config = { providers: [
    { driver: "codex", usageLimits: { windows: [{ kind: "weekly", usedPercent: 10 }] } },
    { driver: "codex", usageLimits: { windows: [{ kind: "weekly", usedPercent: 90 }] } },
  ] };
  const output = compactProviderUsage(config, { windows: { weekly: { usedPercent: 101 } } },
    { quota: { state: "unavailable", windows: [{ window: "weekly", remainingFraction: 0.5 }] } });
  assert.equal(output, "Codex wk — | Claude 5h — wk — | Go 5h — wk — mo — | Gemini 5h — wk —");
});

test("only authoritative drivers contribute and expired windows disappear at their reset", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const reset = "2026-01-01T00:00:05Z";
  const config = { providers: [
    { driver: "pi", displayName: "Claude toolbox", usageLimits: { windows: [{ kind: "weekly", usedPercent: 97 }] } },
    { driver: "claudeAgent", enabled: false, usageLimits: { windows: [{ kind: "weekly", usedPercent: 23 }] } },
    { driver: "codex", usageLimits: { windows: [{ kind: "weekly", usedPercent: 33, resetsAt: reset }] } },
  ] };
  const go = { windows: {
    rolling: { usedPercent: 33, resetsAt: "2020-01-01T00:00:00Z" },
    weekly: { usedPercent: 44, resetsAt: reset },
  } };
  assert.match(compactProviderUsage(config, go, null, now), /^Codex wk 33% \| Claude 5h — wk — \| Go 5h — wk 44%/);
  assert.equal(nextProviderReset(config, go, null, now), Date.parse(reset));
  assert.match(compactProviderUsage(config, go, null, Date.parse(reset)), /^Codex wk — \| Claude 5h — wk — \| Go 5h — wk —/);
  assert.equal(nextProviderReset(config, go, null, Date.parse(reset)), null);
});

test("model-specific and incomplete account windows do not masquerade as account totals", () => {
  const config = { providers: [
    { driver: "claudeAgent", usageLimits: { windows: [
      { id: "seven_day_sonnet", kind: "weekly", usedPercent: 84 },
      { id: "seven_day", kind: "weekly", usedPercent: 18 },
    ] } },
    { driver: "codex", usageLimits: { windows: [{ kind: "weekly", usedPercent: 8 }] } },
    { driver: "codex", usageLimits: { unavailable: { reason: "probeFailed" }, windows: [] } },
  ] };
  const antigravity = { refreshing: true, quota: { state: "reported", windows: [{ window: "weekly", remainingFraction: 0.4 }] } };
  assert.equal(compactProviderUsage(config, null, antigravity),
    "Codex wk — | Claude 5h — wk 18% | Go 5h — wk — mo — | Gemini 5h — wk —");
  config.providers[0].usageLimits.windows.shift();
  config.providers[0].usageLimits.windows[0].modelIds = ["sonnet"];
  assert.match(compactProviderUsage(config, null, null), /Claude 5h — wk —/);
});

test("each window expires independently, including a refreshing Gemini cache", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const go = { windows: {
    rolling: { usedPercent: 10, resetsAt: "2026-01-01T00:00:01Z" },
    weekly: { usedPercent: 20, resetsAt: "2026-01-01T00:00:02Z" },
  } };
  const gemini = { refreshing: true, quota: { state: "reported", windows: [
    { window: "5h", remainingFraction: 0.4, resetsAt: "2025-01-01T00:00:00Z" },
  ] } };
  assert.match(compactProviderUsage(null, go, gemini, now + 1000),
    /Go 5h — wk 20% mo — \| Gemini 5h — wk —/);
  assert.equal(nextProviderReset(null, go, gemini, now + 1000), now + 2000);
  assert.match(compactProviderUsage(null, go, gemini, now + 2000), /Go 5h — wk — mo —/);
});


test("the Desk appends Poolrad readable C to the provider statuses and falls back without changing them", () => {
  const providers = compactProviderUsage(null, null, null);
  assert.equal(compactDeskStatus(null, null, null, 469 * 100 / 771), providers + " | Poolrad 60.8% readable");
  assert.equal(compactDeskStatus(null, null, null, 0), providers + " | Poolrad 0.0% readable");
  assert.equal(compactDeskStatus(null, null, null, 100), providers + " | Poolrad 100.0% readable");
  for (const unavailable of [null, undefined, NaN, "46.9", 101, -1]) {
    assert.equal(compactDeskStatus(null, null, null, unavailable), providers + " | Poolrad —");
  }
});

test("T3 reading present (T3 wins) over pacing fallback", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const config = { providers: [
    { driver: "codex", usageLimits: { windows: [
      { windowDurationMins: 300, usedPercent: 20, resetsAt: "2099-01-01T00:05:00Z" },
      { kind: "weekly", usedPercent: 35, resetsAt: "2099-01-01T00:05:00Z" },
    ] } },
    { driver: "claudeAgent", usageLimits: { windows: [
      { id: "five_hour", windowDurationMins: 300, usedPercent: 10, resetsAt: "2099-01-01T00:05:00Z" },
      { id: "seven_day", kind: "weekly", usedPercent: 25, resetsAt: "2099-01-01T00:05:00Z" },
    ] } },
  ] };
  const pacing = { services: [
    { service: "codex", state: "reported", stale: false, ageMs: 60_000,
      windows: [{ window: "weekly", u: 0.99, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.99, resetsAt: "2099-01-01T00:05:00Z" } },
    { service: "claude", state: "reported", stale: false, ageMs: 60_000,
      windows: [{ window: "weekly", u: 0.99, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.99, resetsAt: "2099-01-01T00:05:00Z" } },
  ] };
  const output = compactProviderUsage(config, null, null, now, pacing);
  assert.match(output, /^Codex wk 35% \| Claude 5h 10% wk 25% \|/);
  assert.doesNotMatch(output, /\(pacing/);
});

test("T3 unavailable (pacing shows) for disabled Claude and Codex providers", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const config = { providers: [
    { driver: "codex", enabled: false, usageLimits: { windows: [
      { windowDurationMins: 300, usedPercent: 20 }, { kind: "weekly", usedPercent: 35 },
    ] } },
    { driver: "claudeAgent", usageLimits: { unavailable: { reason: "probeFailed" }, windows: [] } },
  ] };
  const pacing = { services: [
    { service: "codex", state: "reported", stale: false, ageMs: 120_000,
      windows: [{ window: "weekly", u: 0.16, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.04, resetsAt: "2099-01-01T00:05:00Z" } },
    { service: "claude", state: "reported", stale: false, ageMs: 120_000,
      windows: [{ window: "weekly", u: 0.81, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.10, resetsAt: "2099-01-01T00:05:00Z" } },
  ] };
  const output = compactProviderUsage(config, null, null, now, pacing);
  assert.equal(output, "Codex wk 16% | Claude 5h 10% wk 81% | Go 5h — wk — mo — | Gemini 5h — wk —");
  assert.doesNotMatch(output, /pacing, pi/);
});

test("both T3 and pacing unavailable shows dashes", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const config = { providers: [
    { driver: "codex", enabled: false },
    { driver: "claudeAgent", usageLimits: { unavailable: { reason: "probeFailed" }, windows: [] } },
  ] };
  const pacing = { services: [
    { service: "codex", state: "unavailable", reason: "missing" },
    { service: "claude", state: "unavailable", reason: "missing" },
  ] };
  const output = compactProviderUsage(config, null, null, now, pacing);
  assert.equal(output, "Codex wk — | Claude 5h — wk — | Go 5h — wk — mo — | Gemini 5h — wk —");
});

test("stale pacing reading (age shown) is used when T3 is unavailable", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const config = { providers: [
    { driver: "codex", enabled: false },
    { driver: "claudeAgent", enabled: false },
  ] };
  const pacing = { services: [
    { service: "codex", state: "reported", stale: true, ageMs: 45 * 60_000,
      staleReason: "older than 30 minutes",
      windows: [{ window: "weekly", u: 0.16, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.04, resetsAt: "2099-01-01T00:05:00Z" } },
    { service: "claude", state: "reported", stale: true, ageMs: 90 * 60_000,
      staleReason: "older than 30 minutes",
      windows: [{ window: "weekly", u: 0.81, resetsAt: "2099-01-01T00:05:00Z" }],
      short: { u: 0.10, resetsAt: "2099-01-01T00:05:00Z" } },
  ] };
  const output = compactProviderUsage(config, null, null, now, pacing);
  assert.match(output, /Codex wk 16%/);
  assert.match(output, /Claude 5h 10% wk 81%/);
  assert.doesNotMatch(output, /pacing, pi/);
});
