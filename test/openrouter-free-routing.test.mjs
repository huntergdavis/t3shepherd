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
  const r = providerForTier("fast", { defaultModel: "openrouter/foo/bar" }, report(svc, "free-roster"), {}, { cooldowns: {}, history: [], now: NOW });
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
    { model: "openrouter/nvidia/nemotron-3.5-super-vl:free", requests: 5, success: true },
  ];
  const r = providerForTier("fast", { defaultModel: "other/free-model" }, report(svc, "openrouter-free", { warn: true, historyUnknown: false, forecast: { estimatedRequestsPerRun: 5, samples: 1, successRate: 1, unknown: false, exceedsRemaining: true } }), {}, { cooldowns: {}, history, now: NOW });
  assert.equal(r.pacing.warn, true);
  assert.equal(r.pacing.historyUnknown, false);
});

test("unknown samples", () => {
  const svc = orService({ remaining: 1, used: 9, limit: 10 });
  const r = providerForTier("fast", { defaultModel: "other/free-model" }, report(svc, "openrouter-free", { warn: false, historyUnknown: true, forecast: { estimatedRequestsPerRun: null, samples: 0, successRate: null, unknown: true, exceedsRemaining: false } }), {}, { cooldowns: {}, history: [], now: NOW });
  assert.equal(r.pacing.historyUnknown, true);
});
