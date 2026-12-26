import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

// Provider usage alarm (#420). Raised for a service that is
//   - at or above 85% in ANY window (long, 5-hour or model-scoped),
//   - capped (at 100% or reported limit reached),
//   - stale (reading older than 30 minutes or without an observation time),
//   - unavailable (no reading at all), or
//   - refused by the provider with a 429 / rate-limit error in the gateway log
//     during the lookback, or
//   - refused by an agent with a quota message, recorded until its reset (#431).
// The VP thread is told once per state change: a message is sent only when a
// service's set of conditions differs from the last delivered set, including
// when it clears. A condition caused by a failed READ (no reading, a stale
// rollout fallback after the live read failed, an unreadable gateway log) is
// reported only when a second failed read comes at least five minutes after
// the first; a good read in between resets it, and an unreported failure
// clears silently. Real data states (limits, a provider's own old data) still
// alarm at once. Delivery reuses T3's own `t3 thread send` CLI; state is saved
// only after a successful send, so a failed delivery is retried next run.

export const alarmPolicy = Object.freeze({
  alarmAt: 0.85,
  readFailureConfirmMs: 5 * 60 * 1000,
  // A recorded first failure older than this (or dated in the future) is not
  // trusted as the first of two: the current failure becomes the first.
  readFailureMaxPendingMs: 30 * 60 * 1000,
  refusalLookbackMs: 60 * 60 * 1000,
  overloadReportLookbackMs: 15 * 60 * 1000,
  overloadReportAt: 3,
});

// GoModel provider names in the t3shepherd gateway, mapped to pacing services.
const gatewayServices = new Map([["anthropic", "claude"], ["openai", "codex"], ["opencode_go", "opencode-go"]]);

export function alarmConditions(report, refusals = {}, policy = alarmPolicy) {
  const conditions = {};
  for (const service of report?.services ?? []) {
    const set = new Set();
    const antigravity = service.service === "antigravity-gemini" || service.service === "antigravity-claude-gpt";
    if (service.state !== "reported") {
      if (!antigravity) set.add("unavailable");
    } else {
      if (service.stale && !antigravity) set.add("stale");
      if (service.capped) set.add("capped");
      const windows = [
        ...(service.windows ?? []).filter(window => !window.stale).map(window => [window.name ?? window.window, window.u]),
        ...(service.short && !service.short.stale ? [["5h", service.short.u]] : []),
        ...(service.extraWindows ?? []).map(window => [window.name, window.u]),
      ];
      for (const [name, u] of windows) if (Number.isFinite(u)) {
        if (u >= 0.95) set.add("critical:" + name);
        if (u >= policy.alarmAt) set.add("high:" + name);
      }
    }
    if (service.quotaRefusal) set.add("capped").add("quota-refusal");
    if (refusals[service.service] > 0) set.add("limit-refusal");
    conditions[service.service] = [...set].sort();
  }
  for (const [service, count] of Object.entries(refusals))
    if (count > 0 && !conditions[service]) conditions[service] = ["limit-refusal"];
  return conditions;
}

function carryMissingAntigravityConditions(previous, current, report) {
  const carried = { ...current };
  for (const service of report?.services ?? []) {
    const antigravity = service.service === "antigravity-gemini" || service.service === "antigravity-claude-gpt";
    if (!antigravity || (service.state === "reported" && !service.stale)) continue;
    const prior = previous[service.service] ?? [];
    const measured = prior.filter(condition => condition.startsWith("high:") || condition.startsWith("critical:") ||
      (condition === "capped" && !prior.includes("quota-refusal")));
    carried[service.service] = [...new Set([...measured, ...(current[service.service] ?? [])])].sort();
  }
  return carried;
}

