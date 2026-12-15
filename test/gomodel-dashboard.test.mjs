// #403/#422: the Cost & ROI panel embeds GoModel's full dashboard through an
// exact read-only allowlist. Real Desk and real sidecar processes over a private
// Unix socket, a fake T3 and a fake GoModel gateway on loopback, synthetic
// credentials and a synthetic pinned artifact. No live gateway, key or DB.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { classifyDashboardRequest, dashboardTimezone, DASHBOARD_CSP, exportDisposition } from "../lib/gomodel-dashboard-routes.mjs";
import { DASHBOARD_DESK_IDLE_MS, DASHBOARD_HEAVY_USAGE_DESK_IDLE_MS } from "../lib/gomodel-dashboard-desk.mjs";
import { ACCESS_PROJECTION, createDashboardSidecar, DASHBOARD_HEAVY_USAGE_UPSTREAM_IDLE_MS, DASHBOARD_UPSTREAM_IDLE_MS,
  DEFAULT_UPSTREAM_PORT, liveFrame, loadDashboardArtifact, projectRuntimeConfig, readDashboardCredential,
  startDashboardSidecar } from "../lib/gomodel-dashboard-sidecar.mjs";
import { GOMODEL_RELEASE } from "../lib/gomodel-release.mjs";
import { projectAggregate, REDACTED, redactCsv, redactSecrets } from "../lib/gomodel-dashboard-projection.mjs";
import { INVOICE_CSV, MCP_CATALOG_CSV, MEDIA_ID, MEDIA_PNG, PERIOD_LABELS, PLANTED, PLANTED_VALUES, serveSyntheticExtras, syntheticAdmin,
  syntheticUsage } from "./fixtures/gomodel-dashboard-upstream.mjs";


const key = "sk_gom_SYNTHETIC_DASHBOARD_BEARER_403_do_not_leak";
const browserBearer = "sk_gom_SYNTHETIC_BROWSER_SUPPLIED";
const repo = new URL("../", import.meta.url);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const embedPatchSha256 = sha256(await readFile(new URL("../packaging/gomodel-dashboard-embed/embed.patch", import.meta.url)));

// Still refused after #422: writes' paths, deprecated aliases, the OAuth
// callback, /version, /v1, unknown pages and malformed ids.
const refusedTargets = [
  "/admin/providers/config", "/admin/auth-keys/new", "/admin/auth-keys/import", "/admin/runtime/refresh",
  "/admin/usage/recalculate-pricing", "/admin/budgets/reset", "/admin/budgets/reset-one", "/admin/rate-limits/reset",
  "/admin/audit", "/admin/audit/log", "/admin/audit/detail?log_id=x", "/admin/media/abc", "/admin/media/med_ABC",
  "/admin/media/med_" + "0".repeat(32) + "/raw", "/admin/live/logs/x", "/admin/mcp-oauth/callback", "/admin/mcp-servers/x",
  "/admin/workflows/a/deactivate", "/version", "/v1/chat/completions", "/v1/models", "/admin/dashboard/unknown-page",
  "/admin/static/index.html", "/health", "/admin/runtime/settings/key",
];
const malformedTargets = [
  "/admin/usage/summary/", "/admin/usage//summary", "/admin/usage/../auth-keys", "/admin/%75sage/summary",
  "/admin/usage/summary?days=0", "/admin/usage/summary?days=7&days=8", "/admin/usage/summary?start_date=2026-12-01",
  "/admin/usage/summary?days=%zz", "/admin/usage/summary?interval=hourly", "/admin/usage/summary?limit=500",
  "/admin/usage/summary?search=x", "/admin/access?x=1", "/admin/usage/summary?model=" + "m".repeat(5000),
  "/admin/static/../manifest.json", "/admin/static/assets/app.js?v=1", "/admin/usage/summary#x",
  "/admin/request-logs?bogus=1", "/admin/request-logs?limit=-1", "/admin/request-logs/detail?log_id=a&log_id=b",
  "/admin/models/categories?x=1", "/admin/auth-keys?user_path=/x", "/admin/live/logs?types=Usage!", "/admin/live/logs?cursor=x",
  "/admin/live/logs?search=x", "/admin/usage/invoice?format=pdf", "/admin/workflows/a%2Fb", "/admin/mcp-servers/../x/catalog",
  "/admin/usage/benchmark?days=7", "/admin/dashboard/requests?search=a%0a", "/admin/mcp-servers/catalog?format=xml",
];
// Every read the pinned dashboard's pages make, with representative queries.
const allowedReads = [
  "/admin/usage/summary?days=30&auth_key_id=k1&session_id=s&operation=messages", "/admin/usage/daily?days=30&interval=weekly",
  "/admin/usage/models?days=30", "/admin/usage/user-paths?days=30", "/admin/usage/labels?days=30", "/admin/usage/endpoints?days=30",
  "/admin/cache/overview?days=30&interval=daily",
  "/admin/usage/breakdown?days=30&rows=user_path&columns=period&metric=cost&interval=monthly&limit=10&user_path_depth=2",
  "/admin/usage/sessions?days=30&limit=50&offset=0", "/admin/usage/log?days=30&search=x&limit=50&offset=0",
  "/admin/usage/benchmark?parent=/&months=3&cost_basis=provider&top_users=5", "/admin/usage/throughput?granularity=minute",
  "/admin/request-logs?days=30&limit=25&offset=0&status_code=200&stream=false&search=x",
  "/admin/request-logs/sessions?days=30&limit=25&offset=0", "/admin/request-logs/stats?days=30&user_path=/projects",
  "/admin/request-logs/detail?log_id=log-1", "/admin/request-logs/conversation?log_id=log-1&limit=50",
  "/admin/providers/status", "/admin/provider-credentials", "/admin/provider-credentials/types", "/admin/budgets",
  "/admin/budgets/settings", "/admin/rate-limits", "/admin/tagging/settings", "/admin/runtime/settings",
  "/admin/models?category=all", "/admin/models/categories", "/admin/models/metadata?provider=anthropic&model=claude-fixture-4",
  "/admin/virtual-models", "/admin/model-pricing-overrides", "/admin/mcp-servers",
  "/admin/mcp-servers/fixture-mcp/catalog", "/admin/mcp-virtual-servers", "/admin/auth-keys", "/admin/users", "/admin/plugins",
  "/admin/guardrails/types", "/admin/guardrails", "/admin/workflows", "/admin/workflows/guardrails", "/admin/workflows/wf-1",
];
// Every write route of the pinned release (internal/admin/routes.go).
const writeRoutes = [
  ["PUT", "/admin/runtime/settings/x"], ["POST", "/admin/usage/recalculate-pricing"], ["POST", "/admin/runtime/refresh"],
  ["PUT", "/admin/provider-credentials"], ["DELETE", "/admin/provider-credentials/anthropic"], ["PUT", "/admin/budgets"],
  ["DELETE", "/admin/budgets"], ["PUT", "/admin/budgets/settings"], ["POST", "/admin/budgets/reset-one"], ["POST", "/admin/budgets/reset"],
  ["PUT", "/admin/rate-limits"], ["DELETE", "/admin/rate-limits"], ["POST", "/admin/rate-limits/reset-one"], ["POST", "/admin/rate-limits/reset"],
  ["PUT", "/admin/tagging/settings"], ["PUT", "/admin/virtual-models"], ["DELETE", "/admin/virtual-models"], ["PUT", "/admin/mcp-servers"],
  ["DELETE", "/admin/mcp-servers/fixture-mcp"], ["POST", "/admin/mcp-servers/fixture-mcp/reconnect"],
  ["POST", "/admin/mcp-servers/fixture-mcp/oauth/start"], ["DELETE", "/admin/mcp-servers/fixture-mcp/oauth"],
  ["PUT", "/admin/mcp-virtual-servers"], ["DELETE", "/admin/mcp-virtual-servers/v"], ["PUT", "/admin/model-pricing-overrides"],
  ["DELETE", "/admin/model-pricing-overrides"], ["POST", "/admin/auth-keys"], ["POST", "/admin/auth-keys/import"],
  ["PUT", "/admin/auth-keys/key-1/name"], ["PUT", "/admin/auth-keys/key-1/labels"], ["PUT", "/admin/auth-keys/key-1/allowed-models"],
  ["PUT", "/admin/auth-keys/key-1/api-access"], ["PUT", "/admin/auth-keys/key-1/dashboard-access"],
  ["PUT", "/admin/auth-keys/key-1/passthrough-access"], ["POST", "/admin/auth-keys/key-1/deactivate"], ["PUT", "/admin/users"],
  ["DELETE", "/admin/users"], ["PUT", "/admin/guardrails"], ["DELETE", "/admin/guardrails"], ["POST", "/admin/workflows"],
  ["POST", "/admin/workflows/wf-1/deactivate"], ["PATCH", "/admin/usage/summary"], ["POST", "/admin/live/logs"],
  ["DELETE", "/admin/media/" + MEDIA_ID], ["POST", "/admin/usage/invoice"], ["POST", "/v1/chat/completions"],
];

