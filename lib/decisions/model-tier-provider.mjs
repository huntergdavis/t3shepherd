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
  };
}

function unavailable(reason) {
  return { provider: null, model: null, pacing: { service: null, reason } };
}

function frontierRosterFrom(tierRoster, frontierRoster) {
  if (frontierRoster && typeof frontierRoster === "object" && !Array.isArray(frontierRoster)) {
    return frontierRoster;
  }
  if (tierRoster && typeof tierRoster === "object" && !Array.isArray(tierRoster)) {
    if (tierRoster.frontier && typeof tierRoster.frontier === "object") return tierRoster.frontier;
    if (tierRoster.frontierByService && typeof tierRoster.frontierByService === "object") return tierRoster.frontierByService;
  }
  return undefined;
}

// Map the pacing service to T3's provider instance and the current roster's
// concrete model. No dispatch or persistent role change occurs here.
export function providerForTier(action, tierRoster, report, frontierRoster) {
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
  let selected;
  let source;
  const roster = frontierRosterFrom(tierRoster, frontierRoster);
  if (service === "free-roster" || service === "opencode-go") {
    selected = { provider: "pilot-pi", model: configured.model };
  } else if (roster && Object.hasOwn(roster, service)) {
    const row = roster[service];
    selected = { provider: row?.providerInstanceId ?? row?.provider, model: row?.model };
    source = "roster";
  } else if (Object.hasOwn(frontierProviders, service)) {
    selected = frontierProviders[service];
    source = roster ? "fallback" : undefined;
  } else {
    selected = undefined;
  }
  if (!selected) return unavailable("Provider pacing service is not supported by the T3 roster.");
  if (typeof selected.model !== "string" || !selected.model) {
    return unavailable(`Provider pacing service ${JSON.stringify(service)} has no model mapping in the maintained roster.`);
  }
  const result = { ...selected, pacing: recommendationSummary(report, recommendation) };
  if (source) result.providerSource = source;
  return result;
}

export async function readTierProvider(action, tierRoster, readPacing, frontierRoster) {
  try {
    const policyFrontier = frontierRosterFrom(tierRoster, frontierRoster);
    // Allow passing a policy object as tierRoster? no.
    return providerForTier(action, tierRoster, await readPacing(), frontierRoster);
  } catch {
    return unavailable("Provider pacing unavailable.");
  }
}
