// Desk side of the embedded GoModel dashboard (#403). The Desk never reads,
// stores, logs or forwards the gateway credential: it sends the sidecar only
// the method, an allowlisted canonical target and a validated timezone over
// the sidecar's private Unix socket, and rebuilds every response header.
import { request } from "node:http";
import { isAbsolute } from "node:path";
import { assetType, classifyDashboardRequest, dashboardTimezone } from "./gomodel-dashboard-routes.mjs";

const maxBody = 16 * 1024 * 1024;

export function createDashboardClient(socketPath, { timeoutMs = 15_000 } = {}) {
  const configured = typeof socketPath === "string" && isAbsolute(socketPath);
  // exchange returns { status, type, body } or undefined when the sidecar is
  // missing, slow or malformed. Nothing from the browser request but these
  // arguments reaches the socket.
  function exchange(method, target, timezone) {
    if (!configured) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => { if (!settled) { settled = true; resolve(value); } };
      const headers = { host: "gomodel-dashboard.invalid" };
      if (timezone) headers["x-gomodel-timezone"] = timezone;
      const req = request({ socketPath, method, path: target, headers, agent: false, timeout: timeoutMs }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBody) { res.destroy(); return done(undefined); }
          chunks.push(chunk);
        });
        res.on("end", () => done({ status: res.statusCode, type: String(res.headers["content-type"] ?? ""),
          body: Buffer.concat(chunks, size) }));
        res.on("error", () => done(undefined));
      });
      req.on("timeout", () => { req.destroy(); done(undefined); });
      req.on("error", () => done(undefined));
      req.end();
    });
  }
  return {
    configured,
    // forward checks the request against the allowlist itself before any
    // socket traffic and returns what the Desk may relay.
    async forward(method, target, timezoneHeader) {
      const route = classifyDashboardRequest(method, target);
      if (route.refused) return { refused: true, status: route.status };
      const answer = await exchange(method, route.path + route.query,
        route.kind === "upstream" ? dashboardTimezone(timezoneHeader) : undefined);
      if (!answer) return { unavailable: true };
      const expected = route.kind === "shell" ? "text/html; charset=utf-8"
        : route.kind === "asset" ? assetType(route.path) : "application/json";
      if (answer.status === 404 && route.kind === "asset") return { refused: true, status: 404 };
      if (answer.status !== 200 || answer.type !== expected) return { unavailable: true };
      return { status: 200, type: expected, body: method === "HEAD" ? Buffer.alloc(0) : answer.body };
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
