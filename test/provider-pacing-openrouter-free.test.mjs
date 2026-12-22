import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { test } from "node:test";
import { providerForTier } from "../lib/decisions/model-tier-provider.mjs";
import { alarmConditions, alarmMessage, alarmTransitions } from "../lib/provider-alarm.mjs";
import { computePacing, pacingPolicy, readProviderPacingRows } from "../lib/provider-pacing.mjs";
import { recordQuotaRefusal } from "../lib/quota-refusals.mjs";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const iso = ms => new Date(ms).toISOString();
const unavailable = () => ({ state: "unavailable", reason: "stub" });
const env = { PROVIDER_PACING_REFUSALS: pathJoin(tmpdir(), "or-free-refusals-none.json") };
const otherReaders = { claude: unavailable, codex: unavailable, go: unavailable, antigravity: unavailable };
const SYNTHETIC_KEY = "sk-or-v1-provider-pacing-synthetic";
const RAW_MARKER = "PRIVATE_UPSTREAM_MARKER";

async function isolatedEnv(t, { credential = true } = {}) {
  const root = await mkdtemp(pathJoin(tmpdir(), "provider-pacing-openrouter-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = pathJoin(root, "pi-agent");
  if (credential) {
    await mkdir(agent, { mode: 0o700 });
    await writeFile(pathJoin(agent, "auth.json"), JSON.stringify({
      openrouter: { type: "api_key", key: SYNTHETIC_KEY },
      unrelated: { type: "oauth", access: RAW_MARKER },
    }), { mode: 0o600 });
  }
  return {
    HOME: root,
    PI_CODING_AGENT_DIR: agent,
    PROVIDER_PACING_REFUSALS: pathJoin(root, "refusals.json"),
  };
}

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

test("default reader treats an isolated missing Pi source as unavailable without fetching", async t => {
  const isolated = await isolatedEnv(t, { credential: false });
  const fetch = t.mock.method(globalThis, "fetch", () => null);
  const rows = await readProviderPacingRows({ env: isolated, now: () => NOW, readers: otherReaders });
  assert.equal(fetch.mock.callCount(), 0);
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.state, "unavailable");
  assert.equal(svc.eligible, false);
});

test("default production path reads synthetic private auth with fake fetch and exposes only sanitized counts", async t => {
  const isolated = await isolatedEnv(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", (url, options) => {
    calls.push({ url, options });
    return Response.json({
      data: { free_model_daily_requests: { used: 23, limit: 1000, remaining: 977 },
        account: { email: "private@example.invalid", marker: RAW_MARKER } },
      costs: { total: 123 },
      raw: RAW_MARKER,
    });
  });
  const rows = await readProviderPacingRows({ env: isolated, now: () => NOW, readers: otherReaders });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.deepEqual({ state: svc.state, used: svc.used, limit: svc.limit, remaining: svc.remaining, observedAt: svc.observedAt }, {
    state: "reported", used: 23, limit: 1000, remaining: 977, observedAt: iso(NOW),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.Authorization, "Bearer " + SYNTHETIC_KEY);

  // The CLI JSON and Desk route serialize this report, route-task projects only
  // the recommendation summary, and alarms derive conditions from these fields.
  const routed = providerForTier("fast", { defaultModel: "openrouter/nvidia/nemotron-3.5-super-vl:free" }, report, {}, { now: NOW });
  assert.equal(routed.pacing.service, "openrouter-free", "qualified OpenRouter is preferred");
  assert.deepEqual(alarmConditions(report)["openrouter-free"], []);
  const projections = [JSON.stringify(report), JSON.stringify({ environmentId: "fixture", usage: report }), JSON.stringify(routed)].join("\n");
  for (const raw of [SYNTHETIC_KEY, RAW_MARKER, "private@example.invalid", "\"costs\"", "\"raw\""])
    assert.equal(projections.includes(raw), false, raw);
});

test("default reader failures stay sanitized", async t => {
  const isolated = await isolatedEnv(t);
  t.mock.method(globalThis, "fetch", () => { throw new Error(RAW_MARKER + " " + SYNTHETIC_KEY); });
  const rows = await readProviderPacingRows({ env: isolated, now: () => NOW, readers: otherReaders });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.state, "unavailable");
  assert.equal(svc.reason, "OpenRouter free daily request count unavailable or invalid.");
  assert.equal(JSON.stringify(report).includes(RAW_MARKER), false);
  assert.equal(JSON.stringify(report).includes(SYNTHETIC_KEY), false);
});

test("default reader receives an aborted signal and makes no request", async t => {
  const isolated = await isolatedEnv(t);
  const controller = new AbortController();
  controller.abort();
  const fetch = t.mock.method(globalThis, "fetch", () => null);
  const rows = await readProviderPacingRows({ env: isolated, now: () => NOW, signal: controller.signal, readers: otherReaders });
  assert.equal(fetch.mock.callCount(), 0);
  const report = computePacing(rows, { now: NOW });
  assert.equal(report.services.find(s => s.service === "openrouter-free").state, "unavailable");
});

test("active refusal wins on the default reader path and alarm text has no raw fields", async t => {
  const isolated = await isolatedEnv(t);
  await recordQuotaRefusal(isolated.PROVIDER_PACING_REFUSALS, {
    service: "openrouter-free", observedAt: iso(NOW - 2 * 60_000),
    resetsAt: iso(NOW + 12 * 3600 * 1000), source: "synthetic refusal",
  }, NOW);
  t.mock.method(globalThis, "fetch", () => Response.json({
    data: { free_model_daily_requests: { used: 1, limit: 1000, remaining: 999 },
      account: { marker: RAW_MARKER } },
    raw: RAW_MARKER,
  }));
  const rows = await readProviderPacingRows({ env: isolated, now: () => NOW, readers: otherReaders });
  const report = computePacing(rows, { now: NOW });
  const svc = report.services.find(s => s.service === "openrouter-free");
  assert.equal(svc.action, "capped (quota refusal)");
  assert.equal(svc.eligible, false);
  const conditions = alarmConditions(report);
  assert.deepEqual(conditions["openrouter-free"], ["capped", "quota-refusal"]);
  const message = alarmMessage(alarmTransitions({}, conditions), report);
  assert.match(message, /OpenRouter Free · capped \(quota refusal\)/);
  for (const raw of [SYNTHETIC_KEY, RAW_MARKER, "account", "raw"])
    assert.equal(message.includes(raw), false, raw);
});
