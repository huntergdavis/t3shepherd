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
//     "resetText":"Resets in 162h53m","source":"agent refusal"}]}
// Only the reset fragment is kept, never the full provider message, which may
// carry account details. One record per service; the later reset wins.

const UNIT_MS = { d: 24 * 3600 * 1000, h: 3600 * 1000, m: 60 * 1000, s: 1000 };
const isoZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

// Parse a provider refusal message. Returns { resetText, resetsAt } with an
// ISO UTC time, or null when the message names no quota reset.
export function parseQuotaRefusal(message, observedAtMs) {
  const text = String(message ?? "");
  if (!/quota|limit/i.test(text)) return null;
  const match = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text);
  if (!match || !Number.isFinite(observedAtMs)) return null;
  let ms = 0;
  for (const [, count, unit] of match[1].matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(count) * UNIT_MS[unit.toLowerCase()];
  if (!(ms > 0)) return null;
  return { resetText: match[0].trim(), resetsAt: new Date(observedAtMs + ms).toISOString() };
}

function validRecord(record) {
  return record && typeof record.service === "string" && isoZ.test(record.resetsAt ?? "") &&
    Number.isFinite(Date.parse(record.resetsAt)) && (record.observedAt == null || isoZ.test(record.observedAt));
}

// Active refusals by service at `nowMs`. A missing or unreadable file means
// none; expired and malformed records are ignored.
export async function readQuotaRefusals(path, nowMs, { read = readFile } = {}) {
  if (!path || !isAbsolute(path)) return {};
  let data;
  try { data = JSON.parse(await read(path, "utf8")); } catch { return {}; }
  const active = {};
  for (const record of Array.isArray(data?.refusals) ? data.refusals : []) {
    if (!validRecord(record) || Date.parse(record.resetsAt) <= nowMs) continue;
    const kept = active[record.service];
    if (!kept || Date.parse(record.resetsAt) > Date.parse(kept.resetsAt))
      active[record.service] = { observedAt: record.observedAt ?? null, resetsAt: record.resetsAt,
        ...(record.resetText ? { resetText: String(record.resetText).slice(0, 40) } : {}), source: "agent refusal" };
  }
  return active;
}

// Add one refusal, drop expired records, write atomically.
export async function recordQuotaRefusal(path, record, nowMs) {
  if (!path || !isAbsolute(path)) throw new Error("PROVIDER_PACING_REFUSALS must be an absolute path.");
  if (!validRecord(record)) throw new Error("A refusal needs a service and an ISO UTC (Z) resetsAt.");
  if (Date.parse(record.resetsAt) <= nowMs) throw new Error("resetsAt is not in the future.");
  const active = await readQuotaRefusals(path, nowMs);
  const kept = active[record.service];
  if (!kept || Date.parse(record.resetsAt) > Date.parse(kept.resetsAt))
    active[record.service] = { observedAt: record.observedAt ?? new Date(nowMs).toISOString(), resetsAt: record.resetsAt,
      ...(record.resetText ? { resetText: record.resetText } : {}), source: "agent refusal" };
  const refusals = Object.entries(active).sort(([a], [b]) => a < b ? -1 : 1).map(([service, value]) => ({ service, ...value }));
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".tmp-" + process.pid;
  await writeFile(temporary, JSON.stringify({ version: 1, refusals }) + "\n", { mode: 0o600 });
  await rename(temporary, path);
  return active[record.service];
}
