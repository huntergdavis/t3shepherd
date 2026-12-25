import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { readAntigravityUsage } from "../lib/antigravity-quota.mjs";
import { parseClaudeReset, parseClaudeUsage } from "../lib/claude-usage.mjs";
import { readCodexRateLimits } from "../lib/codex-rate-limits.mjs";
import { computePacing, pacingPolicy, readProviderPacing, readProviderPacingRows } from "../lib/provider-pacing.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/provider-pacing.mjs", import.meta.url));
const NOW = Date.parse("2026-12-08T22:45:00Z");
const HOUR = 3600 * 1000, WEEK = 7 * 24 * HOUR;
const now = () => NOW;

function serviceRow(service, { u, e, shortU = null, window = "weekly", durationMs = WEEK, state = "reported" } = {}) {
  const labels = { claude: "Claude", codex: "Codex", "opencode-go": "OpenCode Go",
    "antigravity-gemini": "Antigravity Gemini", "antigravity-claude-gpt": "Antigravity Claude/GPT pool" };
  return {
    service, label: labels[service], tiers: service === "opencode-go" ? ["MID"] : ["FRONTIER"],
    provenance: "fixture", state, observedAt: new Date(NOW - 60_000).toISOString(),
    primary: state === "reported" && u != null ? { window, usedPercent: u * 100,
      resetsAt: new Date(NOW + (1 - e) * durationMs).toISOString(), durationMs } : null,
    short: shortU == null ? null : { usedPercent: shortU * 100, resetsAt: null },
  };
}

test("computePacing reproduces the owner's model-tiers snapshot and recommendation", () => {
  const report = computePacing([
    serviceRow("opencode-go", { u: 0.27, e: 0.67, shortU: 0.33, window: "monthly", durationMs: 30 * 24 * HOUR }),
    serviceRow("claude", { u: 0.52, e: 0.79, shortU: 0.08 }),
    serviceRow("codex", { u: 0.57, e: 0.46 }),
    serviceRow("antigravity-gemini", { u: 0.77, e: 0.17, shortU: 0 }),
    serviceRow("antigravity-claude-gpt", { u: 0, e: 0.5, shortU: 0 }),
  ], { now: NOW });
  const by = Object.fromEntries(report.services.map(service => [service.service, service]));
  assert.ok(Math.abs(by["opencode-go"].primary.h - (0.85 * 0.67 - 0.27)) < 0.001);
  assert.ok(Math.abs(by.claude.primary.h - (0.85 * 0.79 - 0.52)) < 0.001);
  assert.ok(Math.abs(by.codex.primary.h - (0.85 * 0.46 - 0.57)) < 0.001);
  assert.ok(Math.abs(by["antigravity-gemini"].primary.h - (0.85 * 0.17 - 0.77)) < 0.001);
  assert.equal(by.codex.action, "over pace");
  assert.equal(by.codex.eligible, false);
  assert.equal(by["antigravity-gemini"].eligible, false);
  // The unused pool has the highest h, but the snapshot's FRONTIER pick among
  // measured services is Claude; here the pool is measured too, so it wins on h.
  assert.equal(report.recommendations.FRONTIER.service, "antigravity-claude-gpt");
  assert.equal(report.recommendations.MID.service, "opencode-go");
  assert.equal(report.recommendations.FREE.service, "free-roster");
  assert.equal(report.recommendations.FREE.freeFirst, true);
  assert.equal(report.policy.reserve, 0.15);
});

test("near-tie within 0.05 prefers the most 5-hour room; unknown 5-hour sorts last", () => {
  const rows = [
    serviceRow("claude", { u: 0.40, e: 0.588, shortU: 0.5 }),  // h ≈ 0.10
    serviceRow("codex", { u: 0.42, e: 0.588, shortU: 0.1 }),   // h ≈ 0.08, more 5h room
  ];
  assert.equal(computePacing(rows, { now: NOW }).recommendations.FRONTIER.service, "codex");
  rows[1].short = null;
  assert.equal(computePacing(rows, { now: NOW }).recommendations.FRONTIER.service, "claude");
});

