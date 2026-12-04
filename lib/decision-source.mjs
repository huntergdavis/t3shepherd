import { isAbsolute } from "node:path";
import { ledgerLabel } from "./decision-redaction.mjs";
import { createTypedDecisionRouter } from "./decision-router.mjs";
import { readIngressToken } from "./gomodel-ingress.mjs";
import { createFixtureEgress, systemOneRoute } from "./gomodel-egress-relay.mjs";

const scopeBinding = Object.freeze({
  environmentId: "synthetic-environment",
  projectId: "synthetic-project",
  workflow: "synthetic_queue",
});
const rubric = {
  specId: "synthetic_queue_v1", minConfidence: 0.75, fallbackAction: "defer",
  question: {
    name: "queue", type: "choice",
    instructions: "Choose the queue indicated by the synthetic ticket. Choose defer if ambiguous.",
    choices: [{ value: "queue_a" }, { value: "queue_b" }, { value: "defer" }],
  },
};
const fixtureModel = "synthetic-decision-model";
const unavailable = () => new Error("Typed decision source unavailable");

// The relay already checks JSON grammar and size, but JSON.parse alone
// collapses duplicate keys. Check decoded key identity before routing.
function decodeSource(text) {
  const objects = [];
  for (const [token, literal, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}]/g)) {
    if (token === "{") objects.push(new Set());
    if (token === "}") objects.pop();
    if (colon) {
      const key = JSON.parse(literal);
      const keys = objects.at(-1);
      if (keys.has(key)) throw unavailable();
      keys.add(key);
    }
  }
  return JSON.parse(text);
}

/**
 * Register one offline workflow against a trusted fixture endpoint and its
 * private bearer file. The TLS anchor authenticates the endpoint. The bearer
 * authenticates the client to that endpoint. Scope is a local binding checked
 * by this function. The invoking process owns caller identity and the config.
 */
export function createSyntheticTypedDecisionWorkflow({ port, ca, sourceCredentialFile, timeoutMs } = {}) {
  const route = createFixtureTypedRouter(rubric, fixtureModel, { port, ca, sourceCredentialFile, timeoutMs });
  return Object.freeze({
    scope: scopeBinding,
    async route(scope, input) {
      if (!matchesScope(scope, scopeBinding)) throw unavailable();
      return route(input);
    },
  });
}

function matchesScope(scope, binding) {
  return scope && typeof scope === "object" && !Array.isArray(scope) &&
    Reflect.ownKeys(scope).length === Object.keys(binding).length &&
    Object.entries(binding).every(([key, value]) => Object.getOwnPropertyDescriptor(scope, key)?.value === value);
}

function createFixtureTypedRouter(spec, model, { port, ca, sourceCredentialFile, timeoutMs }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Buffer.isBuffer(ca) || !ca.length ||
      typeof sourceCredentialFile !== "string" || !isAbsolute(sourceCredentialFile)) throw unavailable();
  const trust = Buffer.from(ca);
  return createTypedDecisionRouter({ ...spec, timeoutMs }, async ({ body }, signal) => {
    const credential = await readIngressToken(sourceCredentialFile);
    signal.throwIfAborted();
    if (!credential) throw unavailable();
    const [{ name, instructions, choices }] = body.questions;
    const criteria = Object.fromEntries(choices.map(({ value, description }) => [value, description ?? null]));
    const open = createFixtureEgress({ port, ca: trust, credential, systemOne: true, idleMs: 8_000 });
    const response = await open("POST", systemOneRoute, {
      model,
      state: body.input,
      questions: { [name]: { type: "choice", instructions, criteria } },
    }, signal);
    try {
      // The buffered relay yields one bounded, strict UTF-8 JSON body.
      for await (const text of response.body) {
        signal.throwIfAborted();
        return { status: 200, body: decodeSource(text) };
      }
    } catch {
      signal.throwIfAborted();
    } finally {
      response.cancel();
    }
    return { status: 200, body: null };
  });
}

const modelTierWorkflow = "model-tier-advice/v1";
const modelTierChoices = [
  { value: "fast", description: "Mechanical, low-risk work." },
  { value: "standard", description: "Routine implementation, research, or review." },
  { value: "deep", description: "Complex, high-risk, security-sensitive, or repeatedly held work." },
];
const modelTierEffort = { fast: "low", standard: "medium", deep: "high" };
const roles = new Set(["writer", "reviewer", "researcher", "coordinator"]);
const categories = new Set(["fix", "feature", "review", "research", "triage"]);
const isCount = value => Number.isSafeInteger(value) && value >= 0;

function encodeModelTierInput(input, projectSlug) {
  const fields = {
    projectSlug: value => value === projectSlug,
    role: value => roles.has(value),
    taskCategory: value => categories.has(value),
    changedFileCount: isCount,
    diffLines: isCount,
    hasSecurityOrAuthTouch: value => typeof value === "boolean",
    priorHoldCount: isCount,
  };
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Reflect.ownKeys(input).length !== Object.keys(fields).length) return null;
  const payload = {};
  for (const [key, valid] of Object.entries(fields)) {
    const value = Object.getOwnPropertyDescriptor(input, key)?.value;
    if (!valid(value)) return null;
    payload[key] = value;
  }
  return JSON.stringify(payload);
}

/**
 * Register one offline project binding. The caller owns the local scope and
 * supplies its default advice on each call. The source uses authenticated raw
 * System One fixture replies and never resolves a public endpoint.
 */
export function createModelTierAdviceWorkflow({ environmentId, projectId, projectSlug, ...fixture } = {}) {
  if (![environmentId, projectId, projectSlug].every(value => typeof value === "string" && value.length)) {
    throw unavailable();
  }
  if (ledgerLabel(projectSlug) !== projectSlug) throw unavailable();
  const binding = Object.freeze({ environmentId, projectId, workflow: modelTierWorkflow });
  const route = createFixtureTypedRouter({
    specId: "model_tier_advice_v1",
    minConfidence: 0.8,
    fallbackAction: "caller_default",
    question: {
      name: "tier",
      type: "choice",
      instructions: "Recommend a task model tier from the supplied project and task metadata.",
      choices: modelTierChoices,
    },
  }, "gpt-6-luna-decision", fixture);

  return Object.freeze({
    scope: binding,
    async route(scope, input, defaultAdvice) {
      try {
        if (!matchesScope(scope, binding)) return defaultAdvice;
        const encoded = encodeModelTierInput(input, projectSlug);
        if (encoded === null) return defaultAdvice;
        const decision = await route(encoded);
        if (decision.source === "fallback") return defaultAdvice;
        return { action: `tier.${decision.action}`, effort: modelTierEffort[decision.action] };
      } catch {
        return defaultAdvice;
      }
    },
  });
}
