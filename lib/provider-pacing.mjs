import { readClaudeUsage } from "./claude-usage.mjs";
import { readCodexRateLimits } from "./codex-rate-limits.mjs";
import { readOpenCodeGoUsage } from "./opencode-go-usage.mjs";
import { readAntigravityUsage } from "./antigravity-quota.mjs";

// Read-only provider pacing report, implementing the owner's [provider-balancing]
// decision (2026-12-08) exactly as recorded in model-tiers.md, "Balancing across
// services". This module only reads and reports: it routes nothing, changes no
// settings, and adds no gate. Unknown quota stays unknown; it is never guessed.

export const pacingPolicy = Object.freeze({
  reserve: 0.15,          // r: keep 15% headroom for dire research spikes
  shortWindowBlock: 0.85, // skip a service whose 5-hour usage is at or above 85%
  reserveOnlyAt: 0.85,    // primary u >= 85% means reserve-only (VP/owner-flagged spikes)
  nearTie: 0.05,          // h within 0.05 -> prefer the most 5-hour room left
  hysteresis: 0.10,       // persistent roles move only when h differs by more than 0.10
  source: "model-tiers.md · owner [provider-balancing] 2026-12-08",
});

const HOUR = 3600 * 1000;
const WEEK = 7 * 24 * HOUR;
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

