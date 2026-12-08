import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { pipeline } from "node:stream";
import { Worker } from "node:worker_threads";
import { buildAttributionHeaders, normalizeSlug, resolveGoModelUrls } from "./gomodel-contract.mjs";
import { claudeMessagesPath, isBearerToken, resolveClaudeRoute } from "./gomodel-claude-route.mjs";
import { piChatPath, readPiChatBody, resolvePiRoute } from "./gomodel-pi-route.mjs";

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

function stageBearerRoute({ shimToken, gatewayToken }, name) {
  if (!isBearerToken(shimToken) || !isBearerToken(gatewayToken) || shimToken === gatewayToken) {
    throw new TypeError(`${name} requires distinct shim and gateway bearer tokens`);
  }
  return { expected: Buffer.from("Bearer " + shimToken, "ascii"), authorization: "Bearer " + gatewayToken };
}

async function stageClaudeMessages(config, gomodelOrigin) {
  const { expected, authorization } = stageBearerRoute(config, "Claude Messages");
  const lane = config.nativeLane;
  if (lane && typeof lane.authorize !== "function") throw new TypeError("Invalid native Claude scope");
  const { basePath, headers } = lane ? {
    basePath: `/attr/p/${normalizeSlug(lane.project)}/r/${normalizeSlug(lane.role)}/prov/claudeagent`,
    headers: buildAttributionHeaders({ project: lane.project, role: lane.role, provider: "claudeagent" }),
  } : await resolveClaudeRoute(config, config.cwd);
  const path = basePath + claudeMessagesPath;
  const upstreamPath = "/p/anthropic" + claudeMessagesPath;
  // Stock Claude's beta Messages operation adds this exact qualifier.
  const betaQuery = "?beta=true";
  return {
    path,
    upstream: new URL(upstreamPath, gomodelOrigin),
    betaPath: path + betaQuery,
    betaUpstream: new URL(upstreamPath + betaQuery, gomodelOrigin),
    headers: { ...headers, authorization },
    expected,
  };
}

async function stagePiChat(config, gomodelOrigin) {
  const { expected, authorization } = stageBearerRoute(config, "Pi Chat Completions");
  const { basePath, headers, models } = await resolvePiRoute(config);
  return {
    path: basePath + piChatPath,
    basePath: basePath + "/v1",
    upstream: new URL(piChatPath, gomodelOrigin),
    headers: { ...headers, authorization },
    expected,
    models,
  };
}

