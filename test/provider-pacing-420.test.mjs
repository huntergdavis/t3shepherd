import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseClaudeReset, parseClaudeUsage } from "../lib/claude-usage.mjs";
import { codexUsageEndpoint, parseCodexUsage, readCodexLiveUsage } from "../lib/codex-live-usage.mjs";
import { loadPacingEnv, parsePacingEnv } from "../lib/pacing-env.mjs";
import { cachedProviderPacing, computePacing, ownerFloors, pacingPolicy, readCodexPacingUsage, readProviderPacing } from "../lib/provider-pacing.mjs";
import { alarmConditions, alarmTransitions, gatewayRefusals, runProviderAlarm } from "../lib/provider-alarm.mjs";
import { pacingCardLines } from "../public/provider-pacing-card.js";
import { main as alarmMain } from "../scripts/provider-pacing-alarm.mjs";

// Synthetic fixtures only: no live credential, endpoint or log is read here.
const NOW = Date.parse("2026-12-09T16:00:00Z");
const HOUR = 3600 * 1000, WEEK = 7 * 24 * HOUR;
const now = () => NOW;
const iso = ms => new Date(ms).toISOString();
const FAKE_TOKEN = "synthetic-access-token-not-real";

const claudeEnvelope = (weekly = "Dec 10, 12:59am (America/Los_Angeles)") => JSON.stringify({
  is_error: false, num_turns: 0, subtype: "success", local_command: "usage",
  result: "Current session: 30% used · resets Dec 9, 8:49am (America/Los_Angeles)\n" +
    "Current week (all models): 52% used · resets " + weekly + "\n",
});

const goReading = ({ weekly = 40, monthly = 30 } = {}) => ({ checkedAt: iso(NOW), windows: {
  rolling: { usedPercent: 10, remainingPercent: 90, resetsAt: iso(NOW + 2 * HOUR) },
  weekly: { usedPercent: weekly, remainingPercent: 100 - weekly, resetsAt: iso(NOW + 0.3 * WEEK) },
  monthly: { usedPercent: monthly, remainingPercent: 100 - monthly, resetsAt: "2026-12-18T16:51:57Z" },
} });

const unavailableReaders = {
  claude: () => ({ state: "unavailable", reason: "fixture" }),
  codex: () => ({ state: "unavailable", reason: "fixture" }),
  go: () => ({ unavailable: "fixture" }),
  antigravity: () => ({ state: "not-configured" }),
  openrouterFree: () => null,
};

const by = report => Object.fromEntries(report.services.map(service => [service.service, service]));

test("a frozen Codex rollout reading older than 30 minutes is stale and never recommended", async () => {
  const frozen = { state: "reported", observedAt: iso(NOW - 17 * HOUR), source: "fixture-rollout.jsonl",
    sourceKind: "rollout-fallback", fallbackReason: "No Pi Codex (ChatGPT) login.",
    primary: { usedPercent: 10, windowMinutes: 10080, resetsAt: iso(NOW + 0.2 * WEEK) }, secondary: null };
  const report = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, codex: () => frozen } });
  const codex = by(report).codex;
  assert.equal(codex.stale, true);
  assert.equal(codex.staleReason, "older than 30 minutes");
  assert.equal(codex.ageMs, 17 * HOUR);
  assert.equal(codex.action, "stale reading");
  assert.equal(codex.eligible, false);
  assert.equal(codex.sourceKind, "rollout-fallback");
  assert.equal(report.recommendations.FRONTIER.service, null);
  // The same reading 29 minutes old is fresh and, being well under pace, recommended.
  const fresh = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders,
    codex: () => ({ ...frozen, observedAt: iso(NOW - 29 * 60 * 1000) }) } });
  assert.equal(by(fresh).codex.stale, false);
  assert.equal(fresh.recommendations.FRONTIER.service, "codex");
  // No observation time at all is stale too, for every service.
  const [row] = computePacing([{ service: "claude", label: "Claude", tiers: ["FRONTIER"], provenance: "fixture", state: "reported",
    windows: [{ window: "weekly", usedPercent: 10, resetsAt: iso(NOW + 0.5 * WEEK), kind: "long" }] }], { now: NOW }).services;
  assert.equal(row.stale, true);
  assert.equal(row.staleReason, "no observation time");
  assert.equal(row.eligible, false);
});

test("an OpenCode Go weekly window at 100% blocks Go even when the monthly window is under pace", async () => {
  const report = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, go: () => goReading({ weekly: 100, monthly: 20 }) } });
  const go = by(report)["opencode-go"];
  assert.equal(go.capped, true);
  assert.equal(go.action, "capped");
  assert.equal(go.eligible, false);
  assert.equal(go.binding, "weekly");
  assert.deepEqual(go.windows.map(window => window.window), ["monthly", "weekly"]);
  assert.equal(report.recommendations.MID.service, null);
  // At 90% weekly it is reserve-only; at 20% weekly the binding window is the one with least h.
  assert.equal(by(await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders,
    go: () => goReading({ weekly: 90, monthly: 20 }) } }))["opencode-go"].action, "reserve-only");
  const ok = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, go: () => goReading({ weekly: 20, monthly: 55 }) } });
  const okGo = by(ok)["opencode-go"];
  const least = okGo.windows.reduce((a, b) => (a.h < b.h ? a : b));
  assert.equal(okGo.binding, least.name);
  assert.equal(okGo.primary.h, least.h);
});