test("reserve-only, short-window block and negative h are never recommended", () => {
  const report = computePacing([
    serviceRow("claude", { u: 0.85, e: 0.85, shortU: 0 }),      // reserve-only, reset ~25 h out (no final-day release)
    serviceRow("codex", { u: 0.10, e: 0.90, shortU: 0.85 }),    // 5-hour window full
    serviceRow("antigravity-gemini", { u: 0.90, e: 0.5 }),      // over pace and reserve-only
  ], { now: NOW });
  const by = Object.fromEntries(report.services.map(service => [service.service, service]));
  assert.equal(by.claude.reserveOnly, true);
  assert.equal(by.claude.action, "reserve-only");
  assert.equal(by.codex.shortBlocked, true);
  assert.equal(by.codex.action, "short-window full");
  assert.equal(report.services.every(service => !service.eligible), true);
  assert.equal(report.recommendations.FRONTIER.service, null);
  assert.equal(report.recommendations.MID.service, null);
});

test("unknown and stale readings stay unknown, never zero headroom", () => {
  const stale = serviceRow("claude", { u: 0.1, e: 0.5 });
  stale.primary.resetsAt = new Date(NOW - HOUR).toISOString();
  const report = computePacing([
    stale,
    serviceRow("codex", { state: "unavailable" }),
    { ...serviceRow("antigravity-gemini", { u: 0.2, e: 0.5 }), primary: { window: "weekly", usedPercent: 20, resetsAt: null } },
  ], { now: NOW });
  const [claude, codex, gemini] = report.services;
  assert.equal(claude.primary.stale, true);
  assert.equal(claude.primary.e, null);
  assert.equal(claude.primary.h, null);
  assert.equal(claude.action, "stale reading");
  assert.equal(codex.action, "unavailable");
  assert.equal(gemini.primary.h, null);
  assert.equal(gemini.action, "unknown");
  assert.equal(report.services.every(service => !service.eligible), true);
});

test("expired short metadata is stale: no false block, no false near-tie room (review B regressions)", () => {
  // Repro 1: a 95% 5-hour reading whose window reset an hour ago must not block.
  const expired = serviceRow("codex", { u: 0.10, e: 0.5, shortU: 0.95 });
  expired.short.resetsAt = new Date(NOW - HOUR).toISOString();
  const report = computePacing([expired], { now: NOW });
  const codex = report.services[0];
  assert.deepEqual(codex.short, { u: null, resetsAt: new Date(NOW - HOUR).toISOString(), stale: true });
  assert.equal(codex.shortBlocked, false);
  assert.equal(codex.eligible, true);
  assert.equal(codex.action, "under pace");
  assert.equal(report.recommendations.FRONTIER.service, "codex");
  // Repro 2: an epoch-sentinel 0% pool reading must not win a near tie on room.
  const claude = serviceRow("claude", { u: 0.30, e: 0.5, shortU: 0.40 });
  claude.short.resetsAt = new Date(NOW + 2 * HOUR).toISOString();
  const pool = serviceRow("antigravity-claude-gpt", { u: 0.32, e: 0.5, shortU: 0 });
  pool.short.resetsAt = "1970-01-01T00:00:00.000Z";
  const tied = computePacing([claude, pool], { now: NOW });
  const poolRow = tied.services.find(service => service.service === "antigravity-claude-gpt");
  assert.deepEqual(poolRow.short, { u: null, resetsAt: "1970-01-01T00:00:00.000Z", stale: true });
  assert.equal(tied.recommendations.FRONTIER.service, "claude");
  // A fresh 95% reading still blocks, and a fresh 0% still wins room.
  const fresh = serviceRow("codex", { u: 0.10, e: 0.5, shortU: 0.95 });
  fresh.short.resetsAt = new Date(NOW + HOUR).toISOString();
  assert.equal(computePacing([fresh], { now: NOW }).services[0].shortBlocked, true);
  pool.short.resetsAt = new Date(NOW + 2 * HOUR).toISOString();
  assert.equal(computePacing([claude, pool], { now: NOW }).recommendations.FRONTIER.service, "antigravity-claude-gpt");
});

test("monthly elapsed derives from the calendar month before reset", () => {
  const report = computePacing([{
    service: "opencode-go", label: "OpenCode Go", tiers: ["MID"], provenance: "fixture", state: "reported",
    observedAt: "2026-12-08T00:00:00Z", primary: { window: "monthly", usedPercent: 27, resetsAt: "2026-12-18T00:00:00Z" }, short: null,
  }], { now: Date.parse("2026-12-08T00:00:00Z") });
  // Nov 18 -> Dec 18 is 30 days; Dec 8 is 20 days in.
  assert.ok(Math.abs(report.services[0].primary.e - 20 / 30) < 0.001);
});

