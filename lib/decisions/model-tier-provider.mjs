import { selectOpenRouterFree, validHistoryEntry } from "../openrouter-free-selection.mjs";
import { openrouterFreeQualifiedRoster } from "../openrouter-free-roster.mjs";

const tierNames = { fast: "FREE", standard: "MID", deep: "FRONTIER" };
const frontierProviders = {
  // Subscription agents run on the Pi harness, not the native CLI instances.
  claude: { provider: "pilot-pi", model: "anthropic/claude-opus-5-5" },
  codex: { provider: "pilot-pi", model: "openai/gpt-6.2-sol" },
  "antigravity-gemini": { provider: "antigravity", model: "gemini-4-carbon" },
  "antigravity-claude-gpt": { provider: "antigravity", model: "claude-opus-5-5" },
};

export function defaultModelChoice(defaultModel) {
  // Report the first configured model without any explanatory roster text.
  const first = defaultModel?.replaceAll("`", "").split(/\s+(?:\/\s+|\()/u, 1)[0].trim();
  if (!first) return { provider: null, model: null };
  const [name, ...rest] = first.split(/\s+/u);
  const slash = name.indexOf("/");
  if (slash > 0) return { provider: name.slice(0, slash), model: name };
  return rest.length > 0 ? { provider: name, model: rest.join(" ") } : { provider: null, model: name };
}

function recommendationSummary(report, recommendation) {
  return {
    ...(typeof report.checkedAt === "string" && { checkedAt: report.checkedAt }),
    service: recommendation.service,
    ...(Number.isFinite(recommendation.h) && { h: recommendation.h }),
    ...(recommendation.freeFirst === true && { freeFirst: true }),
    ...(typeof recommendation.basis === "string" && { basis: recommendation.basis }),
    ...(typeof recommendation.reason === "string" && { reason: recommendation.reason }),
    ...(Object.prototype.hasOwnProperty.call(recommendation, "warn") && { warn: recommendation.warn === true }),
    ...(Object.prototype.hasOwnProperty.call(recommendation, "historyUnknown") && { historyUnknown: recommendation.historyUnknown === true }),
    ...(recommendation.forecast && typeof recommendation.forecast === "object" && !Array.isArray(recommendation.forecast) && {
      forecast: {
        ...(Number.isFinite(recommendation.forecast.estimatedRequestsPerRun) && { estimatedRequestsPerRun: recommendation.forecast.estimatedRequestsPerRun }),
        ...(Number.isSafeInteger(recommendation.forecast.samples) && { samples: recommendation.forecast.samples }),
        ...(Number.isFinite(recommendation.forecast.successRate) && { successRate: recommendation.forecast.successRate }),
        ...(recommendation.forecast.unknown === true && { unknown: true }),
        ...(recommendation.forecast.exceedsRemaining === true && { exceedsRemaining: true }),
      },
    }),
  };
}

function unavailable(reason) {
  return { provider: null, model: null, pacing: { service: null, reason } };
}

// Map the pacing service to T3's provider instance and the current roster's
// concrete model. No dispatch or persistent role change occurs here.
export function providerForTier(action, tierRoster, report, frontierRoster, options = {}) {
  const tier = tierNames[action];
  const recommendation = report?.version === 1 && tier ? report.recommendations?.[tier] : undefined;
  if (!recommendation || typeof recommendation !== "object" || Array.isArray(recommendation)) {
    return unavailable("Provider pacing recommendation unavailable.");
  }
  const service = recommendation.service;
  if (service === null) {
    return { provider: null, model: null, pacing: recommendationSummary(report, recommendation) };
  }
  if (typeof service !== "string") return unavailable("Provider pacing recommendation unavailable.");

  const configured = defaultModelChoice(tierRoster?.defaultModel);
  const now = Number.isFinite(options?.now) ? options.now : Date.now();
  const cooldowns = options?.cooldowns ?? {};
  const history = options?.history ?? [];
  let selected;
  let providerSource;
  let selectedModel = null;
  let selection = null;

  const reportFreeService = recommendation?.service;
  const reportOverrun = reportFreeService === "openrouter-free" &&
    recommendation?.forecast?.exceedsRemaining === true;
  const validInjected = (Array.isArray(history) ? history : []).map(validHistoryEntry).filter(Boolean);
  const hasMatchedValidHistory = validInjected.some(entry =>
    openrouterFreeQualifiedRoster.includes(entry.model));
  const allowSelector = action === "fast" && reportFreeService === "openrouter-free" &&
    !(reportOverrun && !hasMatchedValidHistory);
  // Prefer qualified OpenRouter first when it qualifies. Only the selector decides.
  if (allowSelector) {
    const orService = Array.isArray(report?.services)
      ? report.services.find(s => s?.service === "openrouter-free")
      : undefined;
    selection = selectOpenRouterFree({ service: orService, roster: openrouterFreeQualifiedRoster, cooldowns, history, now });
    if (selection.model) selectedModel = selection.model;
  }

  if (selectedModel) {
    selected = { provider: "pilot-pi", model: selectedModel };
  } else if ((service === "free-roster" || service === "openrouter-free" || service === "opencode-go") &&
      typeof configured.model === "string" && !configured.model.startsWith("openrouter/")) {
    selected = { provider: "pilot-pi", model: configured.model };
  } else if (service === "free-roster" || service === "opencode-go") {
    selected = { provider: "pilot-pi", model: configured.model };
  } else if (frontierRoster && typeof frontierRoster === "object" && !Array.isArray(frontierRoster)
      && Object.hasOwn(frontierRoster, service)) {
    const row = frontierRoster[service];
    const options = row?.options;
    selected = {
      provider: row?.providerInstanceId,
      model: row?.model,
      ...(options && options !== "-" ? { options } : {}),
    };
    providerSource = "roster";
  } else if (Object.hasOwn(frontierProviders, service)) {
    selected = frontierProviders[service];
    if (frontierRoster && typeof frontierRoster === "object" && !Array.isArray(frontierRoster)) {
      providerSource = "fallback";
    }
  }
  if (!selected) return unavailable("Provider pacing service is not supported by the T3 roster.");
  if (typeof selected.model !== "string" || !selected.model) {
    return unavailable(`Provider pacing service ${JSON.stringify(service)} has no model mapping in the maintained roster.`);
  }
  // Strictly reject OpenRouter IDs unless selected by the current selector.
  if (selected.model.startsWith("openrouter/")) {
    if (!(action === "fast" && selectedModel === selected.model)) {
      return unavailable("OpenRouter routing selection requires selector qualification.");
    }
    if (!selected.model.endsWith(":free")) {
      return unavailable("OpenRouter routing selection requires a :free model.");
    }
  }
  const freshHistory = Array.isArray(history) && history.length > 0;
  const effectiveRecommendation = selectedModel && selection
    ? { service: "openrouter-free", freeFirst: true,
        warn: (freshHistory ? selection.warn : (reportFreeService === "openrouter-free" ? recommendation.warn : selection.warn)),
        historyUnknown: (freshHistory ? selection.forecast?.unknown === true : (reportFreeService === "openrouter-free" ? recommendation.historyUnknown === true : selection.forecast?.unknown === true)),
        forecast: (freshHistory || reportFreeService !== "openrouter-free" ? selection.forecast : (recommendation.forecast ?? selection.forecast)) }
    : (action === "fast" ? { service: "free-roster", freeFirst: true } : recommendation);
  const result = { ...selected, pacing: recommendationSummary(report, effectiveRecommendation) };
  if (providerSource) result.providerSource = providerSource;
  return result;
}

export async function readTierProvider(action, tierRoster, readPacing, frontierRoster, options) {
  try {
    return providerForTier(action, tierRoster, await readPacing(), frontierRoster, options);
  } catch {
    return unavailable("Provider pacing unavailable.");
  }
}