test("allowlist accepts the dashboard's reads, shell, assets and local projections, and nothing else", () => {
  assert.deepEqual(classifyDashboardRequest("GET", "/admin/usage/summary?model=b&days=7&model=a&cache_mode=all"),
    { kind: "upstream", path: "/admin/usage/summary", query: "?cache_mode=all&days=7&model=b&model=a" });
  for (const target of allowedReads) assert.equal(classifyDashboardRequest("GET", target).kind, "upstream", target);
  for (const path of ["/admin/usage/daily", "/admin/usage/models", "/admin/usage/user-paths", "/admin/usage/labels",
    "/admin/usage/endpoints", "/admin/cache/overview"])
    assert.equal(classifyDashboardRequest("HEAD", path + "?start_date=2026-12-01&end_date=2026-12-08&interval=daily").kind, "upstream");
  for (const page of ["", "/overview", "/usage/costs", "/providers-config", "/requests", "/settings/guardrails", "/audit-logs", "/mcp-servers"])
    assert.equal(classifyDashboardRequest("GET", "/admin/dashboard" + page).kind, "shell", page);
  assert.equal(classifyDashboardRequest("GET", "/admin/dashboard/requests?search=a&session_id=b").kind, "shell");
  // Filters have no per-value length or count cap; only the query byte bound applies.
  assert.equal(classifyDashboardRequest("GET", "/admin/usage/models?model=" + "m".repeat(1000)).kind, "upstream");
  assert.equal(classifyDashboardRequest("GET", "/admin/usage/models?" + Array.from({ length: 100 }, (_, i) => "label=l" + i).join("&")).kind, "upstream");
  assert.equal(classifyDashboardRequest("GET", "/admin/static/assets/index-DVYbMKF-.js").kind, "asset");
  assert.equal(classifyDashboardRequest("GET", "/admin/access").kind, "local");
  assert.equal(classifyDashboardRequest("GET", "/admin/runtime/config").kind, "local");
  // VP ruling 2026-12-09: the live stream, stored media and the invoice export are reads.
  assert.deepEqual(classifyDashboardRequest("GET", "/admin/live/logs?types=request_log,audit,usage&cursor=18446744073709551615"),
    { kind: "stream", path: "/admin/live/logs", query: "?cursor=18446744073709551615&types=request_log%2Caudit%2Cusage" });
  assert.equal(classifyDashboardRequest("GET", "/admin/media/" + MEDIA_ID).kind, "media");
  assert.deepEqual(classifyDashboardRequest("GET", "/admin/usage/invoice?days=30&parent=/"),
    { kind: "export", path: "/admin/usage/invoice", query: "?days=30&parent=%2F", csv: true });
  assert.equal(classifyDashboardRequest("GET", "/admin/usage/invoice?format=json").csv, false);
  assert.equal(classifyDashboardRequest("GET", "/admin/mcp-servers/catalog?format=csv&server=fixture-mcp").csv, true);
  assert.equal(classifyDashboardRequest("GET", "/admin/mcp-servers/catalog").csv, false);
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE", "get"])
    assert.deepEqual(classifyDashboardRequest(method, "/admin/usage/summary"), { refused: true, status: 405 });
  for (const [method, path] of writeRoutes) assert.deepEqual(classifyDashboardRequest(method, path), { refused: true, status: 405 }, method + " " + path);
  for (const target of [...refusedTargets, ...malformedTargets])
    assert.equal(classifyDashboardRequest("GET", target).refused, true, target);
  assert.equal(dashboardTimezone("Europe/Berlin"), "Europe/Berlin");
  assert.equal(dashboardTimezone("UTC"), "UTC");
  for (const bad of ["Mars/Olympus", "../etc", "UTC\r\nx: y", "", undefined]) assert.equal(dashboardTimezone(bad), undefined);
  assert.equal(exportDisposition('attachment; filename="gomodel-invoice-2026-12.csv"'), 'attachment; filename="gomodel-invoice-2026-12.csv"');
  for (const bad of ['attachment; filename="../x.csv"', 'inline; filename="a.csv"', 'attachment; filename="a.html"', undefined])
    assert.equal(exportDisposition(bad), undefined, String(bad));
  assert.match(DASHBOARD_CSP, /media-src 'self' blob:/);
});

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "gmdash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function artifact(dir) {
  const files = {
    "index.html": `<!doctype html><title>GoModel Dashboard</title><script src="/desk/gomodel/admin/static/embed-globals.js"></script><script type="module" src="/desk/gomodel/admin/static/assets/app-x1.js"></script>`,
    "embed-globals.js": `window.GOMODEL_BASE_PATH="/desk/gomodel";`,
    "assets/app-x1.js": `export const fixture = "synthetic dashboard bundle";`,
    "assets/app-x1.css": `body{color:#123}`,
    "fonts/inter.css": `/* synthetic */`,
  };
  const root = join(dir, "artifact");
  await mkdir(join(root, "assets"), { recursive: true });
  await mkdir(join(root, "fonts"));
  for (const [name, body] of Object.entries(files)) await writeFile(join(root, name), body);
  const manifest = JSON.stringify({ format: "t3shepherd-gomodel-dashboard-embed/1",
    upstream: { tag: GOMODEL_RELEASE.tag, commit: GOMODEL_RELEASE.commit, sourceArchiveSha256: GOMODEL_RELEASE.sourceArchiveSha256 },
    patchSha256: embedPatchSha256, files: Object.fromEntries(Object.entries(files).map(([name, body]) => [name, sha256(body)])) });
  await writeFile(join(root, "manifest.json"), manifest);
  return { root, pin: sha256(manifest), files };
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return server;
}

const json = (res, value, status = 200, headers = {}) => {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(value));
};

async function freePort() {
  const reserve = createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  return port;
}

function processLogs(child) {
  const log = { text: "" };
  child.stdout?.on("data", chunk => { log.text += chunk; });
  child.stderr?.on("data", chunk => { log.text += chunk; });
  return log;
}

async function startSidecar(t, dir, env, { upstreamPort = 9, entry = "test/fixtures/gomodel-dashboard-sidecar.mjs" } = {}) {
  const child = spawn(process.execPath, [entry, ...(entry.startsWith("test/") ? [String(upstreamPort)] : [])], {
    cwd: repo, env: { PATH: process.env.PATH, TMPDIR: tmpdir(), ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const log = processLogs(child);
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null) { child.kill(); await exited; } });
  const socket = join(env.RUNTIME_DIRECTORY, "dashboard.sock");
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) return { child, log, exited, socket, failed: true };
    if (await stat(socket).then(s => s.isSocket(), () => false)) break;
    assert.ok(i < 150, "sidecar must start: " + log.text);
    await delay(20);
  }
  return { child, log, exited, socket };
}

