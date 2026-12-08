import { execFile } from "node:child_process";

// Read-only subscription quota from `claude -p /usage`. The command reports
// human-readable lines inside a JSON result envelope; no turn is consumed
// (num_turns must be 0). Missing or unparseable fields stay unknown, never guessed.

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const resetPattern = /([A-Z][a-z]{2}) (\d{1,2}), (\d{1,2}):(\d{2})(am|pm) \(([^)]+)\)/;

function zonedWallTime(year, month, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month, day, hour, minute);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(guess)).map(part => [part.type, part.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour) % 24, Number(parts.minute));
  return guess - (asUtc - guess);
}

// The usage text omits the year. Pick the occurrence nearest to now (a reset
// is at most one weekly window away); a reset that already passed is returned
// as-is so the pacing layer can mark the reading stale rather than invent one.
export function parseClaudeReset(text, now = Date.now()) {
  const match = typeof text === "string" && text.match(resetPattern);
  if (!match) return null;
  const month = months.indexOf(match[1]);
  const day = Number(match[2]);
  let hour = Number(match[3]) % 12;
  if (match[5] === "pm") hour += 12;
  const minute = Number(match[4]);
  if (month < 0 || day < 1 || day > 31 || minute > 59) return null;
  const year = new Date(now).getUTCFullYear();
  const candidates = [];
  for (const candidate of [year - 1, year, year + 1]) {
    try {
      const epoch = zonedWallTime(candidate, month, day, hour, minute, match[6]);
      if (Number.isFinite(epoch)) candidates.push(epoch);
    } catch {
      return null; // unknown time zone
    }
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
  return new Promise(resolve => {
    execFile(binary, ["-p", "/usage", "--output-format", "json"],
      { timeout: timeoutMs, maxBuffer: 256 * 1024, env: { ...process.env, NO_COLOR: "1" } },
      (error, stdout) => {
        if (error) return resolve({ state: "unavailable", reason: "Claude usage command failed." });
        resolve(parseClaudeUsage(stdout, now()));
      });
  });
}