// Desk side of the embedded GoModel dashboard (#403, #422). The Desk never reads,
// stores, logs or forwards the gateway credential: it sends the sidecar only
// the method, an allowlisted canonical target and a validated timezone over
// the sidecar's private Unix socket, and rebuilds every response header.
import { request } from "node:http";
import { isAbsolute } from "node:path";
import { MEDIA_TYPES, assetType, classifyDashboardRequest, dashboardTimezone, exportDisposition } from "./gomodel-dashboard-routes.mjs";

const maxBody = 16 * 1024 * 1024;
export const DASHBOARD_DESK_IDLE_MS = 15_000;
export const DASHBOARD_HEAVY_USAGE_DESK_IDLE_MS = 55_000;

const heavyUsageRead = (route) => route.kind === "upstream" && route.path.startsWith("/admin/usage/");

export function createDashboardClient(socketPath, { timeoutMs = DASHBOARD_DESK_IDLE_MS,
  heavyUsageTimeoutMs = DASHBOARD_HEAVY_USAGE_DESK_IDLE_MS } = {}) {
  const configured = typeof socketPath === "string" && isAbsolute(socketPath);
  const inFlight = new Map();
  // exchange returns { status, type, body } or undefined when the sidecar is
  // missing, slow or malformed. Nothing from the browser request but these
  // arguments reaches the socket.
  function exchange(method, target, timezone, idleMs = timeoutMs) {
    if (!configured) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => { if (!settled) { settled = true; resolve(value); } };
      const headers = { host: "gomodel-dashboard.invalid" };
      if (timezone) headers["x-gomodel-timezone"] = timezone;
      const req = request({ socketPath, method, path: target, headers, agent: false, timeout: idleMs }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBody) { res.destroy(); return done(undefined); }
          chunks.push(chunk);
        });
        res.on("end", () => done({ status: res.statusCode, type: String(res.headers["content-type"] ?? ""),
          disposition: res.headers["content-disposition"], body: Buffer.concat(chunks, size) }));
        res.on("error", () => done(undefined));
      });
      req.on("timeout", () => { req.destroy(); done(undefined); });
      req.on("error", () => done(undefined));
      req.end();
    });
  }
  function singleFlight(key, start) {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const pending = start();
    inFlight.set(key, pending);
    const clear = () => { if (inFlight.get(key) === pending) inFlight.delete(key); };
    pending.then(clear, clear);
    return pending;
  }
  // openStream asks the sidecar for the live event stream and resolves to
  // { response, close } once it answers 200 text/event-stream, or undefined.
  // Only its connect is timed; the stream itself stays open until closed.
  function openStream(target) {
    if (!configured) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => { if (!settled) { settled = true; resolve(value); } };
      const req = request({ socketPath, method: "GET", path: target, headers: { host: "gomodel-dashboard.invalid" },
        agent: false }, (res) => {
        clearTimeout(connect);
        if (res.statusCode !== 200 || res.headers["content-type"] !== "text/event-stream") {
          res.resume();
          req.destroy();
          return done(undefined);
        }
        done({ response: res, close: () => req.destroy() });
      });
      const connect = setTimeout(() => { req.destroy(); done(undefined); }, timeoutMs);
      req.on("error", () => { clearTimeout(connect); done(undefined); });
      req.end();
    });
  }
  return {
    configured,
    // forward checks the request against the allowlist itself before any
    // socket traffic and returns what the Desk may relay.
    async forward(method, target, timezoneHeader, principal) {
      const route = classifyDashboardRequest(method, target);
      if (route.refused) return { refused: true, status: route.status };
      if (route.kind === "stream") {
        if (method !== "GET") return { refused: true, status: 405 };
        const stream = await openStream(route.path + route.query);
        return stream ? { stream } : { unavailable: true };
      }
      const timezone = route.kind === "upstream" || route.kind === "export" ? dashboardTimezone(timezoneHeader) : undefined;
      const targetPath = route.path + route.query;
      const heavy = heavyUsageRead(route);
      const start = () => exchange(method, targetPath, timezone, heavy ? heavyUsageTimeoutMs : timeoutMs);
      const answer = heavy && typeof principal === "string" && principal.length > 0
        ? await singleFlight(JSON.stringify([principal, method, targetPath, timezone ?? null]), start)
        : await start();
      if (!answer) return { unavailable: true };
      if (answer.status === 404 && route.kind === "asset") return { refused: true, status: 404 };
      const expected = route.kind === "shell" ? "text/html; charset=utf-8"
        : route.kind === "asset" ? assetType(route.path)
        : route.kind === "media" ? (MEDIA_TYPES.has(answer.type) ? answer.type : undefined)
        : route.kind === "export" ? (route.csv ? "text/csv; charset=utf-8" : "application/json")
        : "application/json";
      if (answer.status !== 200 || !expected || answer.type !== expected) return { unavailable: true };
      const headers = {};
      if (route.kind === "export" && route.csv) {
        const disposition = exportDisposition(answer.disposition);
        if (disposition) headers["Content-Disposition"] = disposition;
      }
      return { status: 200, type: expected, headers, body: method === "HEAD" ? Buffer.alloc(0) : answer.body };
    },
    async status() {
      const answer = await exchange("GET", "/status");
      if (answer?.status !== 200 || answer.type !== "application/json") return "unavailable";
      try {
        return JSON.parse(answer.body.toString("utf8"))?.state === "ready" ? "ready" : "unavailable";
      } catch {
        return "unavailable";
      }
    },
  };
}

// The live log stream (#422) stays owner-only while it runs: the owner
// session and the environment are checked again every few seconds, and the
// stream ends after a bounded lifetime (the page reconnects from its cursor).
// Closing the frame or the panel closes the browser connection, which closes
// the sidecar stream and, through it, the gateway's. verify rejects when the
// owner session or the environment no longer holds.
export const STREAM_CHECK_MS = 5_000;
export const STREAM_LIFETIME_MS = 10 * 60_000;
export function relayDashboardStream(req, res, stream, verify) {
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(check);
    clearTimeout(lifetime);
    stream.close();
    if (!res.writableEnded) res.end();
  };
  const check = setInterval(() => verify().catch(end), STREAM_CHECK_MS);
  const lifetime = setTimeout(end, STREAM_LIFETIME_MS);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-store, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.flushHeaders();
  res.on("close", end);
  req.on("aborted", end);
  stream.response.on("data", (chunk) => { if (!ended) res.write(chunk); });
  stream.response.on("end", end);
  stream.response.on("error", end);
  stream.response.on("aborted", end);
}
