import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

// Agent quota refusals (#431, #489). Append-only JSONL store: each event is one
// line, {"kind":"refusal",...} or {"kind":"clear",...}, written with a single
// appendFile(path, line, {flag:'a'}) per event (no read-modify-write, no lock,
// no timers, never truncate or rename). Readers fold all lines in order; the
// legacy single-object line ({version:1, refusals, clears}) is folded as-is
// (no migration). An unparseable line is skipped and counted, never rewritten.
// Each append begins with '\n' so a legacy file lacking a trailing newline
// cannot glue onto the new row.
const UNIT_MS = { d: 24 * 3600 * 1000, h: 3600 * 1000, m: 60 * 1000, s: 1000 };
const UNIT = String.raw`(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)(?![a-z])`;
const RESET_PATTERN = new RegExp(String.raw`resets?\s+in\s+(\d+\s*` + UNIT + String.raw`(?:(?:\s+and\s+|\s*,\s*|\s+|(?=\d))\d+\s*` + UNIT + String.raw`)*)`, "i");
const PART_PATTERN = new RegExp(String.raw`(\d+)\s*` + UNIT, "gi");
const isoZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

function extractEpochReset(text) {
  // OpenRouter (and similar) report an absolute reset as epoch ms (or s).
  // Only accept an epoch when it is tied to reset context (no bare ids).
  const m = text.match(/(?:x[-_]?rate[-_]?limit[-_]?reset|reset(?:s)?(?:\s+at)?)[^\d]{0,12}(\d{10,13})/i);
  if (!m) return null;
  const raw = Number(m[1]);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const ms = raw < 1e12 ? raw * 1000 : raw;
  if (!Number.isFinite(ms)) return null;
  return ms;
}