// A condition that comes from a failed read rather than from the provider's
// data: "unavailable" (the reader returned no reading: timeout, error, no
// data), "unreadable" (the gateway journal could not be read), and "stale"
// when the live Codex read failed and only the aged rollout fallback was left
// (sourceKind "rollout-fallback"). A stale live reading (the provider's own
// observation is old, or a window's reset passed) is real data, not a failed
// read.
export function readFailureConditions(service, conditions, row) {
  return conditions.filter(condition => condition === "unavailable" || condition === "unreadable" ||
    (condition === "stale" && row?.sourceKind === "rollout-fallback"));
}
// Conditions measured from the provider's window data (not refusals).
const measuredConditions = (conditions) => conditions.filter(condition => condition.startsWith("high:") ||
  condition.startsWith("critical:") || (condition === "capped" && !conditions.includes("quota-refusal")));
const availability = condition => condition === "unavailable" || condition === "unreadable" || condition === "stale";

// Holds back read-failure conditions until confirmed. `previous` is the last
// delivered set; `pending` maps service -> { since, conditions } for a first
// failed read not yet reported; `reported` maps service -> the failed-read
// conditions that were delivered (an outage already reported is not held
// again). Version-1 state has no `reported`: a delivered "unavailable" or
// "unreadable" is always a failed read and counts; a delivered "stale" could
// be the provider's real data and does not. Returns the conditions to compare
// with `previous`, the pending map to save, and what is being held.
export function debounceReadFailures(previous = {}, current = {}, pending = {}, report = {}, now = Date.now(), policy = alarmPolicy,
  reported = {}) {
  const rows = new Map((report?.services ?? []).map(row => [row.service, row]));
  const effective = {}, nextPending = {}, held = [];
  for (const service of Object.keys(current)) {
    const failures = readFailureConditions(service, current[service] ?? [], rows.get(service));
    const before = previous[service] ?? [];
    // A failed read erases the provider's window data, so it says nothing about
    // limits already delivered: carry those (as for Antigravity) rather than
    // report them cleared. A refusal is read separately and stays as current.
    const after = failures.length ? [...new Set([...(current[service] ?? []), ...measuredConditions(before)])].sort() : current[service] ?? [];
    // Only failures that would change what was delivered need confirming.
    const fresh = failures.filter(condition => !before.includes(condition));
    const outageReported = (reported[service] ?? []).length > 0 || before.includes("unavailable") || before.includes("unreadable");
    if (!fresh.length || outageReported) { effective[service] = after; continue; }
    const since = Date.parse(pending[service]?.since ?? "");
    const trusted = Number.isFinite(since) && since <= now && now - since <= policy.readFailureMaxPendingMs;
    if (trusted && now - since >= policy.readFailureConfirmMs) { effective[service] = after; continue; }
    const first = new Date(trusted ? since : now).toISOString();
    nextPending[service] = { since: first, conditions: fresh };
    held.push({ service, conditions: fresh, since: first });
    // Real conditions go through at once; the failure is not reported yet, and
    // what was delivered about availability stays as it was (no false "ok").
    effective[service] = [...new Set([...after.filter(condition => !fresh.includes(condition)),
      ...before.filter(availability)])].sort();
  }
  return { effective, pending: nextPending, held };
}

// The failed-read conditions in a delivered set, to save as reported outages.
export function reportedReadFailures(conditions = {}, report = {}, reported = {}) {
  const rows = new Map((report?.services ?? []).map(row => [row.service, row]));
  const result = {};
  for (const [service, list] of Object.entries(conditions)) {
    const failures = list.filter(condition => readFailureConditions(service, [condition], rows.get(service)).length ||
      (reported[service] ?? []).includes(condition));
    if (failures.length) result[service] = failures;
  }
  return result;
}

export function alarmTransitions(previous = {}, current = {}) {
  const changes = [];
  for (const service of [...new Set([...Object.keys(previous), ...Object.keys(current)])].sort()) {
    const before = previous[service] ?? [], after = current[service] ?? [];
    if (before.join("|") !== after.join("|")) changes.push({ service, before, after });
  }
  return changes;
}

function describe(service, report) {
  const row = report?.services?.find(item => item.service === service);
  if (!row) return service;
  const parts = [row.label + " · " + row.action];
  if (row.primary?.u != null) parts.push((row.binding ?? row.primary.window ?? "window") + " " + Math.round(row.primary.u * 100) + "%");
  if (row.ageMs != null) parts.push("reading " + Math.round(row.ageMs / 60000) + " min old");
  if (row.quotaRefusal) parts.push("agent quota refusal until " + row.quotaRefusal.resetsAt);
  if (row.sourceKind === "rollout-fallback") parts.push("Codex rollout fallback");
  return parts.join(" · ");
}

