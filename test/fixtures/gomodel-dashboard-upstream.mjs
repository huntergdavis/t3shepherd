// Synthetic admin usage answers, in the pinned GoModel release's shapes, for the #403 dashboard
// fixtures: two models from two providers, several days, provider prompt
// cache splits, and null, zero and nonzero costs. No real data.
const days = ["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"];
const models = [
  { model: "claude-fixture-4", provider: "anthropic", provider_name: "anthropic", input_tokens: 120000, output_tokens: 8000,
    input_cost: 3.6, output_cost: 1.2, total_cost: 4.8, billed_cost: null },
  { model: "gpt-fixture-5", provider: "openai", provider_name: "openai", input_tokens: 64000, output_tokens: 6000,
    input_cost: 0, output_cost: 0, total_cost: 0, billed_cost: 0 },
  { model: "local-fixture", provider: "ollama", provider_name: "ollama", input_tokens: 1000, output_tokens: 100,
    input_cost: null, output_cost: null, total_cost: null, billed_cost: null },
];

export const SYNTHETIC_TOTAL_COST = 4.8;

// Native period labels for each interval, as the pinned release emits them.
export const PERIOD_LABELS = Object.freeze({
  daily: days, weekly: ["2026-W48", "2026-W49", "2026-W50"], monthly: ["2026-11", "2026-12"], yearly: ["2025", "2026"],
});

export function syntheticUsage(path, query = "") {
  const interval = new URLSearchParams(query).get("interval") ?? "daily";
  const labels = PERIOD_LABELS[interval] ?? days;
  if (path === "/admin/usage/summary") return {
    total_requests: 42, total_input_tokens: 185000, total_output_tokens: 14100, total_tokens: 199100,
    uncached_input_tokens: 85000, cached_input_tokens: 90000, cache_write_input_tokens: 10000,
    total_input_cost: 3.6, total_output_cost: 1.2, total_cost: SYNTHETIC_TOTAL_COST, total_billed_cost: null,
    rewrite_tokens_saved: 0, rewrite_cost_saved: null,
  };
  if (path === "/admin/usage/daily") return labels.map((date, i) => ({
    date, requests: 6 + i, input_tokens: 30000 + i * 1000, output_tokens: 2500 + i * 100, total_tokens: 32500 + i * 1100,
    uncached_input_tokens: 14000, cached_input_tokens: 15000 + i * 1000, cache_write_input_tokens: 1000,
    input_cost: i === 0 ? null : 0.7, output_cost: i === 0 ? null : 0.25, total_cost: i === 0 ? null : 0.95 + i * 0.01,
    billed_cost: null,
  }));
  if (path === "/admin/usage/models") return models;
  if (path === "/admin/usage/user-paths") return [
    { user_path: "/projects/t3shepherd", input_tokens: 150000, output_tokens: 12000, total_tokens: 162000,
      input_cost: 3, output_cost: 1, total_cost: 4, billed_cost: null },
    { user_path: "/projects/poolrad", input_tokens: 35000, output_tokens: 2100, total_tokens: 37100,
      input_cost: 0.6, output_cost: 0.2, total_cost: 0.8, billed_cost: null },
  ];
  if (path === "/admin/usage/labels") return [{ label: "role:writer", requests: 30, input_tokens: 150000, output_tokens: 12000,
    total_tokens: 162000, input_cost: 3, output_cost: 1, total_cost: 4, billed_cost: null }];
  if (path === "/admin/usage/endpoints") return [{ endpoint: "/v1/messages", operation: "messages", requests: 42,
    input_tokens: 185000, output_tokens: 14100, total_tokens: 199100, input_cost: 3.6, output_cost: 1.2,
    total_cost: SYNTHETIC_TOTAL_COST, billed_cost: null }];
  // Runtime flags, with settings that must never cross the sidecar.
  // Every feature page is switched on; live logs, invoice export and price
  // recalculation are on here too, so tests can see the sidecar keep them off.
  if (path === "/admin/runtime/config") return { CACHE_ENABLED: "on", LOGGING_ENABLED: "on", USAGE_ENABLED: "on",
    BUDGETS_ENABLED: "on", RATE_LIMITS_ENABLED: "on", GUARDRAILS_ENABLED: "on", PLUGINS_ENABLED: "on", MCP_ENABLED: "on",
    LOGGING_RETENTION_DAYS: "30", USER_PATH_HEADER: "X-GoModel-User-Path", VIRTUAL_MODEL_STRATEGIES: "round_robin,weighted",
    DASHBOARD_LIVE_LOGS_ENABLED: "on", INVOICE_EXPORT_ENABLED: "on", USAGE_PRICING_RECALCULATION_ENABLED: "on",
    REDIS_URL: "redis://:SYNTHETIC_REDIS_SECRET@127.0.0.1:6379/0", UNDECLARED_SETTING: "SYNTHETIC_UNDECLARED" };
  if (path === "/admin/cache/overview") return { summary: { total_hits: 0, exact_hits: 0, semantic_hits: 0,
    total_input_tokens: 0, total_output_tokens: 0, total_tokens: 0, total_saved_cost: null },
    daily: labels.map((date, i) => ({ date, hits: i, exact_hits: i, semantic_hits: 0, input_tokens: 10 * i,
      output_tokens: i, total_tokens: 11 * i, saved_cost: i ? 0.01 * i : null })) };
  return undefined;
}

