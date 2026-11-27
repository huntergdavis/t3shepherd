// A compact value is shown only when all matching reported windows agree.
function percent(values) {
  const valid = values.filter(value => Number.isFinite(value) && value >= 0 && value <= 100);
  if (!valid.length || valid.length !== values.length || new Set(valid).size !== 1) return "—";
  return Number(valid[0].toFixed(2)) + "%";
}

function providerWindow(config, driver, kind) {
  const providers = (config?.providers || []).filter(provider =>
    provider.enabled !== false && [provider.driver, provider.instanceId, provider.displayName]
      .some(value => typeof value === "string" && value.toLowerCase().includes(driver)));
  const windows = providers.flatMap(provider => provider.usageLimits?.unavailable ? [] :
    (provider.usageLimits?.windows || []).filter(window =>
      kind === "5h" ? window.windowDurationMins === 300 : window.kind === kind));
  return percent(windows.map(window => window.usedPercent));
}

export function compactProviderUsage(config, go, antigravity) {
  const goValue = kind => percent(go?.windows?.[kind] ? [go.windows[kind].usedPercent] : []);
  const geminiValue = kind => {
    const quota = antigravity?.quota;
    const windows = quota?.state === "reported" ? (quota.windows || []).filter(window => window.window === kind) : [];
    return percent(windows.map(window => Number.isFinite(window.remainingFraction) ? 100 * (1 - window.remainingFraction) : NaN));
  };
  return [
    `Codex 5h ${providerWindow(config, "codex", "5h")} wk ${providerWindow(config, "codex", "weekly")}`,
    `Claude 5h ${providerWindow(config, "claude", "5h")} wk ${providerWindow(config, "claude", "weekly")}`,
    `Go 5h ${goValue("rolling")} wk ${goValue("weekly")} mo ${goValue("monthly")}`,
    `Gemini 5h ${geminiValue("5h")} wk ${geminiValue("weekly")}`,
  ].join(" | ");
}
