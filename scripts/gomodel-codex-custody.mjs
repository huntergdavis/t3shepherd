import { lstat, realpath } from "node:fs/promises";
import { request } from "node:http";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acknowledgementMaxBytes, openAcknowledgementDirectory } from "../lib/gomodel-codex-operator.mjs";
import { codexCanary } from "../lib/gomodel-codex-canary.mjs";
import { buildUserPath } from "../lib/gomodel-contract.mjs";
import { chatgptCodexOrigin, codexResponsesPath } from "../lib/gomodel-egress-relay.mjs";
import { directoryAnchor, fileIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { prepareOfflineCodexRelay, waitForRelayOperation } from "./gomodel-codex-offline-relay.mjs";

function requireCustody(ok, phase) {
  if (!ok) throw new Error("Codex custody refused: " + phase);
}

// The pinned, owner-private Unix peer owns the account and the upstream
// transport. The operator never reads or receives the provider credential.
export async function openCodexCustody({ socket, identity }) {
  requireCustody(isAbsolute(socket) && /^[0-9]+:[0-9]+$/u.test(identity), "socket pin");
  const parent = dirname(socket);
  requireCustody(socket === join(await realpath(parent), basename(socket)), "canonical socket");
  const directory = await openAcknowledgementDirectory(parent);
  const socketPath = join(directoryAnchor(directory), basename(socket));
  async function checkSocket() {
    const info = await lstat(socketPath, { bigint: true });
    requireCustody(info.isSocket() && info.uid === BigInt(process.getuid()) &&
      (info.mode & 0o777n) === 0o600n && info.nlink === 1n && fileIdentity(info) === identity, "socket identity");
  }

  async function send(operation, payload, kind, signal) {
    await checkSocket();
    const body = JSON.stringify(payload);
    const response = await new Promise((resolve, reject) => {
      const client = request({ socketPath, path: "/v1/codex/" + operation, method: "POST",
        agent: false, maxHeaderSize: 8192, signal,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, resolve);
      client.once("error", reject);
      client.end(body);
    });
    try {
      await checkSocket();
      if (response.statusCode === 204 && (kind === "ack" || kind === "usage")) {
        response.destroy();
        return;
      }
      const media = response.headersDistinct["content-type"];
      const expected = kind === "stream" ? "text/event-stream" : "application/json";
      requireCustody(kind !== "ack" && response.statusCode === 200 && media?.length === 1 &&
        media[0].split(";")[0].trim().toLowerCase() === expected, operation);
      if (kind === "stream") return response;
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        requireCustody(size <= acknowledgementMaxBytes, "response limit");
        chunks.push(chunk);
      }
      requireCustody(response.complete, operation);
      return JSON.parse(Buffer.concat(chunks));
    } catch (error) {
      response.destroy();
      throw error;
    }
  }

  try {
    await checkSocket();
    return {
      apply: (target, signal) => send("apply", { target }, "ack", signal),
      readStatus: (target, signal) => send("status", { target }, "json", signal),
      openResponses: (target, requestId, body, signal) => send("responses", { target, requestId, body }, "stream", signal),
      readUsage: (target, requestId, signal) => send("usage", { target, requestId }, "usage", signal),
      revoke: (target, signal) => send("revoke", { target }, "ack", signal),
      close: () => directory.close(),
    };
  } catch (error) {
    await directory.close();
    throw error;
  }
}

export const codexDurablePurpose = "codex-durable-enrollment";
export const codexTurnTimeoutMs = 50_000;

export function codexCustodyTarget(plan, planSha256) {
  const { lane, window, budget, relayOrigin: origin } = plan;
  return structuredClone({ planSha256, origin, epoch: window.epoch, scope: buildUserPath(lane),
    model: codexCanary.model, maxRequests: 1, budget, lane, purpose: plan.purpose, host: plan.host, uid: plan.uid,
    notBefore: window.notBefore, deadline: window.deadline, ...(plan.purpose === codexDurablePurpose && {
      custody: plan.custody, turnTimeoutMs: codexTurnTimeoutMs,
    }),
    upstream: { origin: chatgptCodexOrigin, path: codexResponsesPath, method: "POST" } });
}

export async function prepareCustodiedCodexRelay(plan, planSha256, custody) {
  const target = codexCustodyTarget(plan, planSha256);
  const { origin, epoch, scope, model, maxRequests, budget } = target;
  const leaseScope = { planSha256, origin, epoch, scope, model, maxRequests, budget };
  const durable = target.purpose === codexDurablePurpose;
  let applyStarted, appliedAt, closing;
  function call(operation, signal, ...args) {
    const timeout = AbortSignal.timeout(5000);
    const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return waitForRelayOperation(() => custody[operation](structuredClone(target), ...args, bounded), bounded);
  }
  const relay = await prepareOfflineCodexRelay({
    base: target.lane.base, origin, durable,
    async readApplied(signal) {
      const status = await call("readStatus", signal);
      const time = Date.parse(status?.appliedAt);
      requireCustody(Number.isFinite(time) && new Date(time).toISOString() === status.appliedAt &&
        applyStarted <= time && time <= Date.now() && (!appliedAt || appliedAt === status.appliedAt) &&
        isDeepStrictEqual(status, { target, state: "applied", appliedAt: status.appliedAt }), "apply status");
      appliedAt = status.appliedAt;
      return { ...leaseScope, ready: true, appliedAt };
    },
    openFixtureStream: (body, signal, requestId, turn) => durable
      ? custody.openResponses(structuredClone(target), requestId, body, signal, turn)
      : custody.openResponses(structuredClone(target), requestId, body, signal),
  });
  function close() {
    return closing ??= (async () => {
      try { return await relay.close(); }
      finally {
        if (applyStarted !== undefined) {
          // An uncertain acknowledgement is resolved only by fresh readback.
          await call("revoke").catch(() => {});
          requireCustody(isDeepStrictEqual(await call("readStatus"), { target, state: "revoked" }), "revocation readback");
        }
      }
    })();
  }
  return {
    close,
    async acquireRelay(signal) {
      requireCustody(applyStarted === undefined && !closing, "one apply");
      applyStarted = Date.now();
      await call("apply", signal);
      const lease = await relay.acquireRelay(plan, planSha256, signal);
      return { ...lease, close, async readReceipt(activeSignal) {
        const wire = lease.readReceipt(activeSignal);
        if (!wire) return;
        // Keep the original Unix peer's positional contract for one-turn apply.
        const usage = durable
          ? await call("readUsage", activeSignal, wire.requestId, wire.turn)
          : await call("readUsage", activeSignal, wire.requestId);
        if (usage === undefined) return;
        const { requestId, responseId, tokens, attempts, retries } = wire;
        requireCustody(isDeepStrictEqual(usage, { target, requestId, responseId, tokens, attempts, retries, rows: 1,
          ...(durable && { turn: wire.turn }),
        }),
          "joined upstream usage");
        return wire;
      } };
    },
  };
}