async function fixture(t, { credential = key, pinOverride } = {}) {
  const dir = await scratch(t);
  const art = await artifact(dir);
  const run = join(dir, "run");
  await mkdir(run, { mode: 0o700 });
  await chmod(run, 0o700);
  const creds = join(dir, "creds");
  await mkdir(creds, { mode: 0o700 });
  if (credential) await writeFile(join(creds, "gomodel-dashboard-key"), credential + "\n", { mode: 0o400 });
  const state = { environmentId: "env-alpha", revoked: false, mode: "ok", onRead: null, upstream: [], t3: [], streams: [] };
  const t3 = await listen(t, (req, res) => {
    state.t3.push(req.url);
    if (req.url === "/.well-known/t3/environment") return json(res, { environmentId: state.environmentId });
    if (req.url !== "/api/auth/session") return json(res, {}, 404);
    const cookie = req.headers.cookie;
    const owner = ["session=owner", "session=other-owner"].includes(cookie) && !state.revoked;
    return json(res, { authenticated: owner || cookie === "session=reader", permissions: owner ? ["access:write"] : ["access:read"] });
  });
  const upstream = await listen(t, async (req, res) => {
    state.upstream.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    await state.onRead?.(req);
    if (state.mode === "unauthorized")
      return json(res, { error: { code: "dashboard_access_denied", echo: req.headers.authorization } }, 401,
        { "WWW-Authenticate": "Bearer realm=gomodel", "Set-Cookie": "gomodel_session=" + key, "X-Debug-Key": req.headers.authorization });
    if (state.mode === "redirect") { res.writeHead(302, { Location: "http://example.invalid/?k=" + key }); return res.end(); }
    if (state.mode === "html") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<p>" + key + "</p>"); }
    if (state.mode === "error") return json(res, { error: "upstream failure " + key }, 500);
    if (!state.answer && serveSyntheticExtras(req, res, { streams: state.streams, holdOpen: state.holdOpen ?? true,
      ...(state.frames && { frames: state.frames }) })) return;
    const path = req.url.split("?")[0];
    const body = state.answer ? state.answer(path, req) : syntheticAdmin(path, req.url.split("?")[1]);
    if (body === undefined) return json(res, { error: "not in fixture" }, 404);
    return json(res, body, 200, { "Set-Cookie": "gomodel_version_check=1", "X-Upstream-Only": "1" });
  });
  const sidecarEnv = { RUNTIME_DIRECTORY: run, CREDENTIALS_DIRECTORY: creds, GOMODEL_DASHBOARD_ARTIFACT: art.root,
    GOMODEL_DASHBOARD_ARTIFACT_SHA256: pinOverride ?? art.pin };
  const upstreamPort = upstream.address().port;
  const sidecar = await startSidecar(t, dir, sidecarEnv, { upstreamPort });
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const desk = spawn(process.execPath, ["server.mjs"], {
    cwd: repo,
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), PORT: String(port), DESK_DATA: join(dir, "desk"),
      T3_URL: "http://127.0.0.1:" + t3.address().port, DESK_GOMODEL_DASHBOARD_SOCKET: sidecar.socket },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const deskLog = processLogs(desk);
  const deskExited = once(desk, "exit");
  t.after(async () => { desk.kill(); await deskExited; });
  for (let i = 0; ; i++) {
    const ready = await fetch(origin + "/desk/", { signal: AbortSignal.timeout(500) }).catch(() => null);
    if (ready?.ok) { await ready.body.cancel(); break; }
    assert.ok(i < 100 && desk.exitCode === null, "fixture Desk must start: " + deskLog.text);
    await delay(40);
  }
  const hostile = { Authorization: "Bearer " + browserBearer, "X-GoModel-User-Path": "/projects/other",
    "X-GoModel-Labels": "role:owner", "X-Forwarded-For": "10.0.0.9", "X-HTTP-Method-Override": "DELETE",
    "X-GoModel-Timezone": "Europe/Berlin", Connection: "keep-alive" };
  const get = async (path, { cookie = "session=owner", method = "GET", headers = {} } = {}) => {
    const response = await fetch(origin + path, { method, redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { ...(cookie && { Cookie: cookie }), ...hostile, ...headers } });
    const body = Buffer.from(await response.arrayBuffer()).toString("utf8");
    return { status: response.status, headers: response.headers, body };
  };
  return { dir, art, state, sidecar, sidecarEnv, upstreamPort, desk, deskLog, origin, get, run, creds };
}

function noLeak(result) {
  const all = result.body + JSON.stringify([...result.headers]);
  assert.ok(!all.includes(key), "the gateway credential must never reach the browser");
  assert.equal(result.headers.get("set-cookie"), null);
  assert.equal(result.headers.get("www-authenticate"), null);
  assert.equal(result.headers.get("location"), null);
  assert.equal(result.headers.get("cache-control"), "no-store");
}

