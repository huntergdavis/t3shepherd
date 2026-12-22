import assert from "node:assert/strict";
import test from "node:test";
import { openRouterFreeEndpoint, readOpenRouterFree } from "../lib/openrouter-free.mjs";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-12-22T12:00:00.000Z");
const SYNTHETIC_KEY = "sk-or-v1-synthetic-$5";

function quota(used = 7, limit = 1000, remaining = limit - used, extra = {}) {
  return {
    data: {
      free_model_daily_requests: { used, limit, remaining },
      account: { email: "private@example.invalid" },
    },
    costs: { total: 123 },
    ...extra,
  };
}

function authSource({
  directory = "/synthetic/pi",
  entry = { type: "api_key", key: SYNTHETIC_KEY },
  mode = 0o600,
} = {}) {
  let document = { openrouter: entry, other: { type: "oauth", access: "synthetic-other" } };
  let exists = true, revision = 1, fileMode = mode, regular = true;
  const expectedPath = directory + "/auth.json";
  const source = {};
  const inspect = async path => {
    assert.equal(path, expectedPath);
    if (!exists) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    const text = JSON.stringify(document);
    return {
      mode: 0o100000 | fileMode,
      dev: 1,
      ino: 2,
      size: Buffer.byteLength(text),
      mtimeMs: revision,
      ctimeMs: revision,
      isFile: () => regular,
    };
  };
  const read = async (path, encoding) => {
    assert.equal(path, expectedPath);
    assert.equal(encoding, "utf8");
    if (!exists) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return JSON.stringify(document);
  };
  return {
    env: { HOME: "/synthetic/home", PI_CODING_AGENT_DIR: directory },
    source,
    inspect,
    read,
    setEntry(next) { document = { ...document, openrouter: next }; revision++; },
    remove() { exists = false; revision++; },
    restore(next = entry) { exists = true; document = { ...document, openrouter: next }; revision++; },
    setMode(next) { fileMode = next; revision++; },
    setRegular(next) { regular = next; revision++; },
  };
}

function options(source, overrides = {}) {
  return { ...source, now: () => START, fetcher: () => Response.json(quota()), ...overrides };
}

test("OpenRouter reader uses only the fixed GET and projects validated daily counts", async () => {
  const source = authSource();
  const calls = [];
  const result = await readOpenRouterFree(options(source, {
    fetcher(url, request) {
      calls.push({ url, request });
      return Response.json(quota(23, 1000, 977));
    },
  }));
  assert.deepEqual(result, { used: 23, limit: 1000, remaining: 977, observedAt: "2026-12-22T12:00:00.000Z" });
  assert.deepEqual(Object.keys(result).sort(), ["limit", "observedAt", "remaining", "used"]);
  assert.equal(JSON.stringify(result).includes("private@example.invalid"), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, openRouterFreeEndpoint);
  assert.equal(calls[0].request.method, "GET");
  assert.equal(calls[0].request.redirect, "error");
  assert.equal(calls[0].request.headers.Authorization, "Bearer " + SYNTHETIC_KEY);
  assert.equal(calls[0].request.headers.Accept, "application/json");

  const cached = await readOpenRouterFree(options(source, { fetcher() { assert.fail("cache miss"); } }));
  assert.deepEqual(cached, result);
});

test("OpenRouter reader uses the fixed Pi auth paths and requires a private regular file", async () => {
  const home = authSource({ directory: "/synthetic/home/.pi/agent" });
  assert.ok(await readOpenRouterFree({ ...options(home), env: { HOME: "/synthetic/home" } }));

  const relative = authSource();
  let fetched = false;
  assert.equal(await readOpenRouterFree(options(relative, {
    env: { HOME: "/synthetic/home", PI_CODING_AGENT_DIR: "relative/profile" },
    fetcher() { fetched = true; },
  })), null);
  assert.equal(fetched, false);

  const publicFile = authSource({ mode: 0o640 });
  assert.equal(await readOpenRouterFree(options(publicFile, { fetcher() { fetched = true; } })), null);
  publicFile.setMode(0o600);
  publicFile.setRegular(false);
  assert.equal(await readOpenRouterFree(options(publicFile, { fetcher() { fetched = true; } })), null);
});

