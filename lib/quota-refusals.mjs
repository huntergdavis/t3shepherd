import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

// Agent quota refusals (#431). A provider that refuses a run with a quota
// message ("Third-party quota reached ... Resets in 162h53m") is authoritative:
// its usage page may read more optimistically (agy /usage showed the weekly
// pool at 50% while the run was refused). A recorded refusal caps the named
// pacing service until its absolute reset time, then expires on its own.
//
// Record file (PROVIDER_PACING_REFUSALS, absolute path, mode 600):
//   {"version":1,"refusals":[{"service":"antigravity-claude-gpt",
//     "observedAt":"2026-12-09T21:47:00.000Z","resetsAt":"2026-12-16T16:40:00.000Z",
//     "resetText":"Resets in 162h53m","source":"agent refusal"}],
//    "clears":[{"service":"antigravity-claude-gpt","clearedAt":"2026-12-10T10:00:00.000Z",
//     "reason":"VP: pool verified usable"}]}
// Only the reset fragment is kept, never the full provider message, which may
// carry account details. Refusal records are kept until their reset (expired
// ones are dropped on write); per service the latest uncleared reset applies.
// Clear rows (VP/owner ruling, #436) are appended and never removed: a clear
// ends every refusal of that service observed at or before it.

const UNIT_MS = { d: 24 * 3600 * 1000, h: 3600 * 1000, m: 60 * 1000, s: 1000 };
// Whole units only: "3 months" or "2 weeks" match nothing (no guessed reset).
const UNIT = String.raw`(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)(?![a-z])`;
// Allow comma, space, "and", or no separator between parts ("2h30m",
// "2 hours and 3 minutes"); PART_PATTERN extracts the numeric units.
const RESET_PATTERN = new RegExp(String.raw`resets?\s+in\s+(\d+\s*` + UNIT + String.raw`(?:(?:\s+and\s+|\s*,\s*|\s+|(?=\d))\d+\s*` + UNIT + String.raw`)*)`, "i");
const PART_PATTERN = new RegExp(String.raw`(\d+)\s*` + UNIT, "gi");
const isoZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

// Parse a provider refusal message. Returns { resetText, resetsAt } with an
// ISO UTC time, or null when the message names no quota reset.
export function parseQuotaRefusal(message, observedAtMs) {
  const text = String(message ?? "");
  if (!/quota|limit/i.test(text)) return null;
  const match = RESET_PATTERN.exec(text);
  if (!match || !Number.isFinite(observedAtMs)) return null;
  let ms = 0;
  for (const [, count, unit] of match[1].matchAll(PART_PATTERN)) ms += Number(count) * UNIT_MS[unit[0].toLowerCase()];
  if (!(ms > 0)) return null;
  return { resetText: match[0].replace(/[\s,]+$/, ""), resetsAt: new Date(observedAtMs + ms).toISOString() };
}

const validTime = value => typeof value === "string" && isoZ.test(value) && Number.isFinite(Date.parse(value));

// Read side: a record needs a service and a valid reset. A missing or
// unparseable observedAt is read as unknown (null): the refusal still caps,
// counts as observed before any clear, and cannot be superseded by a reading.
function validRecord(record) {
  return Boolean(record) && typeof record.service === "string" && validTime(record.resetsAt);
}

// Active refusals by service at `nowMs`. A missing or unreadable file means
// none; expired and malformed records are ignored.
async function readFileData(path, read = readFile) {
  let data;
  try { data = JSON.parse(await read(path, "utf8")); } catch { data = null; }
  return {
    refusals: Array.isArray(data?.refusals) ? data.refusals : [],
    clears: Array.isArray(data?.clears) ? data.clears : [],
  };
}

function lastClear(clears, service) {
  let last = -Infinity;
  for (const clear of clears)
    if (clear?.service === service && validTime(clear.clearedAt)) last = Math.max(last, Date.parse(clear.clearedAt));
  return last;
}

export async function readQuotaRefusals(path, nowMs, { read = readFile } = {}) {
  if (!path || !isAbsolute(path)) return {};
  const data = await readFileData(path, read);
  const active = {};
  for (const record of data.refusals) {
    if (!validRecord(record) || Date.parse(record.resetsAt) <= nowMs) continue;
    const observedAt = validTime(record.observedAt) ? record.observedAt : null;
    const observed = observedAt ? Date.parse(observedAt) : -Infinity;
    const cleared = lastClear(data.clears, record.service);
    // No clear: the refusal applies, with or without an observation time.
    if (Number.isFinite(cleared) && observed <= cleared) continue;
    const kept = active[record.service];
    if (!kept || Date.parse(record.resetsAt) > Date.parse(kept.resetsAt))
      active[record.service] = { observedAt, resetsAt: record.resetsAt,
        ...(record.resetText ? { resetText: String(record.resetText).slice(0, 40) } : {}),
        source: record.source === "auto" ? "auto" : "agent refusal",
        ...(typeof record.runId === "string" && record.runId ? { runId: record.runId } : {}) };
  }
  return active;
}

