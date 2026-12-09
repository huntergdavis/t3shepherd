// Credential-holding sidecar for the embedded GoModel dashboard (#403).
//
// A separate systemd user service. It alone receives the gateway credential,
// through systemd LoadCredential ($CREDENTIALS_DIRECTORY), and serves the
// Desk over a private Unix socket in a mode-0700 runtime directory. It has
// no TCP listener. Every request is checked against the exact read-only
// allowlist; only permitted aggregate JSON reads go upstream, to the fixed
// loopback gateway, with a bearer built here. Shell and assets come from a
// pinned embed artifact verified at startup. No redirects are followed, no
// client headers pass, and upstream errors, headers and bodies never reach
// the Desk or the logs.
//
// Trust model: socket and directory modes and LoadCredential limit accidental
// exposure, not a hostile process running as the same UID, which can call
// the socket or read the credential. The managed key's `admin` API group
// carries admin write permissions if it is used around this sidecar.
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer } from "node:http";
import { lstatSync, readdirSync, readFileSync, statSync, chmodSync, unlinkSync } from "node:fs";
import { join, isAbsolute, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { assetType, classifyDashboardRequest, dashboardTimezone } from "./gomodel-dashboard-routes.mjs";
import { projectAggregate } from "./gomodel-dashboard-projection.mjs";
import { GOMODEL_RELEASE } from "./gomodel-release.mjs";

export const CREDENTIAL_NAME = "gomodel-dashboard-key";
export const UPSTREAM_HOST = "127.0.0.1";
export const DEFAULT_UPSTREAM_PORT = 8081;
const maxUpstreamBytes = 8 * 1024 * 1024;
const maxArtifactFiles = 512;
const maxSocketPath = 107;
// The embed patch in this same release. An artifact built from another patch,
// commit or source archive is refused, so the sidecar serves only the build
// that matches the code it runs.
const embedPatch = fileURLToPath(new URL("../packaging/gomodel-dashboard-embed/embed.patch", import.meta.url));

// Fixed projections: the embedded page sees a read-only usage credential and
// only the runtime flags it needs. The one upstream-derived flag is whether
// the gateway's cache analytics are on (its cache overview answers 503 when
// off); nothing else from the gateway's runtime configuration crosses.
export const ACCESS_PROJECTION = Object.freeze({
  scope: "global", user_path: "", role: "desk-embed-read", permissions: { "usage:read": "/" },
});
export const RUNTIME_PROJECTION = Object.freeze({
  DEMO_MODE: "off", USAGE_ENABLED: "on", CACHE_ENABLED: "off", LOGGING_ENABLED: "off",
  DASHBOARD_LIVE_LOGS_ENABLED: "off", INVOICE_EXPORT_ENABLED: "off", BUDGETS_ENABLED: "off",
  RATE_LIMITS_ENABLED: "off", GUARDRAILS_ENABLED: "off", PLUGINS_ENABLED: "off", MCP_ENABLED: "off",
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// loadDashboardArtifact reads the embed build into memory. manifest.json must
// hash to the configured pin, list every file with its SHA-256, and match
// the directory exactly.
export function loadDashboardArtifact(dir, manifestSha256, { patchFile = embedPatch } = {}) {
  if (typeof dir !== "string" || !isAbsolute(dir)) throw new Error("Dashboard artifact directory must be absolute.");
  if (!/^[0-9a-f]{64}$/.test(manifestSha256 ?? "")) throw new Error("Dashboard artifact pin is missing.");
  const manifestBytes = readFileSync(join(dir, "manifest.json"));
  if (sha256(manifestBytes) !== manifestSha256) throw new Error("Dashboard artifact manifest does not match its pin.");
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (manifest?.format !== "t3shepherd-gomodel-dashboard-embed/1" || typeof manifest.files !== "object")
    throw new Error("Dashboard artifact manifest is unsupported.");
  const expected = new Map(Object.entries(manifest.files));
  if (!expected.has("index.html") || expected.size > maxArtifactFiles) throw new Error("Dashboard artifact is incomplete.");
  const upstream = manifest.upstream ?? {};
  if (upstream.tag !== GOMODEL_RELEASE.tag || upstream.commit !== GOMODEL_RELEASE.commit ||
      upstream.sourceArchiveSha256 !== GOMODEL_RELEASE.sourceArchiveSha256)
    throw new Error("Dashboard artifact was not built from the pinned GoModel release.");
  if (manifest.patchSha256 !== sha256(readFileSync(patchFile)))
    throw new Error("Dashboard artifact was not built from this release's embed patch.");
  const found = [];
  const walk = (relative) => {
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isSymbolicLink()) throw new Error("Dashboard artifact contains a link.");
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile()) { if (name !== "manifest.json") found.push(name); }
      else throw new Error("Dashboard artifact contains an unexpected entry.");
      if (found.length > maxArtifactFiles) throw new Error("Dashboard artifact is too large.");
    }
  };
  walk("");
  if (found.length !== expected.size || found.some((name) => !expected.has(name)))
    throw new Error("Dashboard artifact files do not match its manifest.");
  const files = new Map();
  for (const [name, digest] of expected) {
    const body = readFileSync(join(dir, name));
    if (sha256(body) !== digest) throw new Error("Dashboard artifact file does not match its manifest.");
    files.set(name, body);
  }
  return { files, manifest, manifestSha256 };
}

