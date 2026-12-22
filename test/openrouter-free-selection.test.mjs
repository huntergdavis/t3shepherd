import assert from "node:assert/strict";
import test from "node:test";
import { selectOpenRouterFree } from "../lib/openrouter-free-selection.mjs";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const iso = ms => new Date(ms).toISOString();
const NEXT_MIDNIGHT = Date.UTC(2026, 11, 23);

function service(overrides = {}) {
  return {
    service: "openrouter-free",
    state: "reported",
    eligible: true,
    capped: false,
    stale: false,
    used: 0,
    limit: 10,
    remaining: 10,
    observedAt: iso(NOW - 60_000),
    primary: { window: "daily", resetsAt: iso(NEXT_MIDNIGHT) },
    ...overrides,
  };
}

const ROSTER = [
  "openrouter/meta-llama/llama-3.3-70b-instruct:free",
  "openrouter/qwen/qwen3-coder:free",
];

test("selects first available", () => {
  const r = selectOpenRouterFree({ service: service(), roster: ROSTER, cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, ROSTER[0]);
  assert.equal(r.reason, "selected");
  assert.equal(r.remaining, 10);
  assert.equal(r.warn, false);
});

test("skips cooldown", () => {
  const r = selectOpenRouterFree({ service: service(), roster: ROSTER, cooldowns: { [ROSTER[0]]: NOW + 1 }, history: [], now: NOW });
  assert.equal(r.model, ROSTER[1]);
});

test("cooldown expiry", () => {
  const r = selectOpenRouterFree({ service: service(), roster: ROSTER, cooldowns: { [ROSTER[0]]: NOW - 1 }, history: [], now: NOW });
  assert.equal(r.model, ROSTER[0]);
});

test("bad IDs rejected", () => {
  const r = selectOpenRouterFree({ service: service(), roster: ["openrouter/x/y", "openrouter/a/b:free\n", ROSTER[1]], cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, ROSTER[1]);
});

test("invalid service remaining null", () => {
  const r = selectOpenRouterFree({ service: service({ eligible: false, remaining: 999 }), roster: ROSTER, cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, null);
  assert.equal(r.reason, "invalid-service");
  assert.equal(r.remaining, null);
});

test("zero remaining despite eligible invalid", () => {
  const r = selectOpenRouterFree({ service: service({ remaining: 0, used: 10, limit: 10 }), roster: ROSTER, cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, null);
  assert.equal(r.reason, "invalid-service");
  assert.equal(r.remaining, null);
});

test("nondaily window invalid", () => {
  const r = selectOpenRouterFree({ service: service({ primary: { window: "weekly", resetsAt: iso(NEXT_MIDNIGHT) } }), roster: ROSTER, cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, null);
  assert.equal(r.reason, "invalid-service");
});

test("wrong reset invalid", () => {
  const r = selectOpenRouterFree({ service: service({ primary: { window: "daily", resetsAt: iso(NOW + 1000) } }), roster: ROSTER, cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, null);
  assert.equal(r.reason, "invalid-service");
});

test("roster exhausted", () => {
  const r = selectOpenRouterFree({ service: service(), roster: ROSTER, cooldowns: { [ROSTER[0]]: NOW + 1, [ROSTER[1]]: NOW + 1 }, history: [], now: NOW });
  assert.equal(r.model, null);
  assert.equal(r.reason, "roster-exhausted");
});

test("one remaining unknown no warn", () => {
  const r = selectOpenRouterFree({ service: service({ remaining: 1, limit: 10, used: 9 }), roster: ROSTER, cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, ROSTER[0]);
  assert.equal(r.warn, false);
  assert.equal(r.forecast.unknown, true);
});

test("excludes candidate when estimate exceeds remaining", () => {
  const history = [
    { model: ROSTER[0], requests: 5, success: true },
    { model: ROSTER[0], requests: 6, success: true },
  ];
  const r = selectOpenRouterFree({ service: service({ remaining: 1, limit: 10, used: 9 }), roster: [ROSTER[0]], cooldowns: {}, history, now: NOW });
  assert.equal(r.model, null);
  assert.equal(r.reason, "estimate-exceeds-remaining");
  assert.equal(r.warn, true);
});

test("p90 nearest rank", () => {
  const history = [1,2,3,4,5,6,7,8,9,10].map(n => ({ model: ROSTER[0], requests: n, success: true }));
  const r = selectOpenRouterFree({ service: service(), roster: [ROSTER[0]], cooldowns: {}, history, now: NOW });
  assert.equal(r.forecast.estimatedRequestsPerRun, 9);
});

test("account refusal blocks", () => {
  const r = selectOpenRouterFree({ service: service({ quotaRefusal: { resetsAt: iso(NOW + 1000) } }), roster: ROSTER, cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, null);
  assert.equal(r.reason, "invalid-service");
});

test("latest 50 per model: 50 other-model samples after one matching sample preserves estimate", () => {
  const history = [{ model: ROSTER[0], requests: 7, success: true }]
    .concat(Array.from({ length: 50 }, () => ({ model: ROSTER[1], requests: 1, success: true })));
  const r = selectOpenRouterFree({ service: service(), roster: [ROSTER[0]], cooldowns: {}, history, now: NOW });
  assert.equal(r.forecast.samples, 1);
  assert.equal(r.forecast.estimatedRequestsPerRun, 7);
});

test("negative bad history ignored", () => {
  const history = [
    { model: ROSTER[0], requests: -1, success: true },
    { model: ROSTER[0], requests: 1.5, success: true },
    { model: ROSTER[0], requests: 2, success: "yes" },
    { model: ROSTER[0], requests: 3, success: true },
  ];
  const r = selectOpenRouterFree({ service: service(), roster: [ROSTER[0]], cooldowns: {}, history, now: NOW });
  assert.equal(r.forecast.samples, 1);
  assert.equal(r.forecast.estimatedRequestsPerRun, 3);
});

test("request-only samples are valid without success", () => {
  const history = [
    { model: ROSTER[0], requests: 4 },
    { model: ROSTER[0], requests: 5 },
  ];
  const r = selectOpenRouterFree({ service: service(), roster: [ROSTER[0]], cooldowns: {}, history, now: NOW });
  assert.equal(r.model, ROSTER[0]);
  assert.equal(r.forecast.samples, 2);
  assert.equal(r.forecast.successCount, 0);
  assert.equal(r.forecast.successRate, null);
});

test("bad slug rejected", () => {
  const r = selectOpenRouterFree({ service: service(), roster: ["openrouter/a/b:free?x=1", "openrouter/a/b:free"], cooldowns: {}, history: [], now: NOW });
  assert.equal(r.model, "openrouter/a/b:free");
});
