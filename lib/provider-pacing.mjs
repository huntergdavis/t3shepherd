import { readClaudeUsage } from "./claude-usage.mjs";
import { readCodexRateLimits } from "./codex-rate-limits.mjs";
import { readCodexLiveUsage } from "./codex-live-usage.mjs";
import { readOpenCodeGoUsage } from "./opencode-go-usage.mjs";
import { readAntigravityUsage } from "./antigravity-quota.mjs";
import { loadPacingEnv } from "./pacing-env.mjs";
import { validateOpenRouterFreeCounts, nextUtcMidnight, openRouterFreeStaleAfterMs } from "./openrouter-free-counts.mjs";
import { readOpenRouterFree } from "./openrouter-free.mjs";
import { selectOpenRouterFree } from "./openrouter-free-selection.mjs";
import { openrouterFreeQualifiedRoster } from "./openrouter-free-roster.mjs";
import { readOpenRouterFreeObservationContext } from "./openrouter-free-observations.mjs";
import { readQuotaRefusals } from "./quota-refusals.mjs";

// Read-only provider pacing report, implementing the owner's [provider-balancing]
// decision (2026-12-08) as recorded in model-tiers.md, "Balancing across
// services", with the #420 fixes: every long window is paced and the binding
// one (least headroom) decides; a reading older than 30 minutes, or without an
// observation time, is stale and never recommended; a service at its limit is
// capped. This module only reads and reports: it routes nothing and changes no
// settings. Unknown quota stays unknown; it is never guessed.

export const pacingPolicy = Object.freeze({
  reserve: 0.15,          // r: keep 15% headroom for dire research spikes
  shortWindowBlock: 0.85, // skip a service whose 5-hour usage is at or above 85%
  reserveOnlyAt: 0.85,    // any long window u >= 85% means reserve-only (VP/owner-flagged spikes)
  reserveReleaseMs: 24 * 3600 * 1000, // owner addendum: final 24 h of a weekly/monthly window is paced with r = 0 (#427)
  // #427 (VP): start-of-window allowance. Pace against at least one day of a
  // weekly window and one day of a monthly window, so a few percent used just
  // after a reset is on pace rather than over it.
  startAllowance: Object.freeze({ weekly: 1 / 7, monthly: 1 / 30 }),
  // Owner [go-floor-5pct] (2026-12-10, via VP, #427): OpenCode Go keeps 5% in
  // every window, even on the final day, because it also serves the owner's
  // media server. Never eligible at u >= 0.95; final-day target T = 0.95 × e.
  // The hard cap is ownerFloors below; this field can only lower it (#434).
  serviceCeiling: Object.freeze({ "opencode-go": 0.95 }),
  nearTie: 0.05,          // h within 0.05 -> prefer the most 5-hour room left
  hysteresis: 0.10,       // persistent roles move only when h differs by more than 0.10
  staleAfterMs: openRouterFreeStaleAfterMs, // #420: older readings are stale, never recommended
  source: "model-tiers.md · owner [provider-balancing] 2026-12-08 · #420",
});

// Owner [go-floor-5pct] hard cap (#434): OpenCode Go always keeps 5% for the
// owner's media server. At u >= 0.95 in any live window it is "capped (owner
// floor)": never reserve-only and never eligible. This is a module constant,
// not a policy field, so a caller's policy, a VP-flagged spike or an override
// flag cannot lift it; only an explicit owner instruction (a code change for
// that specific case) can.
export const ownerFloors = Object.freeze({ "opencode-go": 0.95 });

const HOUR = 3600 * 1000;
const WEEK = 7 * 24 * HOUR;
const SHORT_LIMIT = 24 * HOUR; // windows shorter than a day are rate caps, not pace windows
const round4 = value => Math.round(value * 10000) / 10000;
const clamp01 = value => Math.min(1, Math.max(0, value));

function monthBefore(iso) {
  const reset = new Date(iso);
  const year = reset.getUTCFullYear(), month = reset.getUTCMonth();
  const daysInPrevious = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Date.UTC(year, month - 1, Math.min(reset.getUTCDate(), daysInPrevious),
    reset.getUTCHours(), reset.getUTCMinutes(), reset.getUTCSeconds(), reset.getUTCMilliseconds());
}

