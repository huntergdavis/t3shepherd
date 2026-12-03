import { createHash, randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createFixtureCodexRelaySync, decodeCodexAccessToken } from "./gomodel-codex-sync.mjs";
import {
  codexQualificationSettings, isCodexIdentity, openAcknowledgementDirectory, readAcknowledgement, writeAcknowledgement,
} from "./gomodel-codex-operator.mjs";
import { codexResponsesPath, createFixtureCodexEgress, fixtureUpstreamHost } from "./gomodel-egress-relay.mjs";

export const relayAcknowledgementFilename = "codex-relay-acknowledgement.json";
const unavailable = () => new Error("Relay slot unavailable");
const denied = Object.freeze({ status: 403, result: "denied" });
const reconcile = Object.freeze({ status: 409, result: "reconciliation_required" });
const expired = Object.freeze({ status: 400, result: "expired_token" });

// A private fixture supervisor owns the directory and the only writer capability.
// The lease has no stale-lock takeover. Closing the old slot fences a new epoch.
export async function createFixtureCodexRelaySlot({
  config, acknowledgementDir, relay, state, port, ca, idleMs, onIdle, now = Date.now, monitor,
}) {
  const { name, models: [model] } = codexQualificationSettings(config);
  if (typeof acknowledgementDir !== "string" || !isAbsolute(acknowledgementDir) ||
      ![relay, state].every(isCodexIdentity) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !Buffer.isBuffer(ca) || !ca.length) throw unavailable();
  const trust = Buffer.from(ca);
  const destination = Object.freeze({
    name, model, origin: "https://" + fixtureUpstreamHost + ":" + port,
    path: codexResponsesPath, trustSha256: createHash("sha256").update(trust).digest("hex"),
  });
  const directory = await openAcknowledgementDirectory(acknowledgementDir);
  const anchor = `/proc/self/fd/${directory.fd}`;
  const leasePath = join(anchor, ".codex-relay-owner");
  const receiptPath = join(anchor, relayAcknowledgementFilename);
  const epoch = randomUUID();
  let lease, binding, scope, sync;
  try {
    const { dev, ino } = await directory.stat({ bigint: true });
    binding = Object.freeze({ destination, relay, state, directory: dev + ":" + ino });
    scope = Object.freeze({ ...binding, epoch });
    if (monitor !== undefined) {
      const { authFile, statusDir } = monitor;
      sync = createFixtureCodexRelaySync({ slot: { scope, rotate, fence }, authFile, statusDir, now });
    }
    lease = await open(leasePath, "wx", 0o600);
    await directory.sync();
  } catch {
    await lease?.close().catch(() => {});
    await directory.close().catch(() => {});
    throw unavailable();
  }

  let active;
  let pending = false;
  let fenced = false;
  let monitoring = false;
  let requests = 0;
  let closing;

  function fence() {
    fenced = true;
    active = undefined;
  }

  async function rotate(target, token, { force = false } = {}) {
    if (closing || !isDeepStrictEqual(target, scope)) return denied;
    if (pending) return { status: 409, result: "update_in_progress" };
    if (fenced) return reconcile;
    const decoded = typeof token === "string" && token.length <= 16_384 && decodeCodexAccessToken(token);
    if (!decoded) return { status: 400, result: "invalid_token" };

    let send;
    try {
      // The handler closes over both the exact token and its derived account claim.
      send = createFixtureCodexEgress({ port, ca: trust, idleMs, onIdle, credential: token });
    } catch {
      return { status: 400, result: "invalid_token" };
    }
    pending = true;
    try {
      if (decoded.expiresMs <= now()) return expired;
      const prior = await readAcknowledgement(receiptPath);
      if (fenced) return reconcile;
      if ((prior !== null && (prior.version !== 1 || !isDeepStrictEqual(prior.binding, binding) ||
          !isCodexIdentity(prior.epoch) || !["pending", "saved"].includes(prior.status) ||
          typeof prior.digest !== "string" || !/^[a-f0-9]{64}$/.test(prior.digest))) ||
          (prior?.epoch === epoch && prior.status === "pending") ||
          (active && (prior?.epoch !== epoch || prior.digest !== active.digest))) {
        fence();
        return reconcile;
      }
      if (decoded.expiresMs <= now()) return expired;
      if (!force && active?.digest === decoded.sha256) return { status: 200, result: "unchanged" };

      const record = { version: 1, binding, epoch, digest: decoded.sha256 };
      for (const status of ["pending", "saved"]) {
        await writeAcknowledgement(directory, receiptPath, { ...record, status });
        if (fenced) return reconcile;
        if (decoded.expiresMs <= now()) {
          fence();
          return expired;
        }
      }
      active = { digest: decoded.sha256, expiresMs: decoded.expiresMs, send };
      return { status: 200, result: "applied" };
    } catch {
      fence();
      return { status: 502, result: "save_unconfirmed" };
    } finally {
      pending = false;
    }
  }

  async function forward(input, signal) {
    const snapshot = active;
    if (closing || pending || fenced || !snapshot || snapshot.expiresMs <= now() || input?.body?.model !== model) {
      throw unavailable();
    }
    requests++;
    try {
      const response = await snapshot.send("POST", codexResponsesPath, input, signal);
      void response.closed.then(() => requests--);
      return response;
    } catch {
      requests--;
      throw unavailable();
    }
  }

  async function syncOnce(options) {
    if (closing || monitoring) throw unavailable();
    monitoring = true;
    try {
      return await sync(options);
    } finally {
      monitoring = false;
    }
  }

  function close() {
    if (monitoring || pending || requests) return Promise.reject(unavailable());
    if (!closing) {
      active = undefined;
      closing = (async () => {
        try {
          await unlink(leasePath);
          await directory.sync();
        } finally {
          await lease.close().finally(() => directory.close());
        }
      })().catch(() => { throw unavailable(); });
    }
    return closing;
  }

  return Object.freeze({ scope, forward, close, ...(sync ? { sync: syncOnce } : { rotate, fence }) });
}