test("owner-only relay: shell, assets, data, local projections; strict headers; no key in the browser", async t => {
  const f = await fixture(t);
  const shell = await f.get("/desk/gomodel/admin/dashboard/usage/costs");
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(shell.body, f.art.files["index.html"]);
  assert.equal(shell.headers.get("content-security-policy"), DASHBOARD_CSP);
  assert.match(shell.headers.get("content-security-policy"), /frame-ancestors 'self'/);
  assert.match(shell.headers.get("content-security-policy"), /script-src 'self'; /);
  assert.equal(shell.headers.get("x-frame-options"), "SAMEORIGIN");
  noLeak(shell);
  const asset = await f.get("/desk/gomodel/admin/static/assets/app-x1.js");
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(asset.body, f.art.files["assets/app-x1.js"]);
  assert.equal((await f.get("/desk/gomodel/admin/static/assets/missing.js")).status, 404);
  const access = JSON.parse((await f.get("/desk/gomodel/admin/access")).body);
  assert.deepEqual(access, ACCESS_PROJECTION);
  assert.equal(access.role, "", "no role label in the sidebar");
  assert.ok(Object.keys(access.permissions).length === 13 && Object.entries(access.permissions)
    .every(([name, root]) => name.endsWith(":read") && root === "/"), "read permissions only, so write controls hide");
  assert.equal(f.state.upstream.length, 0, "shell, assets and the access projection never call upstream");
  const runtime = await f.get("/desk/gomodel/admin/runtime/config");
  assert.equal(runtime.status, 200);
  assert.deepEqual(JSON.parse(runtime.body), { CACHE_ENABLED: "on", LOGGING_ENABLED: "on", USAGE_ENABLED: "on",
    BUDGETS_ENABLED: "on", RATE_LIMITS_ENABLED: "on", GUARDRAILS_ENABLED: "on", PLUGINS_ENABLED: "on", MCP_ENABLED: "on",
    DASHBOARD_LIVE_LOGS_ENABLED: "on", INVOICE_EXPORT_ENABLED: "on", LOGGING_RETENTION_DAYS: "30",
    USER_PATH_HEADER: "X-GoModel-User-Path", VIRTUAL_MODEL_STRATEGIES: "round_robin,weighted",
    USAGE_PRICING_RECALCULATION_ENABLED: "off" });
  assert.ok(!runtime.body.includes("REDIS") && !runtime.body.includes("SYNTHETIC_REDIS_SECRET") && !runtime.body.includes("UNDECLARED"));
  assert.deepEqual(f.state.upstream.map(r => r.url), ["/admin/runtime/config"]);
  f.state.answer = (path) => path === "/admin/runtime/config" ? { CACHE_ENABLED: "off", REDIS_URL: "on" } : syntheticUsage(path);
  assert.deepEqual(JSON.parse((await f.get("/desk/gomodel/admin/runtime/config")).body),
    { CACHE_ENABLED: "off", REDIS_URL: "on", USAGE_PRICING_RECALCULATION_ENABLED: "off" });
  f.state.answer = null;
  f.state.upstream.length = 0;

  const data = await f.get("/desk/gomodel/admin/usage/summary?model=b&days=7&model=a");
  assert.equal(data.status, 200);
  assert.equal(data.headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(data.body), syntheticUsage("/admin/usage/summary"));
  assert.equal(data.headers.get("x-upstream-only"), null);
  noLeak(data);
  assert.equal(f.state.upstream.length, 1);
  const sent = f.state.upstream[0];
  assert.equal(sent.method, "GET");
  assert.equal(sent.url, "/admin/usage/summary?days=7&model=b&model=a");
  assert.equal(sent.headers.authorization, "Bearer " + key, "the bearer appears only at the upstream hop");
  assert.equal(sent.headers["x-gomodel-timezone"], "Europe/Berlin");
  assert.deepEqual(Object.keys(sent.headers).sort(), ["accept", "authorization", "connection", "host", "x-gomodel-timezone"]);
  assert.equal(sent.headers.connection, "close");

  const head = await f.get("/desk/gomodel/admin/usage/daily?days=30", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(f.state.upstream.at(-1).method, "GET", "HEAD is the same safe GET with its body discarded");
  const headAsset = await f.get("/desk/gomodel/admin/static/assets/app-x1.css", { method: "HEAD" });
  assert.equal(headAsset.status, 200);
  assert.equal(headAsset.body, "");

  for (const cookie of ["session=reader", "", "session=forged"]) {
    const before = f.state.upstream.length;
    for (const path of ["/desk/gomodel/admin/dashboard/usage", "/desk/gomodel/admin/static/assets/app-x1.js",
      "/desk/gomodel/admin/usage/summary?days=1", "/desk/api/gomodel-status"]) {
      const denied = await f.get(path, { cookie });
      assert.ok([401, 403].includes(denied.status), path + " " + cookie + " " + denied.status);
      assert.ok(!denied.body.includes("synthetic dashboard bundle") && !denied.body.includes("total_cost"));
    }
    assert.equal(f.state.upstream.length, before);
  }
  assert.ok(!f.deskLog.text.includes(key) && !f.sidecar.log.text.includes(key), "no credential in process logs");
  assert.ok(!(await readFile(join(f.dir, "desk", "roles.db"))).includes(key), "no credential in Desk storage");
});

test("#517: concurrent identical heavy usage reads share one principal-scoped upstream query", async t => {
  const f = await fixture(t);
  let releaseRead;
  const held = new Promise(resolve => { releaseRead = resolve; });
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  f.state.onRead = async (req) => {
    if (!req.url.startsWith("/admin/usage/models?")) return;
    markStarted();
    await held;
  };
  const authReads = () => f.state.t3.filter(path => path === "/api/auth/session").length;
  const beforeAuth = authReads();
  const path = "/desk/gomodel/admin/usage/models?days=30&model=b&model=a";
  const first = f.get(path);
  await started;
  const second = f.get(path);
  for (let i = 0; authReads() < beforeAuth + 2; i++) { assert.ok(i < 100); await delay(10); }
  await delay(20);
  const upstreamReads = f.state.upstream.filter(read => read.url.startsWith("/admin/usage/models?")).length;
  releaseRead();
  const answers = await Promise.all([first, second]);
  assert.equal(upstreamReads, 1);
  assert.deepEqual(answers.map(answer => answer.status), [200, 200]);
  assert.equal(f.state.upstream.filter(read => read.url.startsWith("/admin/usage/models?")).length, 1);
});

test("#517: timezone and authenticated principal remain separate single-flight keys", async t => {
  const f = await fixture(t);
  const authReads = () => f.state.t3.filter(path => path === "/api/auth/session").length;
  const path = "/desk/gomodel/admin/usage/summary?days=30";
  async function expectSeparate(options, label) {
    f.state.upstream.length = 0;
    let releaseReads;
    const held = new Promise(resolve => { releaseReads = resolve; });
    f.state.onRead = async (req) => {
      if (req.url.startsWith("/admin/usage/summary?")) await held;
    };
    const beforeAuth = authReads();
    const reads = options.map(option => f.get(path, option));
    for (let i = 0; authReads() < beforeAuth + 2; i++) { assert.ok(i < 100, label); await delay(10); }
    for (let i = 0; f.state.upstream.length < 1; i++) { assert.ok(i < 100, label); await delay(10); }
    await delay(100);
    const upstreamReads = f.state.upstream.filter(read => read.url.startsWith("/admin/usage/summary?")).length;
    releaseReads();
    const answers = await Promise.all(reads);
    assert.deepEqual(answers.map(answer => answer.status), [200, 200], label);
    assert.equal(upstreamReads, 2, label);
  }
  await expectSeparate([
    { headers: { "X-GoModel-Timezone": "Europe/Berlin" } },
    { headers: { "X-GoModel-Timezone": "UTC" } },
  ], "timezone");
  await expectSeparate([
    { cookie: "session=owner" },
    { cookie: "session=other-owner" },
  ], "principal");
});

test("#517: a failed shared read is removed after settling and the retry reaches upstream", async t => {
  const f = await fixture(t);
  f.state.mode = "error";
  let releaseRead;
  const held = new Promise(resolve => { releaseRead = resolve; });
  f.state.onRead = async (req) => {
    if (req.url.startsWith("/admin/usage/endpoints?")) await held;
  };
  const authReads = () => f.state.t3.filter(path => path === "/api/auth/session").length;
  const beforeAuth = authReads();
  const path = "/desk/gomodel/admin/usage/endpoints?days=30";
  const reads = [f.get(path), f.get(path)];
  for (let i = 0; authReads() < beforeAuth + 2; i++) { assert.ok(i < 100); await delay(10); }
  for (let i = 0; f.state.upstream.length < 1; i++) { assert.ok(i < 100); await delay(10); }
  await delay(100);
  const sharedCount = f.state.upstream.filter(read => read.url.startsWith("/admin/usage/endpoints?")).length;
  releaseRead();
  const failed = await Promise.all(reads);
  assert.equal(sharedCount, 1);
  assert.deepEqual(failed.map(answer => answer.status), [503, 503]);
  for (const answer of failed) assert.deepEqual(JSON.parse(answer.body), { error: "GoModel dashboard unavailable." });

  f.state.mode = "ok";
  f.state.onRead = null;
  const retried = await f.get(path);
  assert.equal(retried.status, 200);
  assert.equal(f.state.upstream.filter(read => read.url.startsWith("/admin/usage/endpoints?")).length, 2,
    "the settled failure is not retained");
});

test("#517: heavy usage idle deadlines are ordered without changing other route defaults", () => {
  assert.equal(DASHBOARD_UPSTREAM_IDLE_MS, 10_000);
  assert.equal(DASHBOARD_DESK_IDLE_MS, 15_000);
  assert.equal(DASHBOARD_HEAVY_USAGE_UPSTREAM_IDLE_MS, 45_000);
  assert.equal(DASHBOARD_HEAVY_USAGE_DESK_IDLE_MS, 55_000);
  assert.ok(DASHBOARD_HEAVY_USAGE_DESK_IDLE_MS > DASHBOARD_HEAVY_USAGE_UPSTREAM_IDLE_MS);
});

test("#517: a heavy usage upstream idle timeout still returns the generic 503", async t => {
  const get = await bareSidecar(t, () => {}, { heavyUsageTimeoutMs: 100 });
  const response = await get("/admin/usage/summary?days=30");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "GoModel dashboard unavailable." });
});

test("every write, refused family and malformed target makes zero upstream requests", async t => {
  const f = await fixture(t);
  // Raw targets: fetch would normalize dot segments and drop fragments first.
  const raw = (path, method = "GET") => new Promise((resolve, reject) => {
    const req = request(f.origin + "/", { method, path, headers: { cookie: "session=owner" } }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: new Headers(res.headers), body }));
    });
    req.on("error", reject);
    req.end();
  });
  for (const target of [...refusedTargets, ...malformedTargets]) {
    const result = await raw("/desk/gomodel" + target);
    assert.ok([400, 404].includes(result.status), target + " -> " + result.status);
    noLeak(result);
  }
  for (const [method, path] of writeRoutes) {
    const result = await f.get("/desk/gomodel" + path, { method });
    assert.equal(result.status, 405, method + " " + path);
    noLeak(result);
  }
  for (const alias of ["/desk/./gomodel/admin/usage/summary", "/desk/x/../gomodel/admin/usage/summary",
    "/desk/gomodel/admin/./usage/summary"])
    assert.ok((await raw(alias)).status >= 400, alias);
  assert.equal(f.state.upstream.length, 0);
});

test("upstream refusals, reflected credentials, redirects and odd types become a generic down state", async t => {
  const f = await fixture(t);
  for (const mode of ["unauthorized", "redirect", "html", "error"]) {
    f.state.mode = mode;
    const result = await f.get("/desk/gomodel/admin/usage/models?days=7");
    assert.equal(result.status, 503, mode);
    assert.deepEqual(JSON.parse(result.body), { error: "GoModel dashboard unavailable." });
    noLeak(result);
    const status = await f.get("/desk/api/gomodel-status");
    assert.equal(JSON.parse(status.body).state, "unavailable", mode);
  }
  f.state.mode = "ok";
  assert.equal(JSON.parse((await f.get("/desk/api/gomodel-status")).body).state, "ready");
  assert.ok(!f.deskLog.text.includes(key) && !f.sidecar.log.text.includes(key));
});

test("status separates owner failure from a dead sidecar and recovers", async t => {
  const f = await fixture(t);
  const ready = await f.get("/desk/api/gomodel-status");
  assert.deepEqual(JSON.parse(ready.body), { environmentId: "env-alpha", state: "ready" });
  assert.equal(ready.headers.get("cache-control"), "no-store");
  f.sidecar.child.kill();
  await f.sidecar.exited;
  const down = await f.get("/desk/api/gomodel-status");
  assert.equal(down.status, 200);
  assert.equal(JSON.parse(down.body).state, "unavailable");
  const data = await f.get("/desk/gomodel/admin/usage/summary?days=1");
  assert.equal(data.status, 503);
  assert.deepEqual(JSON.parse(data.body), { error: "GoModel dashboard unavailable." });
  assert.equal((await f.get("/desk/gomodel/admin/dashboard/usage")).status, 503);
  const restarted = await startSidecar(t, f.dir, f.sidecarEnv, { upstreamPort: f.upstreamPort });
  assert.equal(restarted.failed, undefined);
  assert.equal(JSON.parse((await f.get("/desk/api/gomodel-status")).body).state, "ready");
});

