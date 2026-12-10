import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedProviderPacing, computePacing } from "../lib/provider-pacing.mjs";
import { parseClaudeReset } from "../lib/claude-usage.mjs";
import { readCodexRateLimits } from "../lib/codex-rate-limits.mjs";

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const iso = ms => new Date(ms).toISOString();

function codexEvent(timestamp, primary, secondary) {
  return JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count",
    info: { total_token_usage: { total_tokens: 1 } }, rate_limits: { primary, secondary } } });
}

test("a 5h-only service blocked at 85-99% reports short-window full, not unknown (#425 item 1)", () => {
  // Only a 5-hour window is reported (no long window). At 90% it is blocked by
  // the short-window rule but still ineligible; the action must name that block.
  const report = computePacing([{
    service: "codex", label: "Codex", tiers: ["FRONTIER"], provenance: "test",
    state: "reported", observedAt: iso(NOW),
    windows: [{ window: "5h", usedPercent: 90, resetsAt: iso(NOW + 2 * 3600 * 1000), kind: "short" }],
  }], { now: NOW });
  const [codex] = report.services;
  assert.equal(codex.binding, null);
  assert.equal(codex.primary, null);
  assert.equal(codex.shortBlocked, true);
  assert.equal(codex.capped, false);
  assert.equal(codex.eligible, false);
  assert.equal(codex.action, "short-window full");
});

test("cachedProviderPacing keeps serving the last sample on refresh failure without hammering (#425 item 2)", async () => {
  let t = NOW;
  const now = () => t;
  const rows = [{ service: "claude", label: "Claude", tiers: ["FRONTIER"], provenance: "t", state: "reported", observedAt: iso(NOW),
    windows: [{ window: "weekly", usedPercent: 20, resetsAt: iso(NOW + 7 * 24 * 3600 * 1000), kind: "long" },
      { window: "5h", usedPercent: 10, resetsAt: iso(NOW + 2 * 3600 * 1000), kind: "short" }] }];
  let calls = 0;
  const read = cachedProviderPacing(async () => { calls++; if (calls > 1) throw new Error("boom"); return rows; }, now, 120_000);

  const first = (await read())();
  assert.equal(calls, 1);
  assert.equal(first.checkedAt, iso(NOW));
  assert.equal(first.services[0].ageMs, 0);

  t = NOW + 3 * 60 * 1000; // past the 120s TTL (2026-01-15T12:03:00Z)
  const second = (await read())(); // triggers a refresh; it fails
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls, 2);
  assert.equal(second.checkedAt, iso(NOW), "last good checkedAt remains visible");
  assert.equal(second.services[0].ageMs, 3 * 60 * 1000, "age grows from observation time, not frozen");
  assert.equal(second.refreshing, true);
  assert.equal(second.services[0].state, "reported");

  const third = (await read())(); // failure must not trigger another read immediately
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls, 2, "failed refresh backs off for the TTL");
  assert.equal(third.checkedAt, iso(NOW));
  assert.equal(third.services[0].ageMs, 3 * 60 * 1000);
  assert.equal(third.refreshing, undefined);

  t = NOW + 5 * 60 * 1000; // past backoff (2026-01-15T12:05:00Z)
  const fourth = (await read())();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls, 3, "retries after the backoff window");
  assert.equal(fourth.refreshing, true);
});

test("readCodexRateLimits uses env.HOME when CODEX_HOME is unset (#425 item 3)", async t => {
  const home = await mkdtemp(join(tmpdir(), "codex-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, ".codex/sessions/2026/12/08");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "rollout-2026-12-08T14-22-39-def.jsonl");
  const weekly = { used_percent: 57, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 3 * 24 * 3600 };
  await writeFile(file, codexEvent("2026-12-08T21:00:00.000Z", weekly, null) + "\n");
  await utimes(file, new Date(NOW - 3600_000), new Date(NOW - 3600_000));

  // No CODEX_HOME: fall back to env.HOME, not os.homedir().
  const reading = await readCodexRateLimits({ env: { HOME: home }, now: () => NOW });
  assert.equal(reading.state, "reported");
  assert.equal(reading.primary.usedPercent, 57);
  assert.equal(reading.observedAt, "2026-12-08T21:00:00.000Z");
});

test("parseClaudeReset converts DST fall-back wall time in America/Los_Angeles (#425 item 4)", () => {
  const now = Date.parse("2026-10-31T00:00:00Z"); // 2026-10-31T00:00:00Z (UTC)
  // 2026-11-01 07:00 America/Los_Angeles is PST (UTC-8) after fall-back, so 15:00:00Z.
  assert.equal(parseClaudeReset("Nov 1, 7am (America/Los_Angeles)", now), "2026-11-01T15:00:00.000Z");
});
