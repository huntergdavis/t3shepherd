// Credential-holding sidecar for the embedded GoModel dashboard (#403, #422).
//
// A separate systemd user service. It alone receives the gateway credential,
// through systemd LoadCredential ($CREDENTIALS_DIRECTORY), and serves the
// Desk over a private Unix socket in a mode-0700 runtime directory. It has
// no TCP listener. Every request is checked against the exact read-only
// allowlist; only permitted GET reads go upstream, to the fixed loopback
// gateway, with a bearer built here. Usage aggregates are projected field by
// field; every other read has its secret fields masked. Shell and assets come
// from a pinned embed artifact verified at startup. No redirects are
// followed, no client headers pass, and upstream errors, headers and error
// bodies never reach the Desk or the logs.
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
import { AGGREGATE_READS, MEDIA_TYPES, assetType, classifyDashboardRequest, dashboardTimezone, exportDisposition }
  from "./gomodel-dashboard-routes.mjs";
import { liveFrame, projectAggregate } from "./gomodel-dashboard-projection.mjs";
import { redactOffLoop } from "./gomodel-dashboard-redact.mjs";

export { liveFrame };
import { GOMODEL_RELEASE } from "./gomodel-release.mjs";

export const CREDENTIAL_NAME = "gomodel-dashboard-key";
export const UPSTREAM_HOST = "127.0.0.1";
export const DEFAULT_UPSTREAM_PORT = 8081;
const maxUpstreamBytes = 8 * 1024 * 1024;
// A stored media object; under the Desk's 16 MiB relay bound.
const maxMediaBytes = 15 * 1024 * 1024;
const maxArtifactFiles = 512;
const maxSocketPath = 107;
// The embed patch in this same release. An artifact built from another patch,
// commit or source archive is refused, so the sidecar serves only the build
// that matches the code it runs.
const embedPatch = fileURLToPath(new URL("../packaging/gomodel-dashboard-embed/embed.patch", import.meta.url));

// The embedded page's access: every read permission over the whole gateway
// and no write permission, so the dashboard hides its write controls (the
// allowlist refuses writes either way). No role name, so the sidebar shows no
// role label. Answered here, never read from upstream.
export const ACCESS_PROJECTION = Object.freeze({
  scope: "global", user_path: "", role: "",
  permissions: Object.freeze(Object.fromEntries(["usage", "request_logs", "request_bodies", "keys", "users", "budgets",
    "rate_limits", "providers", "models", "guardrails", "workflows", "mcp", "settings"].map((name) => [name + ":read", "/"]))),
});

// The runtime flags the dashboard reads (the release's
// DashboardConfigResponse, handler.go), taken from the gateway one by one.
// Feature switches cross only as "on" or "off". Price recalculation stays
// off: it is a write. Nothing else from the gateway's runtime configuration
// crosses.
const SWITCHES = ["DEMO_MODE", "FAILOVER_ENABLED", "LOGGING_ENABLED", "USAGE_ENABLED", "BUDGETS_ENABLED",
  "RATE_LIMITS_ENABLED", "PER_CHILD_QUOTAS_ENABLED", "BILLED_BUDGETS_ENABLED", "INVOICE_EXPORT_ENABLED",
  "GUARDRAILS_ENABLED", "PLUGINS_ENABLED", "CACHE_ENABLED", "REDIS_URL", "SEMANTIC_CACHE_ENABLED",
  "PRICING_MARKUPS_ENABLED", "DASHBOARD_LIVE_LOGS_ENABLED", "MCP_ENABLED"];
const SETTINGS = {
  LOGGING_RETENTION_DAYS: /^\d{1,6}$/,
  MCP_TOOL_DISCOVERY: /^[a-z_-]{1,32}$/,
  VIRTUAL_MODEL_STRATEGIES: /^[a-z_-]{1,32}(?:,[a-z_-]{1,32}){0,15}$/,
  USER_PATH_HEADER: /^[A-Za-z0-9-]{1,64}$/,
  API_KEY_DELETION_POLICY: /^[a-z_-]{1,32}$/,
  LICENSE_BADGE: /^[A-Za-z0-9 ._+-]{1,32}$/,
  LICENSE_TRIAL: /^(on|off|true|false)$/,
  LICENSE_EXPIRES_AT: /^[0-9TZ:.+-]{1,40}$/,
  LICENSE_VALID_UNTIL: /^[0-9TZ:.+-]{1,40}$/,
  LICENSE_NOTICE_DAYS: /^\d{1,4}$/,
  LICENSE_WARNING_DAYS: /^\d{1,4}$/,
};
export const FORCED_OFF = Object.freeze({ USAGE_PRICING_RECALCULATION_ENABLED: "off" });

export function projectRuntimeConfig(config) {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return undefined;
  const out = {};
  for (const name of SWITCHES)
    if (config[name] === "on" || config[name] === "off") out[name] = config[name];
  for (const [name, pattern] of Object.entries(SETTINGS))
    if (typeof config[name] === "string" && pattern.test(config[name])) out[name] = config[name];
  return { ...out, ...FORCED_OFF };
}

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