function windowDuration(window) {
  if (!window) return null;
  if (window.durationMs != null) return window.durationMs > 0 ? window.durationMs : null;
  if (window.window === "5h") return 5 * HOUR;
  if (window.window === "weekly") return WEEK;
  if (window.window === "monthly" && window.resetsAt) {
    const reset = Date.parse(window.resetsAt);
    if (Number.isFinite(reset)) {
      const duration = reset - monthBefore(window.resetsAt);
      if (duration > 0) return duration;
    }
  }
  return null;
}

const releaseWindows = new Set(["weekly", "monthly"]);

function paceWindow(window, now, policy, ceiling = 1) {
  if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0)
    return { name: window?.name ?? window?.window ?? null, window: window?.window ?? null,
      u: null, e: null, T: null, h: null, resetsAt: window?.resetsAt ?? null, stale: false };
  const u = window.usedPercent / 100;
  const duration = windowDuration(window);
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  const stale = Number.isFinite(reset) && reset <= now;
  const e = Number.isFinite(reset) && !stale && duration ? clamp01(1 - (reset - now) / duration) : null;
  // Owner [provider-balancing] addendum (2026-12-09), paced per #427: within
  // the final 24 h before a long window resets, its reserve is released and
  // the window is paced with r = 0, so T = e and h = e − u (for a service with
  // a ceiling below 1, T = ceiling × e). The boundary is inclusive: exactly
  // 24 h to reset is released.
  // Only weekly and monthly windows qualify (owner scope); a daily or other
  // custom long window keeps its reserve right up to its reset.
  const released = releaseWindows.has(window.window) && Number.isFinite(reset) && !stale &&
    reset - now <= policy.reserveReleaseMs;
  // #427 start-of-window allowance: pace against max(e, 1/7) weekly or
  // max(e, 1/30) monthly; e itself is still reported as measured.
  const paceE = e == null ? null : Math.max(e, policy.startAllowance?.[window.window] ?? 0);
  const T = paceE == null ? null : (released ? ceiling : 1 - policy.reserve) * paceE;
  const h = T == null ? null : T - u;
  return {
    name: window.name ?? window.window ?? null, window: window.window ?? null,
    u: round4(u), e: e == null ? null : round4(e),
    T: T == null ? null : round4(T), h: h == null ? null : round4(h),
    resetsAt: window.resetsAt ?? null, stale, ...(released && { released: true }),
  };
}

function shortWindow(short, now) {
  if (!short || !Number.isFinite(short.usedPercent) || short.usedPercent < 0) return null;
  const reset = short.resetsAt ? Date.parse(short.resetsAt) : NaN;
  // An expired short reading (including the epoch sentinel some providers
  // report for unused pools) describes a window that already refilled: it is
  // stale, not observed. Keep its provenance, but it must neither block a
  // service nor claim 5-hour room in a near tie.
  if (Number.isFinite(reset) && reset <= now)
    return { u: null, resetsAt: short.resetsAt, stale: true };
  return { u: round4(short.usedPercent / 100), resetsAt: short.resetsAt ?? null, stale: false };
}

// A row lists its windows by kind: "long" windows are paced and the binding one
// decides; one "short" window (5-hour or session) is the owner's 85% rate-cap
// rule; "model" windows are model-scoped (Claude per-model weekly) and shown,
// not binding for the service. Older rows with primary/short/extraWindows are
// accepted; their extra windows are model-scoped unless marked long.
function rowWindows(row) {
  if (Array.isArray(row.windows)) return row.windows;
  return [
    ...(row.primary ? [{ ...row.primary, kind: "long" }] : []),
    ...(row.short ? [{ ...row.short, window: row.short.window ?? "5h", kind: "short" }] : []),
    ...(row.extraWindows ?? []).map(extra => ({ ...extra, kind: extra.kind ?? "model" })),
  ];
}