test("revocation or an environment change during the sidecar read withholds the answer", async t => {
  const f = await fixture(t);
  f.state.onRead = () => { f.state.revoked = true; };
  const revoked = await f.get("/desk/gomodel/admin/usage/summary?days=7");
  assert.ok([401, 403].includes(revoked.status));
  assert.ok(!revoked.body.includes("total_cost"));
  f.state.revoked = false;
  f.state.onRead = () => { f.state.environmentId = "env-beta"; };
  const moved = await f.get("/desk/gomodel/admin/usage/summary?days=7");
  assert.equal(moved.status, 503);
  assert.match(JSON.parse(moved.body).error, /environment changed/);
  f.state.onRead = null;
  const status = await f.get("/desk/api/gomodel-status");
  assert.equal(JSON.parse(status.body).environmentId, "env-beta");
});

test("missing credential or a wrong artifact pin serves the explicit down state, never a fallback", async t => {
  const noKey = await fixture(t, { credential: null });
  assert.match(noKey.sidecar.log.text, /credential is unavailable/);
  assert.equal(JSON.parse((await noKey.get("/desk/api/gomodel-status")).body).state, "unavailable");
  assert.equal((await noKey.get("/desk/gomodel/admin/usage/summary?days=1")).status, 503);
  assert.equal(noKey.state.upstream.length, 0, "no unauthenticated or substitute upstream read");
  const badPin = await fixture(t, { pinOverride: "0".repeat(64) });
  assert.match(badPin.sidecar.log.text, /artifact refused/);
  assert.equal((await badPin.get("/desk/gomodel/admin/dashboard/usage")).status, 503);
  assert.equal(JSON.parse((await badPin.get("/desk/api/gomodel-status")).body).state, "unavailable");
});

test("sidecar refuses a shared runtime directory and restricts its socket", async t => {
  const dir = await scratch(t);
  const run = join(dir, "run");
  await mkdir(run);
  await chmod(run, 0o755);
  const refused = await startSidecar(t, dir, { RUNTIME_DIRECTORY: run, CREDENTIALS_DIRECTORY: join(dir, "none") });
  await refused.exited;
  assert.equal(refused.child.exitCode, 1);
  assert.match(refused.log.text, /0700 directory/);
  const f = await fixture(t);
  assert.equal((await stat(f.sidecar.socket)).mode & 0o777, 0o600);
  assert.equal((await stat(f.run)).mode & 0o777, 0o700);
});

test("credential and artifact readers accept only their fixed sources", async t => {
  const dir = await scratch(t);
  assert.equal(readDashboardCredential({ GOMODEL_DASHBOARD_KEY: key, GOMODEL_MASTER_KEY: key }), undefined);
  assert.equal(readDashboardCredential({ CREDENTIALS_DIRECTORY: "relative" }), undefined);
  await writeFile(join(dir, "gomodel-dashboard-key"), "short\n");
  assert.equal(readDashboardCredential({ CREDENTIALS_DIRECTORY: dir }), undefined);
  await writeFile(join(dir, "gomodel-dashboard-key"), key + "\n");
  assert.equal(readDashboardCredential({ CREDENTIALS_DIRECTORY: dir }), key);
  const art = await artifact(dir);
  assert.equal(loadDashboardArtifact(art.root, art.pin).files.size, 5);
  await writeFile(join(art.root, "assets", "extra.js"), "unlisted");
  assert.throws(() => loadDashboardArtifact(art.root, art.pin), /do not match its manifest/);
  await rm(join(art.root, "assets", "extra.js"));
  await writeFile(join(art.root, "assets", "app-x1.js"), "tampered");
  assert.throws(() => loadDashboardArtifact(art.root, art.pin), /does not match its manifest/);
});