// readDashboardCredential reads the bearer only from systemd's credential
// directory. There is no environment, argv or file-path alternative, and no
// fallback to any other key.
export function readDashboardCredential(env = process.env) {
  const directory = env.CREDENTIALS_DIRECTORY;
  if (typeof directory !== "string" || !isAbsolute(directory)) return undefined;
  try {
    const value = readFileSync(join(directory, CREDENTIAL_NAME), "utf8").replace(/\r?\n$/, "");
    return /^[\x21-\x7e]{16,512}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function send(res, status, type, body, head) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(head ? undefined : body);
}
const unavailable = (res, head, status = 503) =>
  send(res, status, "application/json", JSON.stringify({ error: "GoModel dashboard unavailable." }), head);

// readUpstream performs one allowlisted GET against the fixed loopback
// gateway. Anything but a bounded 200 JSON object or array is unavailable.
function readUpstream({ port, credential, path, query, timezone, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    const headers = { authorization: "Bearer " + credential, accept: "application/json" };
    if (timezone) headers["x-gomodel-timezone"] = timezone;
    const req = httpRequest({ host: UPSTREAM_HOST, port, method: "GET", path: path + query, headers, agent: false,
      timeout: timeoutMs }, (response) => {
      const type = String(response.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (response.statusCode !== 200 || type !== "application/json") {
        response.resume();
        return done(undefined);
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxUpstreamBytes) { response.destroy(); return done(undefined); }
        chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
          done(value !== null && typeof value === "object" ? value : undefined);
        } catch { done(undefined); }
      });
      response.on("error", () => done(undefined));
    });
    req.on("timeout", () => { req.destroy(); done(undefined); });
    req.on("error", () => done(undefined));
    req.end();
  });
}

