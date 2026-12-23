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
// when it clears. Delivery reuses T3's own `t3 thread send` CLI; state is saved
// only after a successful send, so a failed delivery is retried next run.

export const alarmPolicy = Object.freeze({
  alarmAt: 0.85,
  refusalLookbackMs: 60 * 60 * 1000,
});

export const SEND_THREAD_TIMEOUT_MS = 180_000;
// One delayed resend after a send whose delivery is UNKNOWN (timeout or kill).
export const RESEND_DELAY_MS = 15 * 60 * 1000;
// Returned by sendThreadMessage when the CLI was killed or timed out: the
// message may or may not have been accepted, so it is neither success nor a
// definite failure. Callers persist it instead of retrying immediately.
export const SEND_UNKNOWN = Symbol("send-unknown");

// GoModel provider names in the t3shepherd gateway, mapped to pacing services.
const gatewayServices = new Map([["anthropic", "claude"], ["openai", "codex"], ["opencode_go", "opencode-go"]]);

export function alarmConditions(report, refusals = {}, policy = alarmPolicy) {
  const conditions = {};
  for (const service of report?.services ?? []) {
    const set = new Set();
    if (service.state !== "reported") set.add("unavailable");
    else {
      if (service.stale) set.add("stale");
      if (service.capped) set.add("capped");
      const windows = [
        ...(service.windows ?? []).filter(window => !window.stale).map(window => [window.name ?? window.window, window.u]),
        ...(service.short && !service.short.stale ? [["5h", service.short.u]] : []),
        ...(service.extraWindows ?? []).map(window => [window.name, window.u]),
      ];
      for (const [name, u] of windows) if (Number.isFinite(u) && u >= policy.alarmAt) set.add("high:" + name);
    }
    if (service.quotaRefusal) set.add("capped").add("quota-refusal");
    if (refusals[service.service] > 0) set.add("limit-refusal");
    conditions[service.service] = [...set].sort();
  }
  for (const [service, count] of Object.entries(refusals))
    if (count > 0 && !conditions[service]) conditions[service] = ["limit-refusal"];
  return conditions;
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
// Only provider, status and type are read; messages may carry account
// details and are never kept.
export function gatewayRefusals(journal) {
  const counts = {};
  for (const line of String(journal).split("\n")) {
    if (!line.includes("request failed")) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.msg !== "request failed" || !(entry.status === 429 || entry.type === "rate_limit_error")) continue;
    const provider = typeof entry.provider === "string" ? entry.provider : "";
    const service = gatewayServices.get(provider) ?? (/^[a-z0-9_-]{1,40}$/.test(provider) ? "gateway:" + provider : "gateway:unknown");
    counts[service] = (counts[service] ?? 0) + 1;
  }
  return counts;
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

const maxResendMessageLength = 64 * 1024;

function normalizePendingResend(value) {
  if (!value || !Number.isSafeInteger(value.dueAt) || value.dueAt < 0 ||
      typeof value.message !== "string" || value.message.length === 0 || value.message.length > maxResendMessageLength ||
      !Array.isArray(value.changes))
    return null;
  const changes = value.changes.filter(change => change && typeof change.service === "string" &&
    Array.isArray(change.before) && Array.isArray(change.after) &&
    [...change.before, ...change.after].every(item => typeof item === "string"))
    .map(({ service, before, after }) => ({ service, before: [...before], after: [...after] }));
  return { dueAt: value.dueAt, message: value.message, changes };
}

function normalizeAlarmState(value) {
  const conditions = value && typeof value.conditions === "object" && !Array.isArray(value.conditions) ? value.conditions : {};
  return { conditions, pendingResend: normalizePendingResend(value?.pendingResend) };
}

export async function readAlarmState(path) {
  try {
    return normalizeAlarmState(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return normalizeAlarmState(null);
  }
}

export async function writeAlarmState(path, conditions, now, pendingResend = null) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".tmp-" + process.pid;
  const record = { version: 1, savedAt: new Date(now).toISOString(), conditions };
  if (pendingResend) record.pendingResend = pendingResend;
  await writeFile(temporary, JSON.stringify(record) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

export function sendThreadMessage({ cli, home, thread, message, signal, run = execFile, timeout = SEND_THREAD_TIMEOUT_MS }) {
  return new Promise(resolve => {
    const args = ["thread", "send", ...(home ? ["--base-dir", home] : []), thread, "-"];
    const child = run(cli, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024, signal },
      error => {
        if (!error) return resolve(true);
        // A timeout or kill is ambiguous: the CLI may have accepted the message
        // before the local process died. Persist UNKNOWN instead of retrying (#550).
        const killed = error.killed === true || error.signal === "SIGKILL" || error.signal === "SIGTERM" ||
          error.code === "ETIMEDOUT";
        resolve(killed && !signal?.aborted ? SEND_UNKNOWN : false);
      });
    child?.stdin?.on?.("error", () => {});
    child?.stdin?.end?.(message);
  });
}

const threadPattern = /^[A-Za-z0-9:_-]{1,128}$/;

// One alarm pass. Returns what it found and whether it delivered; never throws
// for a missing reading. `deliver: false` reports without sending or saving.
const sameConditions = (left = [], right = []) => left.length === right.length && left.every((item, index) => item === right[index]);

export async function runProviderAlarm({ env, now = Date.now, readPacing, readJournal = readGatewayJournal,
  send = sendThreadMessage, deliver = true, policy = alarmPolicy } = {}) {
  const statePath = env.PROVIDER_PACING_ALARM_STATE;
  const thread = env.PROVIDER_PACING_ALARM_THREAD, cli = env.PROVIDER_PACING_T3_CLI, home = env.PROVIDER_PACING_T3_HOME;
  if (deliver && (!statePath || !isAbsolute(statePath) || !thread || !threadPattern.test(thread) || !cli || !isAbsolute(cli) ||
      (home && !isAbsolute(home))))
    return { configured: false, reason: "Set PROVIDER_PACING_ALARM_STATE, PROVIDER_PACING_ALARM_THREAD and PROVIDER_PACING_T3_CLI (absolute) in the pacing env file." };
  const report = await readPacing();
  const journal = await readJournal({ unit: env.PROVIDER_PACING_GATEWAY_UNIT || "t3shepherd-gateway", sinceMs: now() - policy.refusalLookbackMs });
  const refusals = journal.ok ? gatewayRefusals(journal.text) : {};
  const current = alarmConditions(report, refusals, policy);
  if (!journal.ok) current["gateway-log"] = ["unreadable"];
  const stored = statePath && isAbsolute(statePath) ? await readAlarmState(statePath) : { conditions: {}, pendingResend: null };
  const previous = stored.conditions;
  const observedAt = now();
  const changes = alarmTransitions(previous, current);
  const message = changes.length ? alarmMessage(changes, report, refusals) : null;
  if (!deliver) return { configured: true, changes, conditions: current, message, delivered: false, outcome: null };

  // An earlier send was UNKNOWN. Do not retry at once: hold new alarms too, and
  // make exactly ONE later attempt, across restarts, then stop whatever it does.
  if (stored.pendingResend) {
    const pending = stored.pendingResend;
    if (observedAt < pending.dueAt)
      return { configured: true, changes, conditions: current, message: null, delivered: false, outcome: null,
        resendPending: true, resendAt: pending.dueAt };
    const recovered = pending.changes.filter(change => sameConditions(current[change.service] ?? [], change.before))
      .map(change => change.service);
    const resendMessage = pending.message +
      "\n\nMay repeat an earlier alert (#550): the first send timed out and its delivery is unknown." +
      (recovered.length ? "\nRecovered by " + new Date(observedAt).toISOString() + ": " +
        recovered.map(service => service + " back to " + ((current[service] ?? []).join(", ") || "ok")).join("; ") + "." : "");
    const outcome = await send({ cli, home, thread, message: resendMessage });
    // This was the one resend: whatever its outcome, the alarms it carried are
    // not sent again. A condition that changed meanwhile stays pending.
    const baseline = { ...previous };
    for (const change of pending.changes) baseline[change.service] = current[change.service] ?? [];
    await writeAlarmState(statePath, baseline, observedAt, null);
    return { configured: true, changes, conditions: current, message: resendMessage,
      delivered: outcome === true, outcome, resend: true, recovered, resendPending: false, resendAt: null };
  }

  if (!changes.length) return { configured: true, changes, conditions: current, message, delivered: false, outcome: null,
    resendPending: false, resendAt: null };
  const outcome = await send({ cli, home, thread, message });
  let pendingResend = null;
  if (outcome === SEND_UNKNOWN) {
    pendingResend = { dueAt: observedAt + RESEND_DELAY_MS, message,
      changes: changes.map(({ service, before, after }) => ({ service, before: [...before], after: [...after] })) };
    await writeAlarmState(statePath, current, observedAt, pendingResend);
  } else if (outcome === true) {
    await writeAlarmState(statePath, current, observedAt, null);
  }
  return { configured: true, changes, conditions: current, message, delivered: outcome === true, outcome,
    resendPending: pendingResend !== null, resendAt: pendingResend?.dueAt ?? null };
}
