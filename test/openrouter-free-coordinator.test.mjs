import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import {
  createOpenRouterFreeCoordinator,
  isOpenRouterFreeModel,
  OPENROUTER_MAX_REQUEST_WAIT_MS,
  OPENROUTER_RETENTION_MS,
  OPENROUTER_SLOT_MS,
  openRouterCoordinatorStatePath,
  pseudonymizePiSessionId,
  readOpenRouterCoordinatorState,
} from "../extensions/openrouter-free-coordinator.js";

const exec = promisify(execFile);
const trackedExtensionPath = resolve("extensions/openrouter-free-coordinator.js");
const workerPath = resolve("test/fixtures/openrouter-free-coordinator-worker.mjs");
const piCli = process.env.PI_1_11_CLI ?? join(homedir(), ".pi", "agent", "install", "releases", "1.11.0",
  "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");

async function fixture(t, name = "openrouter-free-coordinator-") {
  const root = await mkdtemp(join(tmpdir(), name));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, statePath: join(root, "private", "state.sqlite") };
}

function context(provider, model, sessionId = "fixture-session", signal = AbortSignal.timeout(10_000)) {
  return {
    model: { provider, id: model },
    sessionManager: { getSessionId: () => sessionId },
    signal,
  };
}

function runWorker(statePath, sessionId, slotMs) {
  return exec(process.execPath, [workerPath, statePath, sessionId, String(slotMs)], {
    env: { PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
    timeout: 15_000,
  }).then(({ stdout }) => JSON.parse(stdout));
}

function streamRecordParser(stream, onRecord) {
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    pending += chunk;
    for (;;) {
      const index = pending.indexOf("\n");
      if (index < 0) break;
      const line = pending.slice(0, index).replace(/\r$/, "");
      pending = pending.slice(index + 1);
      if (line) onRecord(JSON.parse(line));
    }
  });
}

async function runStockPiRpc({ cwd, agentDir, prompt }) {
  const child = spawn(process.execPath, [
    piCli,
    "--mode", "rpc",
    "--no-session",
    "--no-tools",
    "--offline",
  ], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: dirname(agentDir),
      TMPDIR: dirname(agentDir),
      XDG_CACHE_HOME: join(dirname(agentDir), "cache"),
      XDG_CONFIG_HOME: join(dirname(agentDir), "config"),
      XDG_DATA_HOME: join(dirname(agentDir), "data"),
      PI_CODING_AGENT_DIR: agentDir,
      NODE_NO_WARNINGS: "1",
      NO_COLOR: "1",
      TERM: "dumb",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr += chunk; });
  const records = [];
  let settle;
  const settled = new Promise((resolve, reject) => {
    settle = resolve;
    child.once("error", reject);
  });
  streamRecordParser(child.stdout, record => {
    records.push(record);
    if (record.type === "agent_settled") settle();
  });
  child.stdin.write(JSON.stringify({ id: "prompt", type: "prompt", message: prompt }) + "\n");
  await Promise.race([
    settled,
    new Promise((_, reject) => setTimeout(() => reject(new Error("stock Pi RPC did not settle")), 20_000)),
  ]);
  child.stdin.end();
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  return { records, stderr };
}