const claudeEnvelope = JSON.stringify({
  is_error: false, num_turns: 0, subtype: "success", local_command: "usage",
  result: "You are currently using your subscription to power your Claude Code usage\n\n" +
    "Current session: 13% used · resets Dec 8, 5:49pm (America/Los_Angeles)\n" +
    "Current week (all models): 53% used · resets Dec 10, 12:59am (America/Los_Angeles)\n" +
    "Current week (Fable): 60% used · resets Dec 10, 12:59am (America/Los_Angeles)\n",
});

test("parseClaudeUsage reads the sanitized live envelope without guessing", () => {
  const parsed = parseClaudeUsage(claudeEnvelope, NOW);
  assert.equal(parsed.state, "reported");
  assert.equal(parsed.session.usedPercent, 13);
  assert.equal(parsed.weeklyAll.usedPercent, 53);
  assert.equal(parsed.weeklyAll.resetsAt, "2026-12-10T08:59:00.000Z");
  assert.deepEqual(parsed.weeklyModels, [{ model: "Fable", usedPercent: 60, resetsAt: "2026-12-10T08:59:00.000Z" }]);
  for (const bad of ["not json", JSON.stringify({ is_error: true, num_turns: 0, result: "x" }),
    JSON.stringify({ is_error: false, num_turns: 1, result: "Current session: 13% used" }),
    JSON.stringify({ is_error: false, num_turns: 0, result: "no quota lines here" })])
    assert.equal(parseClaudeUsage(bad, NOW).state, "unavailable");
});

test("parseClaudeReset infers the year, handles wrap and keeps passed resets stale", () => {
  assert.equal(parseClaudeReset("Dec 8, 5:49pm (America/Los_Angeles)", NOW), "2026-12-09T01:49:00.000Z");
  assert.equal(parseClaudeReset("Dec 31, 11:59pm (America/Los_Angeles)", Date.parse("2027-01-01T00:00:00Z")),
    "2027-01-01T07:59:00.000Z");
  const justPassed = Date.parse("2026-12-09T02:00:00Z"); // 11 minutes after the reset above
  assert.equal(parseClaudeReset("Dec 8, 5:49pm (America/Los_Angeles)", justPassed), "2026-12-09T01:49:00.000Z");
  assert.equal(parseClaudeReset("Dec 8, 5:49pm (Mars/Olympus)", NOW), null);
  assert.equal(parseClaudeReset("no reset here", NOW), null);
});

function codexEvent(timestamp, primary, secondary) {
  return JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count",
    info: { total_token_usage: { total_tokens: 1 } }, rate_limits: { primary, secondary } } });
}

