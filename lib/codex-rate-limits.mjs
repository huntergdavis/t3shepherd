import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Read-only Codex quota metadata: the newest `token_count` event carrying
// `rate_limits` across the most recently modified session rollouts under
// ~/.codex/sessions (or CODEX_HOME). Only quota fields are read; prompt and
// response content in the same files is never parsed or reported.

function rateWindow(raw) {
  if (!raw || !Number.isFinite(raw.used_percent) || raw.used_percent < 0 ||
    !Number.isFinite(raw.window_minutes) || raw.window_minutes <= 0) return null;
  const resetsAt = Number.isFinite(raw.resets_at) ? new Date(raw.resets_at * 1000).toISOString() : null;
  return { usedPercent: raw.used_percent, windowMinutes: raw.window_minutes, resetsAt };
}

function newestRateLimits(text, from) {
  let best = null;
  const lines = text.split("\n");
  for (let i = from; i < lines.length; i++) {
    if (!lines[i].includes('"token_count"')) continue;
    let event;
    try {
      event = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const limits = event?.payload?.type === "token_count" ? event.payload.rate_limits : null;
    const primary = rateWindow(limits?.primary);
    if (!primary) continue;
    const observedAt = Date.parse(event.timestamp ?? "");
    if (!Number.isFinite(observedAt)) continue;
    if (!best || observedAt > best.observedAt)
      best = { observedAt, primary, secondary: rateWindow(limits.secondary) };
  }
  return best;
}

async function tail(path, bytes) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    const start = Math.max(0, info.size - bytes);
    const buffer = Buffer.alloc(info.size - start);
    await file.read(buffer, 0, buffer.length, start);
    // A partial first line from the middle of the file is not parseable JSON.
    return { text: buffer.toString("utf8"), from: start === 0 ? 0 : 1 };
  } finally {
    await file.close();
  }
}

export async function readCodexRateLimits({
  codexHome, env = process.env, maxFiles = 16, maxAgeMs = 30 * 24 * 3600 * 1000, tailBytes = 1024 * 1024, now = Date.now,
} = {}) {
  const home = codexHome || env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
  const sessions = join(home, "sessions");
  const candidates = [];
  let years;
  try {
    years = await readdir(sessions);
  } catch {
    return { state: "unavailable", reason: "No Codex session directory." };
  }
  for (const year of years.filter(name => /^\d{4}$/.test(name))) {
    for (const month of (await readdir(join(sessions, year)).catch(() => [])).filter(name => /^\d{2}$/.test(name))) {
      for (const day of (await readdir(join(sessions, year, month)).catch(() => [])).filter(name => /^\d{2}$/.test(name))) {
        const dir = join(sessions, year, month, day);
        for (const name of (await readdir(dir).catch(() => [])).filter(name => /^rollout-.*\.jsonl$/.test(name))) {
          const path = join(dir, name);
          const info = await stat(path).catch(() => null);
          if (info?.isFile() && now() - info.mtimeMs <= maxAgeMs) candidates.push({ path, mtimeMs: info.mtimeMs });
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let best = null;
  for (const candidate of candidates.slice(0, maxFiles)) {
    const { text, from } = await tail(candidate.path, tailBytes).catch(() => ({ text: "", from: 0 }));
    const found = newestRateLimits(text, from);
    if (found && (!best || found.observedAt > best.observedAt)) best = { ...found, source: candidate.path };
  }
  if (!best) return { state: "unavailable", reason: "No recent Codex session reports rate_limits." };
  return {
    state: "reported", observedAt: new Date(best.observedAt).toISOString(), source: best.source,
    primary: best.primary, secondary: best.secondary,
  };
}