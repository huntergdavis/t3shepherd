import { once } from "node:events";
import { createServer, request } from "node:http";
import { pipeline } from "node:stream";
import { Worker } from "node:worker_threads";
import { buildAttributionHeaders, resolveGoModelUrls } from "./gomodel-contract.mjs";

const provider = "codex";
const gatewayPath = "/v1/responses";
const shimPath = `/shared/prov/${provider}${gatewayPath}`;
const attributionBudgetMs = 25;
const fallback = buildAttributionHeaders({ role: provider, provider });
const hopByHop = [
  "connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];
const credentials = ["authorization", "x-api-key"];
const requestHeaders = new Set([
  ...credentials, "accept", "accept-encoding", "content-type", "content-encoding", "content-length",
  "anthropic-beta", "anthropic-version", "openai-beta", "session-id",
  "cache-control", "pragma", "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
]);

async function startResolver({ stateDbPath, registryDbPath, environmentId, hints }) {
  let worker;
  try {
    worker = new Worker(new URL("./gomodel-attribution-worker.mjs", import.meta.url), {
      workerData: { stateDbPath, registryDbPath, environmentId, hints }, env: {}, execArgv: [],
    });
  } catch {
    return;
  }
  let available = true;
  let pending;
  let ready;
  const started = new Promise(resolve => { ready = resolve; });

  function finish(result) {
    if (!pending) return;
    const { timer, deadline, resolve } = pending;
    pending = undefined;
    clearTimeout(timer);
    resolve(performance.now() < deadline ? result : undefined);
  }

  function stop() {
    available = false;
    ready();
    finish();
  }

  worker.on("message", result => {
    if (result === "ready") ready();
    else finish(result);
  });
  worker.on("error", stop);
  worker.on("exit", stop);
  await started;

  return {
    lookup() {
      if (!available) return;
      // Requests share one lookup for the configured context. A timed-out
      // SQLite read keeps the slot until it returns, so lag cannot queue reads.
      if (!pending) {
        const deadline = performance.now() + attributionBudgetMs;
        let resolve;
        const result = new Promise(done => { resolve = done; });
        const timer = setTimeout(resolve, attributionBudgetMs);
        pending = { result, resolve, timer, deadline };
        worker.postMessage(provider);
      }
      return pending.result;
    },
    close() {
      stop();
      return worker.terminate();
    },
  };
}

function attributionHeaders(result) {
  if (!result || result.project === "unattributed" || result.role === "unassigned") return fallback;
  return buildAttributionHeaders({
    project: result.project, role: result.ambiguous ? "shared" : result.role, provider,
  });
}

function connectionHeaders(headers) {
  const tokens = (headers.connection ?? "").split(",").map(name => name.trim().toLowerCase());
  return new Set([...hopByHop, ...tokens]);
}

function reject(response, status) {
  response.writeHead(status, { connection: "close", "content-length": "0" }).end();
}

function relay(req, res, upstream, headers, signal) {
  function fail() {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else reject(res, 502);
  }

  const outgoing = request(upstream, { method: "POST", headers, signal, agent: false }, incoming => {
    if (res.destroyed) {
      incoming.destroy();
      return;
    }
    if (incoming.statusCode < 200 || incoming.statusCode > 599) {
      incoming.destroy();
      fail();
      return;
    }
    const excluded = connectionHeaders(incoming.headers);
    const responseHeaders = Object.fromEntries(
      Object.entries(incoming.headers).filter(([name]) => !excluded.has(name)),
    );
    if (!req.complete) responseHeaders.connection = "close";
    res.writeHead(incoming.statusCode, responseHeaders);
    res.flushHeaders();
    // After headers, an incomplete upstream stream must close the client
    // connection so the caller can distinguish failure from a clean EOF.
    pipeline(incoming, res, () => {});
  });
  outgoing.on("error", fail);
  outgoing.once("close", () => req.unpipe(outgoing));
  outgoing.once("upgrade", (_response, socket) => {
    socket.destroy();
    fail();
  });
  req.pipe(outgoing);
}

// The staged route binds an ephemeral loopback port. The isolated caller
// supplies its trusted native context at startup for billing metadata.
export async function startGoModelAttributionShim({ gomodelUrl, attribution } = {}) {
  if (typeof gomodelUrl !== "string") throw new TypeError("An explicit GoModel loopback origin is required");
  const upstream = new URL(gatewayPath, resolveGoModelUrls({ GOMODEL_URL: gomodelUrl }).gomodelUrl);
  const resolver = attribution && await startResolver(attribution);
  const server = createServer(async (req, res) => {
    if (req.url !== shimPath) return reject(res, 400);
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return reject(res, 405);
    }

    const excluded = connectionHeaders(req.headers);
    if (credentials.some(name => {
      const values = req.headersDistinct[name];
      return values && (values.length !== 1 || excluded.has(name));
    })) return reject(res, 400);

    const controller = new AbortController();
    req.once("error", () => controller.abort());
    res.once("close", () => {
      if (!res.writableFinished || !req.complete) controller.abort();
    });
    const result = await resolver?.lookup();
    if (controller.signal.aborted || req.socket.destroyed) return;
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) =>
      requestHeaders.has(name) && !excluded.has(name),
    ));
    Object.assign(headers, attributionHeaders(result));
    relay(req, res, upstream, headers, controller.signal);
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    await resolver?.close();
    throw error;
  }

  let closing;
  async function close() {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await Promise.all([closed, resolver?.close()]);
  }
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => closing ??= close(),
  };
}
