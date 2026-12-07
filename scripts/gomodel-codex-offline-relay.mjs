import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { open, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { addAbortSignal } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { buildAttributionHeaders, loopbackOrigin } from "../lib/gomodel-contract.mjs";
import { openAcknowledgementDirectory } from "../lib/gomodel-codex-operator.mjs";
import { codexCanary, observeCanaryStream } from "../lib/gomodel-codex-canary.mjs";
import { stageWindow } from "../lib/gomodel-stage-supervision.mjs";

const refused = () => new Error("Offline Codex relay refused");
function requireScope(ok) {
  if (!ok) throw refused();
}

export function isCodexRelayBudget({ uploadBytes, outputTokens, totalTokens } = {}) {
  return [uploadBytes, outputTokens, totalTokens].every(n => Number.isSafeInteger(n) && n > 0) &&
    uploadBytes <= 1024 * 1024 && outputTokens <= 512 && outputTokens <= totalTokens && totalTokens <= 65536;
}

export function boundCodexResponses(body, budget, durable) {
  requireScope(body?.model === codexCanary.model && body.stream === true && body.store !== true);
  if (durable) requireScope(!Object.hasOwn(body, "previous_response_id") && !Object.hasOwn(body, "conversation"));
  const output = body.max_output_tokens ?? budget.outputTokens;
  requireScope(Number.isSafeInteger(output) && output > 0 && output <= budget.outputTokens);
  const payload = { ...body, store: false, max_output_tokens: output };
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  // Reserve encoded input bytes conservatively, then check actual usage at EOF.
  requireScope(bytes + output <= budget.totalTokens && (!durable || bytes <= budget.uploadBytes));
  return payload;
}

export async function waitForRelayOperation(operation, signal) {
  signal.throwIfAborted();
  const canceled = Promise.withResolvers();
  const abort = () => canceled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const value = await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }), canceled.promise]);
    signal.throwIfAborted();
    return value;
  } finally { signal.removeEventListener("abort", abort); }
}

async function* fixtureBytes(source, signal) {
  const iterator = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]();
  let done = false;
  try {
    while (!done) {
      const next = await waitForRelayOperation(() => iterator.next(), signal);
      done = next.done;
      if (!done) yield next.value;
    }
  } finally {
    // An injected iterator's cleanup can also ignore cancellation.
    if (!done) void Promise.resolve().then(() => iterator.return?.()).catch(() => {});
  }
}