test("OpenRouter reader accepts only the literal Pi api_key entry", async () => {
  const rejected = [
    null,
    { type: "oauth", key: SYNTHETIC_KEY },
    { type: "api_key", key: { env: "OPENROUTER_API_KEY" } },
    { type: "api_key", key: "!credential-helper --openrouter" },
    { type: "api_key", key: "$OPENROUTER_API_KEY" },
    { type: "api_key", key: "${OPENROUTER_API_KEY}" },
    { type: "api_key", key: "prefix-$$OPENROUTER_API_KEY" },
    { type: "api_key", key: "$!credential-helper" },
    { type: "api_key", key: SYNTHETIC_KEY, env: { OPENROUTER_API_KEY: "synthetic" } },
    { type: "api_key", key: " leading-space" },
  ];
  for (const entry of rejected) {
    const source = authSource({ entry });
    let calls = 0;
    assert.equal(await readOpenRouterFree(options(source, { fetcher() { calls++; } })), null);
    assert.equal(calls, 0, JSON.stringify(entry));
  }
  const bareEnvironment = authSource({ entry: { type: "api_key", key: "OPENROUTER_API_KEY" } });
  let bareCalls = 0;
  assert.equal(await readOpenRouterFree(options(bareEnvironment, {
    env: { ...bareEnvironment.env, OPENROUTER_API_KEY: "synthetic-resolved-value" },
    fetcher() { bareCalls++; },
  })), null);
  assert.equal(bareCalls, 0, "the documented Pi environment name is neither resolved nor sent as a key");

  const literal = authSource({ entry: { type: "api_key", key: SYNTHETIC_KEY } });
  assert.ok(await readOpenRouterFree(options(literal)));
});

test("OpenRouter reader fails closed on malformed or inconsistent quota counts", async () => {
  const invalid = [
    {},
    { data: {} },
    quota(-1, 1000, 1001),
    quota(1.5, 1000, 998.5),
    quota(1, Number.MAX_SAFE_INTEGER + 1, 0),
    quota(0, 0, 0),
    quota(12, 1000, 987),
    quota(1001, 1000, 0),
    quota(1, 1000, "999"),
  ];
  const source = authSource();
  for (const payload of invalid) {
    const result = await readOpenRouterFree(options(source, {
      cacheTtlMs: 0,
      fetcher: () => Response.json(payload),
    }));
    assert.equal(result, null, JSON.stringify(payload));
  }
  for (const expected of [
    { used: 0, limit: 1000, remaining: 1000 },
    { used: 1000, limit: 1000, remaining: 0 },
  ]) {
    assert.deepEqual(await readOpenRouterFree(options(source, {
      cacheTtlMs: 0,
      fetcher: () => Response.json(quota(expected.used, expected.limit, expected.remaining)),
    })), { ...expected, observedAt: "2026-12-22T12:00:00.000Z" });
  }
});

test("OpenRouter reader single-flights a source, expires shortly, and never crosses UTC rollover", async () => {
  const source = authSource();
  let now = Date.parse("2026-12-22T23:59:59.000Z"), calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  let startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const fetcher = async () => {
    calls++;
    startedResolve?.();
    startedResolve = null;
    await gate;
    return Response.json(quota(calls, 1000, 1000 - calls));
  };
  const request = { ...source, now: () => now, fetcher, cacheTtlMs: 30_000 };
  const reads = [readOpenRouterFree(request), readOpenRouterFree(request), readOpenRouterFree(request)];
  await started;
  assert.equal(calls, 1);
  release();
  const first = await Promise.all(reads);
  assert.equal(first.every(item => item.used === 1), true);

  now += 500;
  assert.equal((await readOpenRouterFree(request)).used, 1);
  assert.equal(calls, 1);
  now = Date.parse("2026-12-23T00:00:00.000Z");
  assert.equal((await readOpenRouterFree(request)).used, 2);
  assert.equal(calls, 2);

  now += 29_999;
  assert.equal((await readOpenRouterFree(request)).used, 2);
  now++;
  assert.equal((await readOpenRouterFree(request)).used, 3);
});

