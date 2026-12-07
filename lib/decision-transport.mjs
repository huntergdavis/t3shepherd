import { isAbsolute } from "node:path";
import { openLoopback, readFixtureJson } from "../scripts/gomodel-qualification-runtime.mjs";
import { decisionQuestion, decisionsRoute, modelTierRoute } from "./gomodel-boundary.mjs";
import { loopbackOrigin, resolveGoModelUrls } from "./gomodel-contract.mjs";
import { readIngressToken } from "./gomodel-ingress.mjs";

const bodyCeilingBytes = 64 * 1024;
const httpDeadlineCeilingMs = 8_000;
const unavailable = () => new Error("Decisions transport unavailable");

/**
 * Opt-in client for createDecisionRouter. Supply the literal HTTP IPv4 loopback
 * origin and the absolute path to the assigned frontend Decisions ingress token
 * in a trusted directory. The private gateway key is a separate credential.
 */
export function createGoModelDecisionClient({ origin, decisionIngressFile } = {}) {
  if (typeof origin !== "string" || !origin.startsWith("http://127.0.0.1:") ||
      typeof decisionIngressFile !== "string" || !isAbsolute(decisionIngressFile)) {
    throw new TypeError("Explicit Decisions loopback origin and ingress file are required");
  }
  const { gomodelUrl } = resolveGoModelUrls({ GOMODEL_URL: origin });
  if (!new URL(gomodelUrl).port) throw new TypeError("An explicit non-default Decisions loopback port is required");
  const url = gomodelUrl + decisionsRoute;

  return async (request, callerSignal) => {
    if (!(callerSignal instanceof AbortSignal)) throw unavailable();
    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(httpDeadlineCeilingMs)]);
    let response;
    try {
      signal.throwIfAborted();
      const { method, path, body } = request;
      if (method !== "POST" || path !== decisionsRoute) throw unavailable();
      const question = decisionQuestion(body);
      if (!question || body.input.length + question.instructions.length > bodyCeilingBytes) throw unavailable();
      const { name, type, instructions } = question;
      const payload = { model: body.model, input: body.input, questions: [{ name, type, instructions }] };
      if (Buffer.byteLength(JSON.stringify(payload)) > bodyCeilingBytes) throw unavailable();

      const token = await readIngressToken(decisionIngressFile);
      signal.throwIfAborted();
      if (!token) throw unavailable();
      // The boundary supplies trusted attribution. Use a direct request and keep
      // the same abort signal through headers and the full body read.
      response = await openLoopback(url, {
        method: "POST", body: payload, signal, idleMs: 0,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
      });
      const { statusCode: status, headers } = response;
      const mediaType = headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
      const encoding = headers["content-encoding"]?.trim().toLowerCase();
      if (status !== 200 || mediaType !== "application/json" ||
          (encoding !== undefined && encoding !== "identity") || Number(headers["content-length"]) > bodyCeilingBytes) {
        return { status, body: null };
      }
      const decoded = await readFixtureJson(response, bodyCeilingBytes, { fatalUtf8: true });
      signal.throwIfAborted();
      return { status, body: decoded };
    } catch {
      if (response?.statusCode === 200 && !signal.aborted) return { status: 200, body: null };
      throw unavailable();
    } finally {
      response?.destroy();
    }
  };
}

// The operator binds the typed frontend and caller token separately from
// assignment records. Neither the origin nor authorization comes from stdin.
export function createModelTierDecisionClient({ origin, ingressFile }) {
  if (typeof origin !== "string" || !origin.startsWith("http://127.0.0.1:") ||
      typeof ingressFile !== "string" || !isAbsolute(ingressFile)) {
    throw new TypeError("Explicit typed loopback origin and ingress file are required");
  }
  const gomodelUrl = loopbackOrigin(origin, "MODEL_TIER_ORIGIN");
  if (!new URL(gomodelUrl).port) throw new TypeError("An explicit non-default typed loopback port is required");
  const url = gomodelUrl + modelTierRoute;

  return async (input, assignmentId, scope) => {
    const token = await readIngressToken(ingressFile);
    if (!token) return;
    const signal = AbortSignal.timeout(httpDeadlineCeilingMs);
    const response = await openLoopback(url, {
      method: "POST", body: { input, assignmentId, scope }, signal, idleMs: 0,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
    });
    try {
      const { statusCode, headers } = response;
      if (statusCode !== 200 || headers["content-type"] !== "application/json" ||
          headers["content-encoding"] !== undefined || Number(headers["content-length"]) > bodyCeilingBytes) return;
      const evidence = await readFixtureJson(response, bodyCeilingBytes, { fatalUtf8: true });
      signal.throwIfAborted();
      return evidence;
    } finally {
      response.destroy();
    }
  };
}
