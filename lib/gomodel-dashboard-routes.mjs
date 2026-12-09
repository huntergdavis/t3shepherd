// Exact read-only allowlist for the embedded GoModel dashboard (#403).
// Owner-approved constraint (owner chose option 3, 2026-12-08): the Desk and
// the credential-holding sidecar each check every request against this table
// before anything leaves the process. Only GET and HEAD, only these exact
// paths, only these query parameters. Everything else is refused with no
// upstream request.

export const DASHBOARD_PREFIX = "/desk/gomodel";
export const DASHBOARD_ENTRY = DASHBOARD_PREFIX + "/admin/dashboard/usage/costs";
export const PRICE_CAPTION = "Dollar figures are API list-price equivalents, not subscription charges.";

// Shell routes: the SPA's own pages, limited to Overview and Usage.
const SHELL = new Set([
  "/admin/dashboard",
  "/admin/dashboard/overview",
  "/admin/dashboard/usage",
  "/admin/dashboard/usage/costs",
  "/admin/dashboard/usage/tokens",
]);

// Answered by the sidecar from its own fixed projection, never by upstream.
const LOCAL = new Set(["/admin/access", "/admin/runtime/config"]);

// Aggregate upstream JSON reads. No /admin/usage/log, sessions, breakdown,
// benchmark, live logs, request logs, providers, keys, budgets, MCP,
// guardrails, plugins, /v1, or any write.
const UPSTREAM = new Set([
  "/admin/usage/summary",
  "/admin/usage/daily",
  "/admin/usage/models",
  "/admin/usage/user-paths",
  "/admin/usage/labels",
  "/admin/usage/endpoints",
  "/admin/cache/overview",
]);

const ASSET = /^\/admin\/static\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\/)?[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

const isoDate = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const enums = {
  interval: new Set(["daily", "weekly", "monthly", "yearly"]),
  cache_mode: new Set(["uncached", "all"]),
};
const filters = new Set(["model", "provider", "label", "user_path", "endpoint"]);
// The query's only size limit is the transport byte bound below.
const maxQueryBytes = 4096;

function validValue(name, value) {
  if (name === "days") return /^[1-9]\d{0,3}$/.test(value) && Number(value) <= 3660;
  if (name === "start_date" || name === "end_date") return isoDate.test(value);
  if (enums[name]) return enums[name].has(value);
  if (filters.has(name))
    return value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
  return false;
}

// canonicalQuery rebuilds an accepted query in a fixed order, or returns null.
function canonicalQuery(search) {
  if (search === "" || search === "?") return "";
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw.length > maxQueryBytes) return null;
  let params;
  try {
    // Malformed percent escapes must be refused, not passed through.
    for (const part of raw.split("&")) decodeURIComponent(part.replace(/\+/g, " "));
    params = new URLSearchParams(raw);
  } catch {
    return null;
  }
  const seen = new Map();
  for (const [name, value] of params) {
    if (!validValue(name, value)) return null;
    const values = seen.get(name) ?? [];
    values.push(value);
    if (values.length > 1 && !filters.has(name)) return null;
    seen.set(name, values);
  }
  if (seen.has("start_date") !== seen.has("end_date")) return null;
  const out = new URLSearchParams();
  for (const name of [...seen.keys()].sort())
    for (const value of seen.get(name)) out.append(name, value);
  const text = out.toString();
  return text ? "?" + text : "";
}

// classifyDashboardRequest maps a method and the path below DASHBOARD_PREFIX
// (with its raw query) to { kind, path, query } or { refused, status }.
// `kind` is shell, asset, local or upstream.
export function classifyDashboardRequest(method, target) {
  if (method !== "GET" && method !== "HEAD") return { refused: true, status: 405 };
  if (typeof target !== "string" || !target.startsWith("/") || target.length > 6144)
    return { refused: true, status: 404 };
  const mark = target.indexOf("?");
  const path = mark < 0 ? target : target.slice(0, mark);
  const search = mark < 0 ? "" : target.slice(mark);
  // Exact canonical paths only: no escapes, dot segments, doubled or trailing slashes.
  if (/[%\\]|\/\/|\/\.\.?(\/|$)/.test(path) || (path.length > 1 && path.endsWith("/")))
    return { refused: true, status: 404 };
  if (target.includes("#")) return { refused: true, status: 404 };
  if (SHELL.has(path)) return search === "" || canonicalQuery(search) !== null
    ? { kind: "shell", path, query: "" } : { refused: true, status: 400 };
  if (ASSET.test(path) && !path.endsWith("/index.html"))
    return search === "" ? { kind: "asset", path, query: "" } : { refused: true, status: 400 };
  if (LOCAL.has(path))
    return search === "" ? { kind: "local", path, query: "" } : { refused: true, status: 400 };
  if (UPSTREAM.has(path)) {
    const query = canonicalQuery(search);
    return query === null ? { refused: true, status: 400 } : { kind: "upstream", path, query };
  }
  return { refused: true, status: 404 };
}

// The only request header that crosses either hop besides the method and
// target: the dashboard's IANA timezone for calendar windows.
export function dashboardTimezone(value) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_+\-]*(\/[A-Za-z0-9_+\-]+){0,2}$/.test(value) || value.length > 64)
    return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

// Content types the Desk will relay for each kind of sidecar answer.
export const ASSET_TYPES = Object.freeze({
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
});

export function assetType(path) {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? undefined : ASSET_TYPES[path.slice(dot)];
}

// The child page's policy: framed only by the same origin (the Desk), its
// own scripts only, no inline scripts. Inline style attributes are used by
// the Svelte templates and Chart.js.
export const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");
