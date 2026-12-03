import { randomBytes } from "node:crypto";
import { codexResponsesPath } from "../lib/gomodel-egress-relay.mjs";
import { readFixtureJson } from "./gomodel-qualification-runtime.mjs";

const provider = "fixture-codex";
const model = "fixture-model";
export const codexFixture = Object.freeze({
  provider, model, selectedModel: provider + "/" + model, userPath: "/projects/" + provider,
  placeholderAccount: "fixture-placeholder-account", route: "/v1/responses",
});

export function codexFixtureProvider(baseUrl, allowedModel = model) {
  return {
    type: "chatgpt", api_key: "${CHATGPT_API_KEY}", base_url: baseUrl,
    models: [allowedModel], models_mode: "allowlist", billable: false, session_sticky_keys: false,
  };
}

export function codexFixtureBearer(account, exp = Math.floor(Date.now() / 1000) + 3600) {
  return [
    Buffer.from('{"alg":"RS256"}').toString("base64url"),
    Buffer.from(JSON.stringify({ exp, "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url"),
    randomBytes(32).toString("base64url"),
  ].join(".");
}

export async function readCodexFixtureRequest(req, placeholder, allowedModel = model) {
  const { authorization, "content-type": type, "chatgpt-account-id": account, "session-id": session } = req.headersDistinct;
  if (req.method !== "POST" || req.url !== codexResponsesPath ||
      authorization?.length !== 1 || authorization[0] !== "Bearer " + placeholder ||
      type?.length !== 1 || type[0] !== "application/json" ||
      account?.length !== 1 || account[0] !== codexFixture.placeholderAccount ||
      (session && session.length !== 1)) return null;
  const body = await readFixtureJson(req);
  if (body?.model !== allowedModel || body.stream !== true || body.store !== false) return null;
  return { body, sessionId: session?.[0] };
}

export const codexFixtureUsage = Object.freeze({ input_tokens: 7, output_tokens: 3, total_tokens: 10 });

const canonicalEvent = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

export function codexFixtureEvents(event = canonicalEvent, modelId = model) {
  const response = { id: "resp_fixture", object: "response", status: "in_progress", model: modelId, output: [] };
  const deltaEvent = delta => event("response.output_text.delta",
    { delta, item_id: "msg_fixture", output_index: 0, content_index: 0 });
  const item = { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "synthetic answer", annotations: [] }] };
  return {
    created: event("response.created", { response }),
    delta: deltaEvent("first-fixture-delta"),
    deltaEvent,
    complete: event("response.output_item.done", { output_index: 0, item }) +
      event("response.completed", { response: { ...response, status: "completed", usage: codexFixtureUsage } }),
  };
}