test("final-day release is paced with r = 0 (T = e, h = e - u); 5-hour still blocks at 85%", () => {
  const row = ({ service = "claude", weekly = 90, toReset, short = 10, monthly } = {}) => ({
    service, label: service, tiers: ["FRONTIER"], provenance: "fixture", state: "reported", observedAt: iso(NOW),
    windows: [
      { window: "weekly", kind: "long", usedPercent: weekly, resetsAt: iso(NOW + toReset) },
      ...(monthly ? [{ window: "monthly", kind: "long", ...monthly }] : []),
      { window: "5h", kind: "short", usedPercent: short, resetsAt: iso(NOW + HOUR) },
    ],
  });
  const pace = input => computePacing([row(input)], { now: NOW });
  // #427: 85% weekly with 23 h to reset: released, paced with r = 0, so
  // T = e = 1 - 23/168 = 0.8631 and h = e - u = 0.0131; eligible.
  const released = pace({ weekly: 85, toReset: 23 * HOUR });
  const [claude] = released.services;
  assert.equal(claude.windows[0].released, true);
  assert.equal(claude.primary.e, 0.8631);
  assert.equal(claude.primary.T, 0.8631);
  assert.equal(claude.primary.h, 0.0131);
  assert.equal(claude.reserveOnly, false);
  assert.equal(claude.eligible, true);
  assert.equal(claude.action, "reserve released");
  assert.equal(released.recommendations.FRONTIER.service, "claude");
  // Not flat eligibility: 90% with 23 h left is over the r = 0 pace (h -0.0369),
  // and becomes eligible only as the reset nears (2 h left: T 0.9881, h +0.0881).
  const early = pace({ toReset: 23 * HOUR }).services[0];
  assert.deepEqual({ h: early.primary.h, action: early.action, eligible: early.eligible, reserveOnly: early.reserveOnly },
    { h: -0.0369, action: "over pace", eligible: false, reserveOnly: false });
  assert.equal(pace({ toReset: 2 * HOUR }).services[0].primary.h, 0.0881);
  assert.equal(pace({ toReset: 2 * HOUR }).services[0].action, "reserve released");
  // Exactly 24 h: released (inclusive). 24 h + 1 ms, and 25 h: reserve-only.
  assert.equal(pace({ weekly: 80, toReset: 24 * HOUR }).services[0].eligible, true);
  assert.equal(pace({ toReset: 24 * HOUR }).services[0].windows[0].released, true);
  for (const toReset of [24 * HOUR + 1, 25 * HOUR]) {
    const [held] = pace({ toReset }).services;
    assert.equal(held.windows[0].released, undefined);
    assert.equal(held.reserveOnly, true);
    assert.equal(held.action, "reserve-only");
    assert.equal(held.eligible, false);
  }
  // The 5-hour window still blocks at 85% inside the release.
  const [shortFull] = pace({ toReset: 2 * HOUR, short: 85 }).services;
  assert.equal(shortFull.shortBlocked, true);
  assert.equal(shortFull.action, "short-window full");
  assert.equal(shortFull.eligible, false);
  assert.equal(pace({ toReset: 2 * HOUR, short: 84 }).services[0].eligible, true);
  // 100% is still capped, and an elapsed reset is still stale.
  assert.equal(pace({ toReset: 2 * HOUR, weekly: 100 }).services[0].action, "capped");
  assert.equal(pace({ toReset: 0 }).services[0].action, "stale reading");
  // Release is per window: a monthly window outside its final day keeps its reserve.
  const [go] = computePacing([row({ service: "opencode-go", toReset: 2 * HOUR,
    monthly: { usedPercent: 90, resetsAt: iso(NOW + 9 * 24 * HOUR) } })], { now: NOW }).services;
  assert.equal(go.reserveOnly, true);
  assert.equal(go.eligible, false);
  const [goOk] = computePacing([row({ service: "opencode-go", toReset: 2 * HOUR,
    monthly: { usedPercent: 30, resetsAt: iso(NOW + 9 * 24 * HOUR) } })], { now: NOW }).services;
  assert.equal(goOk.eligible, true);
  // Go's final-day target is 0.95 × e (owner [go-floor-5pct]): 0.95 × 0.9881 = 0.9387, h 0.0387.
  assert.equal(goOk.primary.T, 0.9387);
  assert.equal(goOk.binding, "weekly", "the released weekly window (h 0.0387) still binds when it has the least headroom");
});

test("owner [go-floor-5pct]: OpenCode Go is never eligible at 95% in any window; final day lifts it only to 95%", () => {
  const goRow = ({ weekly, toReset, short = 10, monthly = 10 }) => ({
    service: "opencode-go", label: "OpenCode Go", tiers: ["MID"], provenance: "fixture", state: "reported", observedAt: iso(NOW),
    windows: [
      { window: "weekly", kind: "long", usedPercent: weekly, resetsAt: iso(NOW + toReset) },
      { window: "monthly", kind: "long", usedPercent: monthly, resetsAt: iso(NOW + 9 * 24 * HOUR) },
      { window: "5h", kind: "short", usedPercent: short, resetsAt: iso(NOW + HOUR) },
    ],
  });
  const go = input => {
    const report = computePacing([goRow(input)], { now: NOW });
    return { ...report.services[0], mid: report.recommendations.MID.service };
  };
  // Final day, 1 h to reset: e = 0.994, Go T = 0.95 × e = 0.9443.
  const at94 = go({ weekly: 94, toReset: HOUR });
  assert.equal(at94.primary.T, 0.9443);
  assert.deepEqual({ action: at94.action, eligible: at94.eligible, reserveOnly: at94.reserveOnly, mid: at94.mid },
    { action: "reserve released", eligible: true, reserveOnly: false, mid: "opencode-go" });
  // #434: at 95% or more Go is capped (owner floor), never reserve-only.
  const floor = { action: "capped (owner floor)", capped: true, ownerFloor: true, eligible: false, reserveOnly: false, mid: null };
  const pick = ({ action, capped, ownerFloor, eligible, reserveOnly, mid }) => ({ action, capped, ownerFloor, eligible, reserveOnly, mid });
  for (const weekly of [95, 99]) assert.deepEqual(pick(go({ weekly, toReset: HOUR })), floor, String(weekly));
  // Outside the final day the 85% reserve still applies to Go.
  const outside = go({ weekly: 90, toReset: 3 * 24 * HOUR });
  assert.deepEqual({ action: outside.action, eligible: outside.eligible }, { action: "reserve-only", eligible: false });
  assert.equal(go({ weekly: 94, toReset: 3 * 24 * HOUR }).action, "reserve-only");
  // Every window carries the 95% floor: weekly outside the final day, monthly, and 5-hour.
  assert.deepEqual(pick(go({ weekly: 95, toReset: 3 * 24 * HOUR })), floor);
  assert.deepEqual(pick(go({ weekly: 10, toReset: 3 * 24 * HOUR, monthly: 95 })), floor);
  assert.deepEqual(pick(go({ weekly: 10, toReset: 3 * 24 * HOUR, short: 95 })), floor);
  // Other services are unchanged: Claude at 95% weekly with 1 h left is paced with T = e and eligible.
  const [claude] = computePacing([{ ...goRow({ weekly: 95, toReset: HOUR }), service: "claude", label: "Claude", tiers: ["FRONTIER"] }],
    { now: NOW }).services;
  assert.deepEqual({ T: claude.primary.T, action: claude.action, eligible: claude.eligible },
    { T: 0.994, action: "reserve released", eligible: true });
});

test("#434: spike and override flags, or a caller's policy, never unlock OpenCode Go at its owner floor", () => {
  assert.equal(Object.isFrozen(ownerFloors), true);
  assert.equal(ownerFloors["opencode-go"], 0.95);
  const flags = { spike: true, vpFlaggedSpike: true, override: true, ownerOverride: true, limitReached: false };
  const goRow = (usedPercent, extra = {}) => ({ service: "opencode-go", label: "OpenCode Go", tiers: ["MID"], provenance: "fixture",
    state: "reported", observedAt: iso(NOW), ...extra,
    windows: [
      { window: "weekly", kind: "long", usedPercent, resetsAt: iso(NOW + HOUR) },
      { window: "monthly", kind: "long", usedPercent: 10, resetsAt: iso(NOW + 9 * 24 * HOUR) },
      { window: "5h", kind: "short", usedPercent: 10, resetsAt: iso(NOW + HOUR) },
    ] });
  const permissive = { ...pacingPolicy, serviceCeiling: { "opencode-go": 1 }, reserveOnlyAt: 1, shortWindowBlock: 1 };
  for (const policy of [pacingPolicy, permissive]) {
    for (const extra of [{}, flags]) {
      const report = computePacing([goRow(96, extra)], { now: NOW, policy });
      const [go] = report.services;
      assert.deepEqual({ action: go.action, capped: go.capped, reserveOnly: go.reserveOnly, eligible: go.eligible, mid: report.recommendations.MID.service },
        { action: "capped (owner floor)", capped: true, reserveOnly: false, eligible: false, mid: null });
    }
  }
  // The flags change nothing below the floor either: 94% on the final day stays eligible as before.
  assert.equal(computePacing([goRow(94, flags)], { now: NOW }).services[0].action, "reserve released");
});

