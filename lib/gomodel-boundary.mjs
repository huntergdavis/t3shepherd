import { pipeline } from "node:stream/promises";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { buildAttributionHeaders, normalizeSlug, VIRTUAL_MODELS } from "./gomodel-contract.mjs";

export const decisionsRoute = "/v1/decisions";
export const modelTierRoute = "/v1/decisions/model-tier-advice";
export const modelTierHostOperation = "typed-model-tier";
const roles = new Set(["system", "user", "assistant"]);
const bearerToken = /^[A-Za-z0-9_-]{24,128}$/;
export const usageWindowDays = Object.freeze([1, 7, 30]);
const daysByUsageRoute = new Map(usageWindowDays.map(days => [`/usage?days=${days}`, days]));
const usageCountFields = [
  "total_requests", "total_input_tokens", "total_output_tokens", "total_tokens",
  "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens",
];
const usageCostFields = ["total_cost", "total_billed_cost"];
const dayMs = 86_400_000;
const usageCacheMs = 30_000;

export function nativeUsagePath(days) {
  if (days === undefined) return "/v1/usage";
  if (usageWindowDays.includes(days)) return `/v1/usage?days=${days}`;
}

function utcMidnight() {
  return Math.floor(Date.now() / dayMs) * dayMs;
}

function isoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function projectUsageWindow(usage, scope, days, requestedDay, completedDay) {
  if (usage?.scope !== scope) return;
  // The native read can start on either UTC date when the request spans midnight.
  const end = usage.end_date === isoDate(requestedDay) ? requestedDay : completedDay;
  const startDate = isoDate(end - (days - 1) * dayMs);
  if (usage.end_date !== isoDate(end) || usage.start_date !== startDate) return;

  const summary = { scope, start_date: startDate, end_date: usage.end_date };
  for (const field of usageCountFields) {
    const value = usage[field];
    if (!Number.isSafeInteger(value) || value < 0) return;
    summary[field] = value;
  }
  for (const field of usageCostFields) {
    const value = usage[field];
    if (value !== null && (!Number.isFinite(value) || value < 0)) return;
    summary[field] = value;
  }
  return summary;
}

export function cachedUsageWindows(scope, readUsage) {
  // Each boundary has one configured scope. Cache only the projected fields.
  const windows = new Map();
  return days => {
    const day = utcMidnight();
    const cached = windows.get(days);
    if (cached?.day === day && performance.now() < cached.expiresAt) return cached.result;

    const entry = { day, expiresAt: Infinity };
    windows.set(days, entry);
    entry.result = (async () => {
      try {
        const usage = await readUsage(days);
        const completedDay = utcMidnight();
        const summary = projectUsageWindow(usage, scope, days, day, completedDay);
        if (summary?.end_date === isoDate(completedDay)) {
          entry.day = completedDay;
          entry.expiresAt = performance.now() + usageCacheMs;
        }
        return summary;
      } catch {
        return undefined;
      } finally {
        if (entry.expiresAt === Infinity && windows.get(days) === entry) windows.delete(days);
      }
    })();
    return entry.result;
  };
}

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
  if (type !== "application/json") return undefined;
  const parts = [];
  for await (const part of req.iterator({ destroyOnReturn: false })) {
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

export function decisionQuestion(body) {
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
export function createGoModelBoundary({ inferenceToken, deskToken, attribution, deskProject, model, infer, readUsage, decision, modelTier }) {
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
  const readUsageWindow = cachedUsageWindows(scope, async days => {
    const result = await readUsage(days);
    if (result?.status === 200) return { ...result.body?.usage, scope: result.body?.user_path };
  });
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

  let modelTierBearer, invokeModelTier;
  if (modelTier !== undefined) {
    const { token, projectSlug, invoke } = modelTier ?? {};
    if (typeof token !== "string" || !bearerToken.test(token) ||
        [inferenceToken, deskToken, decision?.token].includes(token) ||
        projectSlug !== attribution.project || typeof invoke !== "function") {
      throw new TypeError("A distinct model-tier caller and matching project are required.");
    }
    modelTierBearer = Buffer.from(token);
    invokeModelTier = invoke;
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
      if (modelTierBearer && req.method === "POST" && req.url === modelTierRoute && authorizes(req, modelTierBearer)) {
        const body = await readBody(req);
        if (!hasOnly(body, ["input"]) && !hasOnly(body, ["input", "assignmentId"]) &&
            !hasOnly(body, ["input", "assignmentId", "scope"])) {
          return reply(res, 400, { error: "invalid model-tier request" });
        }
        const invocationId = randomUUID();
        const abort = new AbortController();
        const disconnect = () => { if (!res.writableFinished) abort.abort(); };
        res.once("close", disconnect);
        let evidence;
        try {
          if (res.destroyed) return;
          evidence = await invokeModelTier(invocationId, body.input, abort.signal, body.assignmentId, body.scope);
        } finally { res.off("close", disconnect); }
        if (res.destroyed) return;
        if (!evidence || evidence.invocationId !== invocationId) {
          return reply(res, 502, { error: "decision unavailable" });
        }
        return reply(res, 200, evidence);
      }
      if (decisionBearer && req.method === "POST" && req.url === decisionsRoute && authorizes(req, decisionBearer)) {
        const body = await readBody(req);
        const question = decisionQuestion(body);
        if (!question) return reply(res, 400, { error: "invalid decision request" });
        const abort = new AbortController();
        const disconnect = () => { if (!res.writableFinished) abort.abort(); };
        res.once("close", disconnect);
        let result;
        try { result = await decision.invoke({ body, headers: { ...decisionHeaders } }, abort.signal); }
        finally { res.off("close", disconnect); }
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
      const days = daysByUsageRoute.get(req.url);
      if (req.method === "GET" && (req.url === "/usage" || days !== undefined) && authorizes(req, desk)) {
        if (days !== undefined) {
          const summary = await readUsageWindow(days);
          return summary ? reply(res, 200, summary) : reply(res, 502, { error: "usage unavailable" });
        }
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