export function alarmMessage(changes, report, refusals = {}) {
  const lines = ["Provider usage alarm (#420): state changed. Use `node scripts/provider-pacing.mjs` for the full table; " +
    "choose models from its recommendation, not by habit."];
  for (const { service, before, after } of changes) {
    lines.push("- " + describe(service, report) + ": " + (before.length ? before.join(", ") : "ok") + " -> " +
      (after.length ? after.join(", ") : "ok") +
      (refusals[service] > 0 ? " (" + refusals[service] + " gateway 429s in the last hour)" : ""));
  }
  const rec = report?.recommendations;
  if (rec) lines.push("Now recommended: MID " + (rec.MID?.service ?? "none eligible") + ", FRONTIER " +
    (rec.FRONTIER?.service ?? "none eligible") + ". Checked " + report.checkedAt + ".");
  return lines.join("\n");
}

// Count 429 / rate-limit refusals per service from GoModel's JSON log lines.
// Explicit inference-service overloads are availability noise, not evidence of
// a usage limit. Messages are inspected in place and are never retained.
function gatewayRefusalSummary(journal, now, policy) {
  const refusals = {}, recentOverloads = {};
  for (const line of String(journal).split("\n")) {
    if (!line.includes("request failed")) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.msg !== "request failed" || !(entry.status === 429 || entry.type === "rate_limit_error")) continue;
    const provider = typeof entry.provider === "string" ? entry.provider : "";
    const service = gatewayServices.get(provider) ?? (/^[a-z0-9_-]{1,40}$/.test(provider) ? "gateway:" + provider : "gateway:unknown");
    const overload = entry.status === 429 && typeof entry.message === "string" &&
      entry.message.startsWith("The inference service is overloaded");
    if (overload) {
      const time = Date.parse(entry.time);
      if (Number.isFinite(time) && time <= now && now - time <= policy.overloadReportLookbackMs)
        recentOverloads[service] = (recentOverloads[service] ?? 0) + 1;
      continue;
    }
    refusals[service] = (refusals[service] ?? 0) + 1;
  }
  const reports = Object.entries(recentOverloads).filter(([, count]) => count >= policy.overloadReportAt)
    .map(([service, count]) => "Provider gateway report: " + service + " had " + count +
      " explicit inference-service overloads in the last 15 minutes.");
  return { refusals, reports };
}

export function gatewayRefusals(journal) {
  return gatewayRefusalSummary(journal, Date.now(), alarmPolicy).refusals;
}

