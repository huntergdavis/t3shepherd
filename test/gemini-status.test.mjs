import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedGeminiStatus, parseGeminiKey, probeGeminiKey, readGeminiCliUsage } from "../lib/gemini-status.mjs";

const KEY = "fake-gemini-key-never-sent-000000";
const NOW = Date.parse("2026-11-26T16:00:00Z");
const record = (id, timestamp, total, extra = {}) => JSON.stringify({ id, timestamp, type: "gemini", model: "gemini-test-flash",
  tokens: { input: total - 3, output: 1, cached: 2, thoughts: 2, tool: 0, total }, ...extra });
const zero = { requests: 0, input: 0, output: 0, cached: 0, thoughts: 0, total: 0 };

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "gemini-status-test-"));
  t.after(() => { try { execFileSync("chmod", ["-R", "u+rwx", dir]); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
function chats(dir, project = "project") {
  const path = join(dir, "tmp", project, "chats");
  mkdirSync(path, { recursive: true });
  return path;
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
  const respond = (status, headers = {}, body = { secretEcho: KEY }) => async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify(body), { status, headers });
  };
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(200, { "x-gemini-service-tier": "standard" }) }),
    { state: "working", serviceTier: "standard" });
  const { url, options } = calls[0];
  assert.ok(!url.includes(KEY), "the key is never in the URL");
  assert.equal(options.headers["x-goog-api-key"], KEY);
  assert.equal(options.redirect, "error");
  assert.equal(JSON.parse(options.body).generationConfig.maxOutputTokens, 1);
  // Response metadata is constrained to documented tiers: a header that echoes the key, or any
  // other text, is dropped.
  for (const tier of [KEY, "<script>", "premium-unknown", "STANDARD", ""]) {
    const result = await probeGeminiKey(KEY, { fetchImpl: respond(200, tier ? { "x-gemini-service-tier": tier } : {}) });
    assert.deepEqual(result, { state: "working" });
    assert.ok(!JSON.stringify(result).includes(KEY));
  }
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(402) }), { state: "out-of-credit" });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(429) }), { state: "rate-limited" });
  for (const status of [401, 403])
    assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(status) }), { state: "rejected" });
  // A 400 means a bad key only when Google names the key; any other 400 is a failed check.
  const invalid = { error: { code: 400, details: [{ reason: "API_KEY_INVALID" }] } };
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(400, {}, invalid) }), { state: "rejected" });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(400, {}, { error: { code: 400, status: "INVALID_ARGUMENT" } }) }), { state: "error" });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: async () => new Response("not json " + KEY, { status: 400 }) }), { state: "error" });
  // Response bodies are never buffered without a bound: an endless 200 body is cancelled unread,
  // and an oversized 400 body is abandoned at the limit and treated as a failed check.
  let pulled = 0, cancelled = 0;
  const endless = status => async () => new Response(new ReadableStream({
    pull(controller) { pulled++; controller.enqueue(new Uint8Array(8192)); },
    cancel() { cancelled++; },
  }), { status });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: endless(200) }), { state: "working" });
  assert.ok(pulled <= 2 && cancelled === 1, "a 200 body is cancelled, not read");
  pulled = 0;
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: endless(400) }), { state: "error" });
  assert.ok(pulled <= 6 && cancelled === 2, "a 400 body stops at the size limit");
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: respond(500) }), { state: "error" });
  assert.deepEqual(await probeGeminiKey(KEY, { fetchImpl: async () => { throw new Error("offline " + KEY); } }), { state: "unreachable" });
});

