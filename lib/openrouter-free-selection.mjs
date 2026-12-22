// Pure, side-effect-free selector for OpenRouter's daily free request budget.
// Slice C of #529: given a validated OpenRouter free pacing reading, an
// ordered caller-supplied roster of tool-capable :free model IDs, per-model
// availability cooldowns, and sanitized per-run request history, choose the
// first available qualified model and forecast whether its conservative
// per-run request estimate fits the remaining daily budget.
//
// This module performs NO I/O, NO credential handling, NO routing and NO live
// probing. It only validates inputs, filters, estimates and reports. All inputs
// are treated as untrusted; only sanitized fields are returned (no input echo).

const ROBOT = "openrouter-free-selection";
const ID_RE = /^openrouter\/[^/\s]+\/[^:\s]+:free$/;

// Pacing policy mirror (no 15% reserve for OpenRouter free daily requests).
const STALE_AFTER_MS = 30 * 60 * 1000;

function isInteger(value) {
  return Number.isInteger(value);
}

function utcDay(ms) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function nextUtcMidnight(ms) {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return NaN;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

function asNow(input) {
  if (typeof input === "function") {
    const value = input();
    return Number.isFinite(value) ? value : Date.now();
  }
  if (typeof input === "number" && Number.isFinite(input)) return input;
  if (input && typeof input === "object" && Number.isFinite(input.now)) return input.now;
  return Date.now();
}

function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  }
  return undefined;
}

function cooldownUntil(value) {
  if (value == null) return NaN;
  if (typeof value === "number") return value;
  if (typeof value === "string") return Date.parse(value);
  if (typeof value === "object") {
    return cooldownUntil(
      pick(value, ["until", "cooldownUntil", "resetsAt", "resetAt", "expiresAt", "expiry", "end"])
    );
  }
  return NaN;
}

function cooldownMap(input) {
  const raw = pick(input, ["cooldowns", "cooldown", "availability", "modelCooldowns", "modelAvailability"]);
  const result = new Map();
  if (!raw) return result;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const id = pick(entry, ["model", "modelId", "id", "name"]);
      const until = cooldownUntil(pick(entry, ["until", "cooldownUntil", "resetsAt", "resetAt", "expiresAt", "expiry", "end", "value"]));
      if (typeof id === "string") result.set(id, until);
    }
    return result;
  }
  if (typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) {
      result.set(key, cooldownUntil(value));
    }
  }
  return result;
}

function rosterIds(input) {
  const raw = pick(input, ["roster", "rosterIds", "candidates", "candidateIds", "models", "qualifiedRoster", "ids"]);
  if (!Array.isArray(raw)) return [];
  return raw.filter(value => typeof value === "string");
}

function historyEntries(input) {
  const raw = pick(input, ["history", "runs", "samples", "requestHistory", "requestCounts"]);
  if (!Array.isArray(raw)) return [];
  return raw;
}

function entryModel(entry) {
  return pick(entry, ["model", "modelId", "id", "name"]);
}

