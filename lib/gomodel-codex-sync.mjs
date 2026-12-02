import { createHash } from "node:crypto";

export const statusFilename = "gomodel-codex-sync.json";
const expiryWarningMs = 24 * 60 * 60 * 1000;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function decodeSegment(segment) {
  const bytes = Buffer.from(segment, "base64url");
  if (!segment || bytes.toString("base64url") !== segment) throw new Error("invalid_jwt");
  return bytes;
}

export function decodeCodexAccessToken(token) {
  try {
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(utf8.decode(decodeSegment(parts[0])));
    const claims = JSON.parse(utf8.decode(decodeSegment(parts[1])));
    decodeSegment(parts[2]);
    if (typeof header?.alg !== "string" || !header.alg.trim() || header.alg.toLowerCase() === "none") {
      return null;
    }
    const expiresMs = claims?.exp * 1000;
    if (typeof claims?.exp !== "number" || !Number.isSafeInteger(expiresMs) || expiresMs <= 0 ||
        expiresMs > 8.64e15) return null;
    // Expiry is decoded metadata. The fixture does not authenticate JWT signatures.
    return { token, expiresMs, sha256: createHash("sha256").update(token).digest("hex") };
  } catch {
    return null;
  }
}

function readToken(authJson) {
  try {
    return decodeCodexAccessToken(JSON.parse(authJson)?.tokens?.access_token);
  } catch {
    return null;
  }
}

function describe(authJson, credential, now, lastSyncedAt = null) {
  const status = {
    status: "ok",
    expiresAt: credential ? new Date(credential.expiresMs).toISOString() : null,
    lastSyncedAt,
    tokenSha256Prefix: credential?.sha256.slice(0, 12) ?? null,
    error: null,
  };
  if (!credential) return withError(status, authJson === undefined ? "auth_unreadable" : "invalid_auth");
  if (credential.expiresMs <= now) return { ...status, status: "expired" };
  if (credential.expiresMs - now < expiryWarningMs) return { ...status, status: "expiring_soon" };
  return status;
}

function withError(status, error) {
  return { ...status, status: "error", error };
}

export function inspectCodexAuth(authJson, { force = false, now = Date.now() } = {}) {
  const status = describe(authJson, readToken(authJson), now);
  if (force && (status.status === "ok" || status.status === "expiring_soon")) {
    return withError(status, "rotation_unavailable");
  }
  return status;
}

// In-process fixture for GoModel v0.2.8. The endpoint replaces the definition
// of a dedicated admin-managed provider. No production transport is wired up.
export function createFixtureRotator({ send, masterKey, now = Date.now }) {
  if (typeof send !== "function" || typeof masterKey !== "string" || !/^[\x21-\x7e]+$/.test(masterKey)) {
    throw new Error("invalid_fixture");
  }
  let acknowledgedHash;
  let lastSyncedAt = null;
  let inFlight = false;

  return async function rotate(authJson, { force = false } = {}) {
    const credential = readToken(authJson);
    const status = describe(authJson, credential, now(), lastSyncedAt);
    if (status.status === "error" || status.status === "expired") return status;
    if (inFlight) return withError(status, "sync_in_progress");
    if (!force && credential.sha256 === acknowledgedHash) return status;

    inFlight = true;
    acknowledgedHash = undefined;
    try {
      const code = await send({
        method: "PUT",
        path: "/admin/provider-credentials",
        headers: { authorization: `Bearer ${masterKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "chatgpt", type: "chatgpt", api_keys: [credential.token] }),
      });
      if (code !== 200 && code !== 204) return withError(status, "gateway_rejected");
      lastSyncedAt = new Date(now()).toISOString();
      acknowledgedHash = credential.sha256;
      return { ...status, lastSyncedAt };
    } catch {
      return withError(status, "gateway_unavailable");
    } finally {
      inFlight = false;
    }
  };
}