test("the sidecar enforces the allowlist itself when called directly on its socket", async t => {
  const f = await fixture(t);
  const direct = (path, method = "GET", headers = {}) => new Promise((resolve, reject) => {
    const req = request({ socketPath: f.sidecar.socket, method, path, agent: false, headers: { host: "x", ...headers } }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(method === "GET" || method === "HEAD" ? undefined : "{}");
  });
  for (const target of [...refusedTargets, ...malformedTargets.filter(target => !target.includes("#"))])
    assert.ok([400, 404].includes((await direct(target)).status), target);
  for (const [method, path] of writeRoutes)
    assert.equal((await direct(path, method)).status, 405, method + " " + path);
  assert.equal(f.state.upstream.length, 0, "no refused request reaches upstream from the socket either");
  const ok = await direct("/admin/usage/summary?days=7", "GET", { cookie: "session=owner", authorization: "Bearer " + browserBearer,
    "x-gomodel-user-path": "/projects/other", "x-gomodel-timezone": "Not/AZone" });
  assert.equal(ok.status, 200, f.sidecar.log.text);
  assert.equal(ok.headers["set-cookie"], undefined);
  const sent = f.state.upstream.at(-1);
  assert.equal(sent.headers.authorization, "Bearer " + key);
  assert.equal(sent.headers.cookie, undefined);
  assert.equal(sent.headers["x-gomodel-user-path"], undefined);
  assert.equal(sent.headers["x-gomodel-timezone"], undefined, "an invalid timezone is dropped");
});

test("aggregate answers are projected to declared fields; credential-bearing or malformed answers are unavailable", async t => {
  for (const path of ["/admin/usage/summary", "/admin/usage/daily", "/admin/usage/models", "/admin/usage/user-paths",
    "/admin/usage/labels", "/admin/usage/endpoints", "/admin/cache/overview"])
    assert.deepEqual(projectAggregate(path, syntheticUsage(path)), syntheticUsage(path), path);
  assert.equal(projectAggregate("/admin/usage/log", []), undefined);
  const f = await fixture(t);
  // Undeclared fields are dropped, even ones carrying the credential.
  f.state.answer = (path) => ({ ...syntheticUsage(path), api_key: key, raw_data: { authorization: "Bearer " + key },
    entries: [{ id: "req-1", prompt: "secret" }] });
  const extra = await f.get("/desk/gomodel/admin/usage/summary?days=7");
  assert.equal(extra.status, 200);
  assert.deepEqual(JSON.parse(extra.body), syntheticUsage("/admin/usage/summary"));
  noLeak(extra);
  f.state.answer = (path) => path === "/admin/usage/models"
    ? [...syntheticUsage(path), { ...syntheticUsage(path)[0], model: "x", secret: key }] : syntheticUsage(path);
  const rows = await f.get("/desk/gomodel/admin/usage/models?days=7");
  assert.equal(rows.status, 200);
  assert.ok(!rows.body.includes("secret") && !rows.body.includes(key));
  // A declared field that carries the credential, a wrong type or a wrong shape: unavailable, never zero.
  for (const [path, answer] of [
    ["/admin/usage/models", () => [{ ...syntheticUsage("/admin/usage/models")[0], model: key }]],
    ["/admin/usage/user-paths", () => [{ ...syntheticUsage("/admin/usage/user-paths")[0], user_path: "/x/" + key }]],
    ["/admin/usage/models", () => [{ ...syntheticUsage("/admin/usage/models")[0], provider_name: key }]],
    ["/admin/usage/summary", () => ({ ...syntheticUsage("/admin/usage/summary"), total_cost: "4.80" })],
    ["/admin/usage/summary", () => ({ ...syntheticUsage("/admin/usage/summary"), total_requests: -1 })],
    ["/admin/usage/summary", () => [syntheticUsage("/admin/usage/summary")]],
    ["/admin/usage/daily", () => ({ entries: syntheticUsage("/admin/usage/daily") })],
    ["/admin/usage/daily", () => [{ ...syntheticUsage("/admin/usage/daily")[0], date: "yesterday" }]],
    ["/admin/cache/overview", () => ({ summary: { total_hits: "0" }, daily: [] })],
    ["/admin/usage/labels", () => [{ ...syntheticUsage("/admin/usage/labels")[0], label: "a\u0000b" }]],
    // A missing required field must not render as zero.
    ["/admin/usage/summary", () => { const { total_cost, ...rest } = syntheticUsage("/admin/usage/summary"); return rest; }],
    ["/admin/usage/daily", () => syntheticUsage("/admin/usage/daily").map(({ requests, ...row }) => row)],
    ["/admin/cache/overview", () => ({ daily: [] })],
  ]) {
    f.state.answer = (requested) => requested === path ? answer() : syntheticUsage(requested);
    const result = await f.get("/desk/gomodel" + path + "?days=7");
    assert.equal(result.status, 503, path);
    assert.deepEqual(JSON.parse(result.body), { error: "GoModel dashboard unavailable." });
    noLeak(result);
  }
  f.state.answer = (path) => path === "/admin/usage/summary" ? { total_cost: "x" } : syntheticUsage(path);
  assert.equal(JSON.parse((await f.get("/desk/api/gomodel-status")).body).state, "unavailable", "readiness projects too");
  f.state.answer = null;
  assert.equal(JSON.parse((await f.get("/desk/api/gomodel-status")).body).state, "ready");
});

test("production sidecar uses the fixed gateway port and refuses an artifact from another release or patch", async t => {
  const dir = await scratch(t);
  const run = join(dir, "run");
  await mkdir(run, { mode: 0o700 });
  await chmod(run, 0o700);
  // No credential: nothing can be sent anywhere, and the effective port is visible.
  const started = await startDashboardSidecar({ RUNTIME_DIRECTORY: run, GOMODEL_DASHBOARD_UPSTREAM_PORT: "1234" });
  t.after(() => new Promise(resolve => started.server.close(resolve)));
  assert.equal(started.upstreamPort, DEFAULT_UPSTREAM_PORT);
  assert.equal(DEFAULT_UPSTREAM_PORT, 8081);
  assert.equal(started.ready, false);
  const entry = await readFile(new URL("../scripts/gomodel-dashboard-sidecar.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(entry, /PORT|argv/, "the production entry takes no port");
  const art = await artifact(dir);
  assert.equal(loadDashboardArtifact(art.root, art.pin).files.size, 5);
  const manifestPath = join(art.root, "manifest.json");
  const original = JSON.parse(await readFile(manifestPath, "utf8"));
  for (const change of [
    { upstream: { ...original.upstream, commit: "0".repeat(40) } },
    { upstream: { ...original.upstream, tag: "v0.0.1" } },
    { upstream: { ...original.upstream, sourceArchiveSha256: "0".repeat(64) } },
    { patchSha256: "0".repeat(64) },
  ]) {
    const text = JSON.stringify({ ...original, ...change });
    await writeFile(manifestPath, text);
    assert.throws(() => loadDashboardArtifact(art.root, sha256(text)), /not built from/);
  }
});

test("projection: required, nullable and optional fields, native period labels, no row or text caps", () => {
  const summary = syntheticUsage("/admin/usage/summary");
  for (const name of Object.keys(summary)) {
    const { [name]: _, ...missing } = summary;
    assert.equal(projectAggregate("/admin/usage/summary", missing), undefined, "required " + name);
  }
  assert.deepEqual(projectAggregate("/admin/usage/summary", { ...summary, total_cost: null }), { ...summary, total_cost: null },
    "nullable costs stay null, never zero");
  assert.equal(projectAggregate("/admin/usage/summary", { ...summary, total_requests: null }), undefined, "counts are not nullable");
  const [model] = syntheticUsage("/admin/usage/models");
  const { provider_name, ...noProviderName } = model;
  assert.deepEqual(projectAggregate("/admin/usage/models", [noProviderName]), [noProviderName], "optional field may be absent");
  const { billed_cost, ...noBilled } = model;
  assert.equal(projectAggregate("/admin/usage/models", [noBilled]), undefined, "nullable fields must still be present");
  assert.deepEqual(projectAggregate("/admin/usage/models", [{ ...model, cached_input_tokens: 5 }]), [{ ...model, cached_input_tokens: 5 }]);
  const [day] = syntheticUsage("/admin/usage/daily");
  for (const date of ["2026-12-08", "2026-W49", "2026-W01", "2026-W53", "2026-12", "2026"])
    assert.ok(projectAggregate("/admin/usage/daily", [{ ...day, date }]), date);
  for (const date of ["2026-13", "2026-W54", "2026-W00", "2026-12-32", "26", "2026-12-08T00:00", "W49", ""])
    assert.equal(projectAggregate("/admin/usage/daily", [{ ...day, date }]), undefined, date);
  const cacheDay = { date: "2026-W49", hits: 1, exact_hits: 1, semantic_hits: 0, input_tokens: 2, output_tokens: 3, total_tokens: 5, saved_cost: null };
  const cache = syntheticUsage("/admin/cache/overview");
  assert.deepEqual(projectAggregate("/admin/cache/overview", { ...cache, daily: [cacheDay, { ...cacheDay, date: "2026-12" }, { ...cacheDay, date: "2026" }] }).daily.length, 3);
  assert.equal(projectAggregate("/admin/cache/overview", { ...cache, daily: [{ ...cacheDay, date: "2026-1" }] }), undefined);
  // No row-count or string-length cap: only the transport byte bound applies.
  const many = Array.from({ length: 25_000 }, (_, i) => ({ ...day, date: "2026-12-0" + (1 + i % 9) }));
  assert.equal(projectAggregate("/admin/usage/daily", many).length, 25_000);
  const longName = "m".repeat(5_000);
  assert.equal(projectAggregate("/admin/usage/models", [{ ...model, model: longName }])[0].model, longName);
});

test("daily, weekly, monthly and yearly series cross the relay with their native period labels, usage and cache alike", async t => {
  const f = await fixture(t);
  for (const [interval, labels] of Object.entries(PERIOD_LABELS)) {
    for (const path of ["/admin/usage/daily", "/admin/cache/overview"]) {
      const result = await f.get("/desk/gomodel" + path + "?days=365&interval=" + interval);
      assert.equal(result.status, 200, path + " " + interval);
      const body = JSON.parse(result.body);
      assert.deepEqual((path === "/admin/cache/overview" ? body.daily : body).map(row => row.date), labels, path + " " + interval);
      assert.deepEqual(body, syntheticUsage(path, "interval=" + interval));
    }
  }
});

function noSecret(text, label) {
  assert.ok(!text.includes(key), label + ": the gateway credential must not cross");
  for (const value of PLANTED_VALUES) assert.ok(!text.includes(value), label + ": planted " + value + " must not cross");
}

test("#422: every page read crosses the Desk as one GET with its secret fields masked", async t => {
  const f = await fixture(t);
  for (const target of allowedReads) {
    const before = f.state.upstream.length;
    const result = await f.get("/desk/gomodel" + target);
    assert.equal(result.status, 200, target + " " + result.body);
    assert.equal(result.headers.get("content-type"), "application/json");
    noLeak(result);
    noSecret(result.body, target);
    const sent = f.state.upstream.slice(before);
    assert.equal(sent.length, 1, target);
    assert.equal(sent[0].method, "GET");
    assert.equal(sent[0].url.split("?")[0], target.split("?")[0]);
    assert.equal(sent[0].headers.authorization, "Bearer " + key);
  }
  // The masks keep the shape the page needs: how many keys, which headers.
  const providers = JSON.parse((await f.get("/desk/gomodel/admin/provider-credentials")).body);
  assert.deepEqual(providers[0].api_keys, [REDACTED]);
  assert.equal(providers[0].service_account_json, REDACTED);
  assert.equal(providers[0].base_url, "https://" + REDACTED + "@api.fixture.invalid/v1");
  assert.equal(providers[0].name, "anthropic");
  const mcp = JSON.parse((await f.get("/desk/gomodel/admin/mcp-servers")).body)[0];
  assert.equal(mcp.url, "https://mcp.fixture.invalid/sse?access_token=" + REDACTED + "&region=" + REDACTED,
    "a configured URL keeps its host and path; query values are masked");
  const catalog = await f.get("/desk/gomodel/admin/mcp-servers/catalog?format=json");
  assert.equal(catalog.status, 200);
  assert.deepEqual(mcp.headers, { Authorization: REDACTED, "X-Fixture": "${env:FIXTURE_REF}" });
  assert.deepEqual(mcp.env, { TOKEN: REDACTED });
  assert.equal(mcp.oauth.client_secret, REDACTED);
  assert.equal(mcp.oauth.access_token, REDACTED);
  assert.equal(mcp.oauth.status, "signed_in");
  const keys = JSON.parse((await f.get("/desk/gomodel/admin/auth-keys")).body);
  assert.equal(keys[0].redacted_value, REDACTED);
  assert.equal(keys[0].id, "key-1");
  const detail = JSON.parse((await f.get("/desk/gomodel/admin/request-logs/detail?log_id=log-1")).body);
  assert.equal(detail.data.request_headers.Authorization, REDACTED);
  assert.equal(detail.data.request_headers["X-Api-Key"], REDACTED);
  assert.equal(detail.data.request_headers["Content-Type"], "application/json");
  assert.equal(detail.data.api_key_hash, REDACTED);
  assert.deepEqual(detail.data.request_body, syntheticAdmin("/admin/request-logs/detail").data.request_body);
  assert.equal(detail.usage.input_tokens, 1200, "token counts are not credentials");
  // A non-aggregate answer still carrying the credential, or not JSON, is unavailable.
  for (const answer of [() => [{ note: "see " + key }], () => "text"]) {
    f.state.answer = (path) => path === "/admin/users" ? answer() : syntheticAdmin(path);
    const result = await f.get("/desk/gomodel/admin/users");
    assert.equal(result.status, 503);
    noLeak(result);
  }
  f.state.answer = null;
  assert.ok(!f.deskLog.text.includes(key) && !f.sidecar.log.text.includes(key));
});

test("#422: secret redaction masks secret fields at any depth and partial masks, and keeps everything else", () => {
  const input = {
    name: "x", api_keys: ["sk-pr***********def#1", "${env:KEY}"], nested: [{ client_secret: "s", deeper: { refresh_token: "r" } }],
    headers: { "X-Goog-Api-Key": "k", Cookie: "c", Accept: "json" }, password: { value: "p", n: 3 },
    note: "proxy http://u:pw@host:1 and Bearer abcdefghijkl and hint sk-pr***********def#2 stays ***bold***",
    url: "wss://user:pw@mcp.example.invalid:8443/path/x?access_token=opaque&empty=&bare#frag", plain: "https://example.invalid/docs",
    input_tokens: 5, max_tokens: 9, tokens: 3, key: "budget-key", token_count: 4, empty_secret: "", count: null,
  };
  assert.deepEqual(redactSecrets(input), {
    name: "x", api_keys: [REDACTED, REDACTED], nested: [{ client_secret: REDACTED, deeper: { refresh_token: REDACTED } }],
    headers: { "X-Goog-Api-Key": REDACTED, Cookie: REDACTED, Accept: "json" }, password: { value: REDACTED, n: 3 },
    note: "proxy http://" + REDACTED + "@host:1 and Bearer " + REDACTED + " and hint " + REDACTED + " stays ***bold***",
    url: "wss://" + REDACTED + "@mcp.example.invalid:8443/path/x?access_token=" + REDACTED + "&empty=&" + REDACTED + "#" + REDACTED,
    plain: "https://example.invalid/docs",
    input_tokens: 5, max_tokens: 9, tokens: 3, key: "budget-key", token_count: 4, empty_secret: "", count: null,
  });
  // Review A regressions (#428 at ff98df67): quotes inside userinfo or a query value, word-glued schemes,
  // a fragment-like character in the password, and markup around a URL.
  const quote = "'";
  for (const [text, masked] of [
    ["https://svc:pa" + quote + "SYNTHPW@mcp.invalid/sse?tok=a" + quote + "SYNTHQ", "https://" + REDACTED + "@mcp.invalid/sse?tok=" + REDACTED],
    ["foo_https://user:pw@h/x?k=v", "foo_https://" + REDACTED + "@h/x?k=" + REDACTED],
    // #430: a "#" before the last "@" starts a fragment to Go, so the mask runs to the URL's end.
    ["https://u:pa#ss@host/p", "https://" + REDACTED],
    // Review B (#428 at ff98df67): "@" in the password; Go takes the last "@" before the path.
    ["https://user:p@ss@host.invalid/x", "https://" + REDACTED + "@host.invalid/x"],
    ["wss://a@b:c@d@host.invalid:8443?x=1", "wss://" + REDACTED + "@host.invalid:8443?x=" + REDACTED],
    ["https://registry.invalid/@scope/pkg", "https://registry.invalid/@scope/pkg"],
    ['x <a href="https://h/p?sig=abc">link</a> y', 'x <a href="https://h/p?sig=' + REDACTED + " y"],
    ["see `https://h/?token=abc` end", "see `https://h/?token=" + REDACTED + " end"],
  ]) {
    assert.equal(redactSecrets({ text }).text, masked, text);
    assert.ok(!/SYNTH|pw@|sig=abc|token=abc|pa#ss|p@ss|b:c/.test(redactSecrets({ text }).text), text);
  }
  assert.equal(redactSecrets("text"), undefined);
  assert.equal(redactSecrets(null), undefined);
  let deep = {};
  for (let i = 0; i < 100; i++) deep = { child: deep };
  assert.equal(redactSecrets(deep), undefined, "nesting past the bound is refused, not truncated");
  assert.deepEqual(projectRuntimeConfig({ DEMO_MODE: "maybe", REDIS_URL: "redis://x", LICENSE_BADGE: "Pro", MCP_TOOL_DISCOVERY: "search",
    USER_PATH_HEADER: "Bad Header", OTHER: "on" }), { LICENSE_BADGE: "Pro", MCP_TOOL_DISCOVERY: "search",
    USAGE_PRICING_RECALCULATION_ENABLED: "off" });
  assert.equal(projectRuntimeConfig([]), undefined);
});

async function readStream(response, until, timeoutMs = 5000) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!until(text) && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), delay(deadline - Date.now()).then(() => ({ done: true }))]);
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return { text, reader };
}

