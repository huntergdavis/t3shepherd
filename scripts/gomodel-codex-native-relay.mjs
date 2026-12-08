import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { codexCanary, observeCanaryStream } from "../lib/gomodel-codex-canary.mjs";
import { openAcknowledgementDirectory } from "../lib/gomodel-codex-operator.mjs";
import { buildUserPath, loopbackOrigin } from "../lib/gomodel-contract.mjs";
import { directoryAnchor, stageWindow } from "../lib/gomodel-stage-supervision.mjs";
import { stageNativeCodexUpload } from "./gomodel-codex-native-upload.mjs";

export const nativeCodexPurpose = "codex-native-login-enrollment";
export const codexTurnTimeoutMs = 50_000;
export const codexNativeModel = codexCanary.model;
const route = "/v1/responses";
const refuse = () => new Error("Native Codex relay refused");

const admissionChecks = new Set([
  "turn-dispatch", "run-projection", "run-count", "run-message", "run-state", "run-model", "run-attribution",
  "t3-identity", "app-server-process", "app-server-arguments", "app-server-environment", "app-server-executable",
  "app-server-socket", "app-server-identity", "lane-scope", "admission-timing", "relay-apply", "turn-reservation",
]);

export async function prepareNativeCodexRelay(plan, planSha256, { openUpstream, readStatus, revoke, stopProxy, signal }) {
  const { lane, relayOrigin: origin, window } = plan;
  if (loopbackOrigin(origin, "Codex relay") !== origin || !origin.startsWith("http://127.0.0.1:") ||
      Number(new URL(origin).port) < 1024) throw refuse();
  const scope = buildUserPath(lane);
  const directory = await openAcknowledgementDirectory(lane.base);
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([signal, shutdown.signal]);
  let db, server, closing, turn, authorize, acquired = false;

  async function confirmApply(active) {
    const status = await readStatus(AbortSignal.any([lifetime, active ?? lifetime]));
    const at = Date.parse(status?.appliedAt);
    if (status?.state !== "applied" || status.planSha256 !== planSha256 ||
        !(Date.parse(window.notBefore) <= at && at < Date.parse(window.deadline) && at <= Date.now())) throw refuse();
    return { planSha256, epoch: window.epoch, origin, scope, model: codexNativeModel, maxRequests: 1,
      ready: true, appliedAt: status.appliedAt,
    };
  }

  function close() {
    return closing ??= (async () => {
      shutdown.abort();
      try {
        const results = await Promise.allSettled([stopProxy(), revoke(), (async () => {
          if (server?.listening) {
            const closed = once(server, "close");
            server.close();
            server.closeAllConnections();
            await closed;
          }
          await turn?.pending;
        })()]);
        if (results.some(result => result.status === "rejected") || results[1].value !== true) throw refuse();
        return true;
      } finally { try { db?.close(); } finally { await directory.close(); } }
    })();
  }

  async function respond(req, res) {
    if (req.method !== "POST" || req.url !== route) return res.writeHead(404).end();
    const current = turn;
    if (!current || closing || !authorize || lifetime.aborted || current.signal.aborted) return res.writeHead(409).end();
    const unauthorized = () => res.writeHead(401, { "cache-control": "no-store", "content-length": "0" }).end();
    if (current.admitted) return current.authRejected ? unauthorized() : res.writeHead(409).end();
    const disconnected = new AbortController();
    res.once("close", () => { if (!res.writableFinished) disconnected.abort(); });
    const active = AbortSignal.any([lifetime, current.signal, disconnected.signal]);
    let stage = "request-headers", ownsRequest = false, upload, done, admissionCheck, streamFailure;
    const noteAdmission = check => { if (admissionChecks.has(check)) admissionCheck = check; };
    const noteStream = (streamCheck, failureClass = "refused") => { streamFailure ??= { streamCheck, failureClass }; };
    const noteCancellation = () => {
      if (lifetime.aborted) noteStream("operator-stop", "cancelled");
      else if (current.signal.aborted) {
        noteStream(current.signal.reason?.name === "TimeoutError" ? "turn-deadline" : "turn-cancelled", "cancelled");
      } else noteStream("client-disconnect", "cancelled");
    };
    active.addEventListener("abort", noteCancellation, { once: true });
    function header(key, required = true) {
      const values = req.headersDistinct[key];
      if ((required || values) && values?.length !== 1) throw refuse();
      return values?.[0];
    }
    try {
      const authorization = header("authorization"), account = header("chatgpt-account-id"), sessionId = header("session-id", false);
      if (!authorization.startsWith("Bearer ") || header("content-type").split(";")[0] !== "application/json") throw refuse();
      stage = "request-body";
      upload = await stageNativeCodexUpload(req, directory, codexNativeModel, active);
      stage = "run-admission";
      if (!await authorize(active, req.socket, noteAdmission)) throw refuse();
      noteAdmission("turn-reservation");
      if (current !== turn || current.admitted) throw refuse();
      active.throwIfAborted();
      current.admitted = true;
      ownsRequest = true;
      current.failure = undefined;
      done = Promise.withResolvers();
      current.pending = done.promise;
      stage = "upstream-response";
      const requestId = randomUUID();
      const upstream = await openUpstream({ turn: current.number, upload, authorization, account, sessionId }, active, noteStream);
      active.throwIfAborted();
      if (upstream.status === 401) {
        // The stock client reloads cached auth before it reaches refresh.
        // Reject its retries locally with the same status to preserve recovery.
        current.authRejected = true;
        current.failure = { turn: current.number, stage, failureClass: "http-status", httpStatus: 401 };
        return unauthorized();
      }
      stage = "response-stream";
      const wire = { firstDeltaMs: null, doneEvents: 0 };
      let responseId;
      async function* responseBody() {
        try {
          yield* observeCanaryStream(upstream.body, wire, performance.now(), id => {
            if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/u.test(id)) {
              noteStream("sse-completion-id");
              throw refuse();
            }
            responseId = id;
          }, { requireDone: false, nativeEnrollment: true, onRefusal: noteStream });
        } catch (error) {
          // Establish the source before pipeline closes the downstream socket.
          noteStream("upstream-stream");
          throw error;
        }
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      current.setStreaming?.(true);
      try { await pipeline(responseBody(), res, { signal: active }); }
      finally { current.setStreaming?.(false); }
      active.throwIfAborted();
      if (!wire.cleanEof || !responseId) { noteStream("stream-completion-proof"); throw refuse(); }
      try { await upstream.verifyUpload(); }
      catch (error) { noteStream("upload-verification"); throw error; }
      stage = "usage-record";
      if (!wire.responseUsage) throw refuse();
      const { input_tokens, output_tokens, total_tokens } = wire.responseUsage;
      const tokens = [input_tokens, output_tokens, total_tokens];
      db.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(requestId, responseId, route, "codex", codexNativeModel, scope, ...tokens, 200);
      current.receipt = { epoch: window.epoch, turn: current.number, requestId, responseId, tokens,
        attempts: 1, retries: 0, cleanEof: true, firstDelta: true };
    } catch (error) {
      // A concurrent request cannot overwrite the admitted request's outcome.
      if (ownsRequest || !current.admitted) current.failure ??= {
        turn: current.number, stage, failureClass: active.aborted ? "cancelled" : "refused",
        ...(stage === "run-admission" && admissionCheck && { admissionCheck }),
        ...(stage === "response-stream" && (streamFailure ?? { streamCheck: "response-write" })),
      };
      throw error;
    } finally {
      active.removeEventListener("abort", noteCancellation);
      try { await upload?.close(); }
      finally { done?.resolve(); }
    }
  }

  try {
    const path = join(directoryAnchor(directory), "relay-usage.sqlite");
    await (await open(path, "wx", 0o600)).close();
    db = new DatabaseSync(path);
    db.exec(`CREATE TABLE usage (request_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL UNIQUE, endpoint TEXT NOT NULL,
      provider_name TEXT NOT NULL, model TEXT NOT NULL, user_path TEXT NOT NULL, input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, http_status INTEGER NOT NULL)`);
    server = createServer({ headersTimeout: 5000, requestTimeout: 8000, maxHeaderSize: 32768 }, (req, res) => {
      void respond(req, res).catch(() => {
        if (!res.headersSent && !res.destroyed) res.writeHead(403).end();
        else res.destroy();
      });
    });
    server.listen(Number(new URL(origin).port), "127.0.0.1");
    await once(server, "listening");
  } catch (error) { await close(); throw error; }

  return {
    close,
    readFailure() { return structuredClone(turn?.failure); },
    async acquireRelay(activeSignal) {
      if (acquired || closing) throw refuse();
      stageWindow(window, Date.now, activeSignal).check();
      acquired = true;
      await confirmApply(activeSignal);
      return {
        origin, close, confirmApply,
        bindAdmission(check) { if (authorize || closing) throw refuse(); authorize = check; },
        startTurn(number, signal, setStreaming) {
          if (closing || (turn && !turn.receipt) || number !== (turn?.number ?? 0) + 1) throw refuse();
          signal.throwIfAborted();
          turn = { number, signal, setStreaming };
        },
        readReceipt(active) { active.throwIfAborted(); return !closing && structuredClone(turn?.receipt); },
      };
    },
  };
}