function readingAge(observedAt, now, policy) {
  const observed = typeof observedAt === "string" ? Date.parse(observedAt) : NaN;
  if (!Number.isFinite(observed)) return { ageMs: null, stale: true, staleReason: "no observation time" };
  const ageMs = Math.max(0, now - observed);
  if (observed > now + 60_000) return { ageMs: 0, stale: true, staleReason: "observation time is in the future" };
  if (ageMs > policy.staleAfterMs) return { ageMs, stale: true, staleReason: "older than " + Math.round(policy.staleAfterMs / 60000) + " minutes" };
  return { ageMs, stale: false };
}

// #431: an active agent quota refusal caps its service until the recorded
// reset, whatever the usage reading says; past the reset it no longer applies.
// #436: a fresh reading observed after the refusal supersedes it only when it
// shows headroom (eligible on its own) in a long window that began after the
// refusal, so the same optimistic pre-refusal window cannot lift the cap.
function supersedes(service, row, refusal) {
  if (service?.service === "openrouter-free") return false;
  const refused = Date.parse(refusal.observedAt ?? "");
  if (!service.eligible || service.stale || !Number.isFinite(refused) || !(Date.parse(service.observedAt ?? "") > refused)) return false;
  return rowWindows(row).some(window => {
    if (window.kind !== "long") return false;
    const duration = windowDuration(window), reset = Date.parse(window.resetsAt ?? "");
    return duration != null && Number.isFinite(reset) && reset - duration > refused;
  });
}

function withQuotaRefusal(service, row, now) {
  const refusal = row.quotaRefusal;
  if (!refusal || !(Date.parse(refusal.resetsAt) > now)) return service;
  if (supersedes(service, row, refusal)) return { ...service, quotaRefusalSuperseded: { ...refusal, by: service.observedAt } };
  return { ...service, quotaRefusal: refusal, capped: true, eligible: false, action: "capped (quota refusal)",
    ...(typeof refusal.remaining === "number" ? { remainingDaily: refusal.remaining } : {}) };
}

// Pure validated adapter for OpenRouter's free daily request budget. Credential
// and network handling stay in openrouter-free.mjs; this layer receives only its
// sanitized count projection. Counts are strict nonnegative safe integers with
// a positive limit and a consistent total (used + remaining === limit). Anything
// missing or invalid becomes an unavailable row, never a zero-headroom reading.
export { validateOpenRouterFreeCounts, nextUtcMidnight } from "./openrouter-free-counts.mjs";

export function adaptOpenRouterFreeCounts(input, now = Date.now()) {
  const n = typeof now === "function" ? now() : now;
  const validated = validateOpenRouterFreeCounts(input, n);
  const meta = { service: "openrouter-free", label: "OpenRouter Free", tiers: ["FREE"],
    provenance: "validated daily free request counts (OpenRouter /api/v1/key); recorded refusals apply" };
  if (!validated) {
    return { ...meta, state: "unavailable", reason: "OpenRouter free daily request count unavailable or invalid." };
  }
  const usedPercent = (validated.used / validated.limit) * 100;
  return {
    ...meta, state: "reported", observedAt: validated.observedAt,
    used: validated.used, limit: validated.limit, remaining: validated.remaining,
    windows: [{ window: "daily", usedPercent, resetsAt: new Date(nextUtcMidnight(n)).toISOString(),
      durationMs: 24 * 3600 * 1000, kind: "long" }],
  };
}