// Synthetic answers for every other read of the full embedded dashboard
// (#422), in the pinned release's shapes (docs/openapi.json and the admin
// view structs at v0.2.11). Secret-bearing fields carry planted synthetic
// values, including the partial masks the release itself emits, so tests can
// prove none of them crosses the sidecar. No real data.
export const PLANTED = Object.freeze({
  providerKey: "sk-proj-PLANTEDPROVIDERKEY422abcdef",
  providerHint: "sk-pr***********def#1",
  serviceAccount: "PLANTED-SERVICE-ACCOUNT-JSON-422",
  proxyPassword: "PLANTEDPROXYPASS422",
  mcpHeader: "Bearer PLANTED-MCP-TOKEN-422-abcdef",
  authKeyHint: "sk_gom_...PL42",
  clientSecret: "PLANTED-OAUTH-CLIENT-SECRET-422",
  accessToken: "PLANTED-OAUTH-ACCESS-TOKEN-422",
  requestAuth: "Bearer sk_gom_PLANTEDREQUESTKEY422",
  apiKeyHash: "PLANTED-API-KEY-HASH-422",
  envSecret: "PLANTED-MCP-ENV-SECRET-422",
  mcpQuery: "PLANTED-MCP-QUERY-CREDENTIAL-422",
  catalogCell: "sk-PLANTEDCATALOGCELL422abcdef",
});
const at = "2026-12-08T12:00:00Z";
const logEntry = (id, extra = {}) => ({
  id, timestamp: at, duration_ns: 420_000_000, request_id: "req-" + id, method: "POST", path: "/v1/messages",
  requested_model: "claude-fixture-4", resolved_model: "anthropic/claude-fixture-4", provider: "anthropic",
  provider_name: "anthropic", status_code: 200, stream: false, user_path: "/projects/t3shepherd", session_id: "sess-1",
  auth_key_id: "key-1", auth_method: "managed_key",
  usage: { entries: 1, input_tokens: 1200, output_tokens: 80, total_tokens: 1280, uncached_input_tokens: 200,
    cached_input_tokens: 1000, cache_write_input_tokens: 0, cached_input_ratio: 0.83, rewrite_tokens_saved: 0 },
  ...extra,
});
const detailData = {
  api_key_hash: PLANTED.apiKeyHash,
  request_headers: { Authorization: PLANTED.requestAuth, "Content-Type": "application/json", "X-Api-Key": PLANTED.providerKey },
  response_headers: { "Content-Type": "application/json" },
  request_body: { model: "claude-fixture-4", messages: [{ role: "user", content: "Summarize the fixture." }] },
  response_body: { id: "msg-1", content: [{ type: "text", text: "A synthetic answer." }] },
};