test("#422: the live log stream relays redacted events unbuffered and closes upstream when the frame closes", async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const response = await fetch(f.origin + "/desk/gomodel/admin/live/logs?types=request_log,usage&cursor=0", {
    headers: { Cookie: "session=owner", Authorization: "Bearer " + browserBearer }, signal: controller.signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(response.headers.get("set-cookie"), null);
  // The upstream keeps the stream open, so these frames arrived unbuffered.
  const { text } = await readStream(response, (seen) => seen.includes("usage.recorded"));
  const frames = text.split("\n\n").filter(Boolean);
  assert.equal(frames.length, 3, "heartbeat, request log and usage events; the unparsable frame is dropped: " + text);
  assert.match(frames[1], /^id: 2\nevent: request_log\.completed\ndata: \{/);
  const event = JSON.parse(frames[1].split("\ndata: ")[1]);
  assert.equal(event.data.data.request_headers.Authorization, REDACTED);
  assert.equal(event.data.api_key_hash, REDACTED);
  assert.equal(event.data.usage.input_tokens, 1200);
  assert.ok(!text.includes("comment line") && !text.includes("not json"));
  noSecret(text, "live stream");
  assert.equal(f.state.streams.length, 1);
  const sent = f.state.upstream.at(-1);
  assert.equal(sent.url, "/admin/live/logs?cursor=0&types=request_log%2Cusage");
  assert.equal(sent.headers.authorization, "Bearer " + key);
  assert.equal(sent.headers.accept, "text/event-stream");
  // Closing the frame aborts the browser request: the Desk, the sidecar and the gateway connection all close.
  controller.abort();
  for (let i = 0; !f.state.streams[0].closed; i++) {
    assert.ok(i < 100, "the gateway stream must close when the frame closes");
    await delay(20);
  }
  // Owner-only and read-only like every other read.
  for (const cookie of ["session=reader", ""]) {
    const denied = await f.get("/desk/gomodel/admin/live/logs?types=usage", { cookie });
    assert.ok([401, 403].includes(denied.status));
  }
  assert.equal((await f.get("/desk/gomodel/admin/live/logs", { method: "HEAD" })).status, 405);
  assert.equal(f.state.streams.length, 1, "refused stream requests never reach the gateway");
});

test("#422: a live event carrying the credential ends the stream; so does revoking the owner session", async t => {
  const f = await fixture(t);
  assert.equal(liveFrame("data: [1,2]"), undefined, "an event must be a JSON object");
  assert.equal(liveFrame(": heartbeat comment"), undefined);
  assert.equal(liveFrame("id: 3\nevent: Bad Name\nretry: 1\ndata: {}"), "id: 3\ndata: {}\n\n");
  // Unnamed text cannot be recognized as a secret; the relay checks for the credential itself.
  f.state.frames = [`id: 1\nevent: usage.recorded\ndata: ${JSON.stringify({ seq: 1, data: { first: true } })}\n\n`,
    `id: 2\nevent: usage.recorded\ndata: ${JSON.stringify({ seq: 2, data: { note: "see " + key } })}\n\n`];
  const leaking = await fetch(f.origin + "/desk/gomodel/admin/live/logs?types=usage", { headers: { Cookie: "session=owner" } });
  const { text, reader } = await readStream(leaking, () => false, 3000);
  assert.ok(text.includes('"first":true') && !text.includes(key), text);
  assert.equal((await reader.read()).done, true, "the stream ended");
  for (let i = 0; !f.state.streams[0].closed; i++) { assert.ok(i < 100); await delay(20); }
  // The Desk checks the owner session while the stream runs.
  f.state.frames = undefined;
  const live = await fetch(f.origin + "/desk/gomodel/admin/live/logs?types=usage", { headers: { Cookie: "session=owner" } });
  const opened = await readStream(live, (seen) => seen.includes("usage.recorded"));
  f.state.revoked = true;
  const after = await readStream({ body: { getReader: () => opened.reader } }, () => false, 9000);
  assert.equal((await opened.reader.read()).done, true, "revocation ends the stream: " + after.text);
  for (let i = 0; !f.state.streams[1].closed; i++) { assert.ok(i < 100); await delay(20); }
});

test("#422: stored media crosses only as an allowed type; CSV exports are redacted and keep a plain file name", async t => {
  const f = await fixture(t);
  const media = await fetch(f.origin + "/desk/gomodel/admin/media/" + MEDIA_ID, { headers: { Cookie: "session=owner" } });
  assert.equal(media.status, 200);
  assert.equal(media.headers.get("content-type"), "image/png");
  assert.equal(media.headers.get("x-content-type-options"), "nosniff");
  assert.equal(media.headers.get("set-cookie"), null);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), MEDIA_PNG);
  assert.equal(f.state.upstream.at(-1).headers.range, undefined);
  const svg = await f.get("/desk/gomodel/admin/media/med_" + "f".repeat(32));
  assert.equal(svg.status, 503, "a stored type outside the allowlist is unavailable");
  assert.ok(!svg.body.includes("script"));
  const tools = await f.get("/desk/gomodel/admin/mcp-servers/catalog?format=csv&server=fixture-mcp");
  assert.equal(tools.status, 200, tools.body);
  assert.equal(tools.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(tools.headers.get("content-disposition"), 'attachment; filename="gomodel-mcp-tools.csv"');
  assert.equal(tools.body, redactCsv(MCP_CATALOG_CSV));
  assert.match(tools.body, /^server,server_name,transport,/);
  assert.match(tools.body, /"Searches ""docs"", see https:\/\/mcp\.fixture\.invalid\/x\?key=\*{11} or Bearer \*{11}"/);
  assert.match(tools.body, /"\/projects\/a\n\/projects\/b"/, "quoted multi-line cells survive");
  noSecret(tools.body, "MCP catalog csv");
  const csv = await f.get("/desk/gomodel/admin/usage/invoice?format=csv&days=30");
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(csv.headers.get("content-disposition"), 'attachment; filename="gomodel-invoice-2026-12.csv"');
  assert.equal(csv.body, INVOICE_CSV);
  const json = await f.get("/desk/gomodel/admin/usage/invoice?format=json&days=30");
  assert.equal(json.status, 200);
  assert.equal(JSON.parse(json.body).customers[0].api_key, REDACTED);
  noSecret(json.body, "invoice json");
  for (const cookie of ["session=reader", ""]) {
    assert.ok([401, 403].includes((await f.get("/desk/gomodel/admin/media/" + MEDIA_ID, { cookie })).status));
    assert.ok([401, 403].includes((await f.get("/desk/gomodel/admin/usage/invoice?format=csv", { cookie })).status));
  }
  noSecret(csv.body + JSON.stringify([...csv.headers]), "invoice csv");
});

test("#422: CSV redaction masks secret-named columns and URL, bearer and hint text, and refuses malformed CSV", () => {
  assert.equal(redactCsv("name,api_key,note\nx,sk-live-1,\"a,b\"\r\ny,,https://h/p?sig=abc#f\n"),
    "name,api_key,note\nx," + REDACTED + ",\"a,b\"\ny,,https://h/p?sig=" + REDACTED + "#" + REDACTED + "\n");
  assert.equal(redactCsv("a,\"b\nc"), undefined, "an unterminated quote is refused");
  assert.equal(redactCsv("a,b\"c\n"), undefined, "a quote inside an unquoted cell is refused");
  assert.equal(redactCsv(""), "");
});

// Reviewer slot B regression (#428 at 70ff7655): the sidecar alone, over TCP.
async function bareSidecar(t, handler, options = {}) {
  const listen = async (handle) => {
    const server = createServer(handle).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    return server.address().port;
  };
  const upstreamPort = await listen(handler);
  const port = await listen(createDashboardSidecar({ credential: key, upstreamPort, ...options }));
  return (path) => fetch("http://127.0.0.1:" + port + path);
}

test("#422: a quiet live stream outlives the connect timeout and survives the gateway's 15 s heartbeat", { timeout: 25_000 }, async t => {
  // GoModel writes a heartbeat at once and then every 15 s (live broker default).
  let upstreamClosed = false;
  const get = await bareSidecar(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("id: 1\nevent: heartbeat\ndata: {\"seq\":1}\n\n");
    const timer = setTimeout(() => res.write("id: 2\nevent: heartbeat\ndata: {\"seq\":2}\n\n"), 15_000);
    res.on("close", () => { clearTimeout(timer); upstreamClosed = true; });
  }, { timeoutMs: 2_000 });
  const response = await get("/admin/live/logs?types=usage");
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /^id: 1\nevent: heartbeat\n/);
  const second = await reader.read();
  assert.equal(second.done, false, "the stream ended before the next native heartbeat");
  assert.match(decoder.decode(second.value), /^id: 2\nevent: heartbeat\n/);
  await reader.cancel();
  for (let i = 0; !upstreamClosed; i++) { assert.ok(i < 100, "client disconnect closes upstream"); await delay(20); }
});