export function computePacing(rows, { now = Date.now(), policy = pacingPolicy, cooldowns, history } = {}) {
  const services = rows.map(row => {
    const base = {
      service: row.service, label: row.label, tiers: row.tiers, provenance: row.provenance,
      state: row.state, ...(row.reason ? { reason: row.reason } : {}),
      ...(row.observedAt ? { observedAt: row.observedAt } : {}),
      ...(row.service === "openrouter-free" && Number.isSafeInteger(row.used) ? { used: row.used, limit: row.limit, remaining: row.remaining } : {}),
      ...(row.source ? { source: row.source } : {}),
      ...(row.sourceKind ? { sourceKind: row.sourceKind } : {}),
      ...(row.fallbackReason ? { fallbackReason: row.fallbackReason } : {}),
    };
    if (row.state !== "reported")
      return { ...base, ageMs: null, stale: false, primary: null, binding: null, windows: [], short: null, extraWindows: [],
        capped: false, reserveOnly: false, shortBlocked: false, eligible: false, action: "unavailable" };
    const age = readingAge(row.observedAt, now, policy);
    const all = rowWindows(row);
    const ceiling = Math.min(ownerFloors[row.service] ?? 1, policy.serviceCeiling?.[row.service] ?? 1);
    const servicePolicy = row.service === "openrouter-free" ? { ...policy, reserve: 0, reserveOnlyAt: Infinity } : policy;
    const long = all.filter(window => window.kind === "long").map(window => paceWindow(window, now, servicePolicy, ceiling));
    const shortRaw = all.find(window => window.kind === "short");
    const short = shortWindow(shortRaw, now);
    const extraWindows = all.filter(window => window.kind === "model").map(window => {
      const paced = paceWindow(window, now, policy);
      return { name: window.name ?? window.window ?? null, u: paced.u, e: paced.e, T: paced.T, h: paced.h, resetsAt: paced.resetsAt,
        ...(paced.released && { released: true }) };
    });
    const measured = long.filter(window => window.u != null);
    const expiredLong = measured.find(window => window.stale);
    const stale = age.stale || Boolean(expiredLong);
    const staleReason = age.staleReason ?? (expiredLong ? `${expiredLong.name ?? "long window"} reset elapsed` : undefined);
    const unknownLong = !long.length || long.some(window => window.h == null && !window.stale);
    // The binding window is the one with the least headroom.
    const paced = measured.filter(window => window.h != null);
    const binding = expiredLong || unknownLong || !paced.length ? null
      : paced.reduce((least, window) => window.h < least.h ? window : least);
    const primary = binding ?? expiredLong ?? long.find(window => window.h == null) ?? long[0] ?? null;
    const live = [...measured.filter(window => !window.stale).map(window => window.u), ...(short?.u != null ? [short.u] : [])];
    // Owner floor (#434): any live window, long or 5-hour, at the ceiling caps the service.
    const ownerFloor = ceiling < 1 && live.some(u => u >= ceiling);
    const providerCap = row.service === "openrouter-free"
      ? (row.limitReached === true || row.remaining === 0 || row.used >= row.limit)
      : (row.limitReached === true || live.some(u => u >= 1));
    const capped = ownerFloor || providerCap;
    // Reserve-only: a long window at 85% outside its final day; never for a
    // service held at its owner floor, which is capped instead.
    const reserveOnly = row.service === "openrouter-free" ? false : (!ownerFloor && measured.some(window => !window.stale && !window.released && window.u >= policy.reserveOnlyAt));
    const shortBlocked = short?.u != null && short.u >= policy.shortWindowBlock;
    const eligible = row.service === "openrouter-free"
      ? (!stale && !capped && binding != null)
      : (!stale && !capped && binding != null && binding.h >= 0 && !reserveOnly && !shortBlocked);
    // A provider limit (100% or limit_reached) still reads "capped"; the owner floor covers 95% up to it.
    const action = ownerFloor && !providerCap ? "capped (owner floor)"
      : !age.stale && row.limitReached === true ? "capped"
      : stale ? "stale reading"
      : capped ? "capped"
      : binding == null ? (shortBlocked ? "short-window full" : "unknown")
      : reserveOnly ? "reserve-only"
      : shortBlocked ? "short-window full"
      : binding.h < 0 ? "over pace"
      : binding.released ? "reserve released" : "under pace";
    return {
      ...base, ageMs: age.ageMs, stale, ...(staleReason ? { staleReason } : {}),
      primary, binding: binding?.name ?? null, windows: long, short, extraWindows,
      ...(row.limitReached === true ? { limitReached: true } : {}),
      ...(ownerFloor ? { ownerFloor: true } : {}),
      capped, reserveOnly, shortBlocked, eligible, action,
    };
  }).map((service, index) => withQuotaRefusal(service, rows[index], now));
  return { version: 1, checkedAt: new Date(now).toISOString(), policy, services, recommendations: recommend(services, policy, { now, cooldowns, history }) };
}