function paceWindow(window, now, policy) {
  if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0)
    return { window: window?.window ?? null, u: null, e: null, T: null, h: null, resetsAt: window?.resetsAt ?? null, stale: false };
  const u = window.usedPercent / 100;
  const duration = windowDuration(window);
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  let e = null, stale = false;
  if (Number.isFinite(reset) && duration) {
    if (reset <= now) stale = true; // reset already passed: the reading is old, not headroom
    else e = clamp01(1 - (reset - now) / duration);
  }
  const T = e == null ? null : (1 - policy.reserve) * e;
  const h = T == null ? null : T - u;
  return {
    window: window.window ?? null, u: round4(u), e: e == null ? null : round4(e),
    T: T == null ? null : round4(T), h: h == null ? null : round4(h),
    resetsAt: window.resetsAt ?? null, stale,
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

export function computePacing(rows, { now = Date.now(), policy = pacingPolicy } = {}) {
  const services = rows.map(row => {
    const base = {
      service: row.service, label: row.label, tiers: row.tiers, provenance: row.provenance,
      state: row.state, ...(row.reason ? { reason: row.reason } : {}),
      ...(row.observedAt ? { observedAt: row.observedAt } : {}),
      ...(row.source ? { source: row.source } : {}),
    };
    if (row.state !== "reported")
      return { ...base, primary: null, short: null, extraWindows: [], reserveOnly: false, shortBlocked: false, eligible: false, action: "unavailable" };
    const primary = paceWindow(row.primary, now, policy);
    const short = shortWindow(row.short, now);
    const extraWindows = (row.extraWindows ?? []).map(extra => ({
      name: extra.name, u: Number.isFinite(extra.usedPercent) ? round4(extra.usedPercent / 100) : null,
      resetsAt: extra.resetsAt ?? null,
    }));
    const reserveOnly = primary.u != null && primary.u >= policy.reserveOnlyAt;
    const shortBlocked = short?.u != null && short.u >= policy.shortWindowBlock;
    const eligible = primary.h != null && primary.h >= 0 && !reserveOnly && !shortBlocked;
    const action = primary.h == null ? (primary.stale ? "stale reading" : "unknown")
      : reserveOnly ? "reserve-only"
      : shortBlocked ? "short-window full"
      : primary.h < 0 ? "over pace" : "under pace";
    return { ...base, primary, short, extraWindows, reserveOnly, shortBlocked, eligible, action };
  });
  return { version: 1, checkedAt: new Date(now).toISOString(), policy, services, recommendations: recommend(services, policy) };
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

function recommend(services, policy) {
  const byService = new Map(services.map(service => [service.service, service]));
  const frontierCandidates = ["claude", "codex", "antigravity-gemini", "antigravity-claude-gpt"]
    .map(name => byService.get(name)).filter(service => service?.eligible);
  const frontier = frontierCandidates.length ? pickFrontier(frontierCandidates, policy) : null;
  const mid = byService.get("opencode-go");
  return {
    FREE: {
      tier: "FREE", service: "free-roster", freeFirst: true,
      note: "Owner [model-tiering]: free models first whenever the tier allows; free quota is not metered by this report.",
    },
    MID: mid?.eligible
      ? { tier: "MID", service: mid.service, h: mid.primary.h }
      : { tier: "MID", service: null, reason: "No eligible MID service; the coordinator decides escalation, not this report." },
    FRONTIER: frontier
      ? { tier: "FRONTIER", service: frontier.service, h: frontier.primary.h,
          basis: "highest h among eligible; near-tie within " + policy.nearTie + " prefers the most 5-hour room" }
      : { tier: "FRONTIER", service: null, reason: "No eligible FRONTIER service; reserve-only and unknown services are not recommendations." },
  };
}

const catalog = {
  claude: { label: "Claude (subscription)", tiers: ["FRONTIER"], provenance: "claude -p /usage (lib/claude-usage.mjs)" },
  codex: { label: "Codex", tiers: ["FRONTIER"], provenance: "latest Codex session token_count rate_limits (lib/codex-rate-limits.mjs)" },
  "opencode-go": { label: "OpenCode Go", tiers: ["MID"], provenance: "opencode.ai Go usage API (lib/opencode-go-usage.mjs)" },
  "antigravity-gemini": { label: "Antigravity Gemini", tiers: ["FRONTIER"], provenance: "agy /usage Gemini Models buckets (lib/antigravity-quota.mjs)" },
  "antigravity-claude-gpt": { label: "Antigravity Claude/GPT pool", tiers: ["FRONTIER"], provenance: "agy /usage Claude and GPT models 3p-* buckets (lib/antigravity-quota.mjs)" },
};

function row(service, data) {
  return { service, ...catalog[service], ...data };
}

function codexWindowName(minutes) {
  return minutes === 300 ? "5h" : minutes === 10080 ? "weekly" : "custom-" + minutes + "m";
}

function antigravityRow(service, reading, group) {
  if (reading.state !== "checked")
    return row(service, { state: "unavailable", reason: "Antigravity usage " + reading.state + "." });
  const part = reading[group];
  if (part?.state !== "reported")
    return row(service, { state: "unavailable", reason: "Antigravity reported no usable " + group + " windows.", observedAt: reading.checkedAt });
  const windows = Object.fromEntries(part.windows.map(window => [window.window, {
    window: window.window, usedPercent: (1 - window.remainingFraction) * 100, resetsAt: window.resetsAt,
  }]));
  return row(service, {
    state: "reported", observedAt: reading.checkedAt,
    primary: windows.weekly ?? null, short: windows["5h"] ?? null,
  });
}

export async function readProviderPacing({ env = process.env, now = Date.now, cwd = process.cwd(), readers = {} } = {}) {
  const read = {
    claude: () => readClaudeUsage({ now }),
    codex: () => readCodexRateLimits({ codexHome: env.CODEX_HOME, now }),
    go: () => readOpenCodeGoUsage({ env }),
    antigravity: () => readAntigravityUsage({ env, cwd, now }),
    ...readers,
  };
  const settle = promise => Promise.resolve()
    .then(promise)
    .catch(() => ({ state: "unavailable", reason: "Reader failed." }));
  const [claude, codex, go, antigravity] = await Promise.all([settle(read.claude), settle(read.codex), settle(read.go), settle(read.antigravity)]);

  const rows = [];
  rows.push(claude.state === "reported" ? row("claude", {
    state: "reported", observedAt: claude.checkedAt,
    primary: claude.weeklyAll && { window: "weekly", ...claude.weeklyAll },
    short: claude.session,
    extraWindows: (claude.weeklyModels ?? []).map(extra => ({ name: "weekly (" + extra.model + ")", ...extra })),
  }) : row("claude", { state: "unavailable", reason: claude.reason }));

  rows.push(codex.state === "reported" ? row("codex", {
    state: "reported", observedAt: codex.observedAt, source: codex.source,
    primary: { window: codexWindowName(codex.primary.windowMinutes), usedPercent: codex.primary.usedPercent,
      resetsAt: codex.primary.resetsAt, durationMs: codex.primary.windowMinutes * 60 * 1000 },
    short: codex.secondary && { usedPercent: codex.secondary.usedPercent, resetsAt: codex.secondary.resetsAt },
  }) : row("codex", { state: "unavailable", reason: codex.reason }));

  rows.push(go.windows ? row("opencode-go", {
    state: "reported", observedAt: go.checkedAt,
    primary: go.windows.monthly && { window: "monthly", ...go.windows.monthly },
    short: go.windows.rolling,
    extraWindows: go.windows.weekly ? [{ name: "weekly", ...go.windows.weekly }] : [],
  }) : row("opencode-go", { state: "unavailable", reason: go.unavailable ?? "OpenCode Go usage unavailable." }));

  rows.push(antigravityRow("antigravity-gemini", antigravity, "gemini"));
  rows.push(antigravityRow("antigravity-claude-gpt", antigravity, "claudeGpt"));
  return computePacing(rows, { now: now() });
}