async function readBody(req, signal, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of addAbortSignal(signal, req)) {
    size += chunk.length;
    requireScope(size <= limit);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

// The caller owns this inert resource until acquireRelay returns successfully.
// The only upstream is the injected offline function. No protected input or
// provider destination is accepted by this adapter.
export async function prepareOfflineCodexRelay({ base, origin: requestedOrigin, readApplied, openFixtureStream, durable = false }) {
  requireScope(base === await realpath(base) &&
    typeof readApplied === "function" && typeof openFixtureStream === "function");
  let port = 0;
  if (requestedOrigin !== undefined) {
    requireScope(loopbackOrigin(requestedOrigin, "Codex relay") === requestedOrigin &&
      requestedOrigin.startsWith("http://127.0.0.1:"));
    port = Number(new URL(requestedOrigin).port || 80);
    requireScope(port >= 1024);
  }
  const privateBase = await openAcknowledgementDirectory(base);
  const databaseFile = join(`/proc/self/fd/${privateBase.fd}`, "relay-usage.sqlite");
  const shutdown = new AbortController();
  let db, server, closing, active, token, pending;
  let turn = durable ? undefined : { number: 1 };

  function close() {
    return closing ??= (async () => {
      active = undefined;
      token = undefined;
      shutdown.abort();
      if (server?.listening) {
        const done = once(server, "close");
        server.close();
        server.closeAllConnections();
        await done;
      }
      try {
        await pending;
        db?.close();
        return !server?.listening;
      } finally { await privateBase.close(); }
    })();
  }

  async function confirmApply(signal) {
    const lease = active;
    requireScope(lease && !closing);
    const now = lease.window.check();
    const bounded = AbortSignal.any([lease.lifetime, AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
    const record = await waitForRelayOperation(() => readApplied(bounded), bounded);
    const applied = Date.parse(record?.appliedAt);
    requireScope(active === lease && !closing && !signal?.aborted && applied >= lease.window.start && applied <= now &&
      isDeepStrictEqual(record, { ...lease.expected, ready: true, appliedAt: record?.appliedAt }));
    lease.window.check();
    return record;
  }

  async function respond(req, res) {
    const lease = active;
    if (!lease || !token || closing) return res.writeHead(503).end();
    if (req.method !== "POST" || req.url !== codexCanary.route) return res.writeHead(404).end();
    const bearer = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from("Bearer " + token);
    if (req.headersDistinct.authorization?.length !== 1 || bearer.length !== expected.length ||
        !timingSafeEqual(bearer, expected)) return res.writeHead(401).end();
    if (!Object.entries(lease.headers).every(([name, value]) => {
      const actual = req.headersDistinct[name.toLowerCase()];
      return actual?.length === 1 && actual[0] === value;
    }) || req.headersDistinct["content-type"]?.length !== 1 ||
        req.headers["content-type"]?.split(";")[0] !== "application/json") return res.writeHead(403).end();
    const reservation = turn;
    if (!reservation || reservation.admitted) return res.writeHead(409).end();

    const disconnected = new AbortController();
    res.once("close", () => { if (!res.writableFinished) disconnected.abort(); });
    const signal = AbortSignal.any([lease.lifetime, disconnected.signal, AbortSignal.timeout(30_000),
      ...(reservation.signal ? [reservation.signal] : []),
    ]);
    const { budget, epoch, scope, model } = lease.expected;
    const body = await readBody(req, AbortSignal.any([signal, AbortSignal.timeout(5000)]), budget.uploadBytes);
    const payload = boundCodexResponses(body, budget, durable);
    await confirmApply(signal);
    signal.throwIfAborted();
    if (turn !== reservation || reservation.admitted) return res.writeHead(409).end();
    reservation.admitted = true;
    const job = Promise.withResolvers();
    pending = job.promise;
    try {
      const requestId = durable ? reservation.number + "-" + randomUUID() : randomUUID();
      const upstream = await waitForRelayOperation(() => durable
        ? openFixtureStream(payload, signal, requestId, reservation.number)
        : openFixtureStream(payload, signal, requestId), signal);
      signal.throwIfAborted();
      const observed = { firstDeltaMs: null, doneEvents: 0 };
      let responseId;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      await pipeline(observeCanaryStream(fixtureBytes(upstream, signal), observed, performance.now(), (id, usage) => {
        requireScope(typeof id === "string" && id.length > 0 && id.length <= 256 &&
          usage.output_tokens <= payload.max_output_tokens && usage.total_tokens <= budget.totalTokens);
        responseId = id;
      }), res, { signal });
      signal.throwIfAborted();
      requireScope(observed.cleanEof === true && responseId);
      const { input_tokens, output_tokens, total_tokens } = observed.responseUsage;
      const tokens = [input_tokens, output_tokens, total_tokens];
      db.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(requestId, responseId, codexCanary.route, codexCanary.provider, model, scope, ...tokens);
      reservation.receipt = { epoch, requestId, responseId, tokens, attempts: 1, retries: 0, cleanEof: true, firstDelta: true,
        ...(durable && { turn: reservation.number }),
      };
    } finally { job.resolve(); }
  }

  try {
    await (await open(databaseFile, "wx", 0o600)).close();
    db = new DatabaseSync(databaseFile);
    db.exec(`CREATE TABLE usage (request_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, endpoint TEXT NOT NULL,
      provider_name TEXT NOT NULL, model TEXT NOT NULL, user_path TEXT NOT NULL, input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL)`);
    if (durable) db.exec("CREATE UNIQUE INDEX unique_response ON usage(provider_id)");
    server = createServer({ headersTimeout: 5000, requestTimeout: 8000 }, (req, res) => {
      void respond(req, res).catch(() => {
        if (!res.headersSent && !res.destroyed) res.writeHead(403).end();
        else res.destroy();
      });
    });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    await close();
    throw error;
  }

  const origin = "http://127.0.0.1:" + server.address().port;
  let claimed = false;
  return {
    origin,
    close,
    async acquireRelay(input, planSha256, signal) {
      const plan = structuredClone(input);
      requireScope(!claimed && !closing && plan.version === 1 && plan.lane.base === base &&
        plan.lane.project === "t3shepherd" && plan.relayOrigin === origin &&
        createHash("sha256").update(JSON.stringify(plan)).digest("hex") === planSha256);
      const headers = buildAttributionHeaders({ project: plan.lane.project, role: plan.lane.role, provider: "codex" });
      const expected = { planSha256, origin, epoch: plan.window.epoch, scope: headers["X-GoModel-User-Path"],
        model: codexCanary.model, maxRequests: 1, budget: plan.budget };
      requireScope(typeof expected.epoch === "string" && expected.epoch.length > 0 &&
        typeof expected.scope === "string" && isCodexRelayBudget(plan.budget));
      const activation = stageWindow(plan.window, Date.now, signal);
      activation.check();
      const window = durable ? { start: activation.start, check() { signal?.throwIfAborted(); return Date.now(); } } : activation;
      const lifetime = AbortSignal.any([shutdown.signal, ...(durable ? (signal ? [signal] : []) : [activation.lifetime()])]);
      claimed = true;
      active = { expected, headers, window, lifetime };
      try {
        await confirmApply(lifetime);
        token = randomBytes(32).toString("hex");
        return {
          origin, token, confirmApply,
          ...(durable && { startTurn(number, turnSignal) {
            lifetime.throwIfAborted();
            turnSignal.throwIfAborted();
            requireScope(active && number === (turn?.number ?? 0) + 1 && (!turn || turn.receipt));
            turn = { number, signal: turnSignal };
          } }),
          readReceipt(activeSignal) {
            activeSignal?.throwIfAborted();
            return !closing && structuredClone(turn?.receipt);
          },
          close,
        };
      } catch (error) {
        active = undefined;
        throw error;
      }
    },
  };
}
