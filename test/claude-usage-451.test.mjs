import assert from "node:assert/strict";
import { test } from "node:test";
import { zonedWallTime, parseClaudeReset } from "../lib/claude-usage.mjs";

test("zonedWallTime handles a wall time inside the DST spring-forward gap", () => {
  // 2027-03-14 02:30 America/Los_Angeles never occurs (clocks jump 02:00 PST -> 03:00 PDT).
  // Resolved to the pre-transition offset (PST), per the documented choice.
  assert.equal(zonedWallTime(2027, 2, 14, 2, 30, "America/Los_Angeles"), Date.parse("2027-03-14T10:30:00Z"));
});

test("zonedWallTime handles the fall-back ambiguity to the first occurrence", () => {
  // 2027-11-01 01:30 occurs twice; first occurrence is PDT.
  assert.equal(zonedWallTime(2027, 10, 1, 1, 30, "America/Los_Angeles"), Date.parse("2027-11-01T08:30:00Z"));
});

test("parseClaudeReset covers a spring-forward gap wall time", () => {
  const now = Date.parse("2027-03-01T00:00:00Z");
  assert.equal(parseClaudeReset("Mar 14, 2027, 2:30am (America/Los_Angeles)", now), "2027-03-14T10:30:00.000Z");
});
