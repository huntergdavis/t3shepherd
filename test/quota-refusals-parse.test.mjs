import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQuotaRefusal } from "../lib/quota-refusals.mjs";

const OBSERVED = Date.parse("2026-12-13T12:15:00Z");
const HOUR = 3600 * 1000;
const iso = ms => new Date(ms).toISOString();

const EXACT_500 = "429 Rate limit exceeded: free-models-per-day-high-balance, with X-RateLimit-Limit 1000, X-RateLimit-Remaining 0, limit_source openrouter_free_tier_daily, X-RateLimit-Reset 1797206400000 (= 2026-12-14T00:00:00Z).";

test("parses the exact #500 OpenRouter quota refusal", () => {
  assert.deepEqual(parseQuotaRefusal(EXACT_500, OBSERVED), {
    resetText: "reset 1797206400000",
    resetsAt: "2026-12-14T00:00:00.000Z",
    remaining: 0,
    limit: 1000,
  });
});

test("parses 'quota limit resets in 2 hours' with no limit/remaining", () => {
  const result = parseQuotaRefusal("quota limit resets in 2 hours", OBSERVED);
  assert.equal(result.resetsAt, iso(OBSERVED + 2 * HOUR));
  assert.equal(result.resetText, "resets in 2 hours");
  assert.equal(result.remaining, undefined);
  assert.equal(result.limit, undefined);
  assert.deepEqual(Object.keys(result).sort(), ["resetsAt", "resetText"].sort());
});

test("parses an epoch-seconds reset with X-RateLimit-Limit: 1000 (limit, not epoch)", () => {
  const msg = "Quota exceeded. X-RateLimit-Reset 1797206400, X-RateLimit-Limit: 1000";
  assert.deepEqual(parseQuotaRefusal(msg, OBSERVED), {
    resetText: "reset 1797206400000",
    resetsAt: "2026-12-14T00:00:00.000Z",
    limit: 1000,
  });
});

test("a bare 13-digit id in a quota message is not a reset", () => {
  assert.equal(parseQuotaRefusal("Quota exceeded. request id 1797206400000", OBSERVED), null);
});

test("a reset more than 90 days ahead is not accepted", () => {
  assert.equal(parseQuotaRefusal("Quota exceeded. X-RateLimit-Reset 2000000000000", OBSERVED), null);
});
