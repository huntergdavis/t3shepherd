// A compact value is shown only when all matching reported windows agree.
function percent(values) {
  const valid = values.filter(value => Number.isFinite(value) && value >= 0 && value <= 100);
  if (!valid.length || valid.length !== values.length || new Set(valid).size !== 1) return "—";
  return Number(valid[0].toFixed(2)) + "%";
}

function isCurrent(window, now) {
  if (window.resetsAt == null) return true;
  const reset = Date.parse(window.resetsAt);
  return Number.isFinite(reset) && reset > now;
}

function providerWindow(config, driver, kind, now) {
  const providers = (config?.providers || []).filter(provider =>
    provider.enabled !== false && provider.driver === (driver === "claude" ? "claudeAgent" : driver));
  if (!providers.length) return { value: "—", unavailable: true };
  const values = [];
  for (const provider of providers) {
    if (!provider.usageLimits || provider.usageLimits.unavailable) return { value: "—", unavailable: true };
    const windows = (provider.usageLimits.windows || []).filter(window => {
      if (window.modelIds?.length || window.providerIds?.length) return false;
      if (driver === "claude" && window.id !== (kind === "5h" ? "five_hour" : "seven_day")) return false;
      const duration = kind === "5h" ? 300 : 10080;
      if (window.windowDurationMins != null && window.windowDurationMins !== duration) return false;
      return (kind === "5h" ? window.windowDurationMins === 300 || (driver === "claude" && window.id === "five_hour")
        : window.kind === kind) && isCurrent(window, now);
    });
    if (!windows.length) return { value: "—", unavailable: false };
    values.push(...windows.map(window => window.usedPercent));
  }
  return { value: percent(values), unavailable: false };
}

function pacingService(pacing, name) {
  const services = Array.isArray(pacing?.services) ? pacing.services : Array.isArray(pacing) ? pacing : [];
  return services.find(service => service?.service === name) || null;
}

function selectedWeeklyWindow(service, now) {
  if (!service || service.state !== "reported") return null;
  const windows = Array.isArray(service.windows) ? service.windows : [];
  const candidate = windows.find(item => item?.window === "weekly" && Number.isFinite(item.u) && item.u >= 0)
    ?? windows.find(item => Number.isFinite(item?.u) && item.u >= 0);
  if (!candidate || candidate.stale === true) return null;
  if (!Number.isFinite(candidate.u) || candidate.u < 0) return null;
  if (candidate.resetsAt != null) {
    const reset = Date.parse(candidate.resetsAt);
    if (!Number.isFinite(reset) || reset <= now) return null;
  }
  return candidate;
}

function pacingPercent(service, kind, now) {
  if (!service || service.state !== "reported") return null;
  if (kind === "5h") {
    const short = service.short;
    if (!short || !Number.isFinite(short.u) || short.u < 0) return null;
    if (short.stale === true) return null;
    if (short.resetsAt != null) {
      const reset = Date.parse(short.resetsAt);
      if (!Number.isFinite(reset) || reset <= now) return null;
    }
    return short.u * 100;
  }
  const window = selectedWeeklyWindow(service, now);
  if (!window) return null;
  return window.u * 100;
}

export function pacingFallback(pacing, driver, now = Date.now()) {
  const service = pacingService(pacing, driver === "codex" ? "codex" : "claude");
  if (!service || service.state !== "reported") return null;
  const fiveHour = pacingPercent(service, "5h", now);
  const weekly = pacingPercent(service, "weekly", now);
  if (fiveHour == null && weekly == null) return null;
  const weeklyWindow = selectedWeeklyWindow(service, now);
  return {
    fiveHour,
    weekly,
    fiveHourResetsAt: fiveHour == null ? null : (service.short?.resetsAt ?? null),
    weeklyResetsAt: weekly == null ? null : (weeklyWindow?.resetsAt ?? null),
    observedAt: service.observedAt ?? null,
    ageMs: service.ageMs,
    stale: service.stale === true,
  };
}

export function formatPacingPercent(value) {
  return Number(value.toFixed(2)) + "%";
}

function providerSegment(config, driver, now, pacing) {
  const label = driver === "codex" ? "Codex" : "Claude";
  const fiveHour = providerWindow(config, driver, "5h", now);
  const weekly = providerWindow(config, driver, "weekly", now);
  // T3 reading present (either window has a real value) wins over pacing.
  if (driver === "codex") {
    if (!weekly.unavailable) return `${label} wk ${weekly.value}`;
    const fallback = pacingFallback(pacing, driver, now);
    if (!fallback || fallback.weekly == null) return `${label} wk —`;
    return `${label} wk ${percent([fallback.weekly])}`;
  }
  if (!fiveHour.unavailable || !weekly.unavailable) {
    // If one side is unavailable but the other is not, keep T3's value (including "—" for missing window).
    return `${label} 5h ${fiveHour.value} wk ${weekly.value}`;
  }
  const fallback = pacingFallback(pacing, driver, now);
  if (!fallback) return `${label} 5h — wk —`;
  return `${label} 5h ${fallback.fiveHour == null ? "—" : percent([fallback.fiveHour])} wk ${fallback.weekly == null ? "—" : percent([fallback.weekly])}`;
}

