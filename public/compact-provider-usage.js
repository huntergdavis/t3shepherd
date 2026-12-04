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
  if (!providers.length) return "—";
  const values = [];
  for (const provider of providers) {
    if (!provider.usageLimits || provider.usageLimits.unavailable) return "—";
    const windows = (provider.usageLimits.windows || []).filter(window => {
      if (window.modelIds?.length || window.providerIds?.length) return false;
      if (driver === "claude" && window.id !== (kind === "5h" ? "five_hour" : "seven_day")) return false;
      const duration = kind === "5h" ? 300 : 10080;
      if (window.windowDurationMins != null && window.windowDurationMins !== duration) return false;
      return (kind === "5h" ? window.windowDurationMins === 300 || (driver === "claude" && window.id === "five_hour")
        : window.kind === kind) && isCurrent(window, now);
    });
    if (!windows.length) return "—";
    values.push(...windows.map(window => window.usedPercent));
  }
  return percent(values);
}

export function compactProviderUsage(config, go, antigravity, now = Date.now()) {
  const goValue = kind => percent(go?.windows?.[kind] && isCurrent(go.windows[kind], now) ? [go.windows[kind].usedPercent] : []);
  const geminiValue = kind => {
    const quota = antigravity?.quota;
    const windows = !antigravity?.refreshing && quota?.state === "reported" ? (quota.windows || []).filter(window => window.window === kind && isCurrent(window, now)) : [];
    return percent(windows.map(window => Number.isFinite(window.remainingFraction) ? 100 * (1 - window.remainingFraction) : NaN));
  };
  return [
    `Codex 5h ${providerWindow(config, "codex", "5h", now)} wk ${providerWindow(config, "codex", "weekly", now)}`,
    `Claude 5h ${providerWindow(config, "claude", "5h", now)} wk ${providerWindow(config, "claude", "weekly", now)}`,
    `Go 5h ${goValue("rolling")} wk ${goValue("weekly")} mo ${goValue("monthly")}`,
    `Gemini 5h ${geminiValue("5h")} wk ${geminiValue("weekly")}`,
  ].join(" | ");
}

export function compactDeskStatus(config, go, antigravity, poolradPercent, now = Date.now()) {
  const poolrad = Number.isFinite(poolradPercent) && poolradPercent >= 0 && poolradPercent <= 100
    ? poolradPercent.toFixed(1) + "%" : "—";
  return compactProviderUsage(config, go, antigravity, now) + " | Poolrad " + poolrad;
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
