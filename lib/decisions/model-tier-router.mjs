import { createDecisionRouter } from "../decision-router.mjs";
import { createModelTierPolicyReader, rosterForAction } from "./model-tier-policy.mjs";

const maxPaths = 16;
const maxPathChars = 255;
const sensitiveComponent = /^(?:auth(?:entication|orization|n|z)?|oauth2?|approvals?|brokers?|credentials?|cutover|migrations?|permissions?|secrets?|security)$/i;
const documentationPath = /^(?:readme|changelog|docs\/[^\n]+)\.md$/i;

const adviceByTier = {
  standard_impl: { action: "standard", effort: "medium" },
  deep_design_debug: { action: "deep", effort: "high" },
};

function defaultModelChoice(defaultModel) {
  // Report the first configured model without any explanatory roster text.
  const first = defaultModel?.replaceAll("`", "").split(/\s+(?:\/\s+|\()/u, 1)[0].trim();
  if (!first) return { provider: null, model: null };
  const [name, ...rest] = first.split(/\s+/u);
  const slash = name.indexOf("/");
  if (slash > 0) return { provider: name.slice(0, slash), model: name };
  return rest.length > 0 ? { provider: name, model: rest.join(" ") } : { provider: null, model: name };
}

function encodePaths(paths) {
  if (!Array.isArray(paths)) return "";
  const count = paths.length;
  if (count > maxPaths) return "";
  const validated = [];
  for (let index = 0; index < count; index++) {
    const path = paths[index];
    if (typeof path !== "string" || path.length > maxPathChars || /[^a-zA-Z0-9_./-]/.test(path) ||
        path.split("/").some(part => part === "" || part === "." || part === "..")) {
      return "";
    }
    validated.push(path);
  }
  return validated.join("\n");
}

/**
 * Recommend a tier for the complete list of planned repository-relative paths.
 * The optional requestDecision is an in-memory synthetic client for the #203
 * predicate contract. The default path never contacts a provider.
 * An optional recordAdvice(entry) stores the bounded paths and typed decision
 * in a caller-selected fixture ledger and returns its local decision ID. The
 * caller supplies the ledger path and project and records outcomes separately.
 * needs_strong_reviewer flags task risk. Project review requirements still apply.
 */
export function createModelTierRouter(requestDecision = () => ({ status: 503 }), { recordAdvice, tierTablePath } = {}) {
  const readPolicy = createModelTierPolicyReader(tierTablePath);
  const route = createDecisionRouter({
    rules: [
      {
        id: "sensitive-path",
        action: "deep_design_debug",
        matches: input => input.split(/[./_\n-]+/).some(part => sensitiveComponent.test(part)),
      },
      { id: "single-doc", action: "standard_impl", matches: input => documentationPath.test(input) },
    ],
    question: {
      name: "needs_strong_reviewer",
      type: "predicate",
      instructions: "Given the planned repository paths, one per line, does the task require deep design or debugging and a strong reviewer?",
    },
    minConfidence: 0.8,
    maxInputChars: maxPaths * (maxPathChars + 1) - 1,
    timeoutMs: 500,
    trueAction: "deep_design_debug",
    falseAction: "standard_impl",
    fallbackAction: "standard_impl",
  }, requestDecision);

  return async paths => {
    const stateText = encodePaths(paths);
    const decision = await route(stateText);
    const { action: tier, source, confidence, reason, ruleId } = decision;
    const { action, effort } = adviceByTier[tier];
    const { policy, warning } = readPolicy();
    const model = defaultModelChoice(rosterForAction(policy, action)?.defaultModel);
    const advice = {
      workflow: "model_tier",
      tier,
      ...model,
      effort,
      needs_strong_reviewer: tier === "deep_design_debug" || source === "fallback",
      source: source === "gomodel" ? "synthetic" : source,
      confidence,
      reason: reason ?? null,
      ruleId: ruleId ?? null,
      ...(warning && { policyWarning: warning }),
    };
    if (!recordAdvice) return advice;

    try {
      const decisionId = await recordAdvice({ workflow: advice.workflow, stateText, decision });
      if (Number.isSafeInteger(decisionId) && decisionId > 0) return { ...advice, decisionId };
    } catch {
      // A recorder error can contain a private path. Keep the advice available.
    }
    return { ...advice, ledger_status: "unavailable" };
  };
}
