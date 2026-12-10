// Exact read-only allowlist for the embedded GoModel dashboard (#403, #422).
// Owner-approved constraints: the owner chose option 3 on 2026-12-08 (a
// read-only proxy with the key injected, where the Desk never reads the key)
// and on 2026-12-09 (#422) approved widening it to the full dashboard with
// its own sidebar, still read-only. The Desk and the credential-holding
// sidecar each check every request against this table before anything leaves
// the process: only GET and HEAD, only these exact paths, only each path's
// query parameters. Everything else is refused with no upstream request.
//
// The upstream reads are the GET routes of the pinned GoModel release
// (internal/admin/routes.go at v0.2.11) that its dashboard pages call, with
// the query parameters each handler reads (handler.go parseUsageParams and
// parseUsageFilterParams, handler_usage*.go, handler_requestlog.go,
// handler_models.go, handler_mcpcatalog.go, handler_live.go; docs/openapi.json
// lists the same parameters). The VP ruled on 2026-12-09 that the live log
// stream, stored media and the CSV exports (invoice, MCP tool catalog) are
// allowed as reads too. Left
// out: the deprecated /admin/audit/* aliases, the MCP OAuth callback,
// /version, /v1/* and every write.

export const DASHBOARD_PREFIX = "/desk/gomodel";
export const DASHBOARD_ENTRY = DASHBOARD_PREFIX + "/admin/dashboard/usage/costs";

// Shell routes: every page of the dashboard's router (router.svelte.js PAGES
// and its aliases), optionally with one sub-page segment.
const PAGES = new Set(["overview", "usage", "budgets", "rate-limits", "models", "playground", "workflows",
  "requests", "guardrails", "mcp-servers", "providers-config", "auth-keys", "users", "settings", "audit-logs", "audit"]);
const SHELL = /^\/admin\/dashboard(?:\/([a-z-]{1,32})(?:\/[a-z0-9-]{1,64})?)?$/;

// Answered by the sidecar from its own projections (see the sidecar).
const LOCAL = new Set(["/admin/access", "/admin/runtime/config"]);

// Query value kinds.
const isoDate = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const plainText = (value) => !/[\u0000-\u001f\u007f]/.test(value);
const kinds = {
  days: (value) => /^[1-9]\d{0,3}$/.test(value) && Number(value) <= 3660,
  date: (value) => isoDate.test(value),
  month: (value) => /^\d{4}-(0[1-9]|1[0-2])$/.test(value),
  count: (value) => /^\d{1,9}$/.test(value),
  // A live event sequence number (uint64 cursor).
  sequence: (value) => /^\d{1,20}$/.test(value),
  // Live event types: a comma-separated list of names.
  eventTypes: (value) => /^[a-z_]{1,32}(?:,[a-z_]{1,32}){0,7}$/.test(value),
  exportFormat: (value) => ["csv", "json"].includes(value),
  interval: (value) => ["daily", "weekly", "monthly", "yearly"].includes(value),
  cacheMode: (value) => ["uncached", "all"].includes(value),
  // A filter value: non-empty text, repeatable.
  filter: (value) => value.length > 0 && plainText(value),
  text: plainText,
};
const one = (kind) => ({ kind, repeat: false });
const many = (kind) => ({ kind, repeat: true });
const schema = (...parts) => Object.freeze(Object.assign({}, ...parts));

const DATES = { days: one("days"), start_date: one("date"), end_date: one("date") };
// handler.go parseUsageFilterParams.
const USAGE_FILTERS = { model: many("filter"), provider: many("filter"), label: many("filter"),
  auth_key_id: many("filter"), endpoint: many("filter"), user_path: many("filter"),
  session_id: one("text"), operation: one("text") };
// handler.go parseUsageParams.
const USAGE = schema(DATES, { interval: one("interval"), cache_mode: one("cacheMode") }, USAGE_FILTERS);
const PAGING = { limit: one("count"), offset: one("count") };
// handler_requestlog.go parseRequestLogQueryParams.
const REQUEST_LOG = schema(DATES, PAGING, Object.fromEntries(["session_id", "user_path", "requested_model", "model",
  "provider", "method", "path", "request_id", "user_path_prefix", "model_prefix", "error_type", "search",
  "stream", "exclude_operation"].map((name) => [name, one("text")])), { status_code: one("count") });