function authorizesBearer(req, expected) {
  const { authorization, "x-api-key": apiKey } = req.headers;
  if (apiKey !== undefined || authorization === undefined) return false;
  const actual = Buffer.from(authorization, "latin1");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function connectionHeaders(headers) {
  const tokens = (headers.connection ?? "").split(",").map(name => name.trim().toLowerCase());
  return new Set([...hopByHop, ...tokens]);
}

function reject(response, status) {
  response.writeHead(status, { connection: "close", "content-length": "0" }).end();
}

// Pi's client can stop reading as soon as it sees [DONE]. Keep that line
// private until the gateway HTTP response really ends. Earlier lines stream
// through immediately, and a broken gateway response still breaks the pipe.
async function* afterGatewayEof(source) {
  const maxPending = 128 * 1024;
  let pending = Buffer.alloc(0);
  let terminal = false;
  for await (const chunk of source) {
    const bytes = Buffer.concat([pending, chunk]);
    let start = 0;
    while (!terminal) {
      const newline = bytes.indexOf(10, start);
      if (newline < 0) break;
      const line = bytes.subarray(start, newline + 1);
      if (/^data:[ \t]*\[DONE\][ \t]*\r?\n$/.test(line.toString("utf8"))) {
        terminal = true;
        break;
      }
      yield line;
      start = newline + 1;
    }
    pending = bytes.subarray(start);
    if (pending.length > maxPending) throw new Error("Pi gateway stream pending data exceeded limit");
  }
  if (pending.length) yield pending;
}

function relay(req, res, upstream, headers, signal, { preserveHeaderValues, body, waitForGatewayEof }) {
  function fail() {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else reject(res, 502);
  }

  const settled = Promise.withResolvers();
  let received = false;
  const outgoing = request(upstream, { method: "POST", headers, signal, agent: false }, incoming => {
    received = true;
    incoming.once("end", settled.resolve);
    incoming.once("close", settled.resolve);
    if (res.destroyed) {
      incoming.destroy();
      return;
    }
    const redirect = incoming.statusCode >= 300 && incoming.statusCode < 400;
    // The Pi client must stay on the single staged endpoint.
    if (incoming.statusCode < 200 || incoming.statusCode > 599 || (body !== undefined && redirect)) {
      incoming.destroy();
      fail();
      return;
    }
    const excluded = connectionHeaders(incoming.headers);
    const fields = preserveHeaderValues ? incoming.headersDistinct : incoming.headers;
    const responseHeaders = Object.fromEntries(
      Object.entries(fields).filter(([name]) => !excluded.has(name)),
    );
    if (!req.complete) responseHeaders.connection = "close";
    res.writeHead(incoming.statusCode, responseHeaders);
    res.flushHeaders();
    // After headers, an incomplete upstream stream must close the client
    // connection so the caller can distinguish failure from a clean EOF.
    const sse = incoming.headers["content-type"]?.split(";", 1)[0] === "text/event-stream";
    pipeline(incoming, ...(waitForGatewayEof && sse ? [afterGatewayEof] : []), res, () => {});
  });
  outgoing.on("error", fail);
  outgoing.once("close", () => { if (!received) settled.resolve(); });
  outgoing.once("upgrade", (_response, socket) => {
    socket.destroy();
    fail();
  });
  if (body === undefined) {
    outgoing.once("close", () => req.unpipe(outgoing));
    req.pipe(outgoing);
  } else {
    outgoing.end(body);
  }
  return settled.promise;
}

// Each ephemeral loopback listener serves one provider. Claude and Pi pin the
// billing path at startup and authenticate it with a separate bearer.
export async function startGoModelAttributionShim({ gomodelUrl, attribution, claude, pi, nativeCodex } = {}) {
  if (typeof gomodelUrl !== "string") throw new TypeError("An explicit GoModel loopback origin is required");
  if ([attribution, claude, pi].filter(value => value !== undefined).length > 1) {
    throw new TypeError("Configure one provider per shim listener");
  }
  const origin = resolveGoModelUrls({ GOMODEL_URL: gomodelUrl }).gomodelUrl;
  const messages = claude === undefined ? undefined : await stageClaudeMessages(claude, origin);
  const piChat = pi === undefined ? undefined : await stagePiChat(pi, origin);
  const route = messages ?? piChat;
  const upstream = route?.upstream ?? new URL(gatewayPath, origin);
  const path = route?.path ?? shimPath;
  const preserveHeaderValues = route !== undefined;
  if (nativeCodex && (!attribution || route ||
      typeof nativeCodex.resolveProjection !== "function")) throw new TypeError("Invalid native Codex scope");
  const nativeBinding = nativeCodex && stageBearerRoute(nativeCodex, "Native Codex");
  const resolver = attribution && !nativeCodex ? await startResolver(attribution) : undefined;
  let nativeRequests = 0;
  const server = createServer(messages ? { headersTimeout: 0, requestTimeout: 0 } : {}, async (req, res) => {
    if (nativeCodex) nativeRequests++;
    const isBetaMessages = messages && req.url === messages.betaPath;
    if (req.url !== path && !isBetaMessages) return reject(res, 400);
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return reject(res, 405);
    }

    const excluded = connectionHeaders(req.headers);
    if (credentials.some(name => {
      const values = req.headersDistinct[name];
      return values && (values.length !== 1 || excluded.has(name));
    })) return reject(res, 400);
    const expectedBearer = route?.expected ?? nativeBinding?.expected;
    if (expectedBearer && !authorizesBearer(req, expectedBearer)) return reject(res, 401);

    const controller = new AbortController();
    req.once("error", () => controller.abort());
    res.once("close", () => {
      if (!res.writableFinished || !req.complete) controller.abort();
    });
    let body;
    if (piChat) {
      const checked = await readPiChatBody(req, piChat.models);
      if (controller.signal.aborted || req.socket.destroyed) return;
      if (checked.status) return reject(res, checked.status);
      body = checked.body;
      if (pi.admit) {
        try {
          if (await pi.admit(body, controller.signal) !== true) return reject(res, 403);
        } catch {
          return reject(res, 403);
        }
        if (controller.signal.aborted || req.socket.destroyed) return;
      }
    }
    if (claude?.nativeLane) {
      try {
        if (await claude.nativeLane.authorize(controller.signal) !== true) return reject(res, 403);
      } catch {
        if (!controller.signal.aborted) return reject(res, 403);
        return;
      }
    }
    const lifecycle = nativeCodex && Promise.withResolvers();
    const upstreamSignal = nativeCodex?.signal ? AbortSignal.any([controller.signal, nativeCodex.signal]) : controller.signal;
    try {
      let result;
      if (nativeCodex) {
        try { result = await nativeCodex.resolveProjection(upstreamSignal, lifecycle.promise); }
        catch { /* Unavailable native projection is refused below. */ }
        if (controller.signal.aborted || req.socket.destroyed) return;
        if (upstreamSignal.aborted || !result || result.ambiguous || result.project === "unattributed" || result.role === "unassigned") {
          return reject(res, 503);
        }
      } else result = await resolver?.lookup();
      if (controller.signal.aborted || req.socket.destroyed) return;
      const fields = preserveHeaderValues ? req.headersDistinct : req.headers;
      const headers = Object.fromEntries(Object.entries(fields).filter(([name]) =>
        requestHeaders.has(name) && !excluded.has(name),
      ));
      Object.assign(headers, route?.headers ?? attributionHeaders(result));
      if (nativeBinding) headers.authorization = nativeBinding.authorization;
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        headers["content-length"] = body.length;
      }
      const target = isBetaMessages ? messages.betaUpstream : upstream;
      const responseClosed = lifecycle && new Promise(resolve => res.once("close", resolve));
      const gatewayClosed = relay(req, res, target, headers, upstreamSignal,
        { preserveHeaderValues, body, waitForGatewayEof: piChat && !!pi.admit });
      if (lifecycle) await Promise.all([gatewayClosed, responseClosed]);
    } finally {
      lifecycle?.resolve();
    }
  });

  if (piChat) {
    server.headersTimeout = 0;
    server.requestTimeout = 0;
  }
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
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    ...(nativeCodex && { nativeRequests: () => nativeRequests }),
    ...(piChat && { piBaseUrl: url + piChat.basePath }),
    close: () => closing ??= close(),
  };
}