const admin = new Map([
  ["/admin/usage/breakdown", () => ({ row_dimension: "model", column_dimension: "month", metric: "total_cost",
    rows: [{ key: "claude-fixture-4", other: false, folded: 0 }], columns: [{ key: "2026-12", other: false, folded: 0 }],
    cells: [{ row: 0, column: 0, requests: 42, input_tokens: 185000, output_tokens: 14100, total_tokens: 199100,
      total_cost: SYNTHETIC_TOTAL_COST, billed_cost: null }] })],
  ["/admin/usage/sessions", () => ({ entries: [{ session_id: "sess-1", user_path: "/projects/t3shepherd", requests: 42,
    input_tokens: 185000, output_tokens: 14100, total_tokens: 199100, input_cost: 3.6, output_cost: 1.2,
    total_cost: SYNTHETIC_TOTAL_COST, billed_cost: null }], total: 1, limit: 50, offset: 0 })],
  ["/admin/usage/log", () => ({ entries: [{ id: "u-1", request_id: "req-1", timestamp: at, model: "claude-fixture-4",
    provider: "anthropic", provider_name: "anthropic", endpoint: "/v1/messages", input_tokens: 1200, output_tokens: 80,
    total_tokens: 1280, input_cost: 0.036, output_cost: 0.012, total_cost: 0.048, billed_cost: null, billable: true,
    session_id: "sess-1", user_path: "/projects/t3shepherd", auth_key_id: "key-1", labels: ["role:writer"],
    raw_data: { authorization: PLANTED.requestAuth } }], total: 1, limit: 50, offset: 0, as_of: 1 })],
  ["/admin/usage/benchmark", () => ({ parent: "/", cost_basis: "provider", currency: "USD", time_zone: "UTC", months: [
    { month: "2026-12", partial: true, active_users: 2, total_cost: SYNTHETIC_TOTAL_COST, mean: 2.4, p50: 2.4, p90: 4,
      max: 4, unattributed_cost: 0, unpriced_users: 0, partly_priced_users: 0,
      top_users: [{ user: "/projects/t3shepherd", cost: 4, requests: 30 }] }] })],
  ["/admin/usage/throughput", () => ({ granularity: "minute", bucket_seconds: 60, buckets: [
    { start: at, input_tokens: 1200, output_tokens: 80, prompt_cached_tokens: 1000, locally_cached_tokens: 0 }] })],
  ["/admin/request-logs", () => ({ entries: [logEntry("log-1", { bodies_omitted: true, conversation_payload: true })],
    total: 1, limit: 50, offset: 0, as_of: 1 })],
  ["/admin/request-logs/sessions", () => ({ sessions: [{ request_count: 1, latest: logEntry("log-1", { bodies_omitted: true }) }],
    total: 1, limit: 50, offset: 0, as_of: 1 })],
  ["/admin/request-logs/stats", () => ({ interval: "hour", summary: { requests: 1, status_2xx: 1, status_4xx: 0, status_5xx: 0,
    status_other: 0, success_rate: 1, avg_duration_ms: 420 },
    buckets: [{ start: at, requests: 1, status_2xx: 1, status_4xx: 0, status_5xx: 0, status_other: 0 }],
    provider_latency: [{ provider: "anthropic", requests: [1], avg_duration_ms: [420] }] })],
  ["/admin/request-logs/detail", () => logEntry("log-1", { data: detailData })],
  ["/admin/request-logs/conversation", () => ({ anchor_id: "log-1", truncated: false, entries: [logEntry("log-1", { data: detailData })] })],
  ["/admin/providers/status", () => ({ summary: { total: 1, healthy: 1, degraded: 0, unhealthy: 0, overall_status: "healthy" },
    providers: [{ name: "anthropic", type: "anthropic", status: "healthy", status_label: "Healthy", status_reason: "ok",
      proxy_url: "http://proxyuser:" + PLANTED.proxyPassword + "@127.0.0.1:3128" }] })],
  ["/admin/provider-credentials", () => [{ name: "anthropic", type: "anthropic", api_keys: [PLANTED.providerHint],
    base_url: "https://user:" + PLANTED.proxyPassword + "@api.fixture.invalid/v1", service_account_json: PLANTED.serviceAccount,
    proxy_url: "http://proxyuser:" + PLANTED.proxyPassword + "@127.0.0.1:3128", session_sticky_keys: true, billable: true,
    models: ["claude-fixture-4"], enabled: true, managed: false, created_at: at, updated_at: at }]],
  ["/admin/provider-credentials/types", () => [{ type: "anthropic", default_base_url: "https://api.anthropic.com/v1",
    fields: [{ name: "api_keys", required: true, advanced: false, options: [] }] }]],
  ["/admin/budgets", () => ({ server_time: at, budgets: [], alerts: [] })],
  ["/admin/budgets/settings", () => ({ daily_reset_hour: 0, daily_reset_minute: 0, weekly_reset_weekday: 1, weekly_reset_hour: 0,
    weekly_reset_minute: 0, monthly_reset_day: 1, monthly_reset_hour: 0, monthly_reset_minute: 0 })],
  ["/admin/rate-limits", () => ({ server_time: at, rate_limits: [] })],
  ["/admin/tagging/settings", () => ({ editable: true, headers: [{ header: "X-Fixture-Label", prefix: "", delimiter: ",",
    do_not_pass: false, managed: false }] })],
  ["/admin/runtime/settings", () => ({ settings: [] })],
  ["/admin/models", () => [{ selector: "anthropic/claude-fixture-4", provider_name: "anthropic", provider_type: "anthropic",
    model: { id: "claude-fixture-4", object: "model", owned_by: "anthropic", created: 1 }, access: { allowed: true } }]],
  ["/admin/models/categories", () => [{ category: "all", display_name: "All", count: 1 }]],
  ["/admin/models/metadata", () => ({ selector: "anthropic/claude-fixture-4", provider: "anthropic", catalog: null, config: null,
    effective: null, sources: {} })],
  ["/admin/virtual-models", () => []],
  ["/admin/model-pricing-overrides", () => []],
  ["/admin/mcp-servers", () => [{ name: "fixture-mcp", slug: "fixture-mcp", url: "https://mcp.fixture.invalid/sse?access_token=" + PLANTED.mcpQuery + "&region=eu", transport: "http",
    enabled: true, headers: { Authorization: PLANTED.mcpHeader, "X-Fixture": "${env:FIXTURE_REF}" }, env: { TOKEN: PLANTED.envSecret },
    managed: false, status: "connected", tool_count: 1, excluded_tool_count: 0, prompt_count: 0, resource_count: 0,
    oauth: { status: "signed_in", issuer: "https://issuer.fixture.invalid", client_secret: PLANTED.clientSecret,
      access_token: PLANTED.accessToken } }]],
  ["/admin/mcp-servers/catalog", () => ({ servers: [], tools: [] })],
  ["/admin/mcp-virtual-servers", () => []],
  ["/admin/auth-keys", () => [{ id: "key-1", name: "fixture key", user_path: "/projects/t3shepherd", api_access: ["standard"],
    dashboard_access: false, passthrough_access: false, redacted_value: PLANTED.authKeyHint, enabled: true, active: true,
    created_at: at, updated_at: at, restricted: false, effective_models: ["anthropic/claude-fixture-4"] }]],
  ["/admin/users", () => ({ users: [{ user_path: "/projects/t3shepherd", allowed_models: [] }] })],
  ["/admin/plugins", () => []],
  ["/admin/guardrails/types", () => []],
  ["/admin/guardrails", () => []],
  ["/admin/workflows", () => []],
  ["/admin/workflows/guardrails", () => []],
]);

