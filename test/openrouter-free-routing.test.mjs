import assert from "node:assert/strict";
import test from "node:test";
import { providerForTier } from "../lib/decisions/model-tier-provider.mjs";
import { computePacing } from "../lib/provider-pacing.mjs";
import { selectOpenRouterFree } from "../lib/openrouter-free-selection.mjs";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const iso = ms => new Date(ms).toISOString();
const NEXT = Date.UTC(2026, 11, 23);

function orService(overrides = {}) {
  return {
    service: "openrouter-free", state: "reported", eligible: true, capped: false, stale: false,
    used: 0, limit: 10, remaining: 10, observedAt: iso(NOW - 60_000),
    primary: { window: "daily", resetsAt: iso(NEXT) }, ...overrides,
  };
}

function report(svc, recService = "free-roster", extra = {}) {
  return {
    version: 1, checkedAt: iso(NOW), services: [svc],
    recommendations: { FREE: { tier: "FREE", service: recService, freeFirst: true, ...extra } },
  };
}

test("eligible one left selects OpenRouter", () => {
  const svc = orService({ remaining: 1, used: 9, limit: 10 });
  const r = providerForTier("fast", { defaultModel: "other/free-model" }, report(svc, "openrouter-free", { warn: false, historyUnknown: true, forecast: { estimatedRequestsPerRun: null, samples: 0, successRate: null, unknown: true, exceedsRemaining: false } }), {}, { cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, "openrouter/nvidia/nemotron-3.5-super-vl:free");
});

test("stale replay at dispatch does not select", () => {
  const svc = orService({ observedAt: iso(NOW - 24 * 3600 * 1000) });
  const r = providerForTier("fast", { defaultModel: "other/free-model" }, report(svc, "free-roster"), {}, { cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, "other/free-model");
});

test("active refusal blocks OpenRouter", () => {
  const svc = orService({ quotaRefusal: { resetsAt: iso(NOW + 1000) } });
  const r = providerForTier("fast", { defaultModel: "other/free-model" }, report(svc, "free-roster"), {}, { cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, "other/free-model");
});

test("cooled recommendation skips to alternative", () => {
  const svc = orService();
  const r = providerForTier("fast", { defaultModel: "other/free-model" }, report(svc, "free-roster"), {}, {
    cooldowns: { "openrouter/nvidia/nemotron-3.5-super-vl:free": NOW + 1000 }, history: [], now: NOW,
  });
  assert.equal(r.model, "other/free-model");
});

test("unqualified override rejected", () => {
  const svc = orService();
  const r = providerForTier("fast", { defaultModel: "openrouter/foo/bar" }, report(svc, "openrouter-free"), {}, { cooldowns: {}, history: [], now: NOW });
  // qualified selection wins
  assert.equal(r.model, "openrouter/nvidia/nemotron-3.5-super-vl:free");
});

test("paid override rejected when no selection", () => {
  const svc = orService({ eligible: false });
  const r = providerForTier("fast", { defaultModel: "openrouter/paid/model" }, report(svc, "free-roster"), {}, { cooldowns: {}, history: [], now: NOW });
  assert.equal(r.provider, null);
});

test("fit warning propagation", () => {
  const svc = orService({ remaining: 1, used: 9, limit: 10 });
  const history = [
    { model: "openrouter/nvidia/nemotron-3.5-super-vl:free", requests: 1, success: true },
  ];
  const r = providerForTier("fast", { defaultModel: "other/free-model" }, report(svc, "openrouter-free", { warn: true, historyUnknown: false, forecast: { estimatedRequestsPerRun: 5, samples: 1, successRate: 1, unknown: false, exceedsRemaining: true } }), {}, { cooldowns: {}, history, now: NOW });
  assert.equal(r.pacing.warn, false);
  assert.equal(r.pacing.historyUnknown, false);
});

test("unknown samples", () => {
  const svc = orService({ remaining: 1, used: 9, limit: 10 });
  const r = providerForTier("fast", { defaultModel: "other/free-model" }, report(svc, "openrouter-free", { warn: false, historyUnknown: true, forecast: { estimatedRequestsPerRun: null, samples: 0, successRate: null, unknown: true, exceedsRemaining: false } }), {}, { cooldowns: {}, history: [], now: NOW });
  assert.equal(r.pacing.historyUnknown, true);
});

import { adaptOpenRouterFreeCounts } from "../lib/provider-pacing.mjs";

const REG_NOW = Date.parse("2026-12-22T12:00:00Z");
const REG_MODEL = "openrouter/nvidia/nemotron-3.5-super-vl:free";

test("regression cooled report not bypassed without cooldowns", () => {
  const row = adaptOpenRouterFreeCounts({ used: 999, limit: 1000, remaining: 1, observedAt: new Date(REG_NOW).toISOString() }, REG_NOW);
  const opts = { cooldowns: { [REG_MODEL]: REG_NOW + 60000 } };
  const report = computePacing([row], { now: REG_NOW, ...opts });
  const r = providerForTier("fast", { defaultModel: "opencode-go/beam-contributor" }, report, {}, { now: REG_NOW });
  assert.equal(r.model, "opencode-go/beam-contributor");

  const r2 = providerForTier("fast", { defaultModel: "opencode-go/beam-contributor" }, report, {}, { now: REG_NOW, history: [{ model: REG_MODEL, requests: 5, success: true }] });
  assert.equal(r2.model, "opencode-go/beam-contributor");
  assert.equal(r2.pacing.service, "free-roster");
});

test("regression preserve warning with injected history", () => {
  const row = adaptOpenRouterFreeCounts({ used: 999, limit: 1000, remaining: 1, observedAt: new Date(REG_NOW).toISOString() }, REG_NOW);
  const opts = { history: [{ model: REG_MODEL, requests: 1, success: true }] };
  const report = computePacing([row], { now: REG_NOW, ...opts });
  const r = providerForTier("fast", { defaultModel: "opencode-go/beam-contributor" }, report, {}, { now: REG_NOW });
  assert.equal(r.model, REG_MODEL);
  assert.equal(r.pacing.warn, false);
  assert.equal(r.pacing.forecast.estimatedRequestsPerRun, 1);
});

test("regression cooled route chooses fallback and free-roster pacing", () => {
  const row = adaptOpenRouterFreeCounts({ used: 999, limit: 1000, remaining: 1, observedAt: new Date(REG_NOW).toISOString() }, REG_NOW);
  const opts = {};
  const report = computePacing([row], { now: REG_NOW, ...opts });
  const next = { cooldowns: { [REG_MODEL]: REG_NOW + 60000 } };
  const r = providerForTier("fast", { defaultModel: "opencode-go/beam-contributor" }, report, {}, { now: REG_NOW, ...next });
  assert.equal(r.model, "opencode-go/beam-contributor");
  assert.equal(r.pacing.service, "free-roster");
});

test("regression report-only overrun rejected without history", () => {
  const svc = orService({ remaining: 1, used: 9, limit: 10 });
  const r = providerForTier("fast", { defaultModel: "opencode-go/beam-contributor" }, report(svc, "openrouter-free", {
    warn: true, historyUnknown: false, forecast: { estimatedRequestsPerRun: 5, samples: 1, successRate: 1, unknown: false, exceedsRemaining: true },
  }), {}, { now: NOW });
  assert.equal(r.model, "opencode-go/beam-contributor");
  assert.equal(r.pacing.service, "free-roster");
});

test("regression malformed history cannot mask overrun", () => {
  const svc = orService({ remaining: 1, used: 9, limit: 10 });
  const r = providerForTier("fast", { defaultModel: "opencode-go/beam-contributor" }, report(svc, "openrouter-free", {
    warn: true, historyUnknown: false, forecast: { estimatedRequestsPerRun: 5, samples: 1, successRate: 1, unknown: false, exceedsRemaining: true },
  }), {}, { now: NOW, history: [{ model: "openrouter/x/y:free", requests: 1 }] });
  assert.equal(r.model, "opencode-go/beam-contributor");
  assert.equal(r.pacing.service, "free-roster");
});