test("#422: a live stream silent past its idle bound is closed upstream", async t => {
  let upstreamClosed = false;
  const get = await bareSidecar(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("id: 1\nevent: heartbeat\ndata: {\"seq\":1}\n\n");
    res.on("close", () => { upstreamClosed = true; });
  }, { liveIdleMs: 300 });
  const response = await get("/admin/live/logs");
  const { reader } = await readStream(response, (seen) => seen.includes("id: 1"));
  assert.equal((await reader.read()).done, true);
  for (let i = 0; !upstreamClosed; i++) { assert.ok(i < 100); await delay(20); }
});

// Review B / VP ruling (#428 at 12129c66): redaction is one linear pass. An
// 8 MiB base64 image in a request-log body used to block the sidecar for
// minutes; now 8 MiB is masked in under a second, URL credentials included.
test("#422: redaction is linear: 8 MiB in under a second, still masking URL credentials", () => {
  const image = Buffer.alloc(6 * 1024 * 1024, 7).toString("base64");
  const quote = "'";
  const cases = [
    ["https://svc:pa" + quote + "SYNTHPW@mcp.invalid/sse?tok=a" + quote + "SYNTHQ", "https://" + REDACTED + "@mcp.invalid/sse?tok=" + REDACTED],
    ["foo_https://u:p@h/x", "foo_https://" + REDACTED + "@h/x"],
    ["https://user:p@ss@host.invalid/x", "https://" + REDACTED + "@host.invalid/x"],
  ];
  const text = cases.map(([raw]) => raw).join(" ") + " data:image/png;base64," + image + " " + cases.map(([raw]) => raw).join(" ");
  assert.ok(text.length >= 8 * 1024 * 1024);
  const started = performance.now();
  const masked = redactSecrets({ body: text }).body;
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, "8 MiB redacted in " + Math.round(elapsed) + " ms");
  const expected = cases.map(([, safe]) => safe).join(" ");
  assert.ok(masked.startsWith(expected + " data:image/png;base64,"), masked.slice(0, 200));
  assert.ok(masked.endsWith(" " + expected));
  assert.ok(!/SYNTH|u:p@|p@ss/.test(masked));
  // Hostile shapes at 1 MiB each: a quadratic rule would take minutes here.
  const size = 1024 * 1024;
  for (const [name, make] of [
    ["letters", () => "a".repeat(size)], ["colons", () => "a:".repeat(size / 2)], ["schemes", () => "a://b".repeat(size / 5)],
    ["glued scheme", () => "https://" + "a".repeat(size)], ["stars", () => "a*".repeat(size / 2)],
    ["at signs", () => "https://h?" + "a@".repeat(size / 2)], ["slashes", () => "a/".repeat(size / 2)],
    ["bearer words", () => "Bearer ".repeat(size / 7)],
    // Review A and B (#428 at fb0a05c3): "://" without a scheme before it.
    ["bare ://", () => "://".repeat(size / 3)], ["digit scheme", () => "1://".repeat(size / 4)],
    ["underscore scheme", () => "_://".repeat(size / 4)], ["bare ://@", () => "://@".repeat(size / 4)],
    ["at digit scheme", () => "a@1://".repeat(size / 6)],
  ]) {
    const value = make();
    const begin = performance.now();
    redactSecrets({ value });
    liveFrame("id: 1\nevent: usage.recorded\ndata: " + JSON.stringify({ value }));
    redactCsv("value\n" + value + "\n");
    const took = performance.now() - begin;
    assert.ok(took < 1000, name + ": " + Math.round(took) + " ms for 1 MiB through all three");
  }
});
