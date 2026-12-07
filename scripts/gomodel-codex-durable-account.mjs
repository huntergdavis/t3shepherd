import { mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readAcknowledgement, readPrivateJson, openAcknowledgementDirectory,
  writeAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { observeCanaryStream } from "../lib/gomodel-codex-canary.mjs";
import { decodeCodexAccessToken } from "../lib/gomodel-codex-sync.mjs";
import { createCodexAccountEgress } from "../lib/gomodel-egress-relay.mjs";
import { loopbackOrigin } from "../lib/gomodel-contract.mjs";
import { directoryAnchor, fileIdentity, stageWindow } from "../lib/gomodel-stage-supervision.mjs";
import { codexCustodyTarget, codexDurablePurpose } from "./gomodel-codex-custody.mjs";
import { readIsolatedCodexPlan } from "./gomodel-codex-isolated-operator.mjs";
import { boundCodexResponses, isCodexRelayBudget } from "./gomodel-codex-offline-relay.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";

const refuse = () => new Error("Durable Codex account refused");
const responseTimeoutMs = 30_000;
const requestSuffix = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function requireAccount(condition) {
  if (!condition) throw refuse();
}

async function readAccountEgress(root, target) {
  const snapshot = await readPrivateJson(join(root, "auth.json"), 128 * 1024);
  const credential = decodeCodexAccessToken(snapshot?.tokens?.access_token);
  requireAccount(credential && credential.expiresMs > Date.now() + responseTimeoutMs);
  const open = createCodexAccountEgress(credential.token, target.custody.accountSha256);
  return (body, signal) => open(target.upstream.method, target.upstream.path, { body }, signal);
}

// The account child gets one inherited IPC peer. There is no address or
// bearer the T3 child can use to apply the account lease or submit Responses.
export async function serveDurableCodexAccount(channel, plan, planSha256, { readEgress = readAccountEgress } = {}) {
  const target = codexCustodyTarget(plan, planSha256);
  const { root, identity, accountSha256 } = target.custody ?? {};
  const base = target.lane.base;
  requireAccount(target.purpose === codexDurablePurpose && !Object.hasOwn(plan, "prompt") &&
    typeof root === "string" && isAbsolute(root) && root === await realpath(root) &&
    root !== base && !root.startsWith(base + "/") && !base.startsWith(root + "/") &&
    /^[a-f0-9]{64}$/u.test(accountSha256 ?? "") && isCodexRelayBudget(target.budget) &&
    loopbackOrigin(target.origin, "Codex account") === target.origin && target.origin.startsWith("http://127.0.0.1:") &&
    Number(new URL(target.origin).port) >= 1024);

  const rootDirectory = await openAcknowledgementDirectory(root);
  let workDirectory;
  try {
    const anchored = directoryAnchor(rootDirectory);
    requireAccount(fileIdentity(await rootDirectory.stat({ bigint: true })) === identity &&
      isDeepStrictEqual(await readPrivateJson(join(anchored, "approval.json"), 128 * 1024), { decision: "approved", target }));
    const activation = stageWindow(plan.window, Date.now);
    activation.check();
    const work = join(anchored, "codex-durable-account");
    await mkdir(work, { mode: 0o700 });
    await rootDirectory.sync();
    workDirectory = await openAcknowledgementDirectory(work);
    const file = name => join(directoryAnchor(workDirectory), name + ".json");
    const publish = (name, record) => writeAcknowledgement(workDirectory, file(name), { planSha256, ...record });
    await publish("claim", { epoch: target.epoch });

    const stop = new AbortController();
    let state = "pending", appliedAt, attempt, revoking;
    const revoked = { planSha256, epoch: target.epoch, state: "revoked" };
    function revoke() {
      return revoking ??= (async () => {
        state = "revoking";
        stop.abort();
        if (attempt) {
          await attempt.body.return().catch(() => {});
          await attempt.transportClosed;
        }
        await publish("revoked", { epoch: target.epoch, state: "revoked" });
        state = "revoked";
      })();
    }

    const done = Promise.withResolvers();
    channel.once("disconnect", done.resolve);
    createQualificationPeer(channel, async (operation, input) => {
      requireAccount(isDeepStrictEqual(input?.target, target));
      switch (operation) {
        case "apply": {
          requireAccount(state === "pending");
          state = "applying";
          activation.check();
          await readEgress(anchored, target);
          requireAccount(state === "applying");
          appliedAt = new Date(activation.check()).toISOString();
          state = "applied";
          return { acknowledged: true };
        }
        case "status":
          if (state === "revoked") {
            requireAccount(isDeepStrictEqual(await readAcknowledgement(file("revoked")), revoked));
            return { target, state };
          }
          requireAccount(state === "applied");
          return { target, state, appliedAt };
        case "usage": {
          const current = attempt;
          requireAccount(state === "applied" && current?.requestId === input.requestId && current.turn === input.turn);
          if (!current.record) return { pending: true };
          const { planSha256: pin, ...usage } = await readAcknowledgement(file("usage-" + current.turn));
          requireAccount(state === "applied" && attempt === current && pin === planSha256 &&
            isDeepStrictEqual(usage, current.record));
          current.read = true;
          return { target, ...usage };
        }
        case "revoke":
          await revoke();
          return { acknowledged: true };
        default: throw refuse();
      }
    }, async (operation, input, requestSignal) => {
      const { turn, requestId, body } = input ?? {};
      requireAccount(operation === "responses" && isDeepStrictEqual(input?.target, target) && state === "applied" &&
        (!attempt || attempt.read) && Number.isSafeInteger(turn) && turn === (attempt?.turn ?? 0) + 1 &&
        typeof requestId === "string" && requestId.startsWith(turn + "-") &&
        requestSuffix.test(requestId.slice(String(turn).length + 1)));
      const payload = boundCodexResponses(body, target.budget, true);
      requireAccount(isDeepStrictEqual(payload, body));
      const current = { turn, requestId };
      attempt = current;
      const signal = AbortSignal.any([requestSignal, stop.signal, AbortSignal.timeout(responseTimeoutMs)]);
      current.body = (async function* () {
        signal.throwIfAborted();
        const transport = Promise.withResolvers();
        current.transportClosed = transport.promise;
        void transport.promise.catch(() => {});
        const observed = { firstDeltaMs: null, doneEvents: 0 };
        let upstream, responseId;
        try {
          const open = await readEgress(anchored, target);
          signal.throwIfAborted();
          upstream = await open(payload, signal);
          requireAccount(upstream?.type === "text/event-stream" && typeof upstream.cancel === "function" &&
            typeof upstream.closed?.then === "function");
          yield* observeCanaryStream(upstream.body, observed, performance.now(), (id, usage) => {
            requireAccount(typeof id === "string" && /^[a-zA-Z0-9_-]{1,256}$/u.test(id) &&
              usage.output_tokens <= payload.max_output_tokens && usage.total_tokens <= target.budget.totalTokens);
            responseId = id;
          }, { requireDone: false });
        } finally {
          try {
            if (upstream) {
              requireAccount(typeof upstream.closed?.then === "function");
              upstream.cancel();
              await upstream.closed;
            }
            transport.resolve();
          } catch (error) {
            transport.reject(error);
            throw error;
          }
        }
        signal.throwIfAborted();
        requireAccount(observed.cleanEof === true && responseId);
        const { input_tokens, output_tokens, total_tokens } = observed.responseUsage;
        const record = { turn, requestId, responseId, tokens: [input_tokens, output_tokens, total_tokens],
          attempts: 1, retries: 0, rows: 1,
        };
        await publish("usage-" + turn, record);
        current.record = record;
      })();
      return { type: "text/event-stream", body: current.body };
    });
    try {
      if (channel.connected) {
        channel.send({ type: "codex-account-ready" }, error => { if (error) done.resolve(); });
        await done.promise;
      }
    }
    finally { await revoke(); }
  } finally {
    try { await workDirectory?.close(); }
    finally { await rootDirectory.close(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireAccount(process.connected && process.argv.length === 4);
    const [base, pin] = process.argv.slice(2);
    const plan = await readIsolatedCodexPlan(base, pin, codexDurablePurpose);
    await serveDurableCodexAccount(process, plan, pin);
  } catch {
    process.stderr.write("Durable Codex account exited without verified custody. Check the private account receipts.\n");
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  }
}
