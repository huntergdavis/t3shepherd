import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeCodexAccessToken } from "./gomodel-codex-sync.mjs";

export const codexAcknowledgementFilename = "codex-acknowledgement.json";
export const providerCredentialPath = "/admin/provider-credentials";
const refused = Object.freeze({ status: 403, result: "denied" });
const unconfirmed = Object.freeze({ status: 502, result: "save_unconfirmed" });

const reconcile = Object.freeze({ status: 409, result: "reconciliation_required" });
export const isCodexIdentity = value => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const maskedHint = token => token.slice(0, 5) + "*".repeat(11) + token.slice(-3) + "#1";

export function codexRotationDenial(operation, input) {
  if (operation === "rotate-codex" && input && typeof input === "object" &&
      Object.keys(input).length === 1 && Object.hasOwn(input, "token")) return null;
  return refused;
}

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

export async function openAcknowledgementDirectory(path) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await directory.stat();
    if (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) throw new Error("unsafe_ack_directory");
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

export const acknowledgementMaxBytes = 4096;

export function readAcknowledgement(path) {
  return readPrivateJson(path, acknowledgementMaxBytes);
}

export async function readPrivateJson(path, maxBytes = Infinity) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 ||
        info.nlink !== 1 || info.size > maxBytes) throw new Error("unsafe_ack_file");
    const chunks = [];
    for await (const chunk of file.createReadStream({ autoClose: false, ...(Number.isFinite(maxBytes) && { end: maxBytes }) })) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (bytes.length > maxBytes) throw new Error("unsafe_ack_file");
    return JSON.parse(bytes.toString("utf8")) ?? {};
  } finally {
    await file.close();
  }
}

export async function writeAcknowledgement(directory, path, record) {
  const pending = join(`/proc/self/fd/${directory.fd}`, `.codex-ack-${randomUUID()}`);
  const file = await open(pending, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(record) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, path);
    await directory.sync();
  } finally {
    await unlink(pending).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

// The fixture supervisor binds transport and IDs to its private backend and
// state. It must own all writes and use a new epoch only after fencing the old
// backend. Native GET and PUT have neither instance identity nor a write fence.
export function createCodexOperatorUpdate({
  config, request, acknowledgementDir, gateway, state, epoch, now = Date.now,
}) {
  const settings = codexQualificationSettings(config);
  if (typeof acknowledgementDir !== "string" || !isAbsolute(acknowledgementDir) ||
      ![gateway, state, epoch].every(isCodexIdentity)) throw new Error("invalid_operator_binding");
  const binding = { gateway, state, settings };
  let inFlight = false;
  let confirmation;
  let needsFence = false;

  async function listRow() {
    const listed = await request("GET", providerCredentialPath);
    if (listed.status !== 200 || !Array.isArray(listed.body)) throw new Error("provider_list_unavailable");
    const rows = listed.body.filter(row => row?.name === settings.name);
    return rows.length === 1 && matchedRow(rows[0], settings) ? rows[0] : null;
  }

  return async (operation, input) => {
    const denial = codexRotationDenial(operation, input);
    if (denial) return denial;
    if (typeof input.token !== "string" || input.token.length > 16_384) {
      return { status: 400, result: "invalid_token" };
    }
    const credential = decodeCodexAccessToken(input.token);
    if (!credential) return { status: 400, result: "invalid_token" };
    if (credential.expiresMs <= now()) return { status: 400, result: "expired_token" };
    if (inFlight) return { status: 409, result: "update_in_progress" };

    if (needsFence) return reconcile;
    inFlight = true;
    const lastConfirmed = confirmation;
    confirmation = undefined;
    let directory;
    try {
      directory = await openAcknowledgementDirectory(acknowledgementDir);
      // Keep all receipt operations relative to the validated private directory.
      const path = join(`/proc/self/fd/${directory.fd}`, codexAcknowledgementFilename);
      const prior = await readAcknowledgement(path);
      if (prior !== null && (prior.version !== 1 || !isDeepStrictEqual(prior.binding, binding) ||
          !isCodexIdentity(prior.epoch) || !["pending", "saved"].includes(prior.status) ||
          typeof prior.digest !== "string" || !/^[a-f0-9]{64}$/.test(prior.digest))) return reconcile;
      if (prior?.status === "pending" && prior.epoch === epoch) return reconcile;

      const row = await listRow();
      if (!row) return refused;
      if (credential.expiresMs <= now()) return { status: 400, result: "expired_token" };
      const expectedHint = maskedHint(credential.token);
      if (prior?.status === "saved" && prior.epoch === epoch && prior.digest === credential.sha256) {
        if (row.api_keys[0] !== expectedHint) return reconcile;
        if (lastConfirmed?.digest === prior.digest) {
          confirmation = lastConfirmed;
          return { status: 200, result: "unchanged" };
        }
      }

      needsFence = true;
      const record = { version: 1, binding, epoch, digest: credential.sha256 };
      await writeAcknowledgement(directory, path, { ...record, status: "pending" });
      if (credential.expiresMs <= now()) {
        // PUT has not been called. Undo the pending record durably before lifting the fence.
        if (prior === null) {
          await unlink(path);
          await directory.sync();
        } else {
          await writeAcknowledgement(directory, path, prior);
        }
        if (lastConfirmed && prior?.status === "saved" && prior.epoch === epoch &&
            prior.digest === lastConfirmed.digest && row.api_keys[0] === lastConfirmed.hint) {
          confirmation = lastConfirmed;
        }
        needsFence = false;
        return { status: 400, result: "expired_token" };
      }

      const saved = await request("PUT", providerCredentialPath, { ...settings, api_keys: [credential.token] });
      if (saved.status !== 200 || !matchedRow(saved.body, settings) ||
          saved.body.api_keys[0] !== expectedHint ||
          (await listRow())?.api_keys[0] !== expectedHint) return unconfirmed;

      await writeAcknowledgement(directory, path, { ...record, status: "saved" });
      confirmation = { digest: credential.sha256, hint: expectedHint };
      needsFence = false;
      return { status: 200, result: "saved" };
    } catch {
      return unconfirmed;
    } finally {
      await directory?.close().catch(() => {});
      inFlight = false;
    }
  };
}
