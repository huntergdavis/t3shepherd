import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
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
import { cachedProviderPacing, readProviderPacing, readProviderPacingRows } from "../lib/provider-pacing.mjs";

const exec = promisify(execFile);
const NOW = Date.parse("2026-12-22T12:00:00Z");
const lockHolderPath = fileURLToPath(new URL("./fixtures/openrouter-observation-lock-holder.mjs", import.meta.url));
const workerSourcePath = fileURLToPath(new URL("../lib/openrouter-free-observations-worker.mjs", import.meta.url));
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

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function createManualDatabase(statePath, {
  modelType = "TEXT", statusConstraint = true, rows = 0, extraObject = false,
} = {}) {
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  await chmod(dirname(statePath), 0o700);
  const db = new DatabaseSync(statePath);
  db.exec(`
    CREATE TABLE coordination (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      next_slot_ms INTEGER NOT NULL,
      cooldown_until_ms INTEGER NOT NULL
    ) STRICT;
    INSERT INTO coordination(singleton, next_slot_ms, cooldown_until_ms) VALUES (1, 0, 0);
    CREATE TABLE observations (
      observed_at_ms INTEGER NOT NULL,
      model_id ${modelType} NOT NULL,
      status INTEGER ${statusConstraint ? "CHECK (status IS NULL OR status BETWEEN 100 AND 599)" : ""},
      session_pseudonym TEXT NOT NULL,
      rate_remaining INTEGER CHECK (rate_remaining IS NULL OR rate_remaining >= 0),
      rate_reset_ms INTEGER CHECK (rate_reset_ms IS NULL OR rate_reset_ms >= 0),
      cooldown_until_ms INTEGER CHECK (cooldown_until_ms IS NULL OR cooldown_until_ms >= 0)
    ) STRICT;
    CREATE INDEX observations_time ON observations(observed_at_ms);
    ${extraObject ? "CREATE TABLE unexpected(value INTEGER) STRICT;" : ""}
    PRAGMA application_id = 1330792003;
  `);
  if (rows > 0) {
    const insert = db.prepare(`INSERT INTO observations(
      observed_at_ms, model_id, status, session_pseudonym, rate_remaining, rate_reset_ms, cooldown_until_ms
    ) VALUES (?, ?, 200, ?, NULL, NULL, NULL)`);
    db.exec("BEGIN");
    try {
      for (let index = 0; index < rows; index++) {
        insert.run(NOW, RAW_MODEL, index.toString(16).padStart(64, "0"));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  db.close();
  await chmod(statePath, 0o600);
}

test("real extension response rows become separate per-session request proxies with the qualified prefix", async t => {
  const f = await fixture(t);
  const coordinator = writer(f.statePath);
  await sample(coordinator, "private-session-a", [503, 200]);
  await sample(coordinator, "private-session-b", [429, 503, 503, 200]);

  const observed = await readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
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

  const observed = await readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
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

  const observed = await readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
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

test("partial history and cooldown injections fill only the missing observation context", async t => {
  const f = await fixture(t, "provider-pacing-observations-partial-injected-");
  let historyOnlyReads = 0;
  const historyOnly = await readProviderPacing({
    env: f.env,
    now: () => NOW,
    history: [{ model: QUALIFIED, requests: 3 }],
    readers: {
      ...readers(3),
      openrouterObservations: () => {
        historyOnlyReads++;
        return { history: [{ model: QUALIFIED, requests: 99 }], cooldowns: { [QUALIFIED]: NOW + 60_000 } };
      },
    },
  });
  assert.equal(historyOnlyReads, 1);
  assert.equal(historyOnly.recommendations.FREE.service, "free-roster",
    "the missing cooldown input is filled from observations");

  let cooldownOnlyReads = 0;
  const cooldownOnly = await readProviderPacing({
    env: f.env,
    now: () => NOW,
    cooldowns: {},
    readers: {
      ...readers(4),
      openrouterObservations: () => {
        cooldownOnlyReads++;
        return { history: [{ model: QUALIFIED, requests: 4 }], cooldowns: { [QUALIFIED]: NOW + 60_000 } };
      },
    },
  });
  assert.equal(cooldownOnlyReads, 1);
  assert.equal(cooldownOnly.recommendations.FREE.model, QUALIFIED,
    "the explicit empty cooldown map overrides the observed cooldown");
  assert.equal(cooldownOnly.recommendations.FREE.forecast.estimatedRequestsPerRun, 4,
    "the missing history input is filled from observations");
});

test("an awaited provider read uses fresh post-read time for UTC rollover and observation context", async t => {
  const f = await fixture(t, "provider-pacing-observations-rollover-");
  const oldNow = Date.parse("2026-12-22T23:59:59.000Z");
  const newNow = Date.parse("2026-12-23T00:00:01.000Z");
  let clock = oldNow;
  let observationNow;
  const started = deferred();
  const release = deferred();
  const pending = readProviderPacing({
    env: f.env,
    now: () => clock,
    readers: {
      ...baseReaders,
      openrouterFree: async () => {
        started.resolve();
        return release.promise;
      },
      openrouterObservations: options => {
        observationNow = options.now;
        return { history: [], cooldowns: {} };
      },
    },
  });
  await started.promise;
  clock = newNow;
  release.resolve({ used: 9, limit: 10, remaining: 1, observedAt: new Date(oldNow).toISOString() });
  const report = await pending;
  assert.equal(observationNow, newNow);
  assert.equal(report.checkedAt, new Date(newNow).toISOString());
  const service = report.services.find(row => row.service === "openrouter-free");
  assert.equal(service.state, "unavailable", "previous-day counts cannot remain eligible through midnight");
  assert.equal(report.recommendations.FREE.service, "free-roster");
});

test("a cooldown recorded while provider rows await is applied before routing", async t => {
  const f = await fixture(t, "provider-pacing-observations-awaited-cooldown-");
  const started = deferred();
  const release = deferred();
  const pending = readProviderPacing({
    env: f.env,
    now: () => NOW,
    readers: {
      ...readers(100),
      claude: async () => {
        started.resolve();
        return release.promise;
      },
    },
  });
  await started.promise;
  let clock = NOW - 1_000;
  const coordinator = createOpenRouterFreeCoordinator({ statePath: f.statePath, slotMs: 1, now: () => clock++ });
  const ctx = context("awaited-cooldown-session");
  await coordinator.beforeProviderRequest({}, ctx);
  coordinator.afterProviderResponse({ status: 429,
    headers: { "x-ratelimit-reset": String(NOW + 60_000), "x-ratelimit-remaining": "0" } }, ctx);
  release.resolve({ state: "unavailable", reason: "synthetic" });
  const report = await pending;
  assert.equal(report.recommendations.FREE.service, "free-roster");
  assert.equal(route(report).model, FALLBACK);
});

test("the Desk raw-row cache path never reads or returns private observation context", async t => {
  const f = await fixture(t, "provider-pacing-observations-desk-raw-");
  let observationReads = 0;
  const rawReaders = {
    ...readers(10),
    openrouterObservations: () => {
      observationReads++;
      return { history: [{ model: QUALIFIED, requests: 777 }], cooldowns: { [QUALIFIED]: NOW + 1 } };
    },
  };
  const readRows = () => readProviderPacingRows({ env: f.env, now: () => NOW, readers: rawReaders });
  const cached = cachedProviderPacing(readRows, () => NOW, 120_000);
  const project = await cached();
  const report = project();
  assert.equal(observationReads, 0);
  assert.equal(report.recommendations.FREE.historyUnknown, true);
  assert.equal(JSON.stringify(report).includes("777"), false);
  assert.equal(existsSync(f.statePath), false);
});

test("a synthetic FIFO cannot block the private file open", async t => {
  const f = await fixture(t, "provider-pacing-observations-fifo-");
  await mkdir(dirname(f.statePath), { recursive: true, mode: 0o700 });
  await chmod(dirname(f.statePath), 0o700);
  await exec("mkfifo", [f.statePath]);
  await chmod(f.statePath, 0o600);
  const moduleUrl = new URL("../lib/openrouter-free-observations.mjs", import.meta.url).href;
  const program = `import { readOpenRouterFreeObservationContext as read } from ${JSON.stringify(moduleUrl)};\n` +
    `process.stdout.write(JSON.stringify(await read({ path: ${JSON.stringify(f.statePath)}, now: ${NOW} })));`;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "--eval", program], {
    timeout: 8_000,
    env: { PATH: process.env.PATH, HOME: f.root, TMPDIR: f.root, NODE_NO_WARNINGS: "1" },
  });
  assert.deepEqual(JSON.parse(stdout), { available: false, history: [], cooldowns: {} });
});

test("a rollback-mode source with no sidecars is read without source mutation or persistent snapshots", async t => {
  const f = await fixture(t, "provider-pacing-observations-source-immutable-");
  const coordinator = writer(f.statePath);
  await sample(coordinator, "immutable-session", [200]);
  const before = await readFile(f.statePath);
  const scratchBefore = (await readdir(tmpdir())).filter(name => name.startsWith("t3-openrouter-observations-")).sort();
  for (const suffix of ["-journal", "-wal", "-shm"]) assert.equal(existsSync(f.statePath + suffix), false);
  const observed = await readOpenRouterFreeObservationContext({ env: f.env, now: NOW });
  assert.equal(observed.available, true);
  assert.deepEqual(await readFile(f.statePath), before);
  assert.deepEqual((await readdir(tmpdir())).filter(name => name.startsWith("t3-openrouter-observations-")).sort(),
    scratchBefore, "the isolated snapshot directory is removed");
  for (const suffix of ["-journal", "-wal", "-shm"]) assert.equal(existsSync(f.statePath + suffix), false);
  const workerSource = await readFile(workerSourcePath, "utf8");
  assert.doesNotMatch(workerSource, /\/proc\/self\/fd/);
  assert.match(workerSource, /new DatabaseSync\(snapshot/);
});

test("existing SQLite sidecars are rejected without reading or mutating them", async t => {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const f = await fixture(t, `provider-pacing-observations-sidecar-${suffix.slice(1)}-`);
    const coordinator = writer(f.statePath);
    await sample(coordinator, `sidecar-${suffix}`, [200]);
    const databaseBefore = await readFile(f.statePath);
    const marker = `PRIVATE ${suffix} SIDECAR`;
    await writeFile(f.statePath + suffix, marker, { mode: 0o600 });
    assert.deepEqual(await readOpenRouterFreeObservationContext({ env: f.env, now: NOW }), {
      available: false, history: [], cooldowns: {},
    });
    assert.deepEqual(await readFile(f.statePath), databaseBefore);
    assert.equal(await readFile(f.statePath + suffix, "utf8"), marker);
  }
});

test("a WAL-mode header is rejected before SQLite opens and cannot create sidecars", async t => {
  const f = await fixture(t, "provider-pacing-observations-wal-header-");
  const coordinator = writer(f.statePath);
  await sample(coordinator, "wal-header-session", [200]);
  const db = new DatabaseSync(f.statePath);
  assert.equal(db.prepare("PRAGMA journal_mode = WAL").get().journal_mode, "wal");
  db.close();
  await rm(f.statePath + "-wal", { force: true });
  await rm(f.statePath + "-shm", { force: true });
  await chmod(f.statePath, 0o600);
  const before = await readFile(f.statePath);
  assert.ok(before[18] === 2 || before[19] === 2);
  assert.deepEqual(await readOpenRouterFreeObservationContext({ env: f.env, now: NOW }), {
    available: false, history: [], cooldowns: {},
  });
  assert.deepEqual(await readFile(f.statePath), before);
  assert.equal(existsSync(f.statePath + "-wal"), false);
  assert.equal(existsSync(f.statePath + "-shm"), false);
});

test("source substitution and corrupt input fail closed without exposing private data", async t => {
  const corrupt = await fixture(t, "provider-pacing-observations-corrupt-");
  await mkdir(dirname(corrupt.statePath), { recursive: true, mode: 0o700 });
  await chmod(dirname(corrupt.statePath), 0o700);
  await writeFile(corrupt.statePath, "PRIVATE CORRUPT MARKER", { mode: 0o600 });
  assert.deepEqual(await readOpenRouterFreeObservationContext({ env: corrupt.env, now: NOW }), {
    available: false, history: [], cooldowns: {},
  });

  const substituted = await fixture(t, "provider-pacing-observations-substituted-");
  await mkdir(dirname(substituted.statePath), { recursive: true, mode: 0o700 });
  await chmod(dirname(substituted.statePath), 0o700);
  const target = join(substituted.root, "private-target");
  await writeFile(target, "PRIVATE TARGET", { mode: 0o600 });
  await symlink(target, substituted.statePath);
  const result = await readOpenRouterFreeObservationContext({ env: substituted.env, now: NOW });
  assert.deepEqual(result, { available: false, history: [], cooldowns: {} });
  assert.equal(await readFile(target, "utf8"), "PRIVATE TARGET");
  assert.equal(JSON.stringify(result).includes(substituted.statePath), false);
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
});

test("an independent SQLite writer keeps its lock while the isolated reader fails closed", async t => {
  const f = await fixture(t, "provider-pacing-observations-independent-lock-");
  const coordinator = writer(f.statePath);
  await sample(coordinator, "locked-session", [200]);
  const holder = spawn(process.execPath, [lockHolderPath, f.statePath], {
    env: { PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { if (holder.exitCode === null) holder.kill("SIGKILL"); });
  const [locked] = await once(holder.stdout, "data", { signal: AbortSignal.timeout(5_000) });
  assert.equal(String(locked), "locked\n");
  assert.deepEqual(await readOpenRouterFreeObservationContext({ env: f.env, now: NOW }), {
    available: false, history: [], cooldowns: {},
  });
  const probe = new DatabaseSync(f.statePath, { timeout: 0 });
  try {
    assert.throws(() => probe.exec("BEGIN IMMEDIATE"), /locked|busy/i,
      "closing the isolated raw descriptor must not release another process's lock");
  } finally {
    probe.close();
  }
  holder.stdin.end("release\n");
  const [code] = await once(holder, "exit", { signal: AbortSignal.timeout(5_000) });
  assert.equal(code, 0);
  const after = new DatabaseSync(f.statePath, { timeout: 0 });
  try { after.exec("BEGIN IMMEDIATE; ROLLBACK"); }
  finally { after.close(); }
});

test("malformed writer types or constraints and more than 100k rows fail closed", async t => {
  for (const [name, options] of [
    ["type", { modelType: "INTEGER" }],
    ["constraint", { statusConstraint: false }],
    ["extra-object", { extraObject: true }],
  ]) {
    const f = await fixture(t, `provider-pacing-observations-malformed-${name}-`);
    await createManualDatabase(f.statePath, options);
    assert.deepEqual(await readOpenRouterFreeObservationContext({ env: f.env, now: NOW }), {
      available: false, history: [], cooldowns: {},
    });
  }

  const over = await fixture(t, "provider-pacing-observations-overlimit-");
  await createManualDatabase(over.statePath, { rows: 100_001 });
  assert.deepEqual(await readOpenRouterFreeObservationContext({ env: over.env, now: NOW }), {
    available: false, history: [], cooldowns: {},
  });
});