test("OpenRouter drops a body that crosses UTC midnight and caches only a fresh-day read", async () => {
  const source = authSource();
  let now = Date.parse("2026-12-22T23:59:59.999Z"), calls = 0, releaseBody, bodyStartedResolve;
  const bodyGate = new Promise(resolve => { releaseBody = resolve; });
  const bodyStarted = new Promise(resolve => { bodyStartedResolve = resolve; });
  const exhausted = new TextEncoder().encode(JSON.stringify(quota(1000, 1000, 0)));
  const request = {
    ...source,
    now: () => now,
    fetcher() {
      calls++;
      if (calls > 1) return Response.json(quota(0, 1000, 1000));
      let delivered = false;
      return {
        ok: true,
        status: 200,
        redirected: false,
        body: {
          getReader() {
            return {
              async read() {
                if (delivered) return { done: true };
                bodyStartedResolve();
                await bodyGate;
                delivered = true;
                return { done: false, value: exhausted };
              },
              cancel() { return Promise.resolve(); },
            };
          },
        },
      };
    },
  };

  const priorDay = readOpenRouterFree(request);
  await bodyStarted;
  now = Date.parse("2026-12-23T00:00:00.000Z");
  releaseBody();
  assert.equal(await priorDay, null);

  const fresh = await readOpenRouterFree(request);
  assert.deepEqual(fresh, {
    used: 0, limit: 1000, remaining: 1000, observedAt: "2026-12-23T00:00:00.000Z",
  });
  assert.equal(calls, 2);
  assert.deepEqual(await readOpenRouterFree(request), fresh);
  assert.equal(calls, 2, "only the fresh-day reading is cached");
});

test("OpenRouter cache is isolated per source", async () => {
  const a = authSource(), b = authSource();
  let aCalls = 0, bCalls = 0;
  const first = await readOpenRouterFree(options(a, { fetcher: () => {
    aCalls++;
    return Response.json(quota(1));
  } }));
  const second = await readOpenRouterFree(options(b, { fetcher: () => {
    bCalls++;
    return Response.json(quota(2));
  } }));
  assert.equal(first.used, 1);
  assert.equal(second.used, 2);
  assert.equal(aCalls, 1);
  assert.equal(bCalls, 1);
});

test("OpenRouter never returns or caches a success after credential removal", async () => {
  const source = authSource();
  let release, startedResolve, calls = 0;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const request = options(source, {
    fetcher: async () => {
      calls++;
      startedResolve();
      await gate;
      return Response.json(quota(5));
    },
  });
  const pending = readOpenRouterFree(request);
  await started;
  source.remove();
  release();
  assert.equal(await pending, null);

  source.restore();
  const recovered = await readOpenRouterFree(options(source, {
    fetcher: () => {
      calls++;
      return Response.json(quota(6));
    },
  }));
  assert.equal(recovered.used, 6);
  source.remove();
  assert.equal(await readOpenRouterFree(options(source, {
    fetcher() { assert.fail("removed credential must not use cached success"); },
  })), null);
  assert.equal(calls, 2);
});

test("OpenRouter request timeout covers a stalled response body and leaks no raw failure", async () => {
  const source = authSource();
  let cancelled = false;
  const result = await readOpenRouterFree(options(source, {
    timeoutMs: 10,
    fetcher(_url, request) {
      return {
        ok: true,
        status: 200,
        body: {
          getReader() {
            return {
              read() {
                return new Promise((resolve, reject) => request.signal.addEventListener("abort", () =>
                  reject(new Error("upstream included " + SYNTHETIC_KEY)), { once: true }));
              },
              cancel() { cancelled = true; return Promise.resolve(); },
            };
          },
        },
      };
    },
  }));
  assert.equal(result, null);
  assert.equal(cancelled, true);
});

test("OpenRouter rejects redirects, oversized bodies, and raw upstream errors without exposing them", async () => {
  const source = authSource();
  const responses = [
    () => new Response("redirect", { status: 302 }),
    () => new Response("x".repeat(16 * 1024 + 1)),
    () => { throw new Error("raw response mentions " + SYNTHETIC_KEY); },
  ];
  for (const fetcher of responses) {
    assert.equal(await readOpenRouterFree(options(source, { cacheTtlMs: 0, fetcher })), null);
  }
});

test("OpenRouter drops a reading when the credential changes during the request", async () => {
  const source = authSource();
  let release, startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const pending = readOpenRouterFree(options(source, {
    fetcher: async () => {
      startedResolve();
      await gate;
      return Response.json(quota(9));
    },
  }));
  await started;
  source.setEntry({ type: "api_key", key: "sk-or-v1-rotated-synthetic" });
  release();
  assert.equal(await pending, null);
});
