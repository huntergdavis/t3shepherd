// The gateway authenticates to this bridge with a disposable local key.
// The actual upstream credential is held by the outer stage supervisor.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";

const chat = "/v1/chat/completions";
const refuse = () => new Error("pi_site_binding_refused");

function bearerMatches(value, expected) {
  if (typeof value !== "string") return false;
  const actual = Buffer.from(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readBody(req, limit) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw refuse();
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export async function openPiGatewayBridge({ plan, signal, forward }) {
  const { mappedModel } = plan.lane;
  const limit = plan.budget.uploadBytes;
  if (typeof forward !== "function" || typeof mappedModel !== "string" ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 1024 * 1024) throw refuse();
  signal.throwIfAborted();
  const key = randomBytes(32).toString("hex");
  const expected = Buffer.from("Bearer " + key);
  const lifetime = new AbortController();
  const alive = AbortSignal.any([lifetime.signal, signal]);
  let accepted = false, streamed = false, generation = 0, requests = 0, closing;

  const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, (req, res) => {
    requests++;
    const turn = generation;
    if (req.method !== "POST" || req.url !== chat) return res.writeHead(404).end();
    if (req.headersDistinct.authorization?.length !== 1 || req.headersDistinct["x-api-key"] ||
        !bearerMatches(req.headers.authorization, expected)) return res.writeHead(401).end();
    if (alive.aborted || accepted) return res.writeHead(403).end();
    if (req.headersDistinct["content-type"]?.length !== 1 || req.headers["content-encoding"] ||
        req.headers["content-type"].split(";", 1)[0] !== "application/json") return res.writeHead(415).end();
    const client = new AbortController();
    res.once("close", () => { if (!res.writableFinished) client.abort(); });
    const requestSignal = AbortSignal.any([alive, client.signal, AbortSignal.timeout(75_000)]);
    void (async () => {
      const body = await readBody(req, limit);
      requestSignal.throwIfAborted();
      const parsed = JSON.parse(body);
      if (turn !== generation || accepted || parsed?.model !== mappedModel || parsed.stream !== true) {
        res.writeHead(403).end();
        return;
      }
      // Invalid requests never claim the slot. Once a matching request is sent
      // over IPC there is no retry, including after disconnect or refusal.
      accepted = true;
      const stream = await forward(body, requestSignal);
      if (stream?.type !== "text/event-stream") throw refuse();
      res.writeHead(200, { "content-type": stream.type });
      await pipeline(stream.body, res, { signal: requestSignal });
      streamed = true;
    })().catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else res.writeHead(502).end();
    });
  });

  function close() {
    return closing ??= (async () => {
      lifetime.abort();
      signal.removeEventListener("abort", onAbort);
      if (!server.listening) return;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    })();
  }
  const onAbort = () => { void close().catch(() => {}); };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    await close();
    throw refuse();
  }
  return { origin: "http://127.0.0.1:" + server.address().port, key, close,
    requests: () => requests,
    rearm() {
      if (alive.aborted || !streamed) return false;
      generation++;
      accepted = streamed = false;
      return true;
    },
  };
}

export default async function bindPiOperator(input) {
  const { bindNativePi, startNativePiGateway, plan, signal, forward } = input;
  if (typeof bindNativePi !== "function" || typeof startNativePiGateway !== "function") throw refuse();
  return bindNativePi({
    ...input,
    openBridge: () => openPiGatewayBridge({ plan, signal, forward }),
    startGateway: spec => startNativePiGateway({ ...spec, plan }),
  });
}
