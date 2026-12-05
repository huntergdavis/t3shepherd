import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { piRequestObservation } from "./gomodel-pi-stream-observation.mjs";
import { chatRoute, isPiSessionId } from "./gomodel-egress-relay.mjs";

const refuse = () => new Error("pi_stage_relay_refused");
const streamLimit = 8 * 1024 * 1024;
const chunkLimit = 256 * 1024;
const ceilings = ["max_tokens", "max_completion_tokens"];
const identity = /^[a-zA-Z0-9][a-zA-Z0-9._:%-]{0,511}$/;

function requestBody(wire, model, budget) {
  if (typeof wire !== "string" || Buffer.byteLength(wire) > budget.uploadBytes) throw refuse();
  const body = JSON.parse(wire);
  if (!body || body.model !== model || body.stream !== true || !Array.isArray(body.messages) ||
      Object.keys(body).some(key => key !== key.toLowerCase() &&
        ["model", "messages", "stream", ...ceilings].includes(key.toLowerCase()))) throw refuse();
  const fields = ceilings.filter(key => Object.hasOwn(body, key));
  const output = body[fields[0]];
  if (fields.length !== 1 || !Number.isSafeInteger(output) || output < 1 ||
      output > budget.outputTokens || Buffer.byteLength(wire) + output > budget.totalTokens) throw refuse();
  // GoModel can omit this optional cache hint during model mapping. The
  // upstream request never carries it, regardless of which hop supplied it.
  delete body.prompt_cache_key;
  return body;
}

// The outer supervisor grants from its native admission check. The IPC peer
// receives only forward; the site cannot grant or supply a transport target.
export function createPiStageRelay({ plan, signal, open }) {
  const lifetime = new AbortController();
  const upstream = {};
  let streamObservation;
  let egressEntered = false, transportStarted = false, tlsConnected = false;
  const observe = (event, value) => {
    switch (event) {
      case "before_connection": egressEntered = true; break;
      case "transport": transportStarted = true; break;
      case "tls_connected": tlsConnected = true; break;
      case "http_status": upstream.status = value; break;
      case "http_4xx_media": upstream.subtype = value; break;
      case "http_4xx_json": upstream.json = value; break;
      case "http_4xx_error": upstream.error = value; break;
      case "content_type_fields": upstream.fields = value; break;
      case "content_type_base": upstream.base = value; break;
      case "content_type_syntax": upstream.syntax = value; break;
      case "pi_stream": streamObservation = value; break;
      case "failure": upstream.failure ??= value; break;
    }
  };
  let granted, sessionId, spent = false, completed = false, opening, closed;
  let forwardReceived = false, streamOpened = false, bodyObserved = false;
  const { lane, budget } = plan;
  const stageSignal = AbortSignal.any([signal, lifetime.signal]);

  return {
    grant(wire, permit) {
      stageSignal.throwIfAborted();
      if (granted || !permit || !isPiSessionId(permit.sessionId) || ![permit.requestId, permit.runId, permit.attemptId].every(value =>
        typeof value === "string" && identity.test(value))) throw refuse();
      const original = requestBody(wire, lane.model, budget);
      granted = { ...original, model: lane.mappedModel };
      sessionId = permit.sessionId;
    },

    async forward(op, input, disconnected) {
      if (op === "pi-chat-completions") forwardReceived = true;
      stageSignal.throwIfAborted();
      if (op !== "pi-chat-completions" || !input || Object.keys(input).some(key => key !== "body") ||
          !granted || spent ||
          !isDeepStrictEqual(requestBody(input?.body, lane.mappedModel, budget), granted)) throw refuse();
      const deadline = AbortSignal.timeout(75_000);
      const requestSignal = AbortSignal.any([stageSignal, disconnected, deadline]);
      requestSignal.throwIfAborted();
      spent = true;
      opening = open("POST", chatRoute, granted, requestSignal, (event, value) => {
        if (event === "failure" && value === "cancelled" && deadline.aborted &&
            requestSignal.reason === deadline.reason) value = "timeout";
        observe(event, value);
      }, sessionId);
      const stream = await opening;
      closed = stream.closed;
      if (stream.type !== "text/event-stream") {
        stream.cancel?.();
        throw refuse();
      }
      streamOpened = true;
      return {
        type: stream.type,
        requestId: stream.requestId,
        body: (async function* () {
          let bytes = 0;
          try {
            for await (const part of stream.body) {
              requestSignal.throwIfAborted();
              const chunk = Buffer.from(part);
              if (chunk.length) bodyObserved = true;
            bytes += chunk.length;
              if (bytes > streamLimit) throw refuse();
              for (let start = 0; start < chunk.length; start += chunkLimit) {
                requestSignal.throwIfAborted();
                yield chunk.subarray(start, start + chunkLimit);
              }
            }
            requestSignal.throwIfAborted();
            completed = true;
          } finally { stream.cancel?.(); }
        })(),
      };
    },

    async close() {
      lifetime.abort();
      await opening?.catch(() => {});
      await closed;
    },

    upstream() {
      return { ...upstream, attempted: spent, failure: upstream.failure ?? (completed ? "none" : "unknown") };
    },

    progress() {
      return { granted: Boolean(granted), forwardReceived, attempted: spent, egressEntered, transportStarted,
        tlsConnected, streamOpened, bodyObserved, completed,
        ...(granted && { request: piRequestObservation(granted, budget.outputTokens) }),
        ...(streamObservation && { stream: streamObservation }) };
    },

    evidence() {
      return { attempts: Number(spent), completed,
        ...(granted && { admittedBodySha256: createHash("sha256").update(JSON.stringify(granted)).digest("hex") }) };
    },
  };
}
