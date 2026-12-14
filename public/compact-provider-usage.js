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

function pacingAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "age unknown";
  if (ms < 60_000) return "under 1 min old";
  if (ms < 3_600_000) return Math.round(ms / 60_000) + " min old";
  if (ms < 172_800_000) return Math.round(ms / 3_600_000) + " h old";
  return Math.round(ms / 86_400_000) + " d old";
}

function pacingService(pacing, name) {
  const services = Array.isArray(pacing?.services) ? pacing.services : Array.isArray(pacing) ? pacing : [];
  return services.find(service => service?.service === name) || null;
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
  const windows = Array.isArray(service.windows) ? service.windows : [];
  // Binding/primary long window for this kind; prefer the named weekly window.
  const window = windows.find(candidate => candidate?.window === "weekly" && Number.isFinite(candidate.u) && candidate.u >= 0)
    ?? windows.find(candidate => Number.isFinite(candidate?.u) && candidate.u >= 0);
  if (!window) return null;
  if (window.stale === true) return null;
  if (window.resetsAt != null) {
    const reset = Date.parse(window.resetsAt);
    if (!Number.isFinite(reset) || reset <= now) return null;
  }
  return window.u * 100;
}

export function pacingFallback(pacing, driver, now = Date.now()) {
  const service = pacingService(pacing, driver === "codex" ? "codex" : "claude");
  if (!service || service.state !== "reported") return null;
  const fiveHour = pacingPercent(service, "5h", now);
  const weekly = pacingPercent(service, "weekly", now);
  if (fiveHour == null && weekly == null) return null;
  return {
    fiveHour,
    weekly,
    ageMs: service.ageMs,
    stale: service.stale === true,
  };
}

export function formatPacingAge(ms) {
  return pacingAge(ms);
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
    const age = fallback.stale ? ` (${pacingAge(fallback.ageMs)})` : "";
    return `${label} wk ${percent([fallback.weekly])}${age}`;
  }
  if (!fiveHour.unavailable || !weekly.unavailable) {
    // If one side is unavailable but the other is not, keep T3's value (including "—" for missing window).
    return `${label} 5h ${fiveHour.value} wk ${weekly.value}`;
  }
  const fallback = pacingFallback(pacing, driver, now);
  if (!fallback) return `${label} 5h — wk —`;
  const value = `${label} 5h ${fallback.fiveHour == null ? "—" : percent([fallback.fiveHour])} wk ${fallback.weekly == null ? "—" : percent([fallback.weekly])}`;
  const age = fallback.stale ? ` (${pacingAge(fallback.ageMs)})` : "";
  return `${value}${age}`;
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

export function compactDeskStatus(config, go, antigravity, poolradPercent, now = Date.now(), pacing = null) {
  const poolrad = Number.isFinite(poolradPercent) && poolradPercent >= 0 && poolradPercent <= 100
    ? poolradPercent.toFixed(1) + "%" : "—";
  return compactProviderUsage(config, go, antigravity, now, pacing) + " | Poolrad " + poolrad;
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
