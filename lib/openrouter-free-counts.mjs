// Shared pure validation helpers for OpenRouter's daily free request counts.
// Extracted to avoid a circular import between provider-pacing.mjs and
// openrouter-free-selection.mjs.

export function nextUtcMidnight(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

export function validateOpenRouterFreeCounts(input, now = Date.now()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { used, limit, remaining, observedAt } = input;
  if (typeof observedAt !== "string") return null;
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed)) return null;
  const n = typeof now === "function" ? now() : now;
  if (!Number.isFinite(n)) return null;
  // Same UTC day only; prior/future days are invalid.
  if (new Date(observed).toISOString().slice(0, 10) !== new Date(n).toISOString().slice(0, 10)) return null;
  if (observed > n) return null;
  const pacingPolicy = { staleAfterMs: 30 * 60 * 1000 };
  // staleAfterMs imported lazily? Keep constant in sync with provider-pacing.
  if (n - observed > 30 * 60 * 1000) return null;
  if (!Number.isSafeInteger(used) || used < 0) return null;
  if (!Number.isSafeInteger(limit) || limit <= 0) return null;
  if (!Number.isSafeInteger(remaining) || remaining < 0) return null;
  if (used + remaining !== limit) return null;
  return { used, limit, remaining, observedAt: new Date(observed).toISOString() };
}
