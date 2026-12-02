import { isDeepStrictEqual } from "node:util";
import { decodeCodexAccessToken } from "./gomodel-codex-sync.mjs";

export const providerCredentialPath = "/admin/provider-credentials";
const refused = Object.freeze({ status: 403, result: "denied" });
const unconfirmed = Object.freeze({ status: 502, result: "save_unconfirmed" });

export function codexQualificationSettings({ name, model }) {
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(name) ||
      typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(model)) {
    throw new Error("invalid_operator_config");
  }
  return {
    name, type: "chatgpt", enabled: false, billable: false, session_sticky_keys: false,
    base_url: "http://127.0.0.1:1", models: [model], models_mode: "allowlist",
  };
}

function matchedRow(row, settings) {
  if (!row || typeof row !== "object") return false;
  const { api_keys, managed, created_at, updated_at, ...observed } = row;
  return managed === false && Array.isArray(api_keys) && api_keys.length === 1 &&
    typeof api_keys[0] === "string" && /^[A-Za-z0-9_-]{5}\*{11}[A-Za-z0-9_-]{3}#1$/.test(api_keys[0]) &&
    isDeepStrictEqual(observed, settings);
}

// The transport stays on the operator side of inherited IPC. This
// qualification requires a disabled row and exclusive custody of its admin
// writes: the native list and upsert do not offer a conditional update.
export function createCodexOperatorUpdate({ config, request, now = Date.now }) {
  const settings = codexQualificationSettings(config);
  let inFlight = false;

  return async (operation, input) => {
    if (operation !== "rotate-codex" || !input || typeof input !== "object" ||
        Object.keys(input).length !== 1 || !Object.hasOwn(input, "token")) return refused;
    if (typeof input.token !== "string" || input.token.length > 16_384) {
      return { status: 400, result: "invalid_token" };
    }
    const credential = decodeCodexAccessToken(input.token);
    if (!credential) return { status: 400, result: "invalid_token" };
    if (credential.expiresMs <= now()) return { status: 400, result: "expired_token" };
    if (inFlight) return { status: 409, result: "update_in_progress" };

    inFlight = true;
    try {
      const listed = await request("GET", providerCredentialPath);
      if (listed.status !== 200 || !Array.isArray(listed.body)) return unconfirmed;
      const rows = listed.body.filter(row => row?.name === settings.name);
      if (rows.length !== 1 || !matchedRow(rows[0], settings)) return refused;
      if (credential.expiresMs <= now()) return { status: 400, result: "expired_token" };

      const saved = await request("PUT", providerCredentialPath, { ...settings, api_keys: [credential.token] });
      const expectedHint = credential.token.slice(0, 5) + "*".repeat(11) + credential.token.slice(-3) + "#1";
      if (saved.status !== 200 || !matchedRow(saved.body, settings) ||
          saved.body.api_keys[0] !== expectedHint) return unconfirmed;
      return { status: 200, result: "saved" };
    } catch {
      return unconfirmed;
    } finally {
      inFlight = false;
    }
  };
}
