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

export async function readAlarmState(path) {
  const full = await readAlarmFullState(path);
  return full.conditions;
}

export async function readAlarmFullState(path) {
  try {
    const state = JSON.parse(await readFile(path, "utf8"));
    if (!state || typeof state.conditions !== "object" || Array.isArray(state.conditions)) return { conditions: {}, deliveryUnknown: false };
    return {
      conditions: state.conditions,
      deliveryUnknown: state.deliveryUnknown === true,
      deliveryUnknownConditions: state.deliveryUnknownConditions && typeof state.deliveryUnknownConditions === "object" && !Array.isArray(state.deliveryUnknownConditions)
        ? state.deliveryUnknownConditions : null,
    };
  } catch {
    return { conditions: {}, deliveryUnknown: false, deliveryUnknownConditions: null };
  }
}

export async function writeAlarmState(path, conditions, now, deliveryUnknown = false) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".tmp-" + process.pid;
  const payload = { version: 1, savedAt: new Date(now).toISOString(), conditions };
  if (deliveryUnknown) {
    payload.deliveryUnknown = true;
    payload.deliveryUnknownConditions = conditions;
  }
  await writeFile(temporary, JSON.stringify(payload) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

export function normalizeSendResult(result) {
  if (result === true) return { delivered: true, outcome: "delivered" };
  if (result === false || result === null || result === undefined) return { delivered: false, outcome: "failed" };
  if (typeof result === "object") {
    if (result.outcome === "unknown" || result.unknown === true || result.status === "unknown")
      return { delivered: false, outcome: "unknown", reason: result.reason ?? "ambiguous" };
    if (result.delivered === true || result.ok === true || result.status === "delivered" || result.outcome === "delivered")
      return { delivered: true, outcome: "delivered" };
    if (result.delivered === false || result.ok === false || result.status === "failed" || result.outcome === "failed")
      return { delivered: false, outcome: "failed", reason: result.reason };
  }
  return { delivered: Boolean(result), outcome: Boolean(result) ? "delivered" : "failed" };
}

export function sendThreadMessage({ cli, home, thread, message, signal, run = execFile, timeoutMs = 180_000 }) {
  return new Promise(resolve => {
    const args = ["thread", "send", ...(home ? ["--base-dir", home] : []), thread, "-"];
    let timedOut = false;
    let timer;
    const child = run(cli, args, { encoding: "utf8", timeout: 0, killSignal: "SIGKILL", maxBuffer: 256 * 1024, signal },
      (error, stdout, stderr) => {
        if (timer) clearTimeout(timer);
        if (!error) return resolve({ delivered: true, outcome: "delivered" });
        if (timedOut) return resolve({ delivered: false, outcome: "unknown", reason: "timeout" });
        if (error.code === "ETIMEDOUT") return resolve({ delivered: false, outcome: "unknown", reason: "timeout" });
        if (error.signal) return resolve({ delivered: false, outcome: "unknown", reason: "signal" });
        if (error.killed) return resolve({ delivered: false, outcome: "unknown", reason: "signal" });
        return resolve({ delivered: false, outcome: "failed", reason: "exit" });
      });
    timer = setTimeout(() => {
      timedOut = true;
      try { child?.kill?.("SIGKILL"); } catch {}
    }, timeoutMs);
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
  const journal = await readJournal({ unit: env.PROVIDER_PACING_GATEWAY_UNIT || "t3shepherd-gateway", sinceMs: now() - policy.refusalLookbackMs });
  const refusals = journal.ok ? gatewayRefusals(journal.text) : {};
  const current = alarmConditions(report, refusals, policy);
  if (!journal.ok) current["gateway-log"] = ["unreadable"];
  const fullState = statePath && isAbsolute(statePath) ? await readAlarmFullState(statePath) : { conditions: {}, deliveryUnknown: false, deliveryUnknownConditions: null };
  const previous = fullState.conditions && typeof fullState.conditions === "object" ? fullState.conditions : {};
  const changes = alarmTransitions(previous, current);
  const message = changes.length ? alarmMessage(changes, report, refusals) : null;
  // Suppress an immediate duplicate of an unknown (timeout/ambiguous) delivery.
  if (fullState.deliveryUnknown && fullState.deliveryUnknownConditions &&
      JSON.stringify(fullState.deliveryUnknownConditions) === JSON.stringify(current)) {
    if (deliver && statePath && isAbsolute(statePath)) await writeAlarmState(statePath, current, now(), false);
    return { configured: true, changes, conditions: current, message, delivered: false, suppressed: true, unknown: true };
  }
  if (!deliver || !changes.length) return { configured: true, changes, conditions: current, message, delivered: false };
  const sendResult = await send({ cli, home, thread, message });
  const normalized = normalizeSendResult(sendResult);
  const delivered = normalized.delivered;
  const unknown = normalized.outcome === "unknown";
  if (unknown) {
    if (deliver && statePath && isAbsolute(statePath)) await writeAlarmState(statePath, current, now(), true);
  } else if (delivered) {
    if (deliver && statePath && isAbsolute(statePath)) await writeAlarmState(statePath, current, now(), false);
  }
  return { configured: true, changes, conditions: current, message, delivered, unknown };
}
