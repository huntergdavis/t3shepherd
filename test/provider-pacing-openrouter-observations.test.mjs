import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createOpenRouterFreeCoordinator,
  openRouterCoordinatorStatePath,
  pseudonymizePiSessionId,
} from "../extensions/openrouter-free-coordinator.js";
import {
  OPENROUTER_OBSERVATION_RETENTION_MS,
  readOpenRouterFreeObservationContext,
} from "../lib/openrouter-free-observations.mjs";
import { providerForTier } from "../lib/decisions/model-tier-provider.mjs";
import { readProviderPacing } from "../lib/provider-pacing.mjs";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const QUALIFIED = "openrouter/nvidia/nemotron-3.5-super-vl:free";
const RAW_MODEL = "nvidia/nemotron-3.5-super-vl:free";
const FALLBACK = "opencode-go/beam-contributor";
const unavailable = () => ({ state: "unavailable", reason: "synthetic" });
const baseReaders = { claude: unavailable, codex: unavailable, go: unavailable, antigravity: unavailable };

async function fixture(t, name = "provider-pacing-observations-") {
  const root = await mkdtemp(join(tmpdir(), name));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  return {
    root,
    agent,
    env: {
      HOME: root,
      PI_CODING_AGENT_DIR: agent,
      PROVIDER_PACING_REFUSALS: join(root, "missing-refusals.json"),
    },
    statePath: openRouterCoordinatorStatePath({ PI_CODING_AGENT_DIR: agent }),
  };
}

function context(sessionId) {
  return {
    model: { provider: "openrouter", id: RAW_MODEL },
    sessionManager: { getSessionId: () => sessionId },
    signal: AbortSignal.timeout(5_000),
  };
}

function writer(statePath, start = NOW - 60_000) {
  let clock = start;
  return createOpenRouterFreeCoordinator({ statePath, slotMs: 1, now: () => clock++ });
}

async function sample(coordinator, sessionId, statuses) {
  const ctx = context(sessionId);
  await coordinator.beforeProviderRequest({ payload: { prompt: "PRIVATE PROMPT", auth: "PRIVATE AUTH" } }, ctx);
  for (const status of statuses) coordinator.afterProviderResponse({ status, headers: {} }, ctx);
}

function readers(remaining) {
  return {
    ...baseReaders,
    openrouterFree: () => ({
      used: 1_000 - remaining,
      limit: 1_000,
      remaining,
      observedAt: new Date(NOW).toISOString(),
    }),
  };
}

async function pacing(env, remaining) {
  return readProviderPacing({ env, now: () => NOW, readers: readers(remaining) });
}

function route(report) {
  return providerForTier("fast", { defaultModel: FALLBACK }, report, {}, { now: NOW });
}

test("real extension response rows become separate per-session request proxies with the qualified prefix", async t => {
  const f = await fixture(t);
  const coordinator = writer(f.statePath);
  await sample(coordinator, "private-session-a", [503, 200]);
  await sample(coordinator, "private-session-b", [429, 503, 503, 200]);

  const observed = readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
  assert.equal(observed.available, true);
  assert.deepEqual(observed.history, [
    { model: QUALIFIED, requests: 2 },
    { model: QUALIFIED, requests: 4 },
  ], "NULL reservations are excluded, retries count, and sessions are not combined");
  assert.ok(observed.history.every(row => !Object.hasOwn(row, "success")), "response rows never infer task success");

  const equal = await pacing(f.env, 4);
  assert.equal(equal.recommendations.FREE.model, QUALIFIED);
  assert.equal(equal.recommendations.FREE.forecast.estimatedRequestsPerRun, 4);
  assert.equal(equal.recommendations.FREE.forecast.fitsRemaining, true);
  assert.equal(route(equal).model, QUALIFIED, "an equal forecast fits the authoritative remaining count");

  const over = await pacing(f.env, 3);
  assert.equal(over.services.find(row => row.service === "openrouter-free").remaining, 3,
    "the daily account total remains the sole budget reading");
  assert.equal(over.recommendations.FREE.service, "free-roster");
  assert.equal(route(over).model, FALLBACK, "forecast overrun falls back without paid OpenRouter routing");

  const serialized = JSON.stringify({ observed, equal, over, routed: route(equal) });
  for (const forbidden of [
    "private-session-a",
    "private-session-b",
    pseudonymizePiSessionId("private-session-a"),
    pseudonymizePiSessionId("private-session-b"),
    f.root,
    f.statePath,
    "PRIVATE PROMPT",
    "PRIVATE AUTH",
  ]) assert.equal(serialized.includes(forbidden), false, forbidden);
});

test("only the latest 50 session proxies per qualified model feed the selector p90", async t => {
  const f = await fixture(t, "provider-pacing-observations-latest-");
  const coordinator = writer(f.statePath, NOW - 120_000);
  await sample(coordinator, "old-outlier", Array.from({ length: 20 }, () => 503));
  for (let index = 0; index < 50; index++) await sample(coordinator, `latest-${index}`, [200]);

  const observed = readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
  assert.equal(observed.history.length, 50);
  assert.ok(observed.history.every(row => row.requests === 1));
  const report = await pacing(f.env, 1);
  assert.equal(report.recommendations.FREE.forecast.estimatedRequestsPerRun, 1);
  assert.equal(route(report).model, QUALIFIED);
});

