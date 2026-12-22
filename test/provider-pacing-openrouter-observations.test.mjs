import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createOpenRouterFreeCoordinator, openRouterCoordinatorStatePath } from "../extensions/openrouter-free-coordinator.js";
import { readOpenRouterFreeObservationContext } from "../lib/openrouter-free-observations.mjs";
import { readProviderPacing } from "../lib/provider-pacing.mjs";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const RAW = "nvidia/nemotron-3.5-super-vl:free", MODEL = `openrouter/${RAW}`, OTHER = "meta-llama/llama-3.3-70b-instruct:free";
const unavailable = () => ({ state: "unavailable", reason: "synthetic" });
const baseReaders = { claude: unavailable, codex: unavailable, go: unavailable, antigravity: unavailable };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "provider-pacing-observations-"));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, PI_CODING_AGENT_DIR: join(root, "agent"),
    PROVIDER_PACING_REFUSALS: join(root, "missing-refusals.json") };
  return { root, env, path: openRouterCoordinatorStatePath(env) };
}

function context(session, model = RAW) {
  return { model: { provider: "openrouter", id: model }, sessionManager: { getSessionId: () => session }, signal: AbortSignal.timeout(2_000) };
}
async function record(path, session, statuses, start, model = RAW) {
  let clock = start;
  const coordinator = createOpenRouterFreeCoordinator({ statePath: path, slotMs: 1, now: () => clock++ });
  const ctx = context(session, model);
  await coordinator.beforeProviderRequest({}, ctx);
  for (const status of statuses) coordinator.afterProviderResponse({ status, headers: {} }, ctx);
  return coordinator;
}

test("real writer counts retries but excludes active and exactly-10-minute sessions", async t => {
  const f = await fixture(t);
  await record(f.path, "old", [503, 200], NOW - 600_004);
  await record(f.path, "boundary", [200], NOW - 600_001);
  await record(f.path, "active", [200], NOW - 2);
  const observed = readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
  assert.deepEqual(observed.history, [{ model: MODEL, requests: 2 }]);
  assert.equal(JSON.stringify(observed).includes(f.path), false);
});

test("a recent response for another model excludes the whole session", async t => {
  const f = await fixture(t);
  await record(f.path, "cross-model", [200], NOW - 700_000);
  await record(f.path, "cross-model", [200], NOW - 2, OTHER);
  assert.deepEqual(readOpenRouterFreeObservationContext({ env: f.env, now: NOW }).history, []);
});

test("a recent pending reservation excludes the whole session", async t => {
  const f = await fixture(t);
  await record(f.path, "pending", [200], NOW - 700_000);
  let clock = NOW - 2;
  const coordinator = createOpenRouterFreeCoordinator({ statePath: f.path, slotMs: 1, now: () => clock++ });
  await coordinator.beforeProviderRequest({}, context("pending", OTHER));
  assert.deepEqual(readOpenRouterFreeObservationContext({ env: f.env, now: NOW }).history, []);
});

test("an exclusive lock fails closed near the 150ms timeout without writes", async t => {
  const f = await fixture(t);
  await record(f.path, "old", [200], NOW - 700_000);
  const db = new DatabaseSync(f.path, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  const started = Date.now();
  const result = readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
  const elapsed = Date.now() - started;
  db.exec("ROLLBACK"); db.close();
  assert.deepEqual(result, { available: false, history: [], cooldowns: {} });
  assert.ok(elapsed >= 100 && elapsed < 1_000, `elapsed=${elapsed}`);
});

test("an uncommitted update is invisible to the read transaction", async t => {
  const f = await fixture(t);
  await record(f.path, "old", [200], NOW - 700_000);
  const db = new DatabaseSync(f.path, { timeout: 0 });
  db.exec(`BEGIN IMMEDIATE; UPDATE coordination SET cooldown_until_ms = ${NOW + 60_000}`);
  assert.deepEqual(readOpenRouterFreeObservationContext({ env: f.env, now: NOW }).cooldowns, {});
  db.exec("ROLLBACK"); db.close();
});

test("a missing database is unavailable and is not created", async t => {
  const f = await fixture(t);
  assert.deepEqual(readOpenRouterFreeObservationContext({ env: f.env, now: NOW }),
    { available: false, history: [], cooldowns: {} });
  assert.equal(existsSync(f.path), false);
});

test("a wrong application id is unavailable", async t => {
  const f = await fixture(t);
  await record(f.path, "old", [200], NOW - 700_000);
  const db = new DatabaseSync(f.path); db.exec("PRAGMA application_id = 1"); db.close();
  assert.equal(readOpenRouterFreeObservationContext({ env: f.env, now: NOW }).available, false);
});

test("a malformed observation row makes the whole read unavailable", async t => {
  const f = await fixture(t);
  await record(f.path, "old", [200], NOW - 700_000);
  const db = new DatabaseSync(f.path);
  db.prepare(`INSERT INTO observations VALUES (?, ?, 200, 'bad', NULL, NULL, NULL)`).run(NOW - 700_000, RAW);
  db.close();
  assert.equal(readOpenRouterFreeObservationContext({ env: f.env, now: NOW }).available, false);
});

test("a cooldown recorded during provider reads applies to private routing", async t => {
  const f = await fixture(t);
  let release; const waiting = new Promise(resolve => { release = resolve; });
  const pending = readProviderPacing({ env: f.env, now: () => NOW, readers: { ...baseReaders,
    openrouterFree: () => ({ used: 900, limit: 1_000, remaining: 100,
      observedAt: new Date(NOW).toISOString() }), claude: () => waiting } });
  await Promise.resolve();
  let clock = NOW - 1_000;
  const coordinator = createOpenRouterFreeCoordinator({ statePath: f.path, slotMs: 1, now: () => clock++ });
  const ctx = context("cooldown");
  await coordinator.beforeProviderRequest({}, ctx);
  coordinator.afterProviderResponse({ status: 429,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW + 60_000) } }, ctx);
  release(unavailable());
  assert.equal((await pending).recommendations.FREE.service, "free-roster");
});

test("reservations alone produce available context with no samples", async t => {
  const f = await fixture(t);
  const coordinator = createOpenRouterFreeCoordinator({ statePath: f.path, slotMs: 1, now: () => NOW - 700_000 });
  await coordinator.beforeProviderRequest({}, context("reservation"));
  assert.deepEqual(readOpenRouterFreeObservationContext({ env: f.env, now: NOW }), { available: true, history: [], cooldowns: {} });
});
