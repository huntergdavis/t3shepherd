import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:https";
import { addAbortSignal } from "node:stream";
import { isAbsolute } from "node:path";
import { ledgerLabel } from "./decision-redaction.mjs";
import { createTypedDecisionRouter } from "./decision-router.mjs";
import { modelTierHostOperation } from "./gomodel-boundary.mjs";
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
  return createSystemOneTypedRouter(spec, model, timeoutMs, async (method, path, payload, signal) => {
    const credential = await readIngressToken(sourceCredentialFile);
    signal.throwIfAborted();
    if (!credential || (callerBearer && matchesBearer(credential, callerBearer))) throw unavailable();
    const open = createFixtureEgress({ port, ca: trust, credential, systemOne: true, idleMs: 8_000 });
    return open(method, path, payload, signal);
  });
}

function createSystemOneTypedRouter(spec, model, timeoutMs, open) {
  return createTypedDecisionRouter({ ...spec, timeoutMs }, async ({ body }, signal) => {
    const [{ name, instructions, choices }] = body.questions;
    const criteria = Object.fromEntries(choices.map(({ value, description }) => [value, description ?? null]));
    const response = await open("POST", systemOneRoute, {
      model,
      state: body.input,
      questions: { [name]: { type: "choice", instructions, criteria } },
    }, signal);
    try {
      // The System One relay yields one bounded, strict UTF-8 JSON body.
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

const modelTierRubric = "model_tier_advice_v1";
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

export function encodeModelTierInput(input, projectSlug) {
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

function registerModelTier({ environmentId, projectId, projectSlug, ...fixture }, callerBearer,
  { includeProbabilities = false, upstream } = {}) {
  if (![environmentId, projectId, projectSlug].every(value => typeof value === "string" && value.length)) {
    throw unavailable();
  }
  if (ledgerLabel(projectSlug) !== projectSlug) throw unavailable();
  const binding = Object.freeze({ environmentId, projectId, workflow: modelTierWorkflow });
  const spec = {
    specId: modelTierRubric,
    includeProbabilities,
    minConfidence: 0.8,
    fallbackAction: "caller_default",
    question: {
      name: "tier",
      type: "choice",
      instructions: "Recommend a task model tier from the supplied project and task metadata.",
      choices: modelTierChoices,
    },
  };
  const route = upstream
    ? createSystemOneTypedRouter(spec, modelTierModel, fixture.timeoutMs, upstream)
    : createFixtureTypedRouter(spec, modelTierModel, fixture, callerBearer);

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

const proofPath = "/fixture/model-tier-proof";
const proofHost = "fixture-tier-relay.invalid";
const proofLimit = 4096;

async function readProofJson(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > proofLimit) throw unavailable();
    chunks.push(chunk);
  }
  return decodeSource(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

/** Disposable listener. The registered source and its bearer stay on this side. */
export async function startFixtureModelTierProofTransport({ tls, callerToken, ...config }) {
  const relay = createModelTierProofRelay({ ...config, callerToken });
  const callerBearer = Buffer.from(callerToken);
  const sockets = new Set();
  const server = createServer({ ...tls, minVersion: "TLSv1.2" }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST" || req.url !== proofPath) {
      res.writeHead(404).end();
      return;
    }
    const token = req.headers.authorization?.slice(7);
    if (req.headersDistinct.authorization?.length !== 1 ||
        !req.headers.authorization.startsWith("Bearer ") || !matchesBearer(token, callerBearer)) {
      res.writeHead(403).end();
      return;
    }
    try {
      if (req.headers["content-type"] !== "application/json") throw unavailable();
      const body = await readProofJson(addAbortSignal(AbortSignal.timeout(1000), req));
      if (!body || Object.keys(body).length !== 3 || !["scope", "source", "input"].every(key => Object.hasOwn(body, key))) {
        throw unavailable();
      }
      const { proof } = await relay.advise({ ...body, callerToken: token }, null);
      if (!proof) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(proof));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return Object.freeze({
    port: server.address().port,
    scope: relay.scope,
    source: relay.source,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  });
}

/** Authenticate the disposable relay by TLS and accept proof only for this binding. */
export function createFixtureModelTierProofClient({ port, ca, callerToken, environmentId, projectId, projectSlug }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Buffer.isBuffer(ca) || !ca.length ||
      !isIngressToken(callerToken) || ![environmentId, projectId, projectSlug].every(value => typeof value === "string" && value.length) ||
      ledgerLabel(projectSlug) !== projectSlug) throw unavailable();
  const trust = Buffer.from(ca);
  const scope = Object.freeze({ environmentId, projectId, workflow: modelTierWorkflow });
  return Object.freeze({
    scope,
    async route(requestScope, input, defaultAdvice) {
      const fallback = { advice: defaultAdvice, proof: null };
      try {
        if (!matchesScope(requestScope, scope)) return fallback;
        const encoded = encodeModelTierInput(input, projectSlug);
        if (encoded === null) return fallback;
        const wire = JSON.stringify({ scope, source: modelTierSource, input: JSON.parse(encoded) });
        if (Buffer.byteLength(wire) > proofLimit) return fallback;
        const response = await new Promise((resolve, reject) => {
          const req = request({
            host: "127.0.0.1", port, servername: proofHost, ca: trust,
            rejectUnauthorized: true, minVersion: "TLSv1.2", agent: false,
            method: "POST", path: proofPath, signal: AbortSignal.timeout(10_000),
            headers: { Authorization: "Bearer " + callerToken, "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(wire) },
          }, resolve);
          req.on("error", reject);
          req.end(wire);
        });
        try {
          if (response.statusCode !== 200 || response.headers["content-type"] !== "application/json") return fallback;
          const proof = await readProofJson(response);
          if (!proof || Object.keys(proof).length !== 5 || !matchesScope(proof.scope, scope) ||
              proof.source !== modelTierSource || proof.distribution !== "complete" ||
              !Number.isFinite(proof.confidence) || proof.confidence < 0.8 || proof.confidence > 1) return fallback;
          const choice = modelTierChoices.find(({ value }) => proof.action === "tier." + value);
          if (!choice) return fallback;
          return { advice: modelTierAdvice({ action: choice.value }), proof };
        } finally {
          response.destroy();
        }
      } catch {
        return fallback;
      }
    },
  });
}

// The frontend and host callback share this registration. The private IPC
// worker receives only a one-use handle, never input or authority to set scope.
export function createModelTierHostBinding({ callerToken, ...config }) {
  if (!isIngressToken(callerToken)) throw unavailable();
  const callerBearer = Buffer.from(callerToken);
  return createHostBinding(callerToken, config, timeoutMs =>
    registerModelTier({ ...config, timeoutMs }, callerBearer, { includeProbabilities: true }));
}

const coordinatorRegistration = Object.freeze({
  environmentId: "934455b2-2867-4221-8734-2365fb68eec4",
  projectId: "e450c6c4-11ea-48d8-a11e-1aacf1bae809",
  projectSlug: "t3shepherd",
});
// Only the registered Coordinator lane bdcc7b39-7954-4080-a98c-effcd9303c12
// may hold the operator-assigned token. This is procedural lane authority.
export function createProductionModelTierHostBinding({ callerToken, assignmentId, expiresAt }, upstream) {
  const validityMs = expiresAt - Date.now();
  if (typeof assignmentId !== "string" || !/^[a-zA-Z0-9_.:/-]{1,256}$/.test(assignmentId) ||
      !Number.isSafeInteger(expiresAt) || validityMs <= 0 || validityMs > 600_000 ||
      typeof upstream !== "function") throw unavailable();
  const expires = performance.now() + validityMs;
  let armed = true;
  const lifetime = new AbortController();
  const open = (method, path, payload, signal) => {
    if (performance.now() >= expires || lifetime.signal.aborted) throw unavailable();
    return upstream(method, path, payload, AbortSignal.any([signal, lifetime.signal]));
  };
  return createHostBinding(callerToken, coordinatorRegistration, timeoutMs =>
    registerModelTier({ ...coordinatorRegistration, timeoutMs }, undefined, { includeProbabilities: true, upstream: open }), {
    assignmentId,
    claim(id) {
      if (!armed || id !== assignmentId || performance.now() >= expires) return;
      armed = false;
      return expires;
    },
    disarm() {
      armed = false;
      lifetime.abort();
    },
  });
}

function createHostBinding(callerToken, config, register, arm) {
  if (!isIngressToken(callerToken)) throw unavailable();
  const { scope } = register();
  const admissionScope = Object.freeze({ ...scope, rubric: modelTierRubric });
  const pending = new Map();

  return Object.freeze({
    disarm() {
      arm?.disarm();
      pending.clear();
    },
    frontend(peer) {
      return Object.freeze({
        token: callerToken,
        projectSlug: config.projectSlug,
        async invoke(invocationId, input, deadline, assignmentId, requestScope) {
          const remaining = Math.floor(deadline - performance.now());
          if (remaining < 1 || remaining > 8_000 || pending.size >= 8 || pending.has(invocationId)) return;
          if (arm && (arm.assignmentId !== assignmentId || !matchesScope(requestScope, admissionScope) ||
              encodeModelTierInput(input, config.projectSlug) === null)) return;
          const invocation = { input, deadline, assignmentId, consumed: false };
          pending.set(invocationId, invocation);
          try {
            const result = await peer.call(modelTierHostOperation, invocationId, remaining);
            if (result?.invocationId === invocationId && pending.has(invocationId) &&
                performance.now() < deadline) return invocation.evidence;
          } finally {
            pending.delete(invocationId);
          }
        },
      });
    },
    async dispatch(op, invocationId) {
      if (op !== modelTierHostOperation) return { status: 403 };
      const invocation = pending.get(invocationId);
      if (!invocation || invocation.consumed) return { status: 403 };
      invocation.consumed = true;
      const { input, deadline, assignmentId } = invocation;
      if (performance.now() >= deadline) return { status: 502 };
      const expires = arm ? arm.claim(assignmentId) : deadline;
      if (expires === undefined) return { status: 403 };
      const cutoff = Math.min(deadline, expires);
      const remaining = Math.floor(cutoff - performance.now());
      if (remaining < 1) return { status: 502 };
      const { prove } = register(remaining);
      const decision = await prove(scope, input);
      if (!decision || !pending.has(invocationId) || performance.now() >= cutoff) return { status: 502 };
      invocation.evidence = {
        invocationId, scope, rubric: decision.typed.spec_id, source: modelTierSource,
        choice: decision.typed.choice_id, confidence: decision.confidence,
        probabilities: decision.probabilities,
      };
      return { status: 200, invocationId };
    },
  });
}