function pickFrontier(eligible, policy) {
  const bestH = Math.max(...eligible.map(service => service.primary.h));
  const tied = eligible.filter(service => service.primary.h >= bestH - policy.nearTie);
  // Most 5-hour room left wins a near tie; an unreported or stale 5-hour
  // window cannot claim room it has not shown, so it sorts after fresh ones.
  tied.sort((a, b) => {
    const room = service => service.short?.u != null ? 1 - service.short.u : null;
    const ra = room(a), rb = room(b);
    if (ra != null && rb != null && ra !== rb) return rb - ra;
    if ((ra == null) !== (rb == null)) return ra == null ? 1 : -1;
    return a.service < b.service ? -1 : 1;
  });
  return tied[0];
}

function recommend(services, policy, context = {}) {
  const byService = new Map(services.map(service => [service.service, service]));
  const frontierCandidates = ["claude", "codex", "antigravity-gemini", "antigravity-claude-gpt"]
    .map(name => byService.get(name)).filter(service => service?.eligible);
  const frontier = frontierCandidates.length ? pickFrontier(frontierCandidates, policy) : null;
  const mid = byService.get("opencode-go");
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  const cooldowns = context.cooldowns ?? {};
  const history = context.history ?? [];
  const orService = byService.get("openrouter-free");
  const selection = selectOpenRouterFree({ service: orService, roster: openrouterFreeQualifiedRoster, cooldowns, history, now });
  const qualified = selection.model != null;
  const free = qualified
    ? { tier: "FREE", service: "openrouter-free", freeFirst: true, model: selection.model,
        warn: selection.warn, historyUnknown: selection.forecast?.unknown === true,
        forecast: selection.forecast }
    : { tier: "FREE", service: "free-roster", freeFirst: true,
        note: "Owner [model-tiering]: free models first whenever the tier allows; free quota is paced by OpenRouter daily counts." };
  return {
    FREE: free,
    MID: mid?.eligible
      ? { tier: "MID", service: mid.service, h: mid.primary.h }
      : { tier: "MID", service: null, reason: "No eligible MID service; the coordinator decides escalation, not this report." },
    FRONTIER: frontier
      ? { tier: "FRONTIER", service: frontier.service, h: frontier.primary.h,
          basis: "highest h among eligible; near-tie within " + policy.nearTie + " prefers the most 5-hour room" }
      : { tier: "FRONTIER", service: null, reason: "No eligible FRONTIER service; reserve-only and unknown services are not recommendations." },
  };
}

export const pacingServiceNames = () => Object.keys(catalog);

const catalog = {
  claude: { label: "Claude (subscription)", tiers: ["FRONTIER"], provenance: "claude -p /usage (lib/claude-usage.mjs)" },
  codex: { label: "Codex", tiers: ["FRONTIER"], provenance: "live ChatGPT wham/usage with Pi's login, read-only (lib/codex-live-usage.mjs); Codex rollout rate_limits only as an aged fallback (lib/codex-rate-limits.mjs)" },
  "opencode-go": { label: "OpenCode Go", tiers: ["MID"], provenance: "opencode.ai Go usage API (lib/opencode-go-usage.mjs)" },
  "antigravity-gemini": { label: "Antigravity Gemini", tiers: ["FRONTIER"], provenance: "agy /usage Gemini Models buckets (lib/antigravity-quota.mjs)" },
  "antigravity-claude-gpt": { label: "Antigravity Claude/GPT pool", tiers: ["FRONTIER"], provenance: "agy /usage Claude and GPT models 3p-* buckets (lib/antigravity-quota.mjs)" },
  "openrouter-free": { label: "OpenRouter Free", tiers: ["FREE"], provenance: "validated daily free request counts (OpenRouter /api/v1/key); recorded refusals apply" },
};

function row(service, data) {
  return { service, ...catalog[service], ...data };
}

// Classified on exact seconds: live usage reports seconds, rollouts whole
// minutes. Calendar months last 28 to 31 days; only those exact durations are
// monthly, and only exactly 7 days is weekly. Anything else is custom.
const monthSeconds = new Set([28, 29, 30, 31].map(days => days * 24 * 3600));

function codexWindowName(seconds) {
  return seconds === 5 * 3600 ? "5h" : seconds === 7 * 24 * 3600 ? "weekly" : monthSeconds.has(seconds) ? "monthly"
    : seconds % 60 === 0 ? "custom-" + seconds / 60 + "m" : "custom-" + seconds + "s";
}

