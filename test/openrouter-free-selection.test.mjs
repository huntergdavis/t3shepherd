import assert from "node:assert/strict";
import test from "node:test";
import { selectOpenRouterFree } from "../lib/openrouter-free-selection.mjs";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const iso = ms => new Date(ms).toISOString();
const NEXT_MIDNIGHT = Date.UTC(2026, 11, 23);

function service(overrides = {}) {
  return {
    service: "openrouter-free",
    eligible: true,
    capped: false,
    stale: false,
    remaining: 10,
    observedAt: iso(NOW - 60_000),
    primary: { resetsAt: iso(NEXT_MIDNIGHT) },
    ...overrides,
  };
}

const ROSTER = [
  "openrouter/meta-llama/llama-3.3-70b-instruct:free",
  "openrouter/qwen/qwen3-coder:free",
];

test("selects first available qualified model", () => {
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service(),
    roster: ROSTER,
    cooldowns: {},
    history: [],
  });
  assert.equal(result.selected, ROSTER[0]);
  assert.equal(result.reason, "selected");
});

test("skips cooldown-active model and picks next", () => {
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service(),
    roster: ROSTER,
    cooldowns: { [ROSTER[0]]: NOW + 1000 },
    history: [],
  });
  assert.equal(result.selected, ROSTER[1]);
  assert.deepEqual(result.cooldownSkipped, [ROSTER[0]]);
});

test("cooldown expiry makes model available", () => {
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service(),
    roster: ROSTER,
    cooldowns: { [ROSTER[0]]: NOW - 1 },
    history: [],
  });
  assert.equal(result.selected, ROSTER[0]);
});

test("bad IDs filtered, never invent", () => {
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service(),
    roster: ["paid/model:paid", "openrouter/x/y", ROSTER[1]],
    history: [],
  });
  assert.equal(result.selected, ROSTER[1]);
});

test("no selection when service invalid", () => {
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service({ eligible: false }),
    roster: ROSTER,
    history: [],
  });
  assert.equal(result.selected, null);
  assert.equal(result.reason, "no-eligible-service");
});

test("no selection when roster exhausted by cooldowns", () => {
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service(),
    roster: ROSTER,
    cooldowns: { [ROSTER[0]]: NOW + 1, [ROSTER[1]]: NOW + 1 },
    history: [],
  });
  assert.equal(result.selected, null);
  assert.equal(result.reason, "roster-exhausted");
});

test("one remaining with unknown history no warn", () => {
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service({ remaining: 1 }),
    roster: ROSTER,
    history: [],
  });
  assert.equal(result.selected, ROSTER[0]);
  assert.equal(result.warn, false);
  assert.equal(result.forecast.unknown, true);
});

test("warns when estimate exceeds remaining", () => {
  const history = [
    { model: ROSTER[0], requests: 5, success: true },
    { model: ROSTER[0], requests: 6, success: true },
  ];
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service({ remaining: 1 }),
    roster: ROSTER,
    history,
  });
  assert.equal(result.selected, ROSTER[0]);
  assert.equal(result.warn, true);
  assert.ok(result.warning.includes("exceeds"));
});

test("p90 nearest rank estimate", () => {
  const history = [1,2,3,4,5,6,7,8,9,10].map(n => ({ model: ROSTER[0], requests: n, success: true }));
  // p90 nearest rank: ceil(0.9*10)=9 -> 9th sorted = 9
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service({ remaining: 100 }),
    roster: [ROSTER[0]],
    history,
  });
  assert.equal(result.estimatedRequestsPerRun, 9);
});

test("active account refusal blocks", () => {
  const result = selectOpenRouterFree({
    now: NOW,
    pacingService: service({ quotaRefusal: { resetsAt: iso(NOW + 1000) } }),
    roster: ROSTER,
    history: [],
  });
  assert.equal(result.selected, null);
  assert.equal(result.reason, "no-eligible-service");
});