test("readCodexRateLimits picks the newest event across recently modified rollouts only", async t => {
  const home = await mkdtemp(join(tmpdir(), "codex-pacing-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const oldDir = join(home, "sessions/2026/12/02"), newDir = join(home, "sessions/2026/12/08");
  await mkdir(oldDir, { recursive: true });
  await mkdir(newDir, { recursive: true });
  const weekly = { used_percent: 57, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 3 * 24 * 3600 };
  const older = { used_percent: 40, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 4 * 24 * 3600 };
  // The long-running older file carries the NEWEST event; mtime order alone is wrong.
  const oldFile = join(oldDir, "rollout-2026-12-02T13-56-31-abc.jsonl");
  const newFile = join(newDir, "rollout-2026-12-08T14-22-39-def.jsonl");
  await writeFile(oldFile, "garbage partial line\n" + codexEvent("2026-12-08T22:28:35.096Z", weekly, null) + "\n");
  await writeFile(newFile, codexEvent("2026-12-08T21:00:00.000Z", older,
    { used_percent: 12, window_minutes: 300, resets_at: Math.floor(NOW / 1000) + 3600 }) + "\n");
  await utimes(oldFile, new Date(NOW - 2 * HOUR), new Date(NOW - 2 * HOUR));
  await utimes(newFile, new Date(NOW - HOUR), new Date(NOW - HOUR));
  const reading = await readCodexRateLimits({ codexHome: home, now });
  assert.equal(reading.state, "reported");
  assert.equal(reading.source, oldFile);
  assert.equal(reading.observedAt, "2026-12-08T22:28:35.096Z");
  assert.equal(reading.primary.usedPercent, 57);
  assert.equal(reading.primary.windowMinutes, 10080);
  assert.equal(reading.secondary, null);
  assert.equal((await readCodexRateLimits({ codexHome: join(home, "absent"), now })).state, "unavailable");
});

async function agyFixture(t, { version = "1.5.26", groups } = {}) {
  const home = await mkdtemp(join(tmpdir(), "agy-pacing-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const binary = join(home, "agy");
  const data = { groups: groups ?? [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.23, reset_time: "2026-12-14T17:35:52Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-12-09T03:33:53Z" }] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
  ] };
  await writeFile(binary, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(); }
console.log(JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "usage", data: ${JSON.stringify(data)} } }));
`, { mode: 0o700 });
  return { home, env: { HOME: home, DESK_ANTIGRAVITY_CLI: binary } };
}

test("readAntigravityUsage reports Gemini and the separate Claude/GPT pool in one call", async t => {
  const f = await agyFixture(t);
  const reading = await readAntigravityUsage({ env: f.env, cwd: f.home, now });
  assert.equal(reading.state, "checked");
  assert.equal(reading.gemini.state, "reported");
  assert.equal(reading.gemini.windows[0].remainingFraction, 0.23);
  assert.equal(reading.claudeGpt.state, "reported");
  assert.deepEqual(reading.claudeGpt.windows.map(window => window.window), ["weekly", "5h"]);
  const unsupported = await agyFixture(t, { version: "2.0.0" });
  assert.equal((await readAntigravityUsage({ env: unsupported.env, cwd: unsupported.home, now })).state, "unsupported-version");
  assert.equal((await readAntigravityUsage({ env: {}, cwd: f.home, now })).state, "not-configured");
});

test("readAntigravityUsage clamps agy 1.6.4 fractions just above 1 and keeps the no-reset rule after the clamp", async t => {
  const f = await agyFixture(t, { version: "1.6.4", groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 1.000739, reset_time: "2026-12-14T17:35:52Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 1.004674, reset_time: "2026-12-10T22:49:27Z" }] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-weekly", window: "weekly", remaining_fraction: 1.02, reset_time: null },
      { id: "3p-5h", window: "5h", remaining_fraction: 1.0, reset_time: null }] },
  ] });
  const reading = await readAntigravityUsage({ env: f.env, cwd: f.home, now });
  assert.equal(reading.state, "checked");
  assert.deepEqual(reading.gemini, { state: "reported", windows: [
    { window: "weekly", remainingFraction: 1, resetsAt: "2026-12-14T17:35:52.000Z" },
    { window: "5h", remainingFraction: 1, resetsAt: "2026-12-10T22:49:27.000Z" },
  ] });
  assert.deepEqual(reading.claudeGpt, { state: "reported", windows: [] }, "disabled 3p buckets behave as before");
  // The pacing rows show 0% used (100% left), never a negative use or 101% left.
  const none = async () => ({ state: "unavailable", reason: "stub" });
  const rows = await readProviderPacingRows({ env: f.env, cwd: f.home, now, readers: {
    claude: none, codex: none, go: none, openrouterFree: none, antigravity: async () => reading } });
  const gemini = JSON.stringify(rows).match(/"usedPercent":[^,}]+/g);
  assert.ok(gemini?.length >= 2, JSON.stringify(rows));
  for (const used of gemini) assert.equal(used, '"usedPercent":0');
  const odd = await agyFixture(t, { version: "1.6.4", groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 2.5, reset_time: "2026-12-14T17:35:52Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.41, reset_time: "2026-12-10T22:49:27Z" }] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-weekly", window: "weekly", remaining_fraction: -0.1, reset_time: "2026-12-16T16:36:00Z" }] },
  ] });
  const oddReading = await readAntigravityUsage({ env: odd.env, cwd: odd.home, now });
  assert.deepEqual(oddReading.gemini.windows, [{ window: "5h", remainingFraction: 0.41, resetsAt: "2026-12-10T22:49:27.000Z" }]);
  assert.deepEqual(oddReading.claudeGpt.windows, []);
});

test("readAntigravityUsage skips disabled buckets but keeps the rest of the pool and the other pool (#441)", async t => {
  // Claude/GPT 5-hour bucket is disabled; the weekly bucket and Gemini must still be reported.
  const f = await agyFixture(t, {
    groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.23, reset_time: "2026-12-14T17:35:52Z" },
        { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-12-09T03:33:53Z" },
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "1970-01-01T00:00:00Z" },
        { id: "3p-5h", window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-09T03:33:53Z", disabled: true },
      ] },
    ],
  });
  const reading = await readAntigravityUsage({ env: f.env, cwd: f.home, now });
  assert.equal(reading.state, "checked");
  // Gemini's valid figure is unaffected by the Claude pool's disabled window.
  assert.equal(reading.gemini.state, "reported");
  assert.deepEqual(reading.gemini.windows.map(window => window.window), ["weekly", "5h"]);
  // Claude/GPT keeps its weekly window; the disabled 5h window is skipped.
  assert.equal(reading.claudeGpt.state, "reported");
  assert.deepEqual(reading.claudeGpt.windows.map(window => window.window), ["weekly"]);
  assert.equal(reading.claudeGpt.windows[0].remainingFraction, 0.9);
  // A remaining_fraction reported as a string (e.g. "disabled") is likewise skipped, not fatal.
  const badFraction = await agyFixture(t, {
    groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.23, reset_time: "2026-12-14T17:35:52Z" },
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "1970-01-01T00:00:00Z" },
        { id: "3p-5h", window: "5h", remaining_fraction: "disabled", reset_time: "2026-12-09T03:33:53Z" },
      ] },
    ],
  });
  const badReading = await readAntigravityUsage({ env: badFraction.env, cwd: badFraction.home, now });
  assert.equal(badReading.state, "checked");
  assert.equal(badReading.gemini.state, "reported");
  assert.equal(badReading.claudeGpt.state, "reported");
  assert.deepEqual(badReading.claudeGpt.windows.map(window => window.window), ["weekly"]);
});

test("readAntigravityUsage keeps a fully-disabled pool reported as unknown instead of unavailable (#441)", async t => {
  // Every Claude/GPT bucket is disabled: the pool was checked but has no usable windows.
  const f = await agyFixture(t, {
    groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.23, reset_time: "2026-12-14T17:35:52Z" },
        { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-12-09T03:33:53Z" },
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "1970-01-01T00:00:00Z", disabled: true },
        { id: "3p-5h", window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-09T03:33:53Z", disabled: true },
      ] },
    ],
  });
  const reading = await readAntigravityUsage({ env: f.env, cwd: f.home, now });
  assert.equal(reading.state, "checked");
  // Gemini remains reported with its valid windows.
  assert.equal(reading.gemini.state, "reported");
  assert.deepEqual(reading.gemini.windows.map(window => window.window), ["weekly", "5h"]);
  // Claude/GPT is reported with no usable windows (unknown), not unavailable.
  assert.equal(reading.claudeGpt.state, "reported");
  assert.deepEqual(reading.claudeGpt.windows, []);

  // Through the pacing report, the fully-disabled pool is unknown, not unavailable,
  // and Gemini's valid figure still feeds the recommendation.
  const report = await readProviderPacing({
    env: {}, now,
    readers: {
      claude: () => ({ state: "unavailable" }),
      codex: () => ({ state: "unavailable" }),
      go: () => ({ state: "unavailable" }),
      antigravity: () => reading,
      openrouterFree: () => null,
    },
  });
  const by = Object.fromEntries(report.services.map(service => [service.service, service]));
  // Gemini's valid figure is still measured by pacing (state reported; action depends on usage).
  assert.equal(by["antigravity-gemini"].state, "reported");
  assert.ok(by["antigravity-gemini"].primary != null);
  assert.equal(by["antigravity-claude-gpt"].state, "reported");
  assert.equal(by["antigravity-claude-gpt"].action, "unknown");
  assert.equal(by["antigravity-claude-gpt"].eligible, false);
  // Gemini is measured and eligible if its headroom allows; Claude/GPT unknown is never recommended.
  assert.notEqual(report.recommendations.FRONTIER.service, "antigravity-claude-gpt");
});

test("readProviderPacing assembles all five rows; unknown stays distinct from zero", async () => {
  const report = await readProviderPacing({
    env: {}, now,
    readers: {
      claude: () => parseClaudeUsage(claudeEnvelope, NOW),
      codex: () => ({ state: "reported", observedAt: "2026-12-08T22:28:35.096Z", source: "fixture-session.jsonl",
        primary: { usedPercent: 57, windowMinutes: 10080, resetsAt: new Date(NOW + 0.54 * WEEK).toISOString() }, secondary: null }),
      go: () => ({ checkedAt: new Date(NOW).toISOString(), windows: {
        rolling: { usedPercent: 33, remainingPercent: 67, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
        weekly: { usedPercent: 10, remainingPercent: 90, resetsAt: new Date(NOW + 0.30 * WEEK).toISOString() },
        monthly: { usedPercent: 27, remainingPercent: 73, resetsAt: "2026-12-18T00:00:00Z" } } }),
      antigravity: () => ({ state: "checked", checkedAt: new Date(NOW).toISOString(),
        gemini: { state: "reported", windows: [
          { window: "weekly", remainingFraction: 0.23, resetsAt: new Date(NOW + 0.83 * WEEK).toISOString() },
          { window: "5h", remainingFraction: 1, resetsAt: new Date(NOW + 4 * HOUR).toISOString() }] },
        claudeGpt: { state: "unavailable" } }),
      openrouterFree: () => null,
    },
  });
  assert.equal(report.version, 1);
  assert.equal(report.services.length, 6);
  const by = Object.fromEntries(report.services.map(service => [service.service, service]));
  assert.equal(by.claude.primary.u, 0.53);
  assert.equal(by.claude.short.u, 0.13);
  assert.deepEqual(by.claude.extraWindows.map(({ name, u, resetsAt }) => ({ name, u, resetsAt })),
    [{ name: "weekly (Fable)", u: 0.6, resetsAt: "2026-12-10T08:59:00.000Z" }]);
  assert.ok(by.claude.extraWindows[0].h != null, "model-scoped windows are paced too, though not binding");
  assert.equal(by.codex.short, null);
  assert.equal(by["opencode-go"].primary.window, "monthly");
  assert.equal(by["antigravity-gemini"].primary.u, 0.77);
  assert.equal(by["antigravity-claude-gpt"].state, "unavailable");
  assert.equal(by["antigravity-claude-gpt"].primary, null);
  assert.equal(report.recommendations.MID.service, "opencode-go");
  assert.equal(report.recommendations.FRONTIER.service, "claude");
  assert.ok(report.services.every(service => service.provenance.length > 0));
});

test("CLI --json and table work end to end with fixture readers on PATH", async t => {
  const home = await mkdtemp(join(tmpdir(), "pacing-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const binDir = join(home, "bin");
  await mkdir(binDir);
  await writeFile(join(binDir, "claude"), `#!${process.execPath}\nconsole.log(${JSON.stringify(claudeEnvelope)});\n`, { mode: 0o700 });
  const sessions = join(home, "codex/sessions/2026/12/08");
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, "rollout-fixture.jsonl"), codexEvent("2026-12-08T22:28:35.096Z",
    { used_percent: 57, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 3 * 24 * 3600 }, null) + "\n");
  const agy = await agyFixture(t);
  const env = { PATH: binDir + ":/usr/bin:/bin", HOME: home, CODEX_HOME: join(home, "codex"),
    DESK_ANTIGRAVITY_CLI: agy.env.DESK_ANTIGRAVITY_CLI, XDG_CONFIG_HOME: join(home, "absent"),
    XDG_DATA_HOME: join(home, "absent"), PI_CODING_AGENT_DIR: join(home, "absent") };
  const json = await exec(process.execPath, [cli, "--json"], { env, cwd: home });
  const report = JSON.parse(json.stdout);
  assert.equal(report.version, 1);
  assert.equal(report.services.length, 6);
  assert.equal(report.services.find(service => service.service === "claude").primary.u, 0.53);
  assert.equal(report.services.find(service => service.service === "opencode-go").state, "unavailable");
  const table = await exec(process.execPath, [cli], { env, cwd: home });
  assert.match(table.stdout, /Provider pacing/);
  assert.match(table.stdout, /Unknown is not zero/);
  assert.match(table.stdout, /FREE: free-roster/);
  // #427, owner [explicit-time-zones]: a RESETS column in ISO 8601 UTC with Z,
  // and every printed reset time carries that zone.
  assert.match(table.stdout, /\bRESETS\b/);
  const claudeLine = table.stdout.split("\n").find(line => line.startsWith("Claude"));
  assert.match(claudeLine, / \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /);
  for (const match of table.stdout.matchAll(/resets (\S+)/g)) assert.match(match[1], /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ|unknown)$/);
  const help = await exec(process.execPath, [cli, "--help"], { env });
  assert.match(help.stdout, /Usage/);
  await assert.rejects(exec(process.execPath, [cli, "--bogus"], { env }), error => error.code === 2);
});