import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { test } from "node:test";
import { computePacing, pacingPolicy, readProviderPacingRows } from "../lib/provider-pacing.mjs";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const iso = ms => new Date(ms).toISOString();
const unavailable = () => ({ state: "unavailable", reason: "stub" });
const env = { PROVIDER_PACING_REFUSALS: pathJoin(tmpdir(), "or-free-refusals-none.json") };

function rowsFor(reading, now = NOW) {
  return readProviderPacingRows({
    env,
    now: () => now,
    readers: {
      claude: unavailable,
      codex: unavailable,
      go: unavailable,
      antigravity: unavailable,
      openrouterFree: () => reading,
    },
  });
}

test("valid OpenRouter free counts produce u/e/T/h and preserve exact counts", async () => {
  const observed = iso(NOW - 60_000);
  const rows = await rowsFor({ used: 10, limit: 1000, remaining: 990, observedAt: observed });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.state, "reported");
  assert.equal(svc.used, 10);
  assert.equal(svc.limit, 1000);
  assert.equal(svc.remaining, 990);
  assert.ok(Math.abs(svc.primary.u - 0.01) < 1e-9);
  assert.ok(svc.primary.e > 0);
  assert.ok(Math.abs(svc.primary.T - svc.primary.e) < 1e-9, "no reserve");
  assert.equal(svc.eligible, true);
});

test("99% used with one remaining is usable even over pace", async () => {
  const observed = iso(NOW - 60_000);
  const rows = await rowsFor({ used: 999, limit: 1000, remaining: 1, observedAt: observed });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.remaining, 1);
  assert.equal(svc.capped, false);
  assert.equal(svc.eligible, true);
});

test("exhausted counts are capped", async () => {
  const observed = iso(NOW - 60_000);
  const rows = await rowsFor({ used: 1000, limit: 1000, remaining: 0, observedAt: observed });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.capped, true);
  assert.equal(svc.eligible, false);
});

test("invalid counts are unknown", async () => {
  const observed = iso(NOW - 60_000);
  for (const reading of [
    null,
    { used: -1, limit: 10, remaining: 11, observedAt: observed },
    { used: 5, limit: 10, remaining: 4, observedAt: observed },
    { used: 5, limit: 0, remaining: 5, observedAt: observed },
    { used: 1.5, limit: 10, remaining: 8.5, observedAt: observed },
    { used: 5, limit: 10, remaining: 5, observedAt: 123 },
    { used: 5, limit: 10, remaining: 5, observedAt: "not-a-date" },
  ]) {
    const rows = await rowsFor(reading);
    const report = computePacing(rows, { now: NOW });
    const svc = report.services.find(s => s.service === "openrouter-free");
    assert.equal(svc.state, "unavailable", JSON.stringify(reading));
    assert.equal(svc.eligible, false);
  }
});

test("prior UTC day observed is unavailable", async () => {
  const observed = iso(NOW - 24 * 3600 * 1000);
  const rows = await rowsFor({ used: 1, limit: 10, remaining: 9, observedAt: observed });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.state, "unavailable");
});

test("observed 23:59:59Z at now 00:00:01Z is unavailable", async () => {
  const obs = "2026-12-21T23:59:59.000Z";
  const now = Date.parse("2026-12-22T00:00:01.000Z");
  const rows = await rowsFor({ used: 1, limit: 10, remaining: 9, observedAt: obs }, now);
  const report = computePacing(rows, { now });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.state, "unavailable");
});

test("stale observed is unavailable", async () => {
  const observed = iso(NOW - pacingPolicy.staleAfterMs - 1000);
  const rows = await rowsFor({ used: 1, limit: 10, remaining: 9, observedAt: observed });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.state, "unavailable");
});

test("future observed is unavailable", async () => {
  const observed = iso(NOW + 1);
  const rows = await rowsFor({ used: 1, limit: 10, remaining: 9, observedAt: observed });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.state, "unavailable");
});

test("exact freshness boundary is valid, 1 ms older is stale", async () => {
  const freshObserved = iso(NOW - pacingPolicy.staleAfterMs);
  const rowsFresh = await rowsFor({ used: 1, limit: 10, remaining: 9, observedAt: freshObserved });
  const reportFresh = computePacing(rowsFresh, { now: NOW });
  const svcFresh = reportFresh.services.find(s => s.service === "openrouter-free");
  assert.equal(svcFresh.state, "reported");

  const staleObserved = iso(NOW - pacingPolicy.staleAfterMs - 1);
  const rowsStale = await rowsFor({ used: 1, limit: 10, remaining: 9, observedAt: staleObserved });
  const reportStale = computePacing(rowsStale, { now: NOW });
  const svcStale = reportStale.services.find(s => s.service === "openrouter-free");
  assert.equal(svcStale.state, "unavailable");
});

test("active refusal wins over newer valid counts", async () => {
  const observed = iso(NOW - 60_000);
  const refusal = { observedAt: iso(NOW - 2 * 3600 * 1000), resetsAt: iso(NOW + 5 * 3600 * 1000), source: "agent refusal" };
  const rows = await rowsFor({ used: 1, limit: 10, remaining: 9, observedAt: observed });
  const withRefusal = rows.map(r => r.service === "openrouter-free" ? { ...r, quotaRefusal: refusal } : r);
  const report = computePacing(withRefusal, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.capped, true);
  assert.equal(svc.eligible, false);
  assert.equal(svc.action, "capped (quota refusal)");
});

test("observedAt is normalized; trailing parenthetical text is stripped", async () => {
  const marker = "SYNTHETIC_MARKER";
  const observed = `Mon, 21 Dec 2026 12:00:00 GMT (${marker})`;
  const rows = await rowsFor({ used: 1, limit: 10, remaining: 9, observedAt: observed }, Date.parse("2026-12-21T12:00:00Z"));
  const report = computePacing(rows, { now: Date.parse("2026-12-21T12:00:00Z") });
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes(marker));
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.observedAt, "2026-12-21T12:00:00.000Z");
});

test("49999/50000 remaining one is eligible uncapped", async () => {
  const observed = iso(NOW - 60_000);
  const rows = await rowsFor({ used: 49999, limit: 50000, remaining: 1, observedAt: observed });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.capped, false);
  assert.equal(svc.eligible, true);
});

test("50000/50000 is capped", async () => {
  const observed = iso(NOW - 60_000);
  const rows = await rowsFor({ used: 50000, limit: 50000, remaining: 0, observedAt: observed });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.capped, true);
  assert.equal(svc.eligible, false);
});

test("default reader is null/unavailable", async () => {
  const rows = await readProviderPacingRows({ env, now: () => NOW, readers: { claude: unavailable, codex: unavailable, go: unavailable, antigravity: unavailable } });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.state, "unavailable");
  assert.equal(svc.eligible, false);
});