const NONE = schema();

// The usage aggregates behind the Overview and Usage figures. The sidecar
// projects these field by field (gomodel-dashboard-projection.mjs).
export const AGGREGATE_READS = Object.freeze(new Set(["/admin/usage/summary", "/admin/usage/daily",
  "/admin/usage/models", "/admin/usage/user-paths", "/admin/usage/labels", "/admin/usage/endpoints",
  "/admin/cache/overview"]));

// Every upstream read and the query parameters it accepts.
const UPSTREAM = new Map([
  ...[...AGGREGATE_READS].map((path) => [path, USAGE]),
  ["/admin/usage/breakdown", schema(USAGE, { rows: one("text"), columns: one("text"), metric: one("text"),
    limit: one("count"), user_path_depth: one("count") })],
  ["/admin/usage/sessions", schema(USAGE, PAGING)],
  ["/admin/usage/log", schema(USAGE, PAGING, { search: one("text") })],
  // handler_usage_benchmark.go: the usage filters and a month window, no date range.
  ["/admin/usage/benchmark", schema(USAGE_FILTERS, { parent: one("text"), cost_basis: one("text"),
    top_users: one("count"), months: one("count"), start_month: one("month"), end_month: one("month") })],
  ["/admin/usage/throughput", schema({ granularity: one("text") })],
  ["/admin/request-logs", REQUEST_LOG],
  ["/admin/request-logs/sessions", REQUEST_LOG],
  ["/admin/request-logs/stats", schema(DATES, { user_path: one("text") })],
  ["/admin/request-logs/detail", schema({ log_id: one("filter") })],
  ["/admin/request-logs/conversation", schema({ log_id: one("filter"), limit: one("count") })],
  ["/admin/providers/status", NONE],
  ["/admin/provider-credentials", NONE],
  ["/admin/provider-credentials/types", NONE],
  ["/admin/budgets", NONE],
  ["/admin/budgets/settings", NONE],
  ["/admin/rate-limits", NONE],
  ["/admin/tagging/settings", NONE],
  ["/admin/runtime/settings", NONE],
  ["/admin/models", schema({ category: one("text") })],
  ["/admin/models/categories", NONE],
  ["/admin/models/metadata", schema({ provider: one("text"), model: one("text") })],
  ["/admin/virtual-models", NONE],
  ["/admin/model-pricing-overrides", NONE],
  ["/admin/mcp-servers", NONE],
  ["/admin/mcp-virtual-servers", NONE],
  ["/admin/auth-keys", NONE],
  ["/admin/users", NONE],
  ["/admin/plugins", NONE],
  ["/admin/guardrails/types", NONE],
  ["/admin/guardrails", NONE],
  ["/admin/workflows", NONE],
  ["/admin/workflows/guardrails", NONE],
]);
// Reads with one path parameter: an MCP server's catalog and one workflow.
const segment = "[A-Za-z0-9][A-Za-z0-9._~-]{0,127}";
const UPSTREAM_PATTERNS = [
  [new RegExp("^/admin/mcp-servers/" + segment + "/catalog$"), NONE],
  [new RegExp("^/admin/workflows/" + segment + "$"), NONE],
];

// Reads that are not one JSON answer (VP ruling, 2026-12-09):
// - the live log event stream (handler_live.go), relayed unbuffered;
// - one stored audio or image object, by the release's media id shape
//   (mediastore.ValidID: med_ and 32 hex digits);
// - two exports, each CSV or JSON: the invoice (handler_usage_invoice.go,
//   CSV unless format=json) and the MCP tool catalog (handler_mcpcatalog.go,
//   JSON unless format=csv; the MCP Tools window offers the CSV).
export const LIVE_LOGS = "/admin/live/logs";
const MEDIA = /^\/admin\/media\/med_[0-9a-f]{32}$/;
const LIVE_SCHEMA = schema({ types: one("eventTypes"), cursor: one("sequence") });
const EXPORTS = new Map([
  // handler_usage_invoice.go: parseUsageParams, format and parent.
  ["/admin/usage/invoice", { schema: schema(USAGE, { format: one("exportFormat"), parent: one("text") }), csvUnless: "json" }],
  ["/admin/mcp-servers/catalog", { schema: schema({ format: one("exportFormat"), user_path: one("text"), server: one("text"),
    virtual_server: one("text") }), csvIf: "csv" }],
]);