test("#427 start-of-window allowance: pace against max(e, 1/7) weekly and max(e, 1/30) monthly", () => {
  const one = (window, usedPercent, toReset, service = "claude") => computePacing([{ service, label: service, tiers: ["FRONTIER"],
    provenance: "fixture", state: "reported", observedAt: iso(NOW),
    windows: [{ window, kind: "long", usedPercent, resetsAt: iso(NOW + toReset) }] }], { now: NOW }).services[0];
  // 1% used at e = 0, just after a weekly reset: on pace, eligible, not reserve-only; e still reads 0.
  const fresh = one("weekly", 1, WEEK);
  assert.deepEqual({ e: fresh.primary.e, T: fresh.primary.T, h: fresh.primary.h, action: fresh.action,
    eligible: fresh.eligible, reserveOnly: fresh.reserveOnly },
  { e: 0, T: 0.1214, h: 0.1114, action: "under pace", eligible: true, reserveOnly: false });
  // Boundary: on pace while u <= 0.85 / 7; over it just above.
  assert.equal(one("weekly", 12, WEEK).action, "under pace");
  assert.equal(one("weekly", 13, WEEK).action, "over pace");
  // Monthly (Dec 9 to Jan 9, 31 days): allowance 0.85 / 30 = 0.0283.
  const monthly = one("monthly", 1, Date.parse("2027-01-09T16:00:00Z") - NOW);
  assert.deepEqual({ e: monthly.primary.e, T: monthly.primary.T, action: monthly.action }, { e: 0, T: 0.0283, action: "under pace" });
  assert.equal(one("monthly", 3, Date.parse("2027-01-09T16:00:00Z") - NOW).action, "over pace");
  // Past the allowance the ordinary pace applies unchanged: e = 0.5 gives T = 0.425.
  assert.equal(one("weekly", 10, WEEK / 2).primary.T, 0.425);
  // OpenCode Go keeps the same allowance (and its 95% floor never binds this early).
  assert.equal(one("weekly", 1, WEEK, "opencode-go").action, "under pace");
});

test("display-only Claude per-model weekly windows carry the same released flag and never bind", async () => {
  const envelope = reset => JSON.stringify({ is_error: false, num_turns: 0, subtype: "success", local_command: "usage",
    result: "Current session: 30% used · resets Dec 9, 8:49am (America/Los_Angeles)\n" +
      "Current week (all models): 40% used · resets Dec 12, 1am (America/Los_Angeles)\n" +
      "Current week (Fable): 95% used · resets " + reset + " (America/Los_Angeles)\n" });
  const read = reset => readProviderPacing({ env: {}, now, readers: { ...unavailableReaders,
    claude: () => parseClaudeUsage(envelope(reset), NOW) } });
  // Model window resets in 17 h: released, paced with r = 0 (T = e 0.8988, h -0.0512); the service binds on its all-models weekly window.
  const inside = by(await read("Dec 10, 1am")).claude;
  assert.deepEqual(inside.extraWindows.map(({ name, T, h, released }) => ({ name, T, h, released })),
    [{ name: "weekly (Fable)", T: 0.8988, h: -0.0512, released: true }]);
  assert.equal(inside.binding, "weekly");
  assert.equal(inside.primary.released, undefined);
  assert.equal(inside.action, "under pace");
  // Outside its final day the model window has no flag, and still does not make the service reserve-only.
  const outside = by(await read("Dec 11, 1am")).claude;
  assert.equal(outside.extraWindows[0].released, undefined);
  assert.equal(outside.action, "under pace");
});

test("final-day release is weekly/monthly only: a daily Codex window keeps its reserve, parser to recommendation", async () => {
  const codexAt = (seconds, used = 90, after = 12 * 3600) => () => ({ ...parseCodexUsage({ rate_limit: { allowed: true,
    primary_window: { used_percent: used, limit_window_seconds: seconds, reset_after_seconds: after } } }, NOW), sourceKind: "live" });
  const read = codex => readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, codex } });
  // Daily (86400 s) at 90% with 12 h to reset: not released, reserve-only, nothing recommended.
  const daily = await read(codexAt(86400));
  const dailyRow = by(daily).codex;
  assert.equal(dailyRow.primary.window, "custom-1440m");
  assert.equal(dailyRow.primary.released, undefined);
  assert.deepEqual({ action: dailyRow.action, eligible: dailyRow.eligible, recommended: daily.recommendations.FRONTIER.service },
    { action: "reserve-only", eligible: false, recommended: null });
  // Two days and 30 days minus a minute are also custom, never released.
  for (const seconds of [2 * 86400, 30 * 86400 - 60])
    assert.equal(by(await read(codexAt(seconds))).codex.action, "reserve-only", String(seconds));
  // Calendar-month durations (28-31 days) are monthly and released in the final day; weekly too.
  for (const days of [28, 29, 30, 31]) {
    const report = await read(codexAt(days * 86400));
    const row = by(report).codex;
    assert.equal(row.primary.window, "monthly", days + " days");
    assert.equal(row.primary.released, true);
    assert.equal(row.action, "reserve released");
    assert.equal(report.recommendations.FRONTIER.service, "codex");
  }
  // Exact seconds, not rounded minutes: one second either side of a named
  // weekly or monthly duration is a custom window that keeps its reserve.
  for (const seconds of [604800 - 1, 604800 + 1, ...[28, 29, 30, 31].flatMap(days => [days * 86400 - 1, days * 86400 + 1])]) {
    const report = await read(codexAt(seconds));
    const row = by(report).codex;
    assert.equal(row.primary.window, "custom-" + seconds + "s");
    assert.equal(row.primary.released, undefined, String(seconds));
    assert.deepEqual({ action: row.action, eligible: row.eligible, recommended: report.recommendations.FRONTIER.service },
      { action: "reserve-only", eligible: false, recommended: null }, String(seconds));
  }
  // Near 5 hours: classified by duration, so still a short window that blocks at 85%.
  for (const seconds of [17999, 18000, 18001]) {
    const row = by(await read(codexAt(seconds, 90, 3600))).codex;
    assert.equal(row.short?.u, 0.9, String(seconds));
    assert.equal(row.shortBlocked, true);
    assert.equal(row.windows.length, 0);
  }
  // Rollout readings carry whole minutes only; exact month and week minutes still classify.
  for (const [windowMinutes, name] of [[43200, "monthly"], [10080, "weekly"], [43199, "custom-43199m"]]) {
    const rollout = () => ({ state: "reported", observedAt: iso(NOW), source: "fixture", sourceKind: "rollout-fallback",
      primary: { usedPercent: 90, windowMinutes, resetsAt: iso(NOW + 12 * HOUR) }, secondary: null });
    const row = by(await read(rollout)).codex;
    assert.equal(row.primary.window, name);
    assert.equal(row.action, name === "custom-43199m" ? "reserve-only" : "reserve released");
  }
  const weekly = by(await read(codexAt(604800))).codex;
  assert.equal(weekly.primary.window, "weekly");
  assert.equal(weekly.action, "reserve released");
  // A monthly window outside its final day keeps the 85% reserve.
  assert.equal(by(await read(codexAt(30 * 86400, 90, 25 * 3600))).codex.action, "reserve-only");
});