export const PLANTED_VALUES = Object.freeze(Object.values(PLANTED));

export function syntheticAdmin(path, query = "") {
  const usage = syntheticUsage(path, query);
  if (usage !== undefined) return usage;
  if (/^\/admin\/mcp-servers\/[^/]+\/catalog$/.test(path))
    return { server: path.split("/")[3], tools: [], prompts: [], resources: [], templates: [], excluded_tools: [] };
  if (/^\/admin\/workflows\/[^/]+$/.test(path)) return { id: path.split("/")[3], name: "fixture", active: true };
  return admin.get(path)?.();
}

// The live log stream, stored media and the invoice export (VP ruling,
// 2026-12-09), as the pinned release frames and types them.
export const MEDIA_ID = "med_" + "0123456789abcdef".repeat(2);
// A 1x1 PNG.
export const MEDIA_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
export const INVOICE_CSV = "row_type,customer,model,total_cost\nline,/projects/t3shepherd,claude-fixture-4,4.80\ntotal,,,4.80\n";
// The release's MCP tool catalog CSV header (handler_mcpcatalog.go), one
// tool row whose description carries planted credentials, and a server row.
export const MCP_CATALOG_CSV = "server,server_name,transport,enabled,status,name,upstream_name,description,read_only,destructive,exposed,shadowed_by,user_paths,disallowed_user_paths\n" +
  `fixture-mcp,Fixture,http,true,connected,search,search,"Searches ""docs"", see https://mcp.fixture.invalid/x?key=${"PLANTED-MCP-QUERY-CREDENTIAL-422"} or Bearer ${"sk-PLANTEDCATALOGCELL422abcdef"}",true,false,true,,"/projects/a\n/projects/b",\n` +
  "empty-mcp,Empty,stdio,false,disconnected,,,,,,,,,\n";