// The stored media types the dashboard renders: the release's passive raster
// image types (mediastore inlineImageTypes, no SVG) and the audio types it
// stores (mediastore fileExtension). The request log page plays audio and
// shows images from these as blobs; video and anything else is refused.
export const MEDIA_TYPES = Object.freeze(new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif",
  "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/wave", "audio/ogg", "audio/flac", "audio/x-flac",
  "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/aac", "audio/webm", "audio/opus",
]));

// A CSV export keeps only a plain .csv file name, as the dashboard itself
// does (usage-invoice.js invoiceFilename).
export function exportDisposition(value) {
  const match = /^attachment; filename="?([\w.+-]{1,128}\.csv)"?$/i.exec(String(value ?? "").trim());
  return match ? `attachment; filename="${match[1]}"` : undefined;
}

function upstreamSchema(path) {
  if (UPSTREAM.has(path)) return ["upstream", UPSTREAM.get(path)];
  if (path === LIVE_LOGS) return ["stream", LIVE_SCHEMA];
  if (EXPORTS.has(path)) return ["export", EXPORTS.get(path).schema];
  if (MEDIA.test(path)) return ["media", NONE];
  const match = UPSTREAM_PATTERNS.find(([pattern]) => pattern.test(path));
  return match && ["upstream", match[1]];
}

// The query's only size limit is the transport byte bound below.
const maxQueryBytes = 4096;

function parseQuery(search) {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw.length > maxQueryBytes) return null;
  try {
    // Malformed percent escapes must be refused, not passed through.
    for (const part of raw.split("&")) decodeURIComponent(part.replace(/\+/g, " "));
    return new URLSearchParams(raw);
  } catch {
    return null;
  }
}

// canonicalQuery rebuilds a query accepted by the path's schema in a fixed
// order, or returns null.
function canonicalQuery(search, accepted) {
  if (search === "" || search === "?") return "";
  const params = parseQuery(search);
  if (!params) return null;
  const seen = new Map();
  for (const [name, value] of params) {
    const rule = Object.hasOwn(accepted, name) ? accepted[name] : undefined;
    if (!rule || !kinds[rule.kind](value)) return null;
    const values = seen.get(name) ?? [];
    values.push(value);
    if (values.length > 1 && !rule.repeat) return null;
    seen.set(name, values);
  }
  if (Object.hasOwn(accepted, "start_date") && seen.has("start_date") !== seen.has("end_date")) return null;
  const out = new URLSearchParams();
  for (const name of [...seen.keys()].sort())
    for (const value of seen.get(name)) out.append(name, value);
  const text = out.toString();
  return text ? "?" + text : "";
}

const ASSET = /^\/admin\/static\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\/)?[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

// classifyDashboardRequest maps a method and the path below DASHBOARD_PREFIX
// (with its raw query) to { kind, path, query } or { refused, status }.
// `kind` is shell, asset, local, upstream (one JSON answer), stream (the live
// log event stream), media (one stored object) or export (CSV or JSON; `csv`
// says which).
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
  const shell = SHELL.exec(path);
  if (shell && (shell[1] === undefined || PAGES.has(shell[1]))) {
    // The page keeps its own state in the query; it never leaves the Desk.
    const params = search === "" ? true : parseQuery(search);
    return params && plainText(decodeURIComponent(search.replace(/\+/g, " ")))
      ? { kind: "shell", path, query: "" } : { refused: true, status: 400 };
  }
  if (ASSET.test(path) && !path.endsWith("/index.html"))
    return search === "" ? { kind: "asset", path, query: "" } : { refused: true, status: 400 };
  if (LOCAL.has(path))
    return search === "" ? { kind: "local", path, query: "" } : { refused: true, status: 400 };
  const read = upstreamSchema(path);
  if (read) {
    const [kind, accepted] = read;
    const query = canonicalQuery(search, accepted);
    if (query === null) return { refused: true, status: 400 };
    if (kind !== "export") return { kind, path, query };
    const format = new URLSearchParams(query).get("format");
    const rule = EXPORTS.get(path);
    return { kind, path, query, csv: rule.csvUnless ? format !== rule.csvUnless : format === rule.csvIf };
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
  // Stored audio plays from blob URLs the page creates.
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");
