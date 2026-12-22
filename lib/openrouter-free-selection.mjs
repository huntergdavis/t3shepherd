import { validateOpenRouterFreeCounts, nextUtcMidnight } from "./openrouter-free-counts.mjs";

// Pure selector for OpenRouter's daily free request budget (slice C of #529).
// ONE named export. No I/O, credentials, routing, live probes or UI.

const HISTORY_LIMIT = 50;
const ID_RE = /^openrouter\/[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*:free$/;

function validService(service, now) {
  if (!service || typeof service !== "object" || Array.isArray(service)) return false;
  if (service.service !== "openrouter-free") return false;
  if (service.state !== "reported") return false;
  if (service.eligible !== true) return false;
  if (service.capped === true || service.stale === true) return false;
  if (service.quotaRefusal || service.refusal || service.accountRefusal) return false;
  const validated = validateOpenRouterFreeCounts(service, now);
  if (!validated || !(validated.remaining > 0)) return false;
  if (service.primary?.window !== "daily") return false;
  const reset = Date.parse(service.primary?.resetsAt);
  if (!Number.isFinite(reset) || reset !== nextUtcMidnight(now)) return false;
  return true;
}

function cooldownActive(until, now) {
  return Number.isSafeInteger(until) && until > now;
}

export function validHistoryEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const model = entry.model;
  if (typeof model !== "string" || !ID_RE.test(model)) return null;
  const requests = entry.requests;
  if (!Number.isSafeInteger(requests) || requests <= 0) return null;
  if (entry.success !== undefined && typeof entry.success !== "boolean") return null;
  return { model, requests, ...(typeof entry.success === "boolean" ? { success: entry.success } : {}) };
}

function p90NearestRank(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const rank = Math.ceil(0.9 * n);
  const index = Math.min(Math.max(rank, 1), n) - 1;
  return sorted[index];
}

export function selectOpenRouterFree({ service, roster, cooldowns, history, now: nowInput } = {}) {
  const now = Number.isFinite(nowInput) ? nowInput : Date.now();

  if (!validService(service, now)) {
    return { model: null, reason: "invalid-service", remaining: null, forecast: null, warn: false };
  }

  const remaining = service.remaining;
  const ids = Array.isArray(roster) ? roster.filter(id => typeof id === "string" && ID_RE.test(id)) : [];

  const cooldownMap = (cooldowns && typeof cooldowns === "object" && !Array.isArray(cooldowns)) ? cooldowns : {};

  const validHistory = (Array.isArray(history) ? history : []).map(validHistoryEntry).filter(Boolean);

  let model = null;
  let reason = ids.length === 0 ? "empty-roster" : "roster-exhausted";
  let excludedForecast = null;

  for (const id of ids) {
    const until = cooldownMap[id];
    if (cooldownActive(until, now)) continue;

    // Filter by candidate model BEFORE taking latest 50.
    const modelHistory = validHistory
      .filter(entry => entry.model === id)
      .slice(-HISTORY_LIMIT);

    const samples = modelHistory.map(entry => entry.requests);
    const successes = modelHistory.filter(entry => entry.success === true).length;
    const knownSuccesses = modelHistory.filter(entry => typeof entry.success === "boolean").length;
    const totalCount = modelHistory.length;
    const estimated = samples.length ? p90NearestRank(samples) : null;
    const successRate = knownSuccesses > 0 ? successes / knownSuccesses : null;
    const unknown = samples.length === 0;
    const exceeds = Number.isSafeInteger(estimated) && estimated > remaining;

    const forecast = {
      estimatedRequestsPerRun: estimated,
      samples: samples.length,
      successCount: successes,
      totalCount,
      successRate,
      unknown,
      exceedsRemaining: exceeds,
      fitsRemaining: exceeds ? false : (estimated == null ? null : estimated <= remaining),
    };

    if (exceeds) {
      excludedForecast = forecast;
      continue; // try next qualified uncooled :free
    }

    model = id;
    reason = "selected";
    return { model, reason, remaining, forecast, warn: false };
  }

  if (excludedForecast) {
    return { model: null, reason: "estimate-exceeds-remaining", remaining, forecast: excludedForecast, warn: true };
  }
  return { model: null, reason, remaining, forecast: null, warn: false };
}