// liveFrames returns SSE frames like handler_live.go writes them: a
// heartbeat, a request log event carrying planted secrets, a usage event and
// a frame that is not JSON.
export function liveFrames(seq = 1) {
  const frame = (id, type, data) => `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ seq: id, type, timestamp: at, data })}\n\n`;
  return [
    `event: heartbeat\ndata: ${JSON.stringify({ seq, type: "heartbeat", timestamp: at })}\n\n`,
    frame(seq + 1, "request_log.completed", { ...logEntry("log-live", { data: detailData }), api_key_hash: PLANTED.apiKeyHash }),
    frame(seq + 2, "usage.recorded", { model: "claude-fixture-4", input_tokens: 10, output_tokens: 2,
      raw_data: { authorization: PLANTED.requestAuth } }),
    ": comment line\ndata: not json\n\n",
  ];
}

// serveSyntheticExtras answers the stream, media and invoice reads of a
// fixture gateway, or returns false. `streams` collects live connections so
// tests can see them close.
export function serveSyntheticExtras(req, res, { streams, holdOpen = true, frames = liveFrames() } = {}) {
  const [path, query = ""] = req.url.split("?");
  if (path === "/admin/live/logs") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Set-Cookie": "upstream=1" });
    for (const frame of frames) res.write(frame);
    const connection = { closed: false, query };
    streams?.push(connection);
    req.socket.on("close", () => { connection.closed = true; });
    if (!holdOpen) res.end();
    return true;
  }
  if (path === "/admin/media/" + MEDIA_ID) {
    res.writeHead(200, { "Content-Type": "image/png", "Content-Disposition": "inline", "Set-Cookie": "upstream=1" });
    res.end(MEDIA_PNG);
    return true;
  }
  if (/^\/admin\/media\/med_[0-9a-f]{32}$/.test(path)) {
    // Stored under a type the dashboard does not render.
    res.writeHead(200, { "Content-Type": "image/svg+xml" });
    res.end("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    return true;
  }
  if (path === "/admin/mcp-servers/catalog" && new URLSearchParams(query).get("format") === "csv") {
    res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="gomodel-mcp-tools.csv"' });
    res.end(MCP_CATALOG_CSV);
    return true;
  }
  if (path === "/admin/usage/invoice") {
    if (new URLSearchParams(query).get("format") === "json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ currency: "USD", customers: [{ user_path: "/projects/t3shepherd", total_cost: 4.8,
        api_key: PLANTED.providerKey }] }));
      return true;
    }
    res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="gomodel-invoice-2026-12.csv"' });
    res.end(INVOICE_CSV);
    return true;
  }
  return false;
}
