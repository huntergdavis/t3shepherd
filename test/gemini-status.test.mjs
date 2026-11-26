import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedGeminiStatus, parseGeminiKey, probeGeminiKey, readGeminiCliUsage } from "../lib/gemini-status.mjs";

const KEY = "FAKE-gemini-key-never-sent-000000";
const NOW = Date.parse("2026-11-26T16:00:00Z");
const record = (id, timestamp, total, extra = {}) => JSON.stringify({ id, timestamp, type: "gemini", model: "gemini-test-flash",
  tokens: { input: total - 3, output: 1, cached: 2, thoughts: 2, tool: 0, total }, ...extra });

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "gemini-status-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the key is parsed from export and plain forms and nothing else", () => {
  assert.equal(parseGeminiKey(`# note\nexport GEMINI_API_KEY=${KEY}\n`), KEY);
  assert.equal(parseGeminiKey(`GEMINI_API_KEY="${KEY}"`), KEY);
  assert.equal(parseGeminiKey(`OTHER_KEY=${KEY}`), null);
  assert.equal(parseGeminiKey("GEMINI_API_KEY=short"), null);
  assert.equal(parseGeminiKey("GEMINI_API_KEY=has spaces in the value here"), null);
});

test("the probe sends one minimal request with the key only in a header and maps each outcome", async () => {
  const calls = [];
  const respond = (status, headers = {}) => async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ secretEcho: "must not surface" }), { status, headers });
  };
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(200, { "x-gemini-service-tier": "standard" }) }),
    { state: "working", serviceTier: "standard" });
  const { url, options } = calls[0];
  assert.ok(!url.includes(KEY), "the key is never in the URL");
  assert.equal(options.headers["x-goog-api-key"], KEY);
  assert.equal(JSON.parse(options.body).generationConfig.maxOutputTokens, 1);
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(200, { "x-gemini-service-tier": "<script>" }) }), { state: "working" });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(402) }), { state: "out-of-credit" });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(429) }), { state: "rate-limited" });
  for (const status of [400, 401, 403])
    assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(status) }), { state: "rejected" });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(500) }), { state: "error" });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: async () => { throw new Error("offline " + KEY); } }), { state: "unreachable" });
});

test("recorded usage is windowed, de-duplicated by record id and ignores malformed rows", async t => {
  const dir = home(t);
  const chats = join(dir, "tmp", "project", "chats");
  mkdirSync(join(chats, "session-a"), { recursive: true });
  writeFileSync(join(chats, "session-1.jsonl"), [
    JSON.stringify({ sessionId: "s", kind: "main" }),
    record("a", "2026-11-26T15:00:00Z", 100),
    record("b", "2026-11-23T15:00:00Z", 1000),
    record("c", "2026-11-01T15:00:00Z", 10000),
    record("user", "2026-11-26T15:00:00Z", 5, { type: "user" }),
    JSON.stringify({ id: "bad", type: "gemini", timestamp: "2026-11-26T15:00:00Z", tokens: { input: -1, output: 0, cached: 0, thoughts: 0, total: 1 } }),
    record("odd-model", "2026-11-26T15:30:00Z", 7, { model: "<img src=x>" }),
    '{"tokens": not json',
  ].join("\n"));
  // The CLI writes sub-session copies; the same record id must count once.
  writeFileSync(join(chats, "session-a", "copy.jsonl"), record("a", "2026-11-26T15:00:00Z", 100) + "\n");
  writeFileSync(join(dir, "tmp", "project", "logs.json"), "[]");
  const usage = await readGeminiCliUsage(dir, { now: () => NOW });
  assert.deepEqual([usage.day.requests, usage.day.total], [2, 107]);
  assert.deepEqual([usage.week.requests, usage.week.total], [3, 1107]);
  assert.deepEqual([usage.all.requests, usage.all.total], [4, 11107]);
  assert.deepEqual(usage.models.map(m => [m.model, m.requests, m.total]), [["gemini-test-flash", 2, 1100], ["unknown", 1, 7]]);
  assert.equal(usage.lastActivityAt, "2026-11-26T15:30:00.000Z");
  assert.deepEqual((await readGeminiCliUsage(join(dir, "missing"), { now: () => NOW })).all, { requests: 0, input: 0, output: 0, cached: 0, thoughts: 0, total: 0 });
});

test("status is opt-in, requires an owner-only key file and caches the billable probe", async t => {
  const dir = home(t);
  const envFile = join(dir, "env");
  writeFileSync(envFile, `export GEMINI_API_KEY=${KEY}\n`, { mode: 0o600 });
  assert.deepEqual(await cachedGeminiStatus({ env: {} })(), { key: { state: "not-configured" }, cli: { state: "not-configured" } });
  assert.equal((await cachedGeminiStatus({ env: { DESK_GEMINI_ENV_FILE: "relative/env" } })()).key.state, "scope-unverified");
  let clock = NOW, probes = 0, outcome = { state: "working", serviceTier: "standard" };
  const read = cachedGeminiStatus({ env: { DESK_GEMINI_ENV_FILE: envFile, DESK_GEMINI_CLI_HOME: dir }, now: () => clock,
    probe: async key => { assert.equal(key, KEY); probes++; return outcome; } });
  const first = await read();
  assert.deepEqual(first.key, { state: "working", serviceTier: "standard", checkedAt: new Date(NOW).toISOString() });
  assert.equal(first.cli.state, "recorded");
  assert.ok(!JSON.stringify(first).includes(KEY), "the key never appears in the result");
  await Promise.all([read(), read()]);
  clock += 14 * 60_000;
  await read();
  assert.equal(probes, 1, "a working key is probed at most once per 15 minutes");
  clock += 2 * 60_000;
  outcome = { state: "out-of-credit" };
  assert.equal((await read()).key.state, "out-of-credit");
  clock += 3 * 60_000;
  await read();
  assert.equal(probes, 3, "a failing state is rechecked after 2 minutes");
  chmodSync(envFile, 0o644);
  clock += 3 * 60_000;
  assert.equal((await read()).key.state, "scope-unverified", "a group- or world-readable key file is refused");
  assert.equal(probes, 3);
});