test("either missing Go long window prevents a recommendation, but a measured cap still counts", async () => {
  for (const missing of ["weekly", "monthly"]) {
    const sample = goReading({ weekly: 10, monthly: 10 });
    delete sample.windows[missing];
    const read = () => readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, go: () => sample } });
    const report = await read();
    const go = by(report)["opencode-go"];
    assert.equal(go.action, "unknown");
    assert.equal(go.binding, null);
    assert.equal(go.eligible, false);
    assert.equal(go.windows.find(window => window.window === missing).u, null);
    assert.equal(report.recommendations.MID.service, null);
    const present = missing === "weekly" ? "monthly" : "weekly";
    sample.windows[present].usedPercent = 100;
    assert.equal(by(await read())["opencode-go"].action, "capped");
  }
});

test("an elapsed Go weekly reset is stale at the exact boundary and reaches the alarm and card", async () => {
  const sample = goReading({ weekly: 10, monthly: 10 });
  sample.windows.weekly.resetsAt = iso(NOW + 1);
  const read = time => readProviderPacing({ env: {}, now: () => time,
    readers: { ...unavailableReaders, go: () => sample } });
  assert.equal((await read(NOW)).recommendations.MID.service, "opencode-go");
  for (const time of [NOW + 1, NOW + 2]) {
    const report = await read(time);
    const go = by(report)["opencode-go"];
    assert.equal(go.stale, true);
    assert.equal(go.staleReason, "weekly reset elapsed");
    assert.equal(go.action, "stale reading");
    assert.equal(report.recommendations.MID.service, null);
    assert.deepEqual(alarmConditions(report)["opencode-go"], ["stale"]);
    assert.match(pacingCardLines(report).find(({ text }) => text.startsWith("OpenCode Go")).text, /STALE.*weekly reset elapsed/);
  }
});

test("Claude with a reset time computes h, in every reset format Claude Code prints", async () => {
  const LA = "America/Los_Angeles";
  assert.equal(parseClaudeReset("Dec 10, 12:59am (" + LA + ")", NOW), "2026-12-10T08:59:00.000Z");
  assert.equal(parseClaudeReset("Dec 10, 1am (" + LA + ")", NOW), "2026-12-10T09:00:00.000Z");
  assert.equal(parseClaudeReset("Dec 10, 12pm (" + LA + ")", NOW), "2026-12-10T20:00:00.000Z");
  assert.equal(parseClaudeReset("Jan 2, 2027, 1:30am (" + LA + ")", NOW), "2027-01-02T09:30:00.000Z");
  // Time only: the next occurrence of that wall time (08:00 PST now; 8:49am is later today).
  assert.equal(parseClaudeReset("8:49am (" + LA + ")", NOW), "2026-12-09T16:49:00.000Z");
  assert.equal(parseClaudeReset("7am (" + LA + ")", NOW), "2026-12-10T15:00:00.000Z");
  assert.equal(parseClaudeReset("13:00pm (" + LA + ")", NOW), null);
  // Resets more than 24 h out, so ordinary reserve pacing applies (no final-day release).
  for (const weekly of ["Dec 11, 1am (" + LA + ")", "Dec 11, 12:59am (" + LA + ")"]) {
    const report = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders,
      claude: () => parseClaudeUsage(claudeEnvelope(weekly), NOW) } });
    const claude = by(report).claude;
    assert.equal(claude.binding, "weekly");
    assert.ok(claude.primary.resetsAt);
    for (const key of ["e", "T", "h"]) assert.equal(typeof claude.primary[key], "number", key + " computes");
    assert.equal(claude.action, "under pace");
    assert.equal(report.recommendations.FRONTIER.service, "claude");
  }
});

