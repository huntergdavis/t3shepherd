import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Live ChatGPT (Codex plan) usage for the Pi era (#420). Since agents moved to
// Pi, no Codex CLI session writes rollouts, so the rollout reader froze. This
// reads the same account's usage windows from the ChatGPT backend that the
// Codex client uses for its status display (`GET /backend-api/wham/usage`).
//
// Credential rules ([no-copied-oauth-probes]):
// - Pi's live auth.json is READ in place. It is never written, copied or moved.
// - Only the `openai-codex` entry's access token, expiry and account id are used,
//   in memory, for this one GET. The refresh token is never read into a request.
// - An expired or nearly expired token is skipped: this reader never refreshes.
// - No token, header or response body is logged, returned or put in an error.

export const codexUsageEndpoint = "https://chatgpt.com/backend-api/wham/usage";
const expiryMarginMs = 2 * 60 * 1000;

function piAuthPath(env) {
  return join(env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), ".pi", "agent"), "auth.json");
}

function usageWindow(raw, observedAt) {
  if (!raw || typeof raw !== "object") return null;
  const used = raw.used_percent, seconds = raw.limit_window_seconds;
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(seconds) || seconds <= 0) return null;
  let reset = Number.isFinite(raw.reset_at) && raw.reset_at > 0 ? raw.reset_at * 1000 : NaN;
  if (!Number.isFinite(reset) && Number.isFinite(raw.reset_after_seconds) && raw.reset_after_seconds >= 0)
    reset = observedAt + raw.reset_after_seconds * 1000;
  const resetDate = new Date(reset);
  return {
    // Keep the exact duration: classification (5h, weekly, monthly) must not
    // round a near-miss onto a named window.
    usedPercent: used, windowSeconds: seconds, windowMinutes: seconds / 60,
    resetsAt: Number.isFinite(resetDate.getTime()) ? resetDate.toISOString() : null,
  };
}

// Pure parser for the usage payload; exported for synthetic-fixture tests.
export function parseCodexUsage(payload, observedAt) {
  const limit = payload?.rate_limit;
  if (!limit || typeof limit !== "object") return { state: "unavailable", reason: "ChatGPT reported no Codex rate limit." };
  const primary = usageWindow(limit.primary_window, observedAt);
  const secondary = usageWindow(limit.secondary_window, observedAt);
  // An explicit refusal is a live observation even without a quota breakdown.
  const limitReached = limit.limit_reached === true || limit.allowed === false;
  if (!primary && !secondary && !limitReached)
    return { state: "unavailable", reason: "ChatGPT reported no usable Codex usage windows." };
  return {
    state: "reported", source: "live", observedAt: new Date(observedAt).toISOString(),
    primary: primary ?? secondary, secondary: primary ? secondary : null,
    limitReached,
  };
}

export async function readCodexLiveUsage({ env = process.env, fetcher = fetch, now = Date.now, read = readFile } = {}) {
  let entry;
  try {
    entry = JSON.parse(await read(piAuthPath(env), "utf8"))?.["openai-codex"];
  } catch {
    return { state: "unavailable", reason: "Pi login file could not be read." };
  }
  if (!entry || entry.type !== "oauth" || typeof entry.access !== "string" || !entry.access)
    return { state: "unavailable", reason: "No Pi Codex (ChatGPT) login." };
  if (!Number.isFinite(entry.expires) || entry.expires <= now() + expiryMarginMs)
    return { state: "unavailable", reason: "Pi Codex login is expired or about to expire; skipped without refreshing." };
  const headers = { Authorization: "Bearer " + entry.access, Accept: "application/json", "User-Agent": "codex-cli" };
  if (typeof entry.accountId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(entry.accountId))
    headers["ChatGPT-Account-Id"] = entry.accountId;
  let response, payload;
  try {
    response = await fetcher(codexUsageEndpoint, { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!response.ok) {
      await response.body?.cancel?.();
      if (response.status === 401 || response.status === 403)
        return { state: "unavailable", reason: "ChatGPT did not authorize the Codex usage read." };
      return { state: "unavailable", reason: "ChatGPT Codex usage request failed (HTTP " + response.status + ")." };
    }
    payload = await response.json();
  } catch {
    return { state: "unavailable", reason: "ChatGPT Codex usage could not be read." };
  }
  return parseCodexUsage(payload, now());
}