test("recorded usage is windowed, de-duplicated by record id and ignores malformed rows", async t => {
  const dir = home(t);
  const logs = chats(dir);
  mkdirSync(join(logs, "session-a"));
  writeFileSync(join(logs, "session-1.jsonl"), [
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
  writeFileSync(join(logs, "session-a", "copy.jsonl"), record("a", "2026-11-26T15:00:00Z", 100) + "\n");
  writeFileSync(join(dir, "tmp", "project", "logs.json"), "[]");
  const usage = await readGeminiCliUsage(dir, { now: () => NOW });
  assert.deepEqual([usage.day.requests, usage.day.total], [2, 107]);
  assert.deepEqual([usage.week.requests, usage.week.total], [3, 1107]);
  assert.deepEqual([usage.all.requests, usage.all.total], [4, 11107]);
  assert.deepEqual(usage.models.map(m => [m.model, m.requests, m.total]), [["gemini-test-flash", 2, 1100], ["unknown", 1, 7]]);
  assert.equal(usage.lastActivityAt, "2026-11-26T15:30:00.000Z");
  assert.equal(usage.partial, false);
});

test("an absent home is unavailable, and an existing home with no logs is a complete zero", async t => {
  const dir = home(t);
  await assert.rejects(readGeminiCliUsage(join(dir, "missing"), { now: () => NOW }));
  writeFileSync(join(dir, "file"), "");
  await assert.rejects(readGeminiCliUsage(join(dir, "file"), { now: () => NOW }));
  const fresh = await readGeminiCliUsage(dir, { now: () => NOW });
  assert.deepEqual([fresh.all, fresh.partial], [zero, false]);
  chats(dir, "no-sessions-yet");
  mkdirSync(join(dir, "tmp", "project-without-chats"));
  assert.equal((await readGeminiCliUsage(dir, { now: () => NOW })).partial, false);
  const status = await cachedGeminiStatus({ env: { DESK_GEMINI_CLI_HOME: join(dir, "missing") }, now: () => NOW })();
  assert.deepEqual(status.cli, { state: "unavailable" });
});

test("every bound that cuts the scan short is reported as partial and never exceeded", async t => {
  const now = () => NOW;
  // File-size bound: a log over the per-file limit is cut at the limit, and its cut record is dropped.
  let dir = home(t);
  const big = join(chats(dir), "big.jsonl");
  const first = record("first", "2026-11-26T15:00:00Z", 10) + "\n";
  writeFileSync(big, first + record("second", "2026-11-26T15:01:00Z", 20) + "\n");
  let usage = await readGeminiCliUsage(dir, { now, bounds: { fileBytes: first.length + 20 } });
  assert.deepEqual([usage.all.requests, usage.all.total, usage.partial], [1, 10, true]);
  // The read stops at the bound even when the file is much larger than the limit.
  appendFileSync(big, (record("x", "2026-11-26T15:02:00Z", 30) + "\n").repeat(2000));
  usage = await readGeminiCliUsage(dir, { now, bounds: { fileBytes: first.length } });
  assert.deepEqual([usage.all.requests, usage.partial], [1, true]);
  // Total-bytes bound.
  writeFileSync(join(chats(dir), "other.jsonl"), record("other", "2026-11-26T15:03:00Z", 40) + "\n");
  usage = await readGeminiCliUsage(dir, { now, bounds: { totalBytes: 64 } });
  assert.equal(usage.partial, true);
  assert.equal(usage.all.requests, 0);
  // File-count bound.
  dir = home(t);
  for (const name of ["a", "b", "c"]) writeFileSync(join(chats(dir), name + ".jsonl"), record(name, "2026-11-26T15:00:00Z", 10) + "\n");
  usage = await readGeminiCliUsage(dir, { now, bounds: { files: 2 } });
  assert.deepEqual([usage.all.requests, usage.partial], [2, true]);
  assert.deepEqual([(await readGeminiCliUsage(dir, { now, bounds: { files: 3 } })).partial], [false]);
  // Directory-entry bound and depth bound.
  assert.equal((await readGeminiCliUsage(dir, { now, bounds: { entries: 2 } })).partial, true);
  mkdirSync(join(chats(dir), "d1", "d2"), { recursive: true });
  writeFileSync(join(chats(dir), "d1", "d2", "deep.jsonl"), record("deep", "2026-11-26T15:00:00Z", 10) + "\n");
  usage = await readGeminiCliUsage(dir, { now, bounds: { depth: 1 } });
  assert.deepEqual([usage.all.requests, usage.partial], [3, true]);
  assert.deepEqual([(await readGeminiCliUsage(dir, { now })).all.requests], [4]);
});

test("special files and unreadable logs cannot hang the scan and make it partial", async t => {
  if (process.platform === "win32") return t.skip("POSIX file types");
  const dir = home(t), logs = chats(dir);
  writeFileSync(join(logs, "good.jsonl"), record("good", "2026-11-26T15:00:00Z", 10) + "\n");
  execFileSync("mkfifo", [join(logs, "pipe.jsonl")]);
  let usage = await readGeminiCliUsage(dir, { now: () => NOW });
  assert.deepEqual([usage.all.requests, usage.partial], [1, false], "a FIFO is not a log file and is never opened");
  if (process.getuid?.() !== 0) {
    writeFileSync(join(logs, "locked.jsonl"), record("locked", "2026-11-26T15:00:00Z", 10) + "\n");
    chmodSync(join(logs, "locked.jsonl"), 0);
    usage = await readGeminiCliUsage(dir, { now: () => NOW });
    assert.deepEqual([usage.all.requests, usage.partial], [1, true]);
    const hidden = chats(dir, "hidden");
    chmodSync(hidden, 0);
    assert.equal((await readGeminiCliUsage(dir, { now: () => NOW })).partial, true);
  }
});

test("status is opt-in, requires an owner-only regular key file and caches the billable probe", async t => {
  const dir = home(t);
  const envFile = join(dir, "env");
  writeFileSync(envFile, `export GEMINI_API_KEY=${KEY}\n`, { mode: 0o600 });
  assert.deepEqual(await cachedGeminiStatus({ env: {} })(), { key: { state: "not-configured" }, cli: { state: "not-configured" } });
  assert.equal((await cachedGeminiStatus({ env: { DESK_GEMINI_ENV_FILE: "relative/env" } })()).key.state, "scope-unverified");
  assert.equal((await cachedGeminiStatus({ env: { DESK_GEMINI_CLI_HOME: "relative" } })()).cli.state, "scope-unverified");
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
  // Whatever a probe returns, only the state and a documented tier are passed on.
  outcome = { state: "out-of-credit", serviceTier: KEY, leaked: KEY };
  const failing = await read();
  assert.deepEqual(Object.keys(failing.key).sort(), ["checkedAt", "state"]);
  assert.equal(failing.key.state, "out-of-credit");
  clock += 3 * 60_000;
  await read();
  assert.equal(probes, 3, "a failing state is rechecked after 2 minutes");
  chmodSync(envFile, 0o644);
  clock += 3 * 60_000;
  assert.equal((await read()).key.state, "scope-unverified", "a group- or world-readable key file is refused");
  assert.equal(probes, 3);
  if (process.platform !== "win32") {
    // A FIFO where the key file should be must neither hang the read nor be treated as a key.
    const pipe = join(dir, "pipe-env");
    execFileSync("mkfifo", ["-m", "600", pipe]);
    const fifo = cachedGeminiStatus({ env: { DESK_GEMINI_ENV_FILE: pipe }, now: () => NOW, probe: async () => assert.fail("no probe") });
    const result = await Promise.race([fifo(), new Promise(resolve => setTimeout(() => resolve("hung"), 2000))]);
    assert.notEqual(result, "hung");
    assert.equal(result.key.state, "scope-unverified");
  }
  // An over-long key file is refused, not truncated into a key.
  const long = join(dir, "long-env");
  writeFileSync(long, "#".repeat(70 * 1024) + `\nGEMINI_API_KEY=${KEY}\n`, { mode: 0o600 });
  assert.equal((await cachedGeminiStatus({ env: { DESK_GEMINI_ENV_FILE: long }, now: () => NOW, probe: async () => assert.fail("no probe") })()).key.state, "scope-unverified");
});