async function writeFileData(path, nowMs, change) {
  if (!path || !isAbsolute(path)) throw new Error("PROVIDER_PACING_REFUSALS must be an absolute path.");
  const data = await readFileData(path);
  change(data);
  const refusals = data.refusals.filter(record => validRecord(record) && Date.parse(record.resetsAt) > nowMs);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".tmp-" + process.pid;
  await writeFile(temporary, JSON.stringify({ version: 1, refusals, clears: data.clears }) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

// Add one refusal, drop expired records, write atomically. Returns the refusal
// now in force for the service (a later uncleared reset may outrank this one).
export async function recordQuotaRefusal(path, record, nowMs) {
  if (!validRecord(record) || (record.observedAt != null && !validTime(record.observedAt)))
    throw new Error("A refusal needs a service and an ISO UTC (Z) resetsAt; observedAt, if given, must be ISO UTC (Z).");
  if (Date.parse(record.resetsAt) <= nowMs) throw new Error("resetsAt is not in the future.");
  await writeFileData(path, nowMs, data => data.refusals.push({ service: record.service,
    observedAt: record.observedAt ?? new Date(nowMs).toISOString(), resetsAt: record.resetsAt,
    ...(record.resetText ? { resetText: record.resetText } : {}),
    ...(typeof record.runId === "string" && record.runId ? { runId: record.runId } : {}),
    source: record.source === "auto" ? "auto" : "agent refusal" }));
  return (await readQuotaRefusals(path, nowMs))[record.service];
}

// Parse and record a refusal from raw agent output. Returns the refusal now in
// force for the service, or null when the message contains no active quota
// refusal (so callers can feed arbitrary output without pre-filtering). Only
// the reset fragment is stored, never the full message.
export async function captureQuotaRefusal(path, { service, message, observedAt, clampResetAt, source, runId }, nowMs) {
  const at = typeof observedAt === "string" && isoZ.test(observedAt) && Number.isFinite(Date.parse(observedAt))
    ? observedAt : new Date(nowMs).toISOString();
  const parsed = parseQuotaRefusal(message, Date.parse(at));
  if (!parsed) return null;
  let resetsAt = parsed.resetsAt;
  if (clampResetAt !== undefined) {
    // Auto capture: clamp to the measured window reset; no measured window => do not record.
    if (typeof clampResetAt !== "string" || !validTime(clampResetAt)) return null;
    if (Date.parse(resetsAt) > Date.parse(clampResetAt)) resetsAt = new Date(Date.parse(clampResetAt)).toISOString();
  }
  if (Date.parse(resetsAt) <= nowMs) return null;
  return recordQuotaRefusal(path, { service, observedAt: at, resetsAt, resetText: parsed.resetText, source, runId }, nowMs);
}

// Conservative mapping from a T3 run modelSelection (or thread record) to a pacing
// service name. Returns null when the provider/model is unknown so callers skip
// capture rather than capping the wrong service.
export function pacingServiceForModelSelection(selection) {
  const model = typeof selection?.model === "string" ? selection.model : "";
  const provider = typeof selection?.instanceId === "string" ? selection.instanceId
    : typeof selection?.providerInstanceId === "string" ? selection.providerInstanceId
    : typeof selection?.provider === "string" ? selection.provider : "";
  if (!model && !provider) return null;
  if (provider === "opencode-go" || /^opencode-go\//.test(model)) return "opencode-go";
  if (provider === "antigravity") {
    if (/gemini/i.test(model)) return "antigravity-gemini-pro";
    if (/claude|gpt|o[134]/i.test(model)) return "antigravity-claude-gpt";
    return null;
  }
  if (provider === "pilot-pi" || provider === "pi") {
    if (/^openai\/|(^|[-/])(codex|gpt)([-/]|$)/i.test(model)) return "codex";
    if (/^anthropic\/|claude/i.test(model)) return "claude";
    if (/gemini/i.test(model)) return "gemini";
    return null;
  }
  if (provider === "codex" || provider === "openai-codex") return "codex";
  if (provider === "claude" || provider === "anthropic") return "claude";
  if (provider === "gemini" || provider === "google") return "gemini";
  return null;
}

// Append an audited clear row (VP or owner ruling, #436). The refusal records
// stay in the file until their reset; the clear ends them.
export async function clearQuotaRefusal(path, { service, reason }, nowMs) {
  const text = String(reason ?? "").replace(/\s+/g, " ").trim();
  if (typeof service !== "string" || !service) throw new Error("A clear needs a service.");
  if (!text) throw new Error("A clear needs a --reason.");
  const clear = { service, clearedAt: new Date(nowMs).toISOString(), reason: text.slice(0, 200) };
  await writeFileData(path, nowMs, data => data.clears.push(clear));
  return clear;
}
