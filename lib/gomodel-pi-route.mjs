import { resolveAttributedRoute } from "./gomodel-attributed-route.mjs";
import { VIRTUAL_MODELS } from "./gomodel-contract.mjs";

export const piChatPath = "/v1/chat/completions";
const maxBodyBytes = 1024 * 1024;
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:@+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@+-]*)*$/;

export async function resolvePiRoute(config) {
  const { cwd, enabledModels } = config;
  if (!Array.isArray(enabledModels) || !enabledModels.length) {
    throw new TypeError("Pi Chat Completions requires exact enabled model IDs");
  }
  const models = new Set(enabledModels);
  for (const id of models) {
    if (typeof id !== "string" || !modelId.test(id) || id.toLowerCase() === VIRTUAL_MODELS.decision) {
      throw new TypeError("Pi Chat Completions requires exact enabled model IDs");
    }
  }
  const route = await resolveAttributedRoute(config, { cwd, provider: "pi", providerInstanceId: "pilot-pi" });
  if (!route) throw new TypeError("Pi Chat Completions requires one Pilot Pi lane at the configured working directory");
  return { ...route, models };
}

export async function readPiChatBody(req, models) {
  const types = req.headersDistinct["content-type"];
  if (types?.length !== 1 || types[0].split(";")[0].trim().toLowerCase() !== "application/json" ||
      req.headers["content-encoding"] !== undefined) return { status: 415 };
  if (Number(req.headers["content-length"]) > maxBodyBytes) return { status: 413 };

  try {
    const parts = [];
    let bytes = 0;
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      bytes += part.length;
      if (bytes > maxBodyBytes) return { status: 413 };
      parts.push(part);
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, bytes));
    // Retain the original numeric literals in tool schemas and other Pi fields.
    const body = JSON.parse(json, (_key, value, context) =>
      typeof value === "number" ? JSON.rawJSON(context.source) : value);
    if (typeof body?.model !== "string" || !Object.hasOwn(body, "model") || Object.keys(body).some(key =>
      key !== "model" && key.toLowerCase() === "model")) return { status: 400 };
    if (!models.has(body.model)) return { status: 403 };

    // Serialize the checked object so gateway parsers can see only one model field.
    return { body: Buffer.from(JSON.stringify(body)) };
  } catch {
    return { status: 400 };
  }
}