export function createDashboardSidecar({ artifact, credential, upstreamPort = DEFAULT_UPSTREAM_PORT, timeoutMs = 10_000 }) {
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) throw new Error("Invalid upstream port.");
  const read = (path, query, timezone) =>
    credential ? readUpstream({ port: upstreamPort, credential, path, query, timezone, timeoutMs }) : Promise.resolve(undefined);
  return async function handle(req, res) {
    const head = req.method === "HEAD";
    try {
      if (req.url === "/status") {
        if (req.method !== "GET") return unavailable(res, head, 405);
        // Readiness: the artifact loaded, a credential is present and an
        // aggregate read answers. Never which of these failed.
        const probe = artifact && credential ? await read("/admin/usage/summary", "?days=1") : undefined;
        const ok = probe !== undefined && projectAggregate("/admin/usage/summary", probe) !== undefined;
        return send(res, 200, "application/json", JSON.stringify({ state: ok ? "ready" : "unavailable" }), false);
      }
      const route = classifyDashboardRequest(req.method, req.url);
      if (route.refused)
        return send(res, route.status, "application/json", JSON.stringify({ error: "Not available in the embedded dashboard." }), head);
      if (route.kind === "shell") {
        if (!artifact) return unavailable(res, head);
        return send(res, 200, "text/html; charset=utf-8", artifact.files.get("index.html"), head);
      }
      if (route.kind === "asset") {
        const name = route.path.slice("/admin/static/".length);
        const body = artifact?.files.get(name);
        const type = assetType(name);
        if (!body || !type || name === "index.html") return send(res, 404, "application/json", "{}", head);
        return send(res, 200, type, body, head);
      }
      if (route.kind === "local") {
        if (route.path === "/admin/access") return send(res, 200, "application/json", JSON.stringify(ACCESS_PROJECTION), head);
        const config = await read("/admin/runtime/config", "");
        if (config === null || typeof config !== "object" || Array.isArray(config)) return unavailable(res, head);
        const value = { ...RUNTIME_PROJECTION, CACHE_ENABLED: config.CACHE_ENABLED === "on" ? "on" : "off" };
        return send(res, 200, "application/json", JSON.stringify(value), head);
      }
      const value = await read(route.path, route.query, dashboardTimezone(req.headers["x-gomodel-timezone"]));
      // Only the declared aggregate fields cross; a credential-bearing or
      // malformed answer is unavailable, never a partial or zero figure.
      const projected = value === undefined ? undefined : projectAggregate(route.path, value);
      const body = projected === undefined ? undefined : JSON.stringify(projected);
      if (body === undefined || body.includes(credential)) return unavailable(res, head);
      return send(res, 200, "application/json", body, head);
    } catch {
      if (!res.headersSent) unavailable(res, head);
      else res.destroy();
    }
  };
}

// startDashboardSidecar binds the Unix socket inside the systemd runtime
// directory, which must be a private 0700 directory owned by this user.
// The upstream port is fixed in production. Only the test fixture entry
// (test/fixtures/gomodel-dashboard-sidecar.mjs) passes another one; no
// environment variable or argument of the production entry can change it.
export async function startDashboardSidecar(env = process.env, { upstreamPort = DEFAULT_UPSTREAM_PORT } = {}) {
  const runtime = env.RUNTIME_DIRECTORY;
  if (typeof runtime !== "string" || !isAbsolute(runtime) || runtime.includes(":"))
    throw new Error("RUNTIME_DIRECTORY must name the private runtime directory.");
  const dirStat = lstatSync(runtime);
  if (!dirStat.isDirectory() || (dirStat.mode & 0o777) !== 0o700 || dirStat.uid !== process.getuid())
    throw new Error("Runtime directory must be a 0700 directory owned by this user.");
  const socketPath = join(runtime, "dashboard.sock");
  if (Buffer.byteLength(socketPath) > maxSocketPath) throw new Error("Runtime directory path is too long for a Unix socket.");
  try { if (lstatSync(socketPath).isSocket()) unlinkSync(socketPath); } catch { /* absent */ }
  let artifact;
  try {
    artifact = loadDashboardArtifact(env.GOMODEL_DASHBOARD_ARTIFACT, env.GOMODEL_DASHBOARD_ARTIFACT_SHA256);
  } catch (error) {
    console.error("GoModel dashboard artifact refused: " + error.message);
  }
  const credential = readDashboardCredential(env);
  if (!credential) console.error("GoModel dashboard credential is unavailable; serving the down state.");
  const server = createServer(createDashboardSidecar({ artifact, credential, upstreamPort }));
  const previous = process.umask(0o177);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
  } finally {
    process.umask(previous);
  }
  chmodSync(socketPath, 0o600);
  if ((statSync(socketPath).mode & 0o777) !== 0o600 || dirname(socketPath) !== runtime)
    throw new Error("Dashboard socket mode could not be restricted.");
  return { server, socketPath, upstreamPort, ready: Boolean(artifact && credential) };
}