function extractCount(text, name) {
  const re = new RegExp("(?:" + name + ")[^\\d]{0,12}(\\d+)", "i");
  const m = text.match(re);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

export function parseQuotaRefusal(message, observedAtMs) {
  const text = String(message ?? "");
  if (!/quota|limit/i.test(text)) return null;
  // Relative "resets in ..." form.
  const match = RESET_PATTERN.exec(text);
  if (match && Number.isFinite(observedAtMs)) {
    let ms = 0;
    for (const [, count, unit] of match[1].matchAll(PART_PATTERN)) ms += Number(count) * UNIT_MS[unit[0].toLowerCase()];
    if (ms > 0) {
      const remaining = extractCount(text, "x[-_]?rate[-_]?limit[-_]?remaining|remaining");
      const limit = extractCount(text, "x[-_]?rate[-_]?limit[-_]?limit|limit\\s*[:=]");
      return { resetText: match[0].replace(/[\s,]+$/, ""), resetsAt: new Date(observedAtMs + ms).toISOString(),
        ...(remaining !== undefined ? { remaining } : {}),
        ...(limit !== undefined ? { limit } : {}) };
    }
  }
  // Absolute epoch-ms reset form (OpenRouter free tier daily limit).
  const epochMs = extractEpochReset(text);
  const ref = Number.isFinite(observedAtMs) ? observedAtMs : Date.now();
  const ninetyDays = 90 * 24 * 3600 * 1000;
  if (epochMs != null && epochMs > ref - 60_000 && epochMs <= ref + ninetyDays) {
    const remaining = extractCount(text, "x[-_]?rate[-_]?limit[-_]?remaining|remaining");
    const limit = extractCount(text, "x[-_]?rate[-_]?limit[-_]?limit|limit\\s*[:=]");
    return { resetText: "reset " + epochMs, resetsAt: new Date(epochMs).toISOString(),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(limit !== undefined ? { limit } : {}) };
  }
  return null;
}

const validTime = value => typeof value === "string" && isoZ.test(value) && Number.isFinite(Date.parse(value));

function validRecord(record) {
  return Boolean(record) && typeof record.service === "string" && validTime(record.resetsAt);
}

async function readFileData(path, read = readFile) {
  let raw;
  try { raw = await read(path, "utf8"); } catch { return { refusals: [], clears: [], skipped: 0 }; }
  const refusals = [];
  const clears = [];
  let skipped = 0;
  for (const line of String(raw).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { skipped += 1; continue; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { skipped += 1; continue; }
    if (parsed.version === 1 && (Array.isArray(parsed.refusals) || Array.isArray(parsed.clears))) {
      for (const r of Array.isArray(parsed.refusals) ? parsed.refusals : []) {
        if (r && typeof r === "object" && !Array.isArray(r)) refusals.push({ kind: "refusal", ...r });
      }
      for (const c of Array.isArray(parsed.clears) ? parsed.clears : []) {
        if (c && typeof c === "object" && !Array.isArray(c)) clears.push({ kind: "clear", ...c });
      }
      continue;
    }
    if (parsed.kind === "refusal") { refusals.push(parsed); continue; }
    if (parsed.kind === "clear") { clears.push(parsed); continue; }
    skipped += 1;
  }
  return { refusals, clears, skipped };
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
    if (Number.isFinite(cleared) && observed <= cleared) continue;
    const kept = active[record.service];
    if (!kept || Date.parse(record.resetsAt) > Date.parse(kept.resetsAt))
      active[record.service] = { observedAt, resetsAt: record.resetsAt,
        ...(record.resetText ? { resetText: String(record.resetText).slice(0, 40) } : {}),
        source: record.source === "auto" ? "auto" : "agent refusal",
        ...(typeof record.remaining === "number" ? { remaining: record.remaining } : {}),
        ...(typeof record.limit === "number" ? { limit: record.limit } : {}),
        ...(typeof record.runId === "string" && record.runId ? { runId: record.runId } : {}) };
  }
  return active;
}

export async function readQuotaRefusalEvents(path, nowMs, { read = readFile } = {}) {
  if (!path || !isAbsolute(path)) return { refusals: [], clears: [], skipped: 0 };
  return readFileData(path, read);
}

export async function recordQuotaRefusal(path, record, nowMs) {
  if (!validRecord(record) || (record.observedAt != null && !validTime(record.observedAt)))
    throw new Error("A refusal needs a service and an ISO UTC (Z) resetsAt; observedAt, if given, must be ISO UTC (Z).");
  if (Date.parse(record.resetsAt) <= nowMs) throw new Error("resetsAt is not in the future.");
  if (!path || !isAbsolute(path)) throw new Error("PROVIDER_PACING_REFUSALS must be an absolute path.");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const observedAt = record.observedAt ?? new Date(nowMs).toISOString();
  const line = "\n" + JSON.stringify({ kind: "refusal", service: record.service, observedAt,
    resetsAt: record.resetsAt,
    ...(record.resetText ? { resetText: record.resetText } : {}),
    ...(typeof record.remaining === "number" ? { remaining: record.remaining } : {}),
    ...(typeof record.limit === "number" ? { limit: record.limit } : {}),
    ...(typeof record.runId === "string" && record.runId ? { runId: record.runId } : {}),
    source: record.source === "auto" ? "auto" : "agent refusal" }) + "\n";
  await appendFile(path, line, { flag: "a", mode: 0o600 });
  return (await readQuotaRefusals(path, nowMs))[record.service];
}

export async function captureQuotaRefusal(path, { service, message, observedAt, clampResetAt, source, runId, remaining, limit }, nowMs) {
  const at = typeof observedAt === "string" && isoZ.test(observedAt) && Number.isFinite(Date.parse(observedAt))
    ? observedAt : new Date(nowMs).toISOString();
  const parsed = parseQuotaRefusal(message, Date.parse(at));
  if (!parsed) return null;
  let resetsAt = parsed.resetsAt;
  if (clampResetAt !== undefined) {
    if (typeof clampResetAt !== "string" || !validTime(clampResetAt)) return null;
    if (Date.parse(resetsAt) > Date.parse(clampResetAt)) resetsAt = new Date(Date.parse(clampResetAt)).toISOString();
  }
  if (Date.parse(resetsAt) <= nowMs) return null;
  return recordQuotaRefusal(path, { service, observedAt: at, resetsAt, resetText: parsed.resetText, source, runId,
    ...(typeof remaining === "number" ? { remaining } : (typeof parsed.remaining === "number" ? { remaining: parsed.remaining } : {})),
    ...(typeof limit === "number" ? { limit } : (typeof parsed.limit === "number" ? { limit: parsed.limit } : {})) }, nowMs);
}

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

export async function clearQuotaRefusal(path, { service, reason }, nowMs) {
  const text = String(reason ?? "").replace(/\s+/g, " ").trim();
  if (typeof service !== "string" || !service) throw new Error("A clear needs a service.");
  if (!text) throw new Error("A clear needs a --reason.");
  if (!path || !isAbsolute(path)) throw new Error("PROVIDER_PACING_REFUSALS must be an absolute path.");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const clear = { service, clearedAt: new Date(nowMs).toISOString(), reason: text.slice(0, 200) };
  const line = "\n" + JSON.stringify({ kind: "clear", ...clear }) + "\n";
  await appendFile(path, line, { flag: "a", mode: 0o600 });
  return clear;
}