test("missing and stale observation history stay unknown without creating state", async t => {
  const missing = await fixture(t, "provider-pacing-observations-missing-");
  assert.equal(existsSync(missing.statePath), false);
  const missingReport = await pacing(missing.env, 1);
  assert.equal(existsSync(missing.statePath), false, "the default reader must not create the extension database");
  assert.equal(missingReport.recommendations.FREE.historyUnknown, true);
  assert.equal(route(missingReport).model, QUALIFIED);

  const stale = await fixture(t, "provider-pacing-observations-stale-");
  const coordinator = writer(stale.statePath, NOW - OPENROUTER_OBSERVATION_RETENTION_MS - 10_000);
  await sample(coordinator, "stale-session", [503, 200]);
  const staleReport = await pacing(stale.env, 1);
  assert.equal(staleReport.recommendations.FREE.historyUnknown, true);
  assert.equal(staleReport.recommendations.FREE.forecast.samples, 0);
  assert.equal(JSON.stringify(staleReport).includes("stale-session"), false);

  const future = await fixture(t, "provider-pacing-observations-future-");
  const futureWriter = writer(future.statePath, NOW + 10_000);
  await sample(futureWriter, "future-session", [200]);
  const futureReport = await pacing(future.env, 1);
  assert.equal(futureReport.recommendations.FREE.historyUnknown, true,
    "observations later than the injected pacing clock are not fresh samples");
});

test("the installed extension's active account cooldown excludes qualified routing", async t => {
  const f = await fixture(t, "provider-pacing-observations-cooldown-");
  let clock = NOW - 1_000;
  const coordinator = createOpenRouterFreeCoordinator({ statePath: f.statePath, slotMs: 1, now: () => clock++ });
  const ctx = context("cooldown-session");
  await coordinator.beforeProviderRequest({}, ctx);
  coordinator.afterProviderResponse({
    status: 429,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW + 60_000) },
  }, ctx);

  const observed = readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
  assert.equal(observed.cooldowns[QUALIFIED], NOW + 60_000);
  const report = await pacing(f.env, 100);
  assert.equal(report.recommendations.FREE.service, "free-roster");
  assert.equal(route(report).model, FALLBACK);
});

test("explicit history and cooldown injections preserve pure fixture computation", async t => {
  const f = await fixture(t, "provider-pacing-observations-injected-");
  let observationReads = 0;
  const report = await readProviderPacing({
    env: f.env,
    now: () => NOW,
    history: [{ model: QUALIFIED, requests: 3 }],
    cooldowns: {},
    readers: {
      ...readers(3),
      openrouterObservations: () => {
        observationReads++;
        return { history: [{ model: QUALIFIED, requests: 99 }], cooldowns: { [QUALIFIED]: NOW + 1 } };
      },
    },
  });
  assert.equal(observationReads, 0);
  assert.equal(report.recommendations.FREE.forecast.estimatedRequestsPerRun, 3);
  assert.equal(route(report).model, QUALIFIED);
  assert.equal(existsSync(f.statePath), false);
});

test("missing, busy and corrupt private databases fail fast with sanitized unknown history", async t => {
  const corrupt = await fixture(t, "provider-pacing-observations-corrupt-");
  await mkdir(dirname(corrupt.statePath), { recursive: true, mode: 0o700 });
  await chmod(dirname(corrupt.statePath), 0o700);
  await writeFile(corrupt.statePath, "PRIVATE CORRUPT MARKER", { mode: 0o600 });
  assert.deepEqual(readOpenRouterFreeObservationContext({ env: corrupt.env, now: NOW }), {
    available: false, history: [], cooldowns: {},
  });

  const substituted = await fixture(t, "provider-pacing-observations-substituted-");
  await mkdir(dirname(substituted.statePath), { recursive: true, mode: 0o700 });
  await chmod(dirname(substituted.statePath), 0o700);
  const target = join(substituted.root, "private-target");
  await writeFile(target, "PRIVATE TARGET", { mode: 0o600 });
  await symlink(target, substituted.statePath);
  assert.deepEqual(readOpenRouterFreeObservationContext({ env: substituted.env, now: NOW }), {
    available: false, history: [], cooldowns: {},
  });
  assert.equal(await readFile(target, "utf8"), "PRIVATE TARGET");

  const busy = await fixture(t, "provider-pacing-observations-busy-");
  const coordinator = writer(busy.statePath);
  await sample(coordinator, "busy-session", [200]);
  const db = new DatabaseSync(busy.statePath, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  try {
    const started = Date.now();
    const result = readOpenRouterFreeObservationContext({ env: busy.env, now: NOW });
    assert.ok(Date.now() - started < 500);
    assert.deepEqual(result, { available: false, history: [], cooldowns: {} });
    assert.equal(JSON.stringify(result).includes("busy-session"), false);
    assert.equal(JSON.stringify(result).includes(busy.statePath), false);
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
});