async function agyFixture(home, { trace = false } = {}) {
  const binary = join(home, "agy");
  const data = { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.8, reset_time: iso(NOW + 0.5 * WEEK) },
      { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: iso(NOW + 2 * HOUR) }] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: iso(NOW + 0.6 * WEEK) },
      { id: "3p-5h", window: "5h", remaining_fraction: 0.5, reset_time: iso(NOW + HOUR) }] },
  ] };
  await writeFile(binary, `#!${process.execPath}
${trace ? `const fs = require("node:fs"), inHome = name => require("node:path").join(process.env.HOME, name);
fs.appendFileSync(inHome("agy-calls"), process.argv[2] + "\\n");
if (process.argv[2] === "--print") {
  while (!fs.existsSync(inHome("agy-release"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}` : ""}
if (process.argv[2] === "--version") { console.log("1.5.26"); process.exit(); }
console.log(JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "usage", data: ${JSON.stringify(data)} } }));
`, { mode: 0o700 });
  return binary;
}

test("Antigravity rows report when configured through the shared pacing env file", async t => {
  const home = await mkdtemp(join(tmpdir(), "pacing-420-agy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const binary = await agyFixture(home);
  const file = join(home, "provider-pacing.env");
  await writeFile(file, "# comment\nDESK_ANTIGRAVITY_CLI=" + binary + "\nOPENCODE_GO_API_KEY=must-not-load\nBOGUS=1\n");
  const env = loadPacingEnv({ HOME: home, PROVIDER_PACING_ENV_FILE: file });
  assert.equal(env.DESK_ANTIGRAVITY_CLI, binary);
  assert.equal(env.OPENCODE_GO_API_KEY, undefined, "only allow-listed keys are read");
  assert.equal(env.BOGUS, undefined);
  const { antigravity: _unused, ...readers } = unavailableReaders;
  const report = await readProviderPacing({ env, cwd: home, now, readers });
  const rows = by(report);
  for (const service of ["antigravity-gemini", "antigravity-claude-gpt"]) {
    assert.equal(rows[service].state, "reported", service);
    assert.equal(rows[service].binding, "weekly");
  }
  assert.equal(rows["antigravity-gemini"].primary.u, 0.2);
  assert.equal(rows["antigravity-claude-gpt"].short.u, 0.5);
  // Unconfigured, both rows say so instead of disappearing.
  const unconfigured = await readProviderPacing({ env: { HOME: home }, cwd: home, now, readers });
  assert.equal(by(unconfigured)["antigravity-gemini"].reason, "Antigravity usage not-configured.");
  // The process environment wins over the file.
  assert.equal(loadPacingEnv({ HOME: home, PROVIDER_PACING_ENV_FILE: file, DESK_ANTIGRAVITY_CLI: "/usr/bin/x" }).DESK_ANTIGRAVITY_CLI, "/usr/bin/x");
  assert.deepEqual(parsePacingEnv("PACING_CLAUDE_CLI='/opt/claude'\nCODEX_HOME=\n"), { PACING_CLAUDE_CLI: "/opt/claude" });
});

async function piAgentDir(t, entry) {
  const dir = await mkdtemp(join(tmpdir(), "pacing-420-pi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "auth.json");
  await writeFile(file, JSON.stringify({ "openai-codex": entry, anthropic: { type: "oauth", access: "other", refresh: "other", expires: NOW + HOUR } }), { mode: 0o600 });
  return { dir, file };
}

const livePayload = {
  rate_limit: { allowed: true, limit_reached: false,
    primary_window: { used_percent: 41, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: Math.floor((NOW + HOUR) / 1000) },
    secondary_window: { used_percent: 63, limit_window_seconds: 604800, reset_after_seconds: 200000, reset_at: Math.floor((NOW + 200000 * 1000) / 1000) } },
  email: "fixture@example.invalid", plan_type: "fixture",
};

test("live Codex usage reads Pi's login in place, read-only, and never refreshes an expired one", async t => {
  const entry = { type: "oauth", access: FAKE_TOKEN, refresh: "synthetic-refresh", expires: NOW + 5 * 24 * HOUR, accountId: "acct_fixture" };
  const { dir, file } = await piAgentDir(t, entry);
  const before = { text: await readFile(file, "utf8"), mtime: (await stat(file)).mtimeMs };
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    return Response.json(livePayload);
  };
  const reading = await readCodexLiveUsage({ env: { PI_CODING_AGENT_DIR: dir }, fetcher, now });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, codexUsageEndpoint);
  assert.equal(calls[0].options.method, undefined, "GET only");
  assert.equal(calls[0].options.headers.Authorization, "Bearer " + FAKE_TOKEN);
  assert.equal(calls[0].options.headers["ChatGPT-Account-Id"], "acct_fixture");
  assert.equal(calls[0].options.redirect, "error");
  assert.ok(!JSON.stringify(calls[0].options).includes("synthetic-refresh"), "the refresh token is never sent");
  assert.deepEqual(reading, {
    state: "reported", source: "live", observedAt: iso(NOW), limitReached: false,
    primary: { usedPercent: 41, windowSeconds: 18000, windowMinutes: 300, resetsAt: iso(NOW + HOUR) },
    secondary: { usedPercent: 63, windowSeconds: 604800, windowMinutes: 10080, resetsAt: iso(NOW + 200000 * 1000) },
  });
  assert.ok(!JSON.stringify(reading).includes("example.invalid"), "account details are dropped");
  assert.equal(await readFile(file, "utf8"), before.text, "auth.json is unchanged");
  assert.equal((await stat(file)).mtimeMs, before.mtime);

  // Expired or about to expire: skipped, no request at all.
  for (const expires of [NOW - 1, NOW + 60_000, undefined]) {
    const expired = await piAgentDir(t, { ...entry, expires });
    let fetched = false;
    const skipped = await readCodexLiveUsage({ env: { PI_CODING_AGENT_DIR: expired.dir }, fetcher: async () => { fetched = true; }, now });
    assert.equal(skipped.state, "unavailable");
    assert.match(skipped.reason, /without refreshing/);
    assert.equal(fetched, false);
  }
  // Refusals and failures carry no token.
  for (const response of [new Response("{}", { status: 401 }), new Response("{}", { status: 500 })]) {
    const refused = await readCodexLiveUsage({ env: { PI_CODING_AGENT_DIR: dir }, fetcher: async () => response, now });
    assert.equal(refused.state, "unavailable");
    assert.ok(!JSON.stringify(refused).includes(FAKE_TOKEN));
  }
  const thrown = await readCodexLiveUsage({ env: { PI_CODING_AGENT_DIR: dir }, fetcher: async () => { throw new Error(FAKE_TOKEN); }, now });
  assert.ok(!JSON.stringify(thrown).includes(FAKE_TOKEN));
  assert.equal((await readCodexLiveUsage({ env: { PI_CODING_AGENT_DIR: join(dir, "absent") }, fetcher, now })).state, "unavailable");
});

test("live Codex windows are paced by kind and a reached limit caps the service", async () => {
  const live = { ...parseCodexUsage(livePayload, NOW), sourceKind: "live" };
  const report = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, codex: () => live } });
  const codex = by(report).codex;
  assert.equal(codex.binding, "weekly");
  assert.equal(codex.short.u, 0.41);
  assert.deepEqual(codex.windows.map(window => window.window), ["weekly"]);
  const capped = { ...parseCodexUsage({ rate_limit: { ...livePayload.rate_limit, allowed: false, limit_reached: true,
    secondary_window: { ...livePayload.rate_limit.secondary_window, used_percent: 100 } } }, NOW), sourceKind: "live" };
  const cappedReport = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, codex: () => capped } });
  assert.equal(by(cappedReport).codex.action, "capped");
  assert.equal(by(cappedReport).codex.eligible, false);
  assert.equal(cappedReport.recommendations.FRONTIER.service, null);
  // limit_reached alone (a window under 100%) still caps.
  const flagged = { ...live, limitReached: true };
  assert.equal(by(await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, codex: () => flagged } })).codex.capped, true);
  assert.equal(parseCodexUsage({}, NOW).state, "unavailable");
});

test("Codex honors a live cap without window metadata and never reads a rollout in its place", async () => {
  const fixtureAuth = { "openai-codex": { type: "oauth", access: FAKE_TOKEN, expires: NOW + HOUR } };
  for (const limit of [{ allowed: false }, { limit_reached: true },
    { allowed: false, limit_reached: true, primary_window: { used_percent: "unknown" } }]) {
    const codex = () => readCodexPacingUsage({ env: {}, now,
      readLive: () => readCodexLiveUsage({ env: {}, now, read: async () => JSON.stringify(fixtureAuth),
        fetcher: async () => Response.json({ rate_limit: limit }) }),
      readRollout: () => assert.fail("an affirmative refusal must not fall back"),
    });
    const reading = await codex();
    assert.equal(reading.sourceKind, "live");
    assert.equal(reading.limitReached, true);
    const report = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders, codex } });
    const row = by(report).codex;
    assert.equal(row.action, "capped");
    assert.equal(row.capped, true);
    assert.equal(row.eligible, false);
    assert.deepEqual(row.windows, []);
    assert.equal(report.recommendations.FRONTIER.service, null);
    assert.deepEqual(alarmConditions(report).codex, ["capped"]);
  }
});