export function readGatewayJournal({ unit = "t3shepherd-gateway", sinceMs, run = execFile } = {}) {
  return new Promise(resolve => {
    run("/usr/bin/journalctl", ["--user", "--no-pager", "-o", "cat", "-u", unit,
      "--since=@" + Math.floor(sinceMs / 1000), "--grep=request failed", "-n", "5000"],
    { encoding: "utf8", timeout: 15_000, maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", SYSTEMD_PAGER: "cat", HOME: process.env.HOME ?? "" } },
    (error, stdout) => resolve(error && error.code !== 1 ? { ok: false } : { ok: true, text: stdout ?? "" }));
  });
}

const plainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Reads the saved alarm state. Version 1 files (conditions only) load with no
// pending failures.
export async function readAlarmStateFull(path) {
  try {
    const state = JSON.parse(await readFile(path, "utf8"));
    const conditions = plainObject(state?.conditions) ? state.conditions : {};
    const pending = {}, reported = {};
    if (plainObject(state?.pending)) for (const [service, entry] of Object.entries(state.pending))
      if (plainObject(entry) && typeof entry.since === "string" && Array.isArray(entry.conditions)) pending[service] = entry;
    if (plainObject(state?.reported)) for (const [service, list] of Object.entries(state.reported))
      if (Array.isArray(list)) reported[service] = list.filter(condition => typeof condition === "string");
    return { conditions, pending, reported };
  } catch {
    return { conditions: {}, pending: {}, reported: {} };
  }
}

export async function readAlarmState(path) {
  return (await readAlarmStateFull(path)).conditions;
}

export async function writeAlarmState(path, conditions, now, pending = {}, reported = {}) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".tmp-" + process.pid;
  const state = { version: 2, savedAt: new Date(now).toISOString(), conditions, pending, reported };
  await writeFile(temporary, JSON.stringify(state) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

export function sendThreadMessage({ cli, home, thread, message, signal, run = execFile, log = console.error }) {
  return new Promise(resolve => {
    const args = ["thread", "send", ...(home ? ["--base-dir", home] : []), thread, "-"];
    const child = run(cli, args, { encoding: "utf8", timeout: 180_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024, signal },
      error => {
        if (error) log("sendThreadMessage: " + (error.killed && error.signal === "SIGKILL"
          ? "timed out after 180 seconds." : "exited with code " + String(error.code) + "."));
        resolve(!error);
      });
    child?.stdin?.on?.("error", () => {});
    child?.stdin?.end?.(message);
  });
}

const threadPattern = /^[A-Za-z0-9:_-]{1,128}$/;

// One alarm pass. Returns what it found and whether it delivered; never throws
// for a missing reading. `deliver: false` reports without sending or saving.
export async function runProviderAlarm({ env, now = Date.now, readPacing, readJournal = readGatewayJournal,
  send = sendThreadMessage, deliver = true, policy = alarmPolicy } = {}) {
  const statePath = env.PROVIDER_PACING_ALARM_STATE;
  const thread = env.PROVIDER_PACING_ALARM_THREAD, cli = env.PROVIDER_PACING_T3_CLI, home = env.PROVIDER_PACING_T3_HOME;
  if (deliver && (!statePath || !isAbsolute(statePath) || !thread || !threadPattern.test(thread) || !cli || !isAbsolute(cli) ||
      (home && !isAbsolute(home))))
    return { configured: false, reason: "Set PROVIDER_PACING_ALARM_STATE, PROVIDER_PACING_ALARM_THREAD and PROVIDER_PACING_T3_CLI (absolute) in the pacing env file." };
  const report = await readPacing();
  const checkedAt = now();
  const journal = await readJournal({ unit: env.PROVIDER_PACING_GATEWAY_UNIT || "t3shepherd-gateway", sinceMs: checkedAt - policy.refusalLookbackMs });
  const gateway = journal.ok ? gatewayRefusalSummary(journal.text, checkedAt, policy) : { refusals: {}, reports: [] };
  const refusals = gateway.refusals;
  let current = alarmConditions(report, refusals, policy);
  if (!journal.ok) current["gateway-log"] = ["unreadable"];
  const saved = statePath && isAbsolute(statePath) ? await readAlarmStateFull(statePath) : { conditions: {}, pending: {}, reported: {} };
  const previous = saved.conditions;
  current = carryMissingAntigravityConditions(previous, current, report);
  const debounced = debounceReadFailures(previous, current, saved.pending, report, checkedAt, policy, saved.reported);
  current = debounced.effective;
  const changes = alarmTransitions(previous, current);
  const message = changes.length ? alarmMessage(changes, report, refusals) : null;
  const result = { configured: true, changes, conditions: current, message, reports: gateway.reports, held: debounced.held, delivered: false };
  if (!deliver) return result;
  if (!changes.length) {
    // Nothing to send, but a first failed read (or its reset) must be remembered.
    if (JSON.stringify(debounced.pending) !== JSON.stringify(saved.pending))
      await writeAlarmState(statePath, previous, now(), debounced.pending, saved.reported);
    return result;
  }
  const delivered = await send({ cli, home, thread, message });
  // A failed delivery saves nothing, so the whole pass is retried next run.
  if (delivered) await writeAlarmState(statePath, current, now(), debounced.pending, reportedReadFailures(current, report, saved.reported));
  return { ...result, delivered };
}