function codexWindow(raw) {
  if (!raw) return null;
  const seconds = Number.isFinite(raw.windowSeconds) ? raw.windowSeconds : raw.windowMinutes * 60;
  const durationMs = seconds * 1000;
  return { window: codexWindowName(seconds), usedPercent: raw.usedPercent, resetsAt: raw.resetsAt,
    durationMs, kind: durationMs < SHORT_LIMIT ? "short" : "long" };
}

function antigravityRow(service, reading, group) {
  if (reading.state !== "checked")
    return row(service, { state: "unavailable", reason: "Antigravity usage " + reading.state + "." });
  const part = reading[group];
  if (part?.state !== "reported")
    return row(service, { state: "unavailable", reason: "Antigravity reported no usable " + group + " windows.", observedAt: reading.checkedAt });
  return row(service, {
    state: "reported", observedAt: reading.checkedAt,
    windows: part.windows.map(window => ({
      window: window.window, usedPercent: (1 - window.remainingFraction) * 100, resetsAt: window.resetsAt,
      kind: window.window === "5h" ? "short" : "long",
    })),
  });
}

// Live first; the frozen rollout reader is only a fallback, labelled, and the
// staleness rule decides whether its age still allows a recommendation.
export async function readCodexPacingUsage({ env, now, readLive = readCodexLiveUsage, readRollout = readCodexRateLimits }) {
  const live = await readLive({ env, now });
  if (live.state === "reported") return { ...live, sourceKind: "live" };
  const rollout = await readRollout({ env, now });
  if (rollout.state !== "reported") return { state: "unavailable", reason: live.reason + " " + rollout.reason };
  return { ...rollout, sourceKind: "rollout-fallback", fallbackReason: live.reason };
}

export async function readProviderPacingRows({ env = loadPacingEnv(process.env), now = Date.now, cwd = process.cwd(), signal, readers = {} } = {}) {
  const read = {
    claude: () => readClaudeUsage({ binary: env.PACING_CLAUDE_CLI, now }),
    codex: () => readCodexPacingUsage({ env, now }),
    go: () => readOpenCodeGoUsage({ env, now }),
    antigravity: () => readAntigravityUsage({ env, cwd, now, signal }),
    openrouterFree: () => readOpenRouterFree({ env, now, signal }),
    ...readers,
  };
  const settle = promise => Promise.resolve()
    .then(promise)
    .catch(() => ({ state: "unavailable", reason: "Reader failed." }));
  const [claude, codex, go, antigravity, openrouterFree] = await Promise.all([settle(read.claude), settle(read.codex), settle(read.go), settle(read.antigravity), settle(read.openrouterFree)]);

  const rows = [];
  rows.push(claude.state === "reported" ? row("claude", {
    state: "reported", observedAt: claude.checkedAt,
    windows: [
      ...(claude.weeklyAll ? [{ window: "weekly", ...claude.weeklyAll, kind: "long" }] : []),
      ...(claude.session ? [{ window: "5h", ...claude.session, kind: "short" }] : []),
      ...(claude.weeklyModels ?? []).map(extra => ({ name: "weekly (" + extra.model + ")", window: "weekly", ...extra, kind: "model" })),
    ],
  }) : row("claude", { state: "unavailable", reason: claude.reason }));

  rows.push(codex.state === "reported" ? row("codex", {
    state: "reported", observedAt: codex.observedAt, source: codex.source,
    ...(codex.sourceKind ? { sourceKind: codex.sourceKind } : {}),
    ...(codex.fallbackReason ? { fallbackReason: codex.fallbackReason } : {}),
    ...(codex.limitReached === true ? { limitReached: true } : {}),
    windows: [codexWindow(codex.primary), codexWindow(codex.secondary)].filter(Boolean),
  }) : row("codex", { state: "unavailable", reason: codex.reason }));

  rows.push(go.windows ? row("opencode-go", {
    state: "reported", observedAt: go.checkedAt,
    windows: [
      // Both long windows bind Go. Keep a missing one as unknown, not zero.
      ...["monthly", "weekly"].map(window => ({ ...go.windows[window], window, kind: "long" })),
      ...(go.windows.rolling ? [{ window: "5h", ...go.windows.rolling, kind: "short" }] : []),
    ],
  }) : row("opencode-go", { state: "unavailable", reason: go.unavailable ?? "OpenCode Go usage unavailable." }));

  rows.push(antigravityRow("antigravity-gemini", antigravity, "gemini"));
  rows.push(antigravityRow("antigravity-claude-gpt", antigravity, "claudeGpt"));
  rows.push(adaptOpenRouterFreeCounts(openrouterFree, now()));
  // #431: attach recorded agent quota refusals; computePacing applies them until reset.
  const refusals = await readQuotaRefusals(env.PROVIDER_PACING_REFUSALS, now()).catch(() => ({}));
  return attachRefusals(rows, refusals);
}

