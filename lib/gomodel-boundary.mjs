import { pipeline } from "node:stream/promises";
import { timingSafeEqual } from "node:crypto";
import { buildAttributionHeaders, normalizeSlug, VIRTUAL_MODELS } from "./gomodel-contract.mjs";

export const decisionsRoute = "/v1/decisions";
const maxBodyBytes = 64 * 1024;
const roles = new Set(["system", "user", "assistant"]);
const bearerToken = /^[A-Za-z0-9_-]{24,128}$/;

function reply(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function authorizes(req, expected) {
  const values = req.headersDistinct.authorization;
  if (values?.length !== 1 || !values[0].startsWith("Bearer ")) return false;
  const actual = Buffer.from(values[0].slice(7));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function hasOnly(object, fields) {
  return object && typeof object === "object" && !Array.isArray(object) &&
    Object.keys(object).length === fields.length && fields.every(field => Object.hasOwn(object, field));
}

async function readBody(req) {
  const type = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json" || Number(req.headers["content-length"]) > maxBodyBytes) return undefined;
  const parts = [];
  let bytes = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    bytes += part.length;
    if (bytes > maxBodyBytes) return undefined;
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString("utf8")); }
  catch { return undefined; }
}

function chatBody(body, model) {
  const fields = body && Object.hasOwn(body, "stream") ? ["model", "messages", "stream"] : ["model", "messages"];
  if (!hasOnly(body, fields) || (fields.length === 3 && typeof body.stream !== "boolean") || body.model !== model ||
      !Array.isArray(body.messages) || body.messages.length === 0) return undefined;
  if (!body.messages.every(item => hasOnly(item, ["role", "content"]) &&
    roles.has(item.role) && typeof item.content === "string")) return undefined;
  return { model, messages: body.messages, ...(fields.length === 3 && { stream: body.stream }) };
}

function decisionQuestion(body) {
  if (!hasOnly(body, ["model", "input", "questions"]) || body.model !== VIRTUAL_MODELS.decision ||
      typeof body.input !== "string" || !body.input.trim() ||
      !Array.isArray(body.questions) || body.questions.length !== 1) return undefined;
  const [question] = body.questions;
  if (!hasOnly(question, ["name", "type", "instructions"]) || question.type !== "predicate" ||
      typeof question.name !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(question.name) ||
      typeof question.instructions !== "string" || !question.instructions.trim()) return undefined;
  return question;
}

// Narrow inference and usage boundary. The caller
// establishes the private transport and owns the server-side credentials.
export function createGoModelBoundary({ inferenceToken, deskToken, attribution, deskProject, model, infer, readUsage, decision }) {
  const chat = inferenceToken !== undefined;
  if ((chat && (typeof inferenceToken !== "string" || !bearerToken.test(inferenceToken))) ||
      typeof deskToken !== "string" || !bearerToken.test(deskToken) || inferenceToken === deskToken) {
    throw new TypeError("Distinct inference and Desk tokens are required.");
  }
  if ((chat && (typeof model !== "string" || !model || typeof infer !== "function" || attribution?.role === undefined)) ||
      (!chat && (model !== undefined || infer !== undefined || decision === undefined)) ||
      typeof readUsage !== "function" || attribution?.project === undefined) {
    throw new TypeError("Explicit inference attribution, model and private methods are required.");
  }
  const headers = chat && buildAttributionHeaders(attribution);
  const scope = "/projects/" + normalizeSlug(deskProject);
  const inference = chat && Buffer.from(inferenceToken);
  const desk = Buffer.from(deskToken);
  let decisionBearer, decisionHeaders;
  if (decision !== undefined) {
    if (typeof decision?.token !== "string" || !bearerToken.test(decision.token) ||
        [inferenceToken, deskToken].includes(decision.token) || typeof decision.invoke !== "function") {
      throw new TypeError("A distinct Decisions token and private method are required.");
    }
    decisionBearer = Buffer.from(decision.token);
    decisionHeaders = buildAttributionHeaders({
      project: attribution.project, role: "decision-router", provider: "opencode-decisions", vmodel: VIRTUAL_MODELS.decision,
    });
  }


  return async (req, res) => {
    try {
      if (inference && req.method === "POST" && req.url === "/v1/chat/completions" && authorizes(req, inference)) {
        const body = chatBody(await readBody(req), model);
        if (!body) return reply(res, 400, { error: "invalid inference request" });
        const abort = new AbortController();
        const close = () => { if (!res.writableFinished) abort.abort(); };
        res.once("close", close);
        try {
          const result = await infer({ body, headers: { ...headers } }, abort.signal);
          if (body.stream) {
            if (result.type !== "text/event-stream") return reply(res, 502, { error: "inference unavailable" });
            res.writeHead(200, { "Content-Type": result.type, "Cache-Control": "no-store" });
            return await pipeline(result.body, res, { signal: abort.signal });
          }
          if (result.status !== 200 || !Array.isArray(result.body?.choices)) {
            return reply(res, 502, { error: "inference unavailable" });
          }
          return reply(res, 200, result.body);
        } finally {
          res.off("close", close);
          abort.abort();
        }
      }
      if (decisionBearer && req.method === "POST" && req.url === decisionsRoute && authorizes(req, decisionBearer)) {
        const body = await readBody(req);
        const question = decisionQuestion(body);
        if (!question) return reply(res, 400, { error: "invalid decision request" });
        const result = await decision.invoke({ body, headers: { ...decisionHeaders } });
        const answers = result.body?.answers;
        const answer = answers?.[0];
        let outcome;
        if (result.status !== 200) outcome = "gateway_non_200";
        else if (!Array.isArray(answers) || answers.length !== 1) outcome = "invalid_shape";
        else if (answer?.type === "refusal" && answer.name === question.name) outcome = "refusal";
        else if (answer?.type !== "predicate") outcome = "invalid_shape";
        else if (answer.name !== question.name || !Number.isFinite(answer.probability) ||
            answer.probability < 0 || answer.probability > 1) outcome = "predicate_rejected";
        else outcome = "accepted";
        decision.observe?.(outcome);
        if (outcome !== "accepted") return reply(res, 502, { error: "decision unavailable" });
        return reply(res, 200, result.body);
      }
      if (req.method === "GET" && req.url === "/usage" && authorizes(req, desk)) {
        const result = await readUsage();
        const requests = result.body?.usage?.total_requests;
        if (result.status !== 200 || result.body?.user_path !== scope || !Number.isSafeInteger(requests) || requests < 0) {
          return reply(res, 502, { error: "usage unavailable" });
        }
        return reply(res, 200, { scope, requests });
      }
      return reply(res, 403, { error: "denied" });
    } catch {
      if (res.headersSent) res.destroy();
      else reply(res, 502, { error: "gateway unavailable" });
    }
  };
}