test("readProviderPacing wires the clock into the default Go reader (#402)", async () => {
  const goPayload = { usage: { rolling: { percent: 10, resetsAt: "2026-12-09T18:00:00Z" }, weekly: { percent: 40, resetsAt: "2026-12-11T16:00:00Z" }, monthly: { percent: 30, resetsAt: "2026-12-18T16:51:57Z" } } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Response.json(goPayload);
  try {
    const report = await readProviderPacing({
      env: { OPENCODE_GO_API_KEY: "fixture-key" },
      now,
      readers: {
        claude: unavailableReaders.claude,
        codex: unavailableReaders.codex,
        antigravity: unavailableReaders.antigravity,
        openrouterFree: unavailableReaders.openrouterFree,
        // go intentionally omitted: exercises the default wiring.
      },
    });
    assert.equal(by(report)["opencode-go"].observedAt, iso(NOW));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const gatewayLine = (provider, status, type, message = "synthetic org detail", time = NOW) => JSON.stringify({
  time: iso(time), level: "WARN", msg: "request failed", type, status, message, provider, method: "POST",
  path: "https://gateway.invalid/v1/messages", request_id: "request-placeholder",
});

const OVERLOAD = "The inference service is overloaded. Please try again later.";
const LIMIT = "OpenCode Go usage limit reached (weekly, resets in 3h 12m). To keep going now, an owner or admin can turn on Use balance at <url> (it switches back to your Go allowance when the limit resets).";
const RETRY = "Rate limit exceeded. Please try again later.";

test("gateway overloads report without becoming limit refusals", async () => {
  const lines = [
    gatewayLine("opencode_go", 429, "rate_limit_error", OVERLOAD, NOW - 14 * 60_000),
    gatewayLine("opencode_go", 429, "rate_limit_error", OVERLOAD, NOW - 10 * 60_000),
    gatewayLine("opencode_go", 429, "rate_limit_error", OVERLOAD, NOW - 1),
    gatewayLine("opencode_go", 429, "rate_limit_error", OVERLOAD, NOW - 16 * 60_000),
    gatewayLine("opencode_go", 429, "rate_limit_error", LIMIT),
    gatewayLine("opencode_go", 429, "rate_limit_error", RETRY),
    gatewayLine("opencode_go", 400, "rate_limit_error", OVERLOAD),
    gatewayLine("opencode_go", 429, "rate_limit_error", null),
    gatewayLine("opencode_go", 429, "rate_limit_error", "unknown"),
  ];
  const report = { services: [{ service: "opencode-go", label: "OpenCode Go", state: "reported", action: "ok" }] };
  assert.deepEqual(gatewayRefusals(gatewayLine("opencode_go", 429, "rate_limit_error", LIMIT)), { "opencode-go": 1 });
  assert.deepEqual(gatewayRefusals(gatewayLine("opencode_go", 429, "rate_limit_error", RETRY)), { "opencode-go": 1 });
  assert.deepEqual(gatewayRefusals(lines.join("\n")), { "opencode-go": 5 },
    "limit, generic retry, non-429 rate_limit_error, non-string and unknown messages remain refusals");
  const result = await runProviderAlarm({ env: {}, now, deliver: false, readPacing: async () => report,
    readJournal: async () => ({ ok: true, text: lines.join("\n") }) });
  assert.deepEqual(result.conditions["opencode-go"], ["limit-refusal"], "mixed genuine limits still alarm immediately");
  assert.deepEqual(result.reports, ["Provider gateway report: opencode-go had 3 explicit inference-service overloads in the last 15 minutes."]);
  assert.doesNotMatch(result.reports.join("\n"), /request-placeholder|gateway\.invalid|3h 12m|Please try again/);

  const onlyTwo = await runProviderAlarm({ env: {}, now, deliver: false, readPacing: async () => report,
    readJournal: async () => ({ ok: true, text: lines.slice(0, 2).join("\n") }) });
  assert.deepEqual(onlyTwo.conditions["opencode-go"], []);
  assert.deepEqual(onlyTwo.reports, []);

  const outsideWindow = await runProviderAlarm({ env: {}, now, deliver: false, readPacing: async () => report,
    readJournal: async () => ({ ok: true, text: Array(3).fill(gatewayLine("opencode_go", 429, "rate_limit_error", OVERLOAD, NOW - 16 * 60_000)).join("\n") }) });
  assert.deepEqual(outsideWindow.conditions["opencode-go"], []);
  assert.deepEqual(outsideWindow.reports, []);
});

test("alarm raises at 85% in any window, on stale readings and on gateway 429s, once per state change", async t => {
  const journal = [
    gatewayLine("opencode_go", 429, "rate_limit_error"), gatewayLine("opencode_go", 429, "rate_limit_error"),
    gatewayLine("openai", 400, "invalid_request_error"), '{"msg":"REQUEST","status":429}', "not json",
  ].join("\n");
  assert.deepEqual(gatewayRefusals(journal), { "opencode-go": 2 });
  const report = await readProviderPacing({ env: {}, now, readers: {
    ...unavailableReaders,
    claude: () => parseClaudeUsage(claudeEnvelope().replace("Current session: 30%", "Current session: 86%"), NOW),
    go: () => goReading({ weekly: 100 }),
    codex: () => ({ state: "reported", observedAt: iso(NOW - 2 * HOUR), source: "fixture", sourceKind: "rollout-fallback",
      primary: { usedPercent: 50, windowMinutes: 10080, resetsAt: iso(NOW + 0.3 * WEEK) }, secondary: null }),
  } });
  const conditions = alarmConditions(report, gatewayRefusals(journal));
  assert.deepEqual(conditions.claude, ["high:5h"]);
  assert.deepEqual(conditions.codex, ["stale"]);
  assert.deepEqual(conditions["opencode-go"], ["capped", "critical:weekly", "high:weekly", "limit-refusal"]);
  assert.deepEqual(conditions["antigravity-gemini"], [], "Antigravity availability is omitted from the alarm");
  assert.deepEqual(alarmConditions({ services: [{ service: "antigravity-claude-gpt", state: "reported", stale: true }] })["antigravity-claude-gpt"], []);
  assert.deepEqual(alarmConditions({ services: [{ service: "antigravity-gemini", state: "unavailable", quotaRefusal: {} }] })["antigravity-gemini"], ["capped", "quota-refusal"], "refusals still alarm");
  assert.deepEqual(alarmTransitions(conditions, conditions), []);
  assert.deepEqual(alarmTransitions({ ...conditions, codex: [] }, conditions), [{ service: "codex", before: [], after: ["stale"] }]);

  const dir = await mkdtemp(join(tmpdir(), "pacing-420-alarm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PROVIDER_PACING_ALARM_STATE: join(dir, "state.json"), PROVIDER_PACING_ALARM_THREAD: "vp-thread-fixture",
    PROVIDER_PACING_T3_CLI: "/fixture/t3", PROVIDER_PACING_T3_HOME: "/fixture/t3-home" };
  const sent = [];
  let healthy = true;
  const run = (overrides = {}) => runProviderAlarm({ env, now, readPacing: async () => report,
    readJournal: async () => ({ ok: true, text: journal }),
    send: async delivery => { sent.push(delivery); return healthy; }, ...overrides });
  healthy = false;
  const failed = await run();
  assert.equal(failed.delivered, false);
  assert.equal(sent.length, 1);
  await assert.rejects(readFile(env.PROVIDER_PACING_ALARM_STATE, "utf8"), "failed delivery saves no state, so it retries");
  healthy = true;
  const first = await run();
  assert.equal(first.delivered, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].thread, "vp-thread-fixture");
  assert.equal(sent[1].cli, "/fixture/t3");
  assert.match(sent[1].message, /OpenCode Go · capped/);
  assert.ok(!sent[1].message.includes("synthetic org detail"), "gateway messages are never forwarded");
  const second = await run({ readJournal: async () => ({ ok: true, text: journal + "\n" + gatewayLine("opencode_go", 429, "rate_limit_error") }) });
  assert.deepEqual(second.changes, []);
  assert.equal(sent.length, 2, "additional 429s do not repeat an active alert");
  // Clearing is a state change too.
  const cleared = await run({ readJournal: async () => ({ ok: true, text: "" }) });
  assert.deepEqual(cleared.changes, [{ service: "opencode-go", before: ["capped", "critical:weekly", "high:weekly", "limit-refusal"], after: ["capped", "critical:weekly", "high:weekly"] }]);
  assert.equal(sent.length, 3);
  // Missing configuration is reported, not guessed.
  assert.equal((await runProviderAlarm({ env: {}, now, readPacing: async () => report })).configured, false);
});

test("alarm carries only confirmed Antigravity measurements through missing readings", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pacing-563-alarm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PROVIDER_PACING_ALARM_STATE: join(dir, "state.json"), PROVIDER_PACING_ALARM_THREAD: "vp-thread-fixture",
    PROVIDER_PACING_T3_CLI: "/fixture/t3" };
  const sent = [];
  const service = overrides => ({ service: "antigravity-gemini", label: "Antigravity Gemini", action: "fixture", ...overrides });
  const run = row => runProviderAlarm({ env, now, readPacing: async () => ({ services: [row] }),
    readJournal: async () => ({ ok: true, text: "" }),
    send: async delivery => { sent.push(delivery.message); return true; } });

  const high = service({ state: "reported", windows: [{ name: "weekly", u: 0.9 }] });
  assert.equal((await run(high)).delivered, true);
  assert.deepEqual((await run(service({ state: "unavailable" }))).changes, [], "missing does not send a false recovery");
  assert.deepEqual((await run(service({ state: "reported", stale: true }))).changes, [], "stale also retains the measurement");
  assert.deepEqual((await run(high)).changes, [], "the same confirmed high reading is still silent");

  const critical = service({ state: "reported", windows: [{ name: "weekly", u: 0.96 }] });
  assert.deepEqual((await run(critical)).changes, [{ service: "antigravity-gemini", before: ["high:weekly"],
    after: ["critical:weekly", "high:weekly"] }]);
  const recovered = service({ state: "reported", windows: [{ name: "weekly", u: 0.4 }] });
  assert.deepEqual((await run(recovered)).changes, [{ service: "antigravity-gemini",
    before: ["critical:weekly", "high:weekly"], after: [] }], "a readable recovery clears the carried condition");

  await run(high);
  const refusalA = await run(service({ state: "unavailable", quotaRefusal: { resetsAt: iso(NOW + HOUR) } }));
  assert.deepEqual(refusalA.conditions["antigravity-gemini"], ["capped", "high:weekly", "quota-refusal"]);
  const expired = await run(service({ state: "unavailable" }));
  assert.deepEqual(expired.conditions["antigravity-gemini"], ["high:weekly"], "expired refusal conditions are not carried");
  const refusalB = await run(service({ state: "unavailable", quotaRefusal: { resetsAt: iso(NOW + 2 * HOUR) } }));
  assert.deepEqual(refusalB.changes, [{ service: "antigravity-gemini", before: ["high:weekly"],
    after: ["capped", "high:weekly", "quota-refusal"] }], "a later refusal delivers while readings remain missing");

  const claudeEnv = { ...env, PROVIDER_PACING_ALARM_STATE: join(dir, "claude-state.json") };
  const claude = overrides => ({ service: "antigravity-claude-gpt", label: "Antigravity Claude/GPT pool", action: "fixture", ...overrides });
  const runClaude = row => runProviderAlarm({ env: claudeEnv, now, readPacing: async () => ({ services: [row] }),
    readJournal: async () => ({ ok: true, text: "" }), send: async () => true });
  await runClaude(claude({ state: "reported", short: { u: 0.9 } }));
  assert.deepEqual((await runClaude(claude({ state: "unavailable" }))).conditions["antigravity-claude-gpt"], ["high:5h"]);
  const claudeCritical = await runClaude(claude({ state: "reported", short: { u: 0.96 } }));
  assert.deepEqual(claudeCritical.changes, [{ service: "antigravity-claude-gpt", before: ["high:5h"],
    after: ["critical:5h", "high:5h"] }], "high to missing to critical is immediate");

  const cappedEnv = { ...env, PROVIDER_PACING_ALARM_STATE: join(dir, "measured-cap-state.json") };
  const runCap = row => runProviderAlarm({ env: cappedEnv, now, readPacing: async () => ({ services: [row] }),
    readJournal: async () => ({ ok: true, text: "" }), send: async () => true });
  await runCap(service({ state: "reported", capped: true }));
  assert.deepEqual((await runCap(service({ state: "unavailable" }))).conditions["antigravity-gemini"], ["capped"],
    "a measured cap without a refusal remains attributable");
});

test("alarm sends at 85% and 95% thresholds, but not between or above them", () => {
  const conditions = used => alarmConditions({ services: [{ service: "codex", state: "reported",
    windows: [{ name: "weekly", u: used / 100 }] }] }).codex;
  const sequence = [84, 86, 94, 95, 96].map(conditions);
  assert.deepEqual(sequence, [[], ["high:weekly"], ["high:weekly"],
    ["critical:weekly", "high:weekly"], ["critical:weekly", "high:weekly"]]);
  assert.deepEqual(sequence.slice(1).map((after, i) => alarmTransitions({ codex: sequence[i] }, { codex: after }).length), [1, 0, 1, 0]);
});

test("alarm CLI dry run prints the change and saves nothing", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pacing-420-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PROVIDER_PACING_ALARM_STATE: join(dir, "state.json") };
  const report = computePacing([], { now: NOW });
  report.services.push({ service: "codex", label: "Codex", state: "unavailable", action: "unavailable" },
    { service: "claude", label: "Claude", state: "reported", action: "capped", capped: true });
  const logs = [];
  t.mock.method(console, "log", line => logs.push(line));
  let sent = false;
  const code = await alarmMain(["--dry-run"], env, { now, readPacing: async () => report,
    readJournal: async () => ({ ok: true, text: Array(3).fill(gatewayLine("opencode_go", 429, "rate_limit_error", OVERLOAD)).join("\n") }),
    send: async () => { sent = true; return true; } });
  assert.equal(code, 0);
  assert.equal(sent, false);
  // #420 debounce: a first failed read is held (shown), a real limit is reported at once.
  assert.match(logs.join("\n"), /Held \(#420\): codex unavailable after a failed read since \S+Z; reported only if it persists for 5 minutes\./);
  assert.doesNotMatch(logs.join("\n"), /Codex · unavailable: ok -> unavailable/);
  assert.match(logs.join("\n"), /Claude · capped: ok -> capped/);
  assert.match(logs.join("\n"), /Provider gateway report: opencode-go had 3 explicit inference-service overloads in the last 15 minutes\./);
  await assert.rejects(readFile(env.PROVIDER_PACING_ALARM_STATE, "utf8"));
  t.mock.method(console, "error", () => {});
  assert.equal(await alarmMain([], {}, { readPacing: async () => report }), 2);
  assert.equal(await alarmMain(["--bogus"], env), 2);
});

test("desk card shows each reading's age and marks stale ones", async () => {
  const report = await readProviderPacing({ env: {}, now, readers: { ...unavailableReaders,
    go: () => goReading(),
    codex: () => ({ state: "reported", observedAt: iso(NOW - 3 * HOUR), source: "fixture", sourceKind: "rollout-fallback",
      primary: { usedPercent: 50, windowMinutes: 10080, resetsAt: iso(NOW + 0.3 * WEEK) }, secondary: null }) } });
  const lines = pacingCardLines(report).map(line => line.text);
  assert.ok(lines.some(line => /^Codex: stale reading .*STALE · Codex rollout fallback$/.test(line)), lines.join("\n"));
  assert.ok(lines.some(line => /^OpenCode Go:/.test(line)), lines.join("\n"));
  assert.ok(lines.some(line => line.startsWith("Claude (subscription): unavailable")));
  assert.match(lines.at(-2), /^Recommended: MID /);
  assert.deepEqual(pacingCardLines({ failed: true }), [{ text: "Provider pacing unavailable.", muted: true }]);

});

test("desk cache rechecks reset and exact 30-minute age boundaries, including during one in-flight refresh", async () => {
  const minute = 60_000;
  let clock = NOW, reads = 0, release;
  const rowsAt = (observedAt, reset) => [
    { service: "codex", label: "Codex", state: "reported", observedAt: iso(observedAt),
      windows: [{ window: "weekly", kind: "long", usedPercent: 10, resetsAt: iso(NOW + WEEK / 2) }] },
    { service: "claude", label: "Claude", state: "reported", observedAt: iso(observedAt),
      windows: [{ window: "weekly", kind: "long", usedPercent: 20, resetsAt: iso(reset) }] },
  ];
  const sample = cachedProviderPacing(() => new Promise(resolve => {
    reads++;
    release = resolve;
  }), () => clock, 2 * minute);
  const cached = async () => (await sample())();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const first = cached();
  await tick();
  release(rowsAt(NOW - 29 * minute, NOW + 10));
  assert.equal((await first).recommendations.FRONTIER.service, "claude");
  clock += 9;
  const duringAuth = await sample();
  assert.equal(by(duringAuth()).claude.stale, false);
  clock += 1;
  const atReset = duringAuth();
  assert.equal(by(atReset).claude.staleReason, "weekly reset elapsed");
  assert.equal(atReset.recommendations.FRONTIER.service, "codex");
  clock = NOW + minute;
  const atAgeLimit = await cached();
  assert.equal(atAgeLimit.refreshing, undefined);
  assert.equal(by(atAgeLimit).codex.ageMs, 30 * minute);
  assert.equal(atAgeLimit.recommendations.FRONTIER.service, "codex");
  clock += 1;
  assert.equal((await cached()).recommendations.FRONTIER.service, null, "stale even inside the TTL");
  clock = NOW + 3 * minute;
  for (const refreshing of await Promise.all([cached(), cached()])) {
    assert.equal(refreshing.checkedAt, iso(NOW));
    assert.equal(refreshing.refreshing, true);
    assert.equal(by(refreshing).codex.ageMs, 32 * minute);
    assert.equal(by(refreshing).codex.stale, true);
    assert.equal(refreshing.recommendations.FRONTIER.service, null);
  }
  await tick();
  assert.equal(reads, 2);
  release(rowsAt(clock, clock + HOUR));
  await tick();
  const refreshed = await cached();
  assert.equal(refreshed.checkedAt, iso(clock));
  assert.equal(by(refreshed).claude.stale, false);
  assert.equal(refreshed.recommendations.FRONTIER.service, "claude");
});

test("desk pacing route is owner-only and environment-bound, and reads no live account in a sandbox", async t => {
  const home = await mkdtemp(join(tmpdir(), "pacing-420-route-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "desk");
  await mkdir(cwd);
  const claude = join(home, "claude");
  await writeFile(claude, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(JSON.parse(claudeEnvelope())))});\n`, { mode: 0o700 });
  const agy = await agyFixture(home, { trace: true });
  const callLog = join(home, "agy-calls");
  const config = join(home, "provider-pacing.env");
  await writeFile(config, `DESK_ANTIGRAVITY_ENVIRONMENT_ID=bound\nDESK_ANTIGRAVITY_CLI=${agy}\n`);
  let environment = "foreign", afterAuth;
  const t3 = createServer((req, res) => {
    let value = { environmentId: environment };
    if (req.url === "/api/auth/session") {
      const signedIn = ["fixture=owner", "fixture=viewer"].includes(req.headers.cookie);
      value = { authenticated: signedIn, permissions: req.headers.cookie === "fixture=owner" ? ["access:write"] : [] };
      afterAuth?.();
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(value));
  }).listen(0, "127.0.0.1");
  await once(t3, "listening");
  t.after(() => { t3.closeAllConnections(); t3.close(); });
  const reserve = createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const desk = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("../", import.meta.url), stdio: "ignore",
    env: { PATH: "/usr/bin:/bin", HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"),
      PI_CODING_AGENT_DIR: join(home, "pi"), CODEX_HOME: join(home, "codex"), PACING_CLAUDE_CLI: claude,
      PROVIDER_PACING_ENV_FILE: config,
      PORT: String(port), DESK_DATA: cwd, T3_URL: "http://127.0.0.1:" + t3.address().port },
  });
  const exited = once(desk, "exit");
  t.after(async () => { desk.kill(); await exited; });
  const origin = "http://127.0.0.1:" + port;
  for (let n = 0; n < 100; n++) {
    try { await fetch(origin + "/desk/"); break; } catch { await delay(40); }
  }
  const get = role => fetch(origin + "/desk/api/provider-pacing", { headers: { cookie: "fixture=" + role } });
  assert.equal((await get("anonymous")).status, 401);
  assert.equal((await get("viewer")).status, 403);
  const assertUnbound = async () => {
    const foreign = await get("owner");
    assert.equal(foreign.status, 200);
    assert.equal(foreign.headers.get("cache-control"), "no-store");
    const { environmentId, usage } = await foreign.json();
    assert.equal(environmentId, "foreign");
    assert.equal(usage.state, "scope-unverified");
    assert.equal(usage.services, undefined);
    assert.equal(usage.checkedAt, undefined);
  };
  await assertUnbound();
  await assert.rejects(readFile(callLog, "utf8"), { code: "ENOENT" });
  environment = "bound";
  const inFlight = get("owner");
  for (let n = 0; n < 250; n++) {
    if ((await readFile(callLog, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    })).includes("--print")) break;
    await delay(20);
  }
  assert.equal(await readFile(callLog, "utf8"), "--version\n--print\n");
  environment = "foreign";
  try {
    await assertUnbound(); // no wait for, or result from, the old environment's read
  } finally {
    await writeFile(join(home, "agy-release"), "");
  }
  const lostScope = await inFlight;
  assert.equal(lostScope.status, 503);
  assert.doesNotMatch(await lostScope.text(), /"services"/);
  environment = "bound";
  const response = await get("owner");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { environmentId, usage } = await response.json();
  assert.equal(environmentId, "bound");
  const rows = by(usage);
  assert.equal(rows.claude.state, "reported");
  assert.equal(typeof rows.claude.ageMs, "number");
  assert.equal(rows.codex.state, "unavailable");
  assert.match(rows.codex.reason, /Pi login file could not be read/);
  assert.equal(rows["antigravity-gemini"].state, "reported");
  assert.equal(await readFile(callLog, "utf8"), "--version\n--print\n");
  environment = "foreign";
  await assertUnbound();
  assert.equal(await readFile(callLog, "utf8"), "--version\n--print\n");
  environment = "bound";
  const boundAgain = await (await get("owner")).json();
  assert.equal(boundAgain.usage.checkedAt, usage.checkedAt);
  assert.equal(by(boundAgain.usage)["antigravity-gemini"].state, "reported");
  let authorizations = 0;
  afterAuth = () => { if (++authorizations === 2) environment = "foreign"; };
  const switched = await get("owner");
  assert.equal(switched.status, 503);
  assert.doesNotMatch(await switched.text(), /"services"/);
  const asset = await fetch(origin + "/desk/provider-pacing-card.js");
  assert.equal(asset.status, 200);
});
