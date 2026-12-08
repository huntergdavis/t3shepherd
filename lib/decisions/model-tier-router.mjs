import { createDecisionRouter } from "../decision-router.mjs";

const maxPaths = 16;
const maxPathChars = 255;
const sensitiveComponent = /^(?:auth(?:entication|orization|n|z)?|oauth2?|approvals?|brokers?|credentials?|cutover|migrations?|permissions?|secrets?|security)$/i;
const documentationPath = /^(?:readme|changelog|docs\/[^\n]+)\.md$/i;

const modelByTier = {
  standard_impl: { provider: "codex", model: "gpt-6.2-sol", effort: "medium" },
  deep_design_debug: { provider: "codex", model: "gpt-6.2-astra", effort: "high" },
};

const taskRules = new Map([
  ["log-triage", "fast"], ["crash-triage", "fast"], ["ci-triage", "fast"],
  ["status", "fast"], ["summary", "fast"], ["regeneration", "fast"],
  ["pr-fixup", "standard"], ["docs", "standard"], ["test-scaffolding", "standard"],
  ["security-judgment", "deep"], ["permission-judgment", "deep"],
  ["novel-design", "deep"], ["hard-reverse-engineering", "deep"],
]);

// The Coordinator declares the kind locally. This table selects advice only.
export function matchTaskTier(taskKind, { role, taskCategory, hasSecurityOrAuthTouch }) {
  if (hasSecurityOrAuthTouch) return { choice: "deep", ruleId: "security-or-auth" };
  if (role === "reviewer" || taskCategory === "review") return { choice: "deep", ruleId: "review" };
  const choice = taskRules.get(taskKind);
  return choice ? { choice, ruleId: taskKind } : undefined;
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
export function createModelTierRouter(requestDecision = () => ({ status: 503 }), { recordAdvice } = {}) {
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
    const advice = {
      workflow: "model_tier",
      tier,
      ...modelByTier[tier],
      needs_strong_reviewer: tier === "deep_design_debug" || source === "fallback",
      source: source === "gomodel" ? "synthetic" : source,
      confidence,
      reason: reason ?? null,
      ruleId: ruleId ?? null,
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