export function compactProviderUsage(config, go, antigravity, now = Date.now(), pacing = null) {
  const goValue = kind => percent(go?.windows?.[kind] && isCurrent(go.windows[kind], now) ? [go.windows[kind].usedPercent] : []);
  const geminiValue = kind => {
    const quota = antigravity?.quota;
    const windows = !antigravity?.refreshing && quota?.state === "reported" ? (quota.windows || []).filter(window => window.window === kind && isCurrent(window, now)) : [];
    return percent(windows.map(window => Number.isFinite(window.remainingFraction) ? 100 * (1 - window.remainingFraction) : NaN));
  };
  return [
    providerSegment(config, "codex", now, pacing),
    providerSegment(config, "claude", now, pacing),
    `Go 5h ${goValue("rolling")} wk ${goValue("weekly")} mo ${goValue("monthly")}`,
    `Gemini 5h ${geminiValue("5h")} wk ${geminiValue("weekly")}`,
  ].join(" | ");
}

export function poolradTooltip(refreshedAt, now = Date.now()) {
  if (refreshedAt === null || refreshedAt === undefined || refreshedAt === "")
    return "Poolrad progress freshness unknown.";
  const refreshed = Number(refreshedAt);
  if (!Number.isFinite(refreshed)) return "Poolrad progress freshness unknown.";
  return now - refreshed > 60 * 60_000
    ? "Poolrad progress is stale; last successful refresh " + new Date(refreshed).toISOString() : "";
}

// The Desk's Poolrad figure is the share of functions in readable C
// (docs/re/readable_progress.json), labelled as such; without that manifest it
// is an em dash, never the merged-functions percentage.
export function compactDeskStatus(config, go, antigravity, poolradReadablePercent, now = Date.now(), pacing = null) {
  const poolrad = Number.isFinite(poolradReadablePercent) && poolradReadablePercent >= 0 && poolradReadablePercent <= 100
    ? poolradReadablePercent.toFixed(1) + "% readable" : "—";
  return compactProviderUsage(config, go, antigravity, now, pacing) + " | Poolrad " + poolrad;
}

// The Poolrad fields of a Desk payload (bootstrap desk or host status). Only
// the readable-C fields are used: a payload with just the old poolradPercent
// (merged functions) yields no figure, so the bar shows a dash.
export function poolradFromPayload(source) {
  return { readablePercent: source?.poolradReadablePercent, readable: source?.poolradReadable,
    total: source?.poolradTotal, reason: source?.poolradReason, refreshedAt: source?.poolradRefreshedAt };
}

// The Desk's top-bar text and title for a payload.
export function compactDeskView(config, go, antigravity, payload, now = Date.now(), pacing = null) {
  const poolrad = poolradFromPayload(payload);
  return { text: compactDeskStatus(config, go, antigravity, poolrad.readablePercent, now, pacing), title: poolradStatusTooltip(poolrad, now) };
}

// Tooltip: "N of 771 functions in readable C", or why there is no figure, then
// the freshness note (poolradTooltip) when there is one.
export function poolradStatusTooltip({ readable, total, reason, refreshedAt } = {}, now = Date.now()) {
  const counted = Number.isInteger(readable) && Number.isInteger(total) && total > 0 && readable >= 0 && readable <= total;
  const first = counted ? `${readable} of ${total} functions in readable C`
    : reason === "missing" ? "Poolrad readable-C progress unavailable: docs/re/readable_progress.json is not on main yet."
    : reason === "invalid" ? "Poolrad readable-C progress unavailable: docs/re/readable_progress.json on main is not the expected {readable_c_callables, locked_denominator: 771}."
    : "Poolrad readable-C progress has not been read yet.";
  const freshness = poolradTooltip(refreshedAt, now);
  return freshness ? first + "\n" + freshness : first;
}

export function nextProviderReset(config, go, antigravity, now = Date.now()) {
  const windows = [
    ...(config?.providers || []).flatMap(provider => provider.usageLimits?.windows || []),
    ...Object.values(go?.windows || {}),
    ...(antigravity?.quota?.windows || []),
  ];
  const future = windows.map(window => Date.parse(window?.resetsAt)).filter(time => Number.isFinite(time) && time > now);
  return future.length ? Math.min(...future) : null;
}
