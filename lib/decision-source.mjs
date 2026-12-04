import { timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";
import { ledgerLabel } from "./decision-redaction.mjs";
import { createTypedDecisionRouter } from "./decision-router.mjs";
import { isIngressToken, readIngressToken } from "./gomodel-ingress.mjs";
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

function createFixtureTypedRouter(spec, model, { port, ca, sourceCredentialFile, timeoutMs }, callerBearer) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Buffer.isBuffer(ca) || !ca.length ||
      typeof sourceCredentialFile !== "string" || !isAbsolute(sourceCredentialFile)) throw unavailable();
  const trust = Buffer.from(ca);
  return createTypedDecisionRouter({ ...spec, timeoutMs }, async ({ body }, signal) => {
    const credential = await readIngressToken(sourceCredentialFile);
    signal.throwIfAborted();
    if (!credential || (callerBearer && matchesBearer(credential, callerBearer))) throw unavailable();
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
const modelTierModel = "gpt-6-luna-decision";
const modelTierSource = "opencode-decisions/" + modelTierModel;

function matchesBearer(token, expected) {
  if (!isIngressToken(token) || token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), expected);
}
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

function registerModelTier({ environmentId, projectId, projectSlug, ...fixture }, callerBearer) {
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
  }, modelTierModel, fixture, callerBearer);

  return {
    scope: binding,
    async prove(scope, input) {
      if (!matchesScope(scope, binding)) return;
      const encoded = encodeModelTierInput(input, projectSlug);
      if (encoded === null) return;
      const decision = await route(encoded);
      if (decision.source === "fallback") return;
      return decision;
    },
  };
}

function modelTierAdvice(decision) {
  return { action: `tier.${decision.action}`, effort: modelTierEffort[decision.action] };
}

/** Register one offline project binding for callers inside the fixture process. */
export function createModelTierAdviceWorkflow(config = {}) {
  const { scope, prove } = registerModelTier(config);
  return Object.freeze({
    scope,
    async route(requestScope, input, defaultAdvice) {
      try {
        const decision = await prove(requestScope, input);
        return decision ? modelTierAdvice(decision) : defaultAdvice;
      } catch {
        return defaultAdvice;
      }
    },
  });
}

/**
 * Offline, in-process relay operation. The operator binds one caller bearer
 * and one workflow scope to a fixed TLS source fixture. The source credential
 * is read separately and never returned. A proof comes back on the same call
 * only after validation of the original System One body at the relay.
 */
export function createModelTierProofRelay({ callerToken, ...config } = {}) {
  if (!isIngressToken(callerToken)) throw unavailable();
  const callerBearer = Buffer.from(callerToken);
  const { scope, prove } = registerModelTier(config, callerBearer);
  return Object.freeze({
    scope,
    source: modelTierSource,
    async advise(request, defaultAdvice) {
      const fallback = { advice: defaultAdvice, proof: null };
      try {
        if (!matchesBearer(request?.callerToken, callerBearer) || request.source !== modelTierSource) return fallback;
        const decision = await prove(request.scope, request.input);
        if (!decision) return fallback;
        const advice = modelTierAdvice(decision);
        return {
          advice,
          proof: {
            scope,
            source: modelTierSource,
            action: advice.action,
            confidence: decision.confidence,
            // The typed validator checked the full original distribution.
            distribution: "complete",
          },
        };
      } catch {
        return fallback;
      }
    },
  });
}
