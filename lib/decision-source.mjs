import { isAbsolute } from "node:path";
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
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Buffer.isBuffer(ca) || !ca.length ||
      typeof sourceCredentialFile !== "string" || !isAbsolute(sourceCredentialFile)) throw unavailable();
  const trust = Buffer.from(ca);
  const route = createTypedDecisionRouter({ ...rubric, timeoutMs }, async ({ body }, signal) => {
    const credential = await readIngressToken(sourceCredentialFile);
    signal.throwIfAborted();
    if (!credential) throw unavailable();
    const [{ name, instructions, choices }] = body.questions;
    const criteria = Object.fromEntries(choices.map(({ value, description }) => [value, description ?? null]));
    const open = createFixtureEgress({ port, ca: trust, credential, systemOne: true, idleMs: 8_000 });
    const response = await open("POST", systemOneRoute, {
      model: fixtureModel,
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

  return Object.freeze({
    scope: scopeBinding,
    async route(scope, input) {
      if (!scope || Object.keys(scope).length !== 3 || !Object.entries(scopeBinding).every(([key, value]) =>
        Object.hasOwn(scope, key) && scope[key] === value)) throw unavailable();
      return route(input);
    },
  });
}
