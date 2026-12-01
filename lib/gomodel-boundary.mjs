import { timingSafeEqual } from "node:crypto";
import { buildAttributionHeaders, normalizeSlug } from "./gomodel-contract.mjs";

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

async function chatBody(req, model) {
  const type = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json" || Number(req.headers["content-length"]) > maxBodyBytes) return undefined;
  const parts = [];
  let bytes = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    bytes += part.length;
    if (bytes > maxBodyBytes) return undefined;
    parts.push(part);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(parts).toString("utf8")); }
  catch { return undefined; }
  if (!hasOnly(body, ["model", "messages"]) || body.model !== model ||
      !Array.isArray(body.messages) || body.messages.length === 0) return undefined;
  if (!body.messages.every(item => hasOnly(item, ["role", "content"]) &&
    roles.has(item.role) && typeof item.content === "string")) return undefined;
  return { model, messages: body.messages };
}

// Narrow non-streaming boundary for the disposable qualification. The caller
// establishes the private transport and owns the server-side credentials.
export function createGoModelBoundary({ inferenceToken, deskToken, attribution, deskProject, model, infer, readUsage }) {
  if (typeof inferenceToken !== "string" || !bearerToken.test(inferenceToken) ||
      typeof deskToken !== "string" || !bearerToken.test(deskToken) || inferenceToken === deskToken) {
    throw new TypeError("Distinct inference and Desk tokens are required.");
  }
  if (typeof model !== "string" || !model || typeof infer !== "function" || typeof readUsage !== "function" ||
      attribution?.project === undefined || attribution?.role === undefined) {
    throw new TypeError("Explicit inference attribution, model and private methods are required.");
  }
  const headers = buildAttributionHeaders(attribution);
  const scope = "/projects/" + normalizeSlug(deskProject);
  const inference = Buffer.from(inferenceToken);
  const desk = Buffer.from(deskToken);

  return async (req, res) => {
    try {
      if (req.method === "POST" && req.url === "/v1/chat/completions" && authorizes(req, inference)) {
        const body = await chatBody(req, model);
        if (!body) return reply(res, 400, { error: "invalid inference request" });
        const result = await infer({ body, headers: { ...headers } });
        if (result.status !== 200 || !Array.isArray(result.body?.choices)) {
          return reply(res, 502, { error: "inference unavailable" });
        }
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