export async function readProviderPacing({
  now = Date.now,
  readers = {},
  history,
  cooldowns,
  env: inputEnv,
  ...options
} = {}) {
  const env = inputEnv ?? loadPacingEnv(process.env);
  const needsObservationContext = history === undefined || cooldowns === undefined;
  const readObservationContext = readers.openrouterObservations ?? readOpenRouterFreeObservationContext;
  // Preserve the original fresh-clock contract: provider readers finish first,
  // then private observations are read with the current time, and eligibility
  // is computed with a final post-read time. This prevents a slow quota read
  // from carrying yesterday's counts or an earlier cooldown across the wait.
  const rows = await readProviderPacingRows({ ...options, env, readers, now });
  const observed = needsObservationContext
    ? await Promise.resolve().then(() => readObservationContext({ env, now: now(),
        roster: openrouterFreeQualifiedRoster })).catch(() => ({ history: [], cooldowns: {} }))
    : { history: [], cooldowns: {} };
  return computePacing(rows, {
    now: now(),
    ...options,
    history: history ?? observed?.history ?? [],
    cooldowns: cooldowns ?? observed?.cooldowns ?? {},
  });
}

// The desk fixes the environment scope before entering this cache. Cache raw
// observations, not eligibility. Return a projection of the selected sample
// which the desk evaluates after reauthorization, at the point of delivery.
// #436: `readRefusals` (optional) re-reads the quota refusal file on every call
// so a refusal recorded or cleared applies at once, not after the TTL.
function attachRefusals(rows, refusals) {
  return rows.map(({ quotaRefusal, ...item }) => refusals[item.service] ? { ...item, quotaRefusal: refusals[item.service] } : item);
}

export function cachedProviderPacing(readRows, now = Date.now, ttlMs = 120_000, { readRefusals } = {}) {
  let last, pending, retryAt = 0;
  const refresh = () => {
    pending ??= Promise.resolve().then(readRows).then(rows => {
      last = { rows, checkedAt: now() };
      retryAt = 0;
      return last;
    }, error => {
      // Keep the last good sample but back off after a failed refresh so a
      // persistent failure does not retry on every call.
      if (last) { retryAt = now() + ttlMs; return last; }
      throw error;
    }).finally(() => { pending = undefined; });
    return pending;
  };
  return async () => {
    let refreshing = false;
    if (!last) await refresh();
    else if (now() >= last.checkedAt + ttlMs && now() >= retryAt) {
      refresh().catch(() => {});
      refreshing = true;
    }
    const sample = last;
    const refusals = readRefusals ? await Promise.resolve().then(() => readRefusals(now())).catch(() => null) : null;
    const rows = refusals ? attachRefusals(sample.rows, refusals) : sample.rows;
    return () => ({ ...computePacing(rows, { now: now() }), checkedAt: new Date(sample.checkedAt).toISOString(),
      ...(refreshing && { refreshing: true }) });
  };
}

export function latestMeasuredWindowReset(report, service) {
  const row = report?.services?.find(item => item.service === service);
  let latest = null;
  for (const window of [...(row?.windows ?? []), row?.short, ...(row?.extraWindows ?? [])]) {
    const at = window?.resetsAt;
    if (typeof at === "string" && Number.isFinite(Date.parse(at))) {
      if (!latest || Date.parse(at) > Date.parse(latest)) latest = at;
    }
  }
  return latest;
}