function openAiSse(model) {
  const prefix = { id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model };
  return [
    `data: ${JSON.stringify({ ...prefix, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ ...prefix, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

test("both hooks leave paid OpenRouter and unrelated providers completely untouched", async t => {
  const { statePath } = await fixture(t);
  assert.equal(OPENROUTER_SLOT_MS, 4_000);
  assert.equal(OPENROUTER_MAX_REQUEST_WAIT_MS, 90_000);
  assert.equal(isOpenRouterFreeModel("nvidia/nemotron:free"), true);
  assert.equal(isOpenRouterFreeModel("nvidia/nemotron"), false);
  const coordinator = createOpenRouterFreeCoordinator({ statePath, slotMs: 5 });
  const payload = { prompt: "private", nested: { secret: "fixture-secret" } };

  let abortAccesses = 0;
  for (const ctx of [
    context("anthropic", "fixture-paid"),
    context("openrouter", "nvidia/nemotron"),
  ]) {
    Object.defineProperty(ctx, "abort", {
      get() {
        abortAccesses++;
        return () => {};
      },
    });
    assert.equal(await coordinator.beforeProviderRequest({ payload }, ctx), undefined);
    assert.equal(coordinator.afterProviderResponse({
      status: 200,
      headers: { "x-private": "fixture-secret", "x-ratelimit-remaining": "0" },
    }, ctx), undefined);
  }
  assert.equal(abortAccesses, 0);
  await assert.rejects(readFile(statePath), { code: "ENOENT" });
});

test("concurrent Pi processes reserve shared slots without holding SQLite while they wait", async t => {
  const { statePath } = await fixture(t);
  const slotMs = 90;
  const seed = createOpenRouterFreeCoordinator({ statePath, slotMs, busyTimeoutMs: 500 });
  await seed.beforeProviderRequest({}, context("openrouter", "fixture/concurrent:free", "seed"));
  await new Promise(resolve => setTimeout(resolve, slotMs + 20));

  await Promise.all([
    runWorker(statePath, "process-a", slotMs),
    runWorker(statePath, "process-b", slotMs),
    runWorker(statePath, "process-c", slotMs),
  ]);
  const state = readOpenRouterCoordinatorState(statePath);
  const reservations = state.observations.filter(row => row.status === null);
  assert.equal(reservations.length, 4);
  const times = reservations.slice(1).map(row => row.observedAtMs).sort((a, b) => a - b);
  assert.ok(times[1] - times[0] >= slotMs, JSON.stringify(times));
  assert.ok(times[2] - times[1] >= slotMs, JSON.stringify(times));
});

test("the shared four-second slot and a shorter cooldown are fully honored", async t => {
  const { statePath } = await fixture(t);
  let wall = 1_000_000;
  let monotonic = 0;
  const sleeps = [];
  const coordinator = createOpenRouterFreeCoordinator({
    statePath,
    now: () => wall,
    monotonicNow: () => monotonic,
    sleep: async milliseconds => {
      sleeps.push(milliseconds);
      wall += milliseconds;
      monotonic += milliseconds;
    },
  });
  const first = context("openrouter", "fixture/cooldown:free", "cooldown-a");
  await coordinator.beforeProviderRequest({}, first);
  await coordinator.beforeProviderRequest({}, context("openrouter", "fixture/cooldown:free", "cooldown-b"));
  coordinator.afterProviderResponse({
    status: 429,
    headers: { "retry-after": "6", "x-ratelimit-remaining": "0" },
  }, context("openrouter", "fixture/cooldown:free", "cooldown-b"));
  await coordinator.beforeProviderRequest({}, context("openrouter", "fixture/cooldown:free", "cooldown-c"));

  assert.deepEqual(sleeps, [4_000, 6_000]);
  const state = readOpenRouterCoordinatorState(statePath);
  assert.deepEqual(state.observations.map(row => row.status), [null, null, 429, null]);
  assert.equal(state.observations[2].rateRemaining, 0);
  assert.equal(state.observations[2].cooldownUntilMs, 1_010_000);
});

test("an hours-away reset consumes one monotonic total budget, fails open, and keeps observations", async t => {
  const { statePath } = await fixture(t, "openrouter-free-long-cooldown-");
  let wall = 1_800_000_000_000;
  let monotonic = 500;
  const sleeps = [];
  const coordinator = createOpenRouterFreeCoordinator({
    statePath,
    slotMs: 5,
    now: () => wall,
    monotonicNow: () => monotonic,
    sleep: async milliseconds => {
      sleeps.push(milliseconds);
      monotonic += milliseconds;
      wall -= 3_600_000; // A wall-clock correction must not replenish the wait budget.
    },
  });
  const first = context("openrouter", "fixture/long-cooldown:free", "long-a");
  await coordinator.beforeProviderRequest({}, first);
  const reset = wall + 4 * 60 * 60 * 1_000;
  coordinator.afterProviderResponse({
    status: 429,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
  }, first);

  const contender = context("openrouter", "fixture/long-cooldown:free", "long-b");
  await coordinator.beforeProviderRequest({}, contender);
  assert.deepEqual(sleeps, [OPENROUTER_MAX_REQUEST_WAIT_MS]);
  let state = readOpenRouterCoordinatorState(statePath);
  assert.deepEqual(state.observations.map(row => row.status), [null, 429]);
  assert.equal(state.coordination.cooldownUntilMs, reset);

  wall = 1_800_000_000_001;
  coordinator.afterProviderResponse({ status: 503, headers: {} }, contender);
  state = readOpenRouterCoordinatorState(statePath);
  assert.deepEqual(state.observations.map(row => row.status), [null, 429, 503]);
  assert.equal(state.coordination.cooldownUntilMs, reset);
});

test("cumulative contention shares one ninety-second budget across reservation attempts", async t => {
  const { statePath } = await fixture(t, "openrouter-free-cumulative-");
  let wall = 20_000_000;
  let monotonic = 0;
  const sleeps = [];
  const actor = createOpenRouterFreeCoordinator({
    statePath,
    slotMs: 60_000,
    now: () => wall,
    monotonicNow: () => monotonic,
    sleep: async () => assert.fail("the synthetic actor should reserve immediately"),
  });
  let insertedActor = false;
  const contender = createOpenRouterFreeCoordinator({
    statePath,
    slotMs: 60_000,
    now: () => wall,
    monotonicNow: () => monotonic,
    sleep: async milliseconds => {
      sleeps.push(milliseconds);
      wall += milliseconds;
      monotonic += milliseconds;
      if (!insertedActor) {
        insertedActor = true;
        await actor.beforeProviderRequest({}, context("openrouter", "fixture/contention:free", "actor"));
      }
    },
  });

  await actor.beforeProviderRequest({}, context("openrouter", "fixture/contention:free", "seed"));
  await contender.beforeProviderRequest({}, context("openrouter", "fixture/contention:free", "contender"));
  assert.deepEqual(sleeps, [60_000, 30_000]);
  const reservations = readOpenRouterCoordinatorState(statePath).observations.filter(row => row.status === null);
  assert.equal(reservations.length, 2, "the exhausted contender must not reserve a slot");
});

test("budget exhaustion after reservation writes rolls back the row and slot update", async t => {
  const { statePath } = await fixture(t, "openrouter-free-commit-budget-");
  let monotonic = 0;
  const originalPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function prepareWithBudgetCheckpoint(sql) {
    const statement = originalPrepare.call(this, sql);
    if (!sql.includes("INSERT INTO observations(")) return statement;
    return new Proxy(statement, {
      get(target, property) {
        if (property !== "run") return Reflect.get(target, property, target);
        return (...args) => {
          const result = target.run(...args);
          monotonic = OPENROUTER_MAX_REQUEST_WAIT_MS;
          return result;
        };
      },
    });
  };
  t.after(() => { DatabaseSync.prototype.prepare = originalPrepare; });
  const coordinator = createOpenRouterFreeCoordinator({
    statePath,
    slotMs: 5,
    now: () => 25_000_000,
    monotonicNow: () => monotonic,
    sleep: async () => assert.fail("an exhausted commit budget must not sleep"),
  });

  await coordinator.beforeProviderRequest({}, context("openrouter", "fixture/commit-budget:free", "commit-budget"));
  const state = readOpenRouterCoordinatorState(statePath);
  assert.equal(state.coordination.nextSlotMs, 0);
  assert.deepEqual(state.observations, []);
});

test("cancellation stops waiting without reserving and does not suppress response accounting", async t => {
  const { statePath } = await fixture(t, "openrouter-free-cancel-");
  let wall = 30_000_000;
  let monotonic = 0;
  const controller = new AbortController();
  let observedSignal;
  const coordinator = createOpenRouterFreeCoordinator({
    statePath,
    slotMs: 5,
    now: () => wall,
    monotonicNow: () => monotonic,
    sleep: async (_milliseconds, _value, options) => {
      observedSignal = options.signal;
      controller.abort(new Error("synthetic cancellation"));
      options.signal.throwIfAborted();
    },
  });
  const first = context("openrouter", "fixture/cancel:free", "cancel-a");
  await coordinator.beforeProviderRequest({}, first);
  coordinator.afterProviderResponse({ status: 429, headers: { "retry-after": "30" } }, first);

  const cancelled = context("openrouter", "fixture/cancel:free", "cancel-b", controller.signal);
  await coordinator.beforeProviderRequest({}, cancelled);
  assert.equal(observedSignal, controller.signal);
  let state = readOpenRouterCoordinatorState(statePath);
  assert.deepEqual(state.observations.map(row => row.status), [null, 429]);
  coordinator.afterProviderResponse({ status: 503, headers: {} }, cancelled);
  state = readOpenRouterCoordinatorState(statePath);
  assert.deepEqual(state.observations.map(row => row.status), [null, 429, 503]);
});

test("all observed retry responses are retained while one before hook represents the request", async t => {
  const { statePath } = await fixture(t);
  const coordinator = createOpenRouterFreeCoordinator({ statePath, slotMs: 5 });
  const request = context("openrouter", "fixture/retry:free", "retry-session");
  await coordinator.beforeProviderRequest({ payload: { mustNotPersist: "private-prompt" } }, request);
  coordinator.afterProviderResponse({ status: 503, headers: {} }, request);
  coordinator.afterProviderResponse({ status: 200, headers: { "x-ratelimit-remaining": "17" } }, request);
  const state = readOpenRouterCoordinatorState(statePath);
  assert.deepEqual(state.observations.map(row => row.status), [null, 503, 200]);
  assert.equal(state.observations[2].rateRemaining, 17);
});

test("the private store keeps only the allowlist, pseudonymizes sessions, and prunes retention", async t => {
  const { root, statePath } = await fixture(t);
  let clock = 10_000;
  const coordinator = createOpenRouterFreeCoordinator({ statePath, slotMs: 1, maxRows: 3, now: () => clock++ });
  const sessionId = "private-opaque-session-id";
  const request = context("openrouter", "fixture/privacy:free", sessionId);
  await coordinator.beforeProviderRequest({ payload: { prompt: "DO NOT STORE", apiKey: "fixture-secret" } }, request);
  for (const status of [400, 401, 402, 403]) {
    coordinator.afterProviderResponse({
      status,
      headers: { authorization: "fixture-secret", "x-arbitrary-private": "DO NOT STORE" },
    }, request);
  }
  const state = readOpenRouterCoordinatorState(statePath);
  assert.equal(state.observations.length, 3);
  assert.deepEqual(Object.keys(state.observations[0]).sort(), [
    "cooldownUntilMs", "modelId", "observedAtMs", "rateRemaining", "rateResetMs", "sessionPseudonym", "status",
  ]);
  assert.ok(state.observations.every(row => row.sessionPseudonym === pseudonymizePiSessionId(sessionId)));
  const bytes = (await readFile(statePath)).toString("latin1");
  for (const forbidden of [sessionId, "DO NOT STORE", "fixture-secret", root, "authorization", "x-arbitrary-private"]) {
    assert.equal(bytes.includes(forbidden), false, forbidden);
  }
});

test("seven-day age cleanup is write-triggered and leaves no expired observations after the next write", async t => {
  const { statePath } = await fixture(t, "openrouter-free-retention-");
  let clock = 50_000;
  const coordinator = createOpenRouterFreeCoordinator({ statePath, slotMs: 1, now: () => clock });
  const first = context("openrouter", "fixture/retention:free", "retention-old");
  await coordinator.beforeProviderRequest({}, first);
  coordinator.afterProviderResponse({ status: 200, headers: {} }, first);
  assert.equal(readOpenRouterCoordinatorState(statePath).observations.length, 2);

  clock += OPENROUTER_RETENTION_MS + 1;
  assert.equal(readOpenRouterCoordinatorState(statePath).observations.length, 2,
    "elapsed time alone does not run a cleanup task");
  await coordinator.beforeProviderRequest({}, context("openrouter", "fixture/retention:free", "retention-new"));
  const observations = readOpenRouterCoordinatorState(statePath).observations;
  assert.equal(observations.length, 1);
  assert.equal(observations[0].observedAtMs, clock);
  assert.equal(observations[0].status, null);
});

test("unsafe pre-existing SQLite sidecars fail open before SQLite touches them", async t => {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const { root, statePath } = await fixture(t, `openrouter-free-sidecar-${suffix.slice(1)}-`);
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
    await chmod(dirname(statePath), 0o700);
    const target = join(root, "substitution-target");
    await writeFile(target, `unchanged-${suffix}`, { mode: 0o600 });
    await symlink(target, statePath + suffix);
    const before = await lstat(target);
    const coordinator = createOpenRouterFreeCoordinator({ statePath, slotMs: 5, busyTimeoutMs: 20 });
    await coordinator.beforeProviderRequest({}, context("openrouter", "fixture/sidecar:free", suffix));
    assert.equal(await readFile(target, "utf8"), `unchanged-${suffix}`);
    assert.equal((await lstat(target)).mode, before.mode);
    assert.equal((await lstat(statePath + suffix)).isSymbolicLink(), true);
    await assert.rejects(readFile(statePath), { code: "ENOENT" });
  }

  const { statePath } = await fixture(t, "openrouter-free-sidecar-mode-");
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  await chmod(dirname(statePath), 0o700);
  await writeFile(statePath + "-journal", "unsafe-mode", { mode: 0o600 });
  await chmod(statePath + "-journal", 0o644);
  const coordinator = createOpenRouterFreeCoordinator({ statePath, slotMs: 5, busyTimeoutMs: 20 });
  await coordinator.beforeProviderRequest({}, context("openrouter", "fixture/sidecar:free", "mode"));
  assert.equal(await readFile(statePath + "-journal", "utf8"), "unsafe-mode");
  assert.equal((await lstat(statePath + "-journal")).mode & 0o7777, 0o644);
  await assert.rejects(readFile(statePath), { code: "ENOENT" });
});

test("storage substitution and lock errors are bounded and fail open", async t => {
  const substituted = await fixture(t, "openrouter-free-substitution-");
  await mkdir(dirname(substituted.statePath), { recursive: true, mode: 0o700 });
  await chmod(dirname(substituted.statePath), 0o700);
  const target = join(substituted.root, "target");
  await writeFile(target, "not sqlite", { mode: 0o600 });
  await symlink(target, substituted.statePath);
  const bad = createOpenRouterFreeCoordinator({ statePath: substituted.statePath, slotMs: 5, busyTimeoutMs: 20 });
  const began = Date.now();
  await bad.beforeProviderRequest({}, context("openrouter", "fixture/error:free"));
  assert.ok(Date.now() - began < 500);

  const locked = await fixture(t, "openrouter-free-locked-");
  const good = createOpenRouterFreeCoordinator({ statePath: locked.statePath, slotMs: 5, busyTimeoutMs: 20 });
  await good.beforeProviderRequest({}, context("openrouter", "fixture/error:free", "owner"));
  const db = new DatabaseSync(locked.statePath, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  try {
    const started = Date.now();
    await good.beforeProviderRequest({}, context("openrouter", "fixture/error:free", "contender"));
    assert.ok(Date.now() - started < 500);
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
});

test("stock Pi 1.11.0 auto-discovers the .js extension and removal rolls it back on loopback RPC",
  { timeout: 30_000, skip: !existsSync(piCli) }, async t => {
  const { root } = await fixture(t, "openrouter-free-stock-pi-");
  const cwd = join(root, "empty-project");
  const agentDir = join(root, "agent");
  const extensionsDir = join(agentDir, "extensions");
  const deployedExtension = join(extensionsDir, "openrouter-free-coordinator.js");
  await mkdir(cwd);
  await mkdir(extensionsDir, { recursive: true, mode: 0o700 });
  await chmod(agentDir, 0o700);
  await chmod(extensionsDir, 0o700);
  await copyFile(trackedExtensionPath, deployedExtension);
  await chmod(deployedExtension, 0o600);
  const model = "fixture/tool-capable:free";
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.socket.remoteAddress, "127.0.0.1");
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/chat/completions");
    req.resume();
    if (requests === 1) {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "0",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Date.now() + 1_000),
      });
      res.end(JSON.stringify({ error: { message: "synthetic retry", type: "rate_limit_error" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(openAiSse(model));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: {
    openrouter: {
      baseUrl,
      api: "openai-completions",
      apiKey: "fixture-loopback-key",
      models: [{
        id: model,
        name: "Synthetic tool-capable free model",
        reasoning: false,
        input: ["text"],
        contextWindow: 8_192,
        maxTokens: 64,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    },
  } }), { mode: 0o600 });
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "openrouter",
    defaultModel: model,
    defaultTools: [],
    retry: {
      enabled: false,
      provider: { maxRetries: 1, maxRetryDelayMs: 1_000 },
    },
  }), { mode: 0o600 });

  const prompt = "synthetic RPC prompt that must not enter coordinator storage";
  const result = await runStockPiRpc({ cwd, agentDir, prompt });
  assert.equal(requests, 2, result.stderr);
  assert.ok(result.records.some(row => row.type === "agent_settled"));
  const statePath = openRouterCoordinatorStatePath({ PI_CODING_AGENT_DIR: agentDir });
  const state = readOpenRouterCoordinatorState(statePath);
  assert.deepEqual(state.observations.map(row => row.status), [null, 429, 200]);
  assert.equal(state.observations.filter(row => row.status === null).length, 1,
    "the provider retry bypassed before_provider_request");
  assert.ok(state.observations.every(row => row.modelId === model));
  const bytes = (await readFile(statePath)).toString("latin1");
  assert.equal(bytes.includes(prompt), false);
  assert.equal(bytes.includes("fixture-loopback-key"), false);

  await rm(deployedExtension);
  const rolledBack = await runStockPiRpc({ cwd, agentDir, prompt: "synthetic rollback control" });
  assert.equal(requests, 3, rolledBack.stderr);
  assert.ok(rolledBack.records.some(row => row.type === "agent_settled"));
  assert.deepEqual(readOpenRouterCoordinatorState(statePath), state,
    "removing the auto-discovered .js extension stops new observations");
});
