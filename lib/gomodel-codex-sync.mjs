import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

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

function syncPaths(authFile, statusDir) {
  if (typeof authFile !== "string" || typeof statusDir !== "string" ||
      !isAbsolute(authFile) || !isAbsolute(statusDir) || basename(resolve(authFile)) === statusFilename) {
    throw new Error("invalid_arguments");
  }
  return { authFile: resolve(authFile), statusDir: resolve(statusDir) };
}

async function readAuth(path, protectedSource) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) return undefined;
    if (protectedSource && (info.nlink !== 1 || ![0o400, 0o600].includes(info.mode & 0o7777))) return undefined;

    const bytes = Buffer.alloc(64 * 1024 + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) return utf8.decode(bytes.subarray(0, offset));
      offset += bytesRead;
    }
  } catch {
    return undefined;
  } finally {
    await file?.close().catch(() => {});
  }
}

async function writeStatus(destination, status) {
  // Keep every write and cleanup relative to the validated directory descriptor.
  const anchor = `/proc/self/fd/${destination.fd}`;
  const pending = join(anchor, `.gomodel-codex-sync-${randomUUID()}`);
  const file = await open(pending, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(status) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, join(anchor, statusFilename));
  } catch (error) {
    await unlink(pending);
    throw error;
  }
  await destination.sync();
}

async function monitorAuthFile({ authFile, statusDir }, inspect, protectedSource = false) {
  try {
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | (protectedSource ? constants.O_NOFOLLOW : 0);
    const destination = await open(statusDir, flags);
    try {
      const info = await destination.stat();
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) {
        throw new Error("unsafe_status_directory");
      }
      if (protectedSource && (info.mode & 0o7777) !== 0o700) throw new Error("unsafe_status_directory");

      const status = await inspect(await readAuth(authFile, protectedSource));
      await writeStatus(destination, status);
      return status;
    } finally {
      await destination.close();
    }
  } catch {
    throw new Error("status_write_failed");
  }
}

export function runCodexExpiryMonitor({ authFile, statusDir, force = false }) {
  return monitorAuthFile(syncPaths(authFile, statusDir), auth => inspectCodexAuth(auth, { force }));
}

const relayReplyCodes = new Map([
  ["applied", 200], ["unchanged", 200], ["invalid_token", 400], ["expired_token", 400],
  ["denied", 403], ["update_in_progress", 409], ["reconciliation_required", 409],
]);

// Only the supervisor holds the rotation capability.
export function createCodexRelaySync({ slot, authFile, statusDir, protectedSource = false, now = Date.now }) {
  const paths = syncPaths(authFile, statusDir);
  let lastSyncedAt = null;

  async function apply(auth, scope, force) {
    const credential = readToken(auth);
    const status = describe(auth, credential, now(), lastSyncedAt);
    if (status.status === "error" || status.status === "expired") return status;

    let reply;
    try {
      reply = await slot.rotate(scope, credential.token, { force });
    } catch {
      // A missing acknowledgement leaves publication uncertain.
    }
    const result = reply?.result;
    const code = relayReplyCodes.get(result);
    if (code === undefined || !isDeepStrictEqual(reply, { status: code, result })) {
      slot.fence();
      return withError(status, "save_unconfirmed");
    }
    if (result === "unchanged") return status;
    if (result === "expired_token") return { ...status, status: "expired" };
    if (result !== "applied") return withError(status, result);

    lastSyncedAt = new Date(now()).toISOString();
    return { ...status, lastSyncedAt };
  }

  return function sync({ force = false, scope = slot.scope } = {}) {
    return monitorAuthFile(paths, auth => apply(auth, scope, force), protectedSource);
  };
}

export const createFixtureCodexRelaySync = createCodexRelaySync;

// In-process fixture for the pinned GoModel release. The endpoint replaces the definition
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
