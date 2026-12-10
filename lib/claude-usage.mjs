import { execFile } from "node:child_process";

// Read-only subscription quota from `claude -p /usage`. The command reports
// human-readable lines inside a JSON result envelope; no turn is consumed
// (num_turns must be 0). Missing or unparseable fields stay unknown, never guessed.

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// Claude Code formats a reset as "Dec 10, 12:59am (Zone)". It drops ":00" on
// the hour ("Dec 10, 1am"), adds the year when it differs from the current one
// ("Jan 2, 2027, 1:30am") and, in other views, shows only the time ("8:49am").
// All of these are read; anything else stays unknown (#420: an unread weekly
// reset left Claude's e, T and h null).
const resetPattern = /^(?:([A-Z][a-z]{2}) (\d{1,2}),(?: (\d{4}),)? )?(\d{1,2})(?::(\d{2}))?(am|pm) \(([^)]+)\)/;

// Convert a wall-clock date/time in `timeZone` to a UTC epoch. The naive
// wall time is first interpreted as UTC (`guess`); the offset actually in
// effect at that instant is then applied. This resolves the fall-back
// ambiguity (a wall time that occurs twice) to the first occurrence, i.e. the
// offset in effect at `guess`.
//
// A wall time inside the spring-forward gap (e.g. 2027-03-14 02:30
// America/Los_Angeles, which never occurs) is resolved to the pre-transition
// offset, the same offset that is in effect at the naive UTC `guess`. The
// result is therefore a valid instant whose local rendering lands after the
// transition; callers that need the exact gap handling should be aware of this.
// This keeps the conversion total and never throws for a valid time zone.
export function zonedWallTime(year, month, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month, day, hour, minute);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(guess)).map(part => [part.type, part.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour) % 24, Number(parts.minute));
  return guess - (asUtc - guess);

function zonedDate(epoch, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(epoch)).map(part => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month) - 1, day: Number(parts.day) };
}

// The usage text usually omits the year. Pick the occurrence nearest to now (a
// reset is at most one weekly window away); a reset that already passed is
// returned as-is so the pacing layer can mark the reading stale rather than
// invent one. A time-only reset is the next occurrence of that wall time.
export function parseClaudeReset(text, now = Date.now()) {
  const match = typeof text === "string" && text.trim().match(resetPattern);
  if (!match) return null;
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem, timeZone] = match;
  let hour = Number(hourText);
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  hour = hour % 12 + (meridiem === "pm" ? 12 : 0);
  const candidates = [];
  try {
    if (monthName === undefined) {
      const today = zonedDate(now, timeZone);
      for (const offset of [-1, 0, 1]) {
        const date = new Date(Date.UTC(today.year, today.month, today.day + offset));
        candidates.push(zonedWallTime(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute, timeZone));
      }
      const upcoming = candidates.filter(epoch => epoch > now).sort((a, b) => a - b)[0];
      return Number.isFinite(upcoming) ? new Date(upcoming).toISOString() : null;
    }
    const month = months.indexOf(monthName);
    const day = Number(dayText);
    if (month < 0 || day < 1 || day > 31) return null;
    const year = new Date(now).getUTCFullYear();
    for (const candidate of yearText ? [Number(yearText)] : [year - 1, year, year + 1]) {
      const epoch = zonedWallTime(candidate, month, day, hour, minute, timeZone);
      if (Number.isFinite(epoch)) candidates.push(epoch);
    }
  } catch {
    return null; // unknown time zone
  }
  const chosen = candidates.sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  return Number.isFinite(chosen) ? new Date(chosen).toISOString() : null;
}

function usedLine(text, label, now) {
  const match = text.match(new RegExp("^" + label + ": (\\d+(?:\\.\\d+)?)% used(?: · resets (.+))?$", "m"));
  if (!match) return null;
  const usedPercent = Number(match[1]);
  if (!Number.isFinite(usedPercent) || usedPercent < 0) return null;
  return { usedPercent, resetsAt: match[2] ? parseClaudeReset(match[2], now) : null };
}

export function parseClaudeUsage(envelope, now = Date.now()) {
  let result;
  try {
    result = JSON.parse(envelope);
  } catch {
    return { state: "unavailable", reason: "Claude usage did not return JSON." };
  }
  if (result?.is_error !== false || result?.num_turns !== 0 || typeof result?.result !== "string")
    return { state: "unavailable", reason: "Claude usage did not return a read-only command result." };
  const text = result.result;
  const session = usedLine(text, "Current session", now);
  const weeklyAll = usedLine(text, "Current week \\(all models\\)", now);
  if (!session && !weeklyAll)
    return { state: "unavailable", reason: "Claude usage reported no recognizable quota lines." };
  const weeklyModels = [];
  for (const match of text.matchAll(/^Current week \(([^)]+)\): (\d+(?:\.\d+)?)% used(?: · resets (.+))?$/gm)) {
    if (match[1] === "all models") continue;
    const usedPercent = Number(match[2]);
    if (Number.isFinite(usedPercent) && usedPercent >= 0)
      weeklyModels.push({ model: match[1], usedPercent, resetsAt: match[3] ? parseClaudeReset(match[3], now) : null });
  }
  return { state: "reported", checkedAt: new Date(now).toISOString(), session, weeklyAll, weeklyModels };
}

export function readClaudeUsage({ binary = "claude", timeoutMs = 30_000, now = Date.now } = {}) {
  binary ||= "claude";
  return new Promise(resolve => {
    execFile(binary, ["-p", "/usage", "--output-format", "json"],
      { timeout: timeoutMs, maxBuffer: 256 * 1024, env: { ...process.env, NO_COLOR: "1" } },
      (error, stdout) => {
        if (error) return resolve({ state: "unavailable", reason: "Claude usage command failed." });
        resolve(parseClaudeUsage(stdout, now()));
      });
  });
}