function entryRequests(entry) {
  const value = pick(entry, ["requests", "requestCount", "count", "requestsPerRun", "n", "actualRequests"]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function entrySuccess(entry) {
  const raw = pick(entry, ["success", "ok", "succeeded", "passed"]);
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    if (lower === "success" || lower === "ok" || lower === "true" || lower === "passed") return true;
    if (lower === "failure" || lower === "fail" || lower === "error" || lower === "false") return false;
  }
  if (typeof raw === "number") return raw !== 0;
  return null;
}

function p90NearestRank(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const rank = Math.ceil(0.9 * n);
  const index = Math.min(Math.max(rank, 1), n) - 1;
  return sorted[index];
}

function estimateForModel(model, entries) {
  const samples = entries
    .filter(entry => entryModel(entry) === model)
    .map(entryRequests)
    .filter(value => Number.isInteger(value) && value > 0);
  const successes = entries
    .filter(entry => entryModel(entry) === model)
    .map(entrySuccess)
    .filter(value => value !== null);
  const successCount = successes.filter(Boolean).length;
  const totalCount = successes.length;
  const successRate = totalCount > 0 ? successCount / totalCount : null;
  const estimate = samples.length ? p90NearestRank(samples) : null;
  return {
    samples: samples.length,
    successCount,
    totalCount,
    successRate,
    estimatedRequestsPerRun: estimate,
    unknown: samples.length === 0,
  };
}

function validService(service, nowMs) {
  if (!service || typeof service !== "object" || Array.isArray(service)) return false;
  if (service.service !== "openrouter-free") return false;
  if (service.eligible !== true) return false;
  if (service.capped === true || service.stale === true) return false;
  if (service.quotaRefusal || service.refusal || service.accountRefusal) return false;
  const remaining = service.remaining;
  if (!Number.isInteger(remaining) || remaining <= 0) return false;
  const observed = Date.parse(service.observedAt);
  if (!Number.isFinite(observed)) return false;
  if (utcDay(observed) !== utcDay(nowMs)) return false;
  if (observed > nowMs + 60_000) return false;
  if (nowMs - observed > STALE_AFTER_MS) return false;
  const reset = Date.parse(service.primary?.resetsAt ?? service.resetsAt);
  if (!Number.isFinite(reset) || reset <= nowMs) return false;
  // next UTC midnight (allow exact next midnight; also accept any later midnight? require next)
  if (reset !== nextUtcMidnight(nowMs)) return false;
  return true;
}

function qualifiedId(id) {
  return typeof id === "string" && ID_RE.test(id);
}

export function selectOpenRouterFree(input = {}, maybeOptions = {}) {
  const options = (maybeOptions && typeof maybeOptions === "object") ? maybeOptions : {};
  const merged = (input && typeof input === "object" && !Array.isArray(input)) ? { ...input, ...options } : { ...options };
  // allow input to be the service itself? no.

  const nowMs = asNow(merged.now ?? merged.nowMs ?? merged.currentTime);
  const service = pick(merged, ["pacingService", "service", "pacing", "openrouterFree", "openrouter_free"]);
  const cooldowns = cooldownMap(merged);
  const roster = rosterIds(merged);
  const entries = historyEntries(merged);

  const remaining = (service && Number.isInteger(service.remaining)) ? service.remaining : null;

  // Validate service.
  if (!validService(service, nowMs)) {
    return {
      selected: null,
      selectedModel: null,
      model: null,
      selectedId: null,
      reason: "no-eligible-service",
      skipped: [],
      cooldownSkipped: [],
      remaining,
      estimatedRequestsPerRun: null,
      fitsRemaining: null,
      warn: false,
      warning: null,
      forecast: null,
    };
  }

  // Filter qualified IDs, preserving caller order.
  const qualified = roster.filter(qualifiedId);
  // Track bad ids? Not returned in detail; skipped only for cooldown.

  const skipped = [];
  const cooldownSkipped = [];
  let selected = null;
  for (const id of qualified) {
    const until = cooldowns.get(id);
    if (Number.isFinite(until) && until > nowMs) {
      cooldownSkipped.push(id);
      skipped.push({ id, reason: "cooldown" });
      continue;
    }
    selected = id;
    break;
  }

  if (selected === null) {
    // exhausted roster
    const reason = qualified.length === 0 ? "no-qualified-roster" : "roster-exhausted";
    return {
      selected: null,
      selectedModel: null,
      model: null,
      selectedId: null,
      reason,
      skipped,
      cooldownSkipped,
      remaining: service.remaining,
      estimatedRequestsPerRun: null,
      fitsRemaining: null,
      warn: false,
      warning: null,
      forecast: null,
    };
  }

  const forecastBase = estimateForModel(selected, entries);
  const estimate = forecastBase.estimatedRequestsPerRun;
  const exceeds = Number.isInteger(estimate) && estimate > service.remaining;
  const warn = exceeds;
  const warning = exceeds
    ? `estimated ${estimate} requests/run exceeds remaining ${service.remaining}`
    : null;

  const forecast = {
    model: selected,
    estimatedRequestsPerRun: estimate,
    samples: forecastBase.samples,
    successCount: forecastBase.successCount,
    totalCount: forecastBase.totalCount,
    successRate: forecastBase.successRate,
    unknown: forecastBase.unknown,
    exceedsRemaining: exceeds,
    fitsRemaining: exceeds ? false : (estimate == null ? null : estimate <= service.remaining),
  };

  return {
    selected,
    selectedModel: selected,
    model: selected,
    selectedId: selected,
    reason: "selected",
    skipped,
    cooldownSkipped,
    remaining: service.remaining,
    estimatedRequestsPerRun: estimate,
    fitsRemaining: forecast.fitsRemaining,
    warn,
    warning,
    forecast,
  };
}

// Aliases for likely caller/import names.
export const selectOpenRouterFreeModel = selectOpenRouterFree;
export const selectOpenRouterFreeRoster = selectOpenRouterFree;
export const select = selectOpenRouterFree;
export default selectOpenRouterFree;