function send(res, status, type, body, head, extra = {}) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
  res.end(head ? undefined : body);
}
const unavailable = (res, head, status = 503) =>
  send(res, status, "application/json", JSON.stringify({ error: "GoModel dashboard unavailable." }), head);

// openUpstream performs one allowlisted GET against the fixed loopback
// gateway and resolves to its response, or undefined when the gateway does
// not answer 200 with an accepted content type in time. The request is built
// here: the bearer, an Accept and the optional timezone, nothing else.
function openUpstream({ port, credential, path, query, timezone, timeoutMs, accept, acceptType }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    const headers = { authorization: "Bearer " + credential, accept };
    if (timezone) headers["x-gomodel-timezone"] = timezone;
    const req = httpRequest({ host: UPSTREAM_HOST, port, method: "GET", path: path + query, headers, agent: false,
      timeout: timeoutMs }, (response) => {
      const type = String(response.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (response.statusCode !== 200 || !acceptType(type)) {
        response.resume();
        req.destroy();
        return done(undefined);
      }
      done({ req, response, type });
    });
    req.on("timeout", () => { req.destroy(); done(undefined); });
    req.on("error", () => done(undefined));
    req.end();
  });
}

// readBody collects a bounded upstream body, or undefined.
function readBody(opened, limit) {
  if (!opened) return Promise.resolve(undefined);
  const { req, response } = opened;
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    response.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) { req.destroy(); return resolve(undefined); }
      chunks.push(chunk);
    });
    response.on("end", () => resolve(Buffer.concat(chunks, size)));
    response.on("error", () => resolve(undefined));
    response.on("aborted", () => resolve(undefined));
  });
}

function parseJson(bytes) {
  if (!bytes) return undefined;
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    return value !== null && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

const isJson = (type) => type === "application/json";

// credentialForms returns a test for the credential as it can appear in an
// answer the sidecar encodes: raw, inside a JSON string (where a quote or
// backslash in it is escaped) or inside a quoted CSV cell (where a quote is
// doubled) (#430 item 3).
export function credentialForms(credential) {
  const forms = [...new Set([credential, JSON.stringify(credential).slice(1, -1), credential.replaceAll('"', '""')])];
  return (text) => forms.some((form) => text.includes(form));
}

// splitFrames returns a sink for the stream's text chunks that calls onFrame
// with each complete frame, without the blank line that ends it. The
// unfinished frame is kept as a list of chunks, and only each new chunk is
// searched, with the last three characters before it (the most of a frame
// end, "\r\n\r\n", that can precede it), so a large frame arriving in many
// chunks is searched and copied once (#430 item 11). onFrame returns false
// to stop; push then returns false. length is the unfinished frame's length.
export function splitFrames(onFrame) {
  let pending = [], length = 0, carry = "";
  return {
    get length() { return length; },
    push(text) {
      const probe = carry + text;
      const frameEnd = /\r?\n\r?\n/g;
      let rest = carry.length, matched = false, match;
      while ((match = frameEnd.exec(probe))) {
        let frame;
        if (pending.length) {
          // The first frame end in this chunk closes the buffered frame; it
          // may begin inside the carried characters.
          const joined = pending.join("");
          frame = match.index >= carry.length ? joined + probe.slice(carry.length, match.index)
            : joined.slice(0, joined.length - (carry.length - match.index));
          pending = [];
          length = 0;
        } else frame = probe.slice(rest, match.index);
        rest = frameEnd.lastIndex;
        matched = true;
        if (onFrame(frame) === false) return false;
      }
      const tail = probe.slice(rest);
      if (tail) { pending.push(tail); length += tail.length; }
      carry = ((matched ? "" : carry) + tail).slice(-3);
      return true;
    },
  };
}

// relayLiveStream relays the gateway's live log event stream unbuffered. Each
// event is parsed and re-encoded with its secret fields masked; only its id,
// event name and data cross, and an event that cannot be parsed is dropped.
// The upstream request ends when the Desk disconnects, when the gateway goes
// quiet past its heartbeat, or when an event still carries the credential.
function relayLiveStream(opened, res, carriesCredential, { idleMs, maxFrameBytes }) {
  const { req, response } = opened;
  // The connect and header timeout ends here: a quiet stream between the
  // gateway's heartbeats is governed by idleMs alone.
  req.setTimeout(0);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.flushHeaders();
  let idle, closed = false;
  const close = () => {
    closed = true;
    clearTimeout(idle);
    req.destroy();
    if (!res.writableEnded) res.end();
  };
  const touch = () => { clearTimeout(idle); idle = setTimeout(close, idleMs); };
  touch();
  res.on("close", close);
  // Frames are redacted in order, a large one off the event loop; the
  // gateway stream is paused while any frame waits.
  let chain = Promise.resolve(), waiting = 0;
  const frames = splitFrames((frame) => {
    waiting++;
    chain = chain.then(() => closed ? undefined : redactOffLoop("frame", frame)).then((out) => {
      if (closed || out === undefined) return;
      if (carriesCredential(out)) return close();
      res.write(out);
    }, close).finally(() => { if (--waiting === 0 && !closed) response.resume(); });
  });
  response.setEncoding("utf8");
  response.on("data", (text) => {
    if (closed) return;
    touch();
    frames.push(text);
    if (waiting) response.pause();
    if (frames.length > maxFrameBytes) close();
  });
  response.on("end", () => { chain.then(close); });
  response.on("error", close);
  response.on("aborted", close);
}

export const DASHBOARD_UPSTREAM_IDLE_MS = 10_000;
export const DASHBOARD_HEAVY_USAGE_UPSTREAM_IDLE_MS = 45_000;

const heavyUsageRead = (route) => route.kind === "upstream" && route.path.startsWith("/admin/usage/");

export function createDashboardSidecar({ artifact, credential, upstreamPort = DEFAULT_UPSTREAM_PORT,
  timeoutMs = DASHBOARD_UPSTREAM_IDLE_MS, heavyUsageTimeoutMs = DASHBOARD_HEAVY_USAGE_UPSTREAM_IDLE_MS,
  liveIdleMs = 90_000 }) {
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) throw new Error("Invalid upstream port.");
  const carriesCredential = credential ? credentialForms(credential) : () => false;
  const open = (path, query, timezone, accept, acceptType, idleMs = timeoutMs) => credential
    ? openUpstream({ port: upstreamPort, credential, path, query, timezone, timeoutMs: idleMs, accept, acceptType })
    : Promise.resolve(undefined);
  const readBytes = async (path, query, timezone, idleMs = timeoutMs) =>
    readBody(await open(path, query, timezone, "application/json", isJson, idleMs), maxUpstreamBytes);
  const read = async (path, query, timezone, idleMs = timeoutMs) => parseJson(await readBytes(path, query, timezone, idleMs));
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
        const value = projectRuntimeConfig(await read("/admin/runtime/config", ""));
        const body = value === undefined ? undefined : JSON.stringify(value);
        if (body === undefined || carriesCredential(body)) return unavailable(res, head);
        return send(res, 200, "application/json", body, head);
      }
      const timezone = dashboardTimezone(req.headers["x-gomodel-timezone"]);
      if (route.kind === "stream") {
        if (head) return unavailable(res, head, 405);
        const opened = await open(route.path, route.query, undefined, "text/event-stream", (type) => type === "text/event-stream");
        if (!opened) return unavailable(res, head);
        if (res.destroyed) return opened.req.destroy();
        return relayLiveStream(opened, res, carriesCredential, { idleMs: liveIdleMs, maxFrameBytes: maxUpstreamBytes });
      }
      if (route.kind === "media") {
        // One stored object, as stored: only the allowed media types, whole
        // (no ranges), and never another type or a partial body.
        const opened = await open(route.path, "", undefined, "*/*", (type) => MEDIA_TYPES.has(type));
        const body = await readBody(opened, maxMediaBytes);
        if (!body || body.includes(credential)) return unavailable(res, head);
        return send(res, 200, opened.type, body, head);
      }
      if (route.kind === "export") {
        // A CSV export crosses with every cell redacted like JSON text and
        // secret-named columns masked; a JSON one is redacted like any read.
        const csv = route.csv;
        const opened = await open(route.path, route.query, timezone, csv ? "text/csv" : "application/json",
          (type) => type === (csv ? "text/csv" : "application/json"));
        const disposition = csv ? exportDisposition(opened?.response.headers["content-disposition"]) : undefined;
        const bytes = await readBody(opened, maxUpstreamBytes);
        const body = bytes ? await redactOffLoop(csv ? "csv" : "json", bytes.toString("utf8")) : undefined;
        if (body === undefined || carriesCredential(body)) return unavailable(res, head);
        return send(res, 200, csv ? "text/csv; charset=utf-8" : "application/json", body, head,
          disposition ? { "content-disposition": disposition } : {});
      }
      const bytes = await readBytes(route.path, route.query, timezone,
        heavyUsageRead(route) ? heavyUsageTimeoutMs : timeoutMs);
      // Aggregates: only the declared fields cross, and a malformed answer is
      // unavailable, never a partial or zero figure. Every other read: secret
      // fields masked, a large answer off the event loop. Any answer still
      // carrying the credential is unavailable.
      let body;
      if (AGGREGATE_READS.has(route.path)) {
        const value = parseJson(bytes);
        const projected = value === undefined ? undefined : projectAggregate(route.path, value);
        body = projected === undefined ? undefined : JSON.stringify(projected);
      } else body = bytes ? await redactOffLoop("json", bytes.toString("utf8")) : undefined;
      if (body === undefined || carriesCredential(body)) return unavailable(res, head);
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
