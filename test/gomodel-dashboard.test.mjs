// #403: the Cost & ROI panel embeds GoModel's dashboard through an exact
// read-only allowlist. Real Desk and real sidecar processes over a private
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
import { classifyDashboardRequest, dashboardTimezone, DASHBOARD_CSP } from "../lib/gomodel-dashboard-routes.mjs";
import { DEFAULT_UPSTREAM_PORT, loadDashboardArtifact, readDashboardCredential, startDashboardSidecar } from "../lib/gomodel-dashboard-sidecar.mjs";
import { GOMODEL_RELEASE } from "../lib/gomodel-release.mjs";
import { projectAggregate } from "../lib/gomodel-dashboard-projection.mjs";
import { PERIOD_LABELS, syntheticUsage } from "./fixtures/gomodel-dashboard-upstream.mjs";


const key = "sk_gom_SYNTHETIC_DASHBOARD_BEARER_403_do_not_leak";
const browserBearer = "sk_gom_SYNTHETIC_BROWSER_SUPPLIED";
const repo = new URL("../", import.meta.url);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const embedPatchSha256 = sha256(await readFile(new URL("../packaging/gomodel-dashboard-embed/embed.patch", import.meta.url)));

// Every family the issue names, plus the stock page's raw and live reads.
const refusedTargets = [
  "/admin/providers/status", "/admin/providers/config", "/admin/provider-credentials", "/admin/auth-keys",
  "/admin/auth-keys/new", "/admin/users", "/admin/budgets", "/admin/rate-limits", "/admin/mcp-servers",
  "/admin/guardrails", "/admin/plugins", "/admin/live/logs?types=usage", "/admin/request-logs",
  "/admin/request-logs/stats?days=7", "/admin/usage/log?days=7", "/admin/usage/sessions?days=7",
  "/admin/usage/breakdown?days=7", "/admin/usage/benchmark?days=7", "/admin/audit", "/admin/media/abc",
  "/admin/models", "/admin/models/categories", "/admin/workflows", "/admin/runtime/refresh", "/version",
  "/v1/chat/completions", "/v1/models", "/admin/dashboard/auth-keys", "/admin/dashboard/providers-config",
  "/admin/static/index.html",
];
const malformedTargets = [
  "/admin/usage/summary/", "/admin/usage//summary", "/admin/usage/../auth-keys", "/admin/%75sage/summary",
  "/admin/usage/summary?days=7&auth_key_id=k1", "/admin/usage/summary?session_id=s", "/admin/usage/summary?days=0",
  "/admin/usage/summary?days=7&days=8", "/admin/usage/summary?start_date=2026-12-01", "/admin/usage/summary?days=%zz",
  "/admin/usage/summary?interval=hourly", "/admin/usage/summary?limit=500", "/admin/usage/summary?search=x",
  "/admin/access?x=1", "/admin/usage/summary?model=" + "m".repeat(5000),
  "/admin/static/../manifest.json", "/admin/static/assets/app.js?v=1", "/admin/usage/summary#x",
];

test("allowlist accepts only the aggregate reads, shell, assets and local projections", () => {
  assert.deepEqual(classifyDashboardRequest("GET", "/admin/usage/summary?model=b&days=7&model=a&cache_mode=all"),
    { kind: "upstream", path: "/admin/usage/summary", query: "?cache_mode=all&days=7&model=b&model=a" });
  for (const path of ["/admin/usage/daily", "/admin/usage/models", "/admin/usage/user-paths", "/admin/usage/labels",
    "/admin/usage/endpoints", "/admin/cache/overview"])
    assert.equal(classifyDashboardRequest("HEAD", path + "?start_date=2026-12-01&end_date=2026-12-08&interval=daily").kind, "upstream");
  assert.equal(classifyDashboardRequest("GET", "/admin/dashboard/usage/costs").kind, "shell");
  // Filters have no per-value length or count cap; only the query byte bound applies.
  assert.equal(classifyDashboardRequest("GET", "/admin/usage/models?model=" + "m".repeat(1000)).kind, "upstream");
  assert.equal(classifyDashboardRequest("GET", "/admin/usage/models?" + Array.from({ length: 100 }, (_, i) => "label=l" + i).join("&")).kind, "upstream");
  assert.equal(classifyDashboardRequest("GET", "/admin/dashboard/usage?days=7").kind, "shell");
  assert.equal(classifyDashboardRequest("GET", "/admin/static/assets/index-DVYbMKF-.js").kind, "asset");
  assert.equal(classifyDashboardRequest("GET", "/admin/access").kind, "local");
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE", "get"])
    assert.deepEqual(classifyDashboardRequest(method, "/admin/usage/summary"), { refused: true, status: 405 });
  for (const target of [...refusedTargets, ...malformedTargets])
    assert.equal(classifyDashboardRequest("GET", target).refused, true, target);
  assert.equal(dashboardTimezone("Europe/Berlin"), "Europe/Berlin");
  assert.equal(dashboardTimezone("UTC"), "UTC");
  for (const bad of ["Mars/Olympus", "../etc", "UTC\r\nx: y", "", undefined]) assert.equal(dashboardTimezone(bad), undefined);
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
  const state = { environmentId: "env-alpha", revoked: false, mode: "ok", onRead: null, upstream: [], t3: [] };
  const t3 = await listen(t, (req, res) => {
    state.t3.push(req.url);
    if (req.url === "/.well-known/t3/environment") return json(res, { environmentId: state.environmentId });
    if (req.url !== "/api/auth/session") return json(res, {}, 404);
    const cookie = req.headers.cookie;
    const owner = cookie === "session=owner" && !state.revoked;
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
    const path = req.url.split("?")[0];
    const body = state.answer ? state.answer(path, req) : syntheticUsage(path, req.url.split("?")[1]);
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
  const access = await f.get("/desk/gomodel/admin/access");
  assert.deepEqual(JSON.parse(access.body).permissions, { "usage:read": "/" });
  assert.equal(f.state.upstream.length, 0, "shell, assets and the access projection never call upstream");
  const runtime = await f.get("/desk/gomodel/admin/runtime/config");
  assert.equal(runtime.status, 200);
  const flags = JSON.parse(runtime.body);
  assert.equal(flags.DASHBOARD_LIVE_LOGS_ENABLED, "off");
  assert.equal(flags.LOGGING_ENABLED, "off");
  assert.equal(flags.CACHE_ENABLED, "on", "only the gateway's cache flag is taken from upstream");
  assert.ok(!runtime.body.includes("REDIS") && !runtime.body.includes("SYNTHETIC_REDIS_SECRET"));
  assert.deepEqual(f.state.upstream.map(r => r.url), ["/admin/runtime/config"]);
  f.state.answer = (path) => path === "/admin/runtime/config" ? { CACHE_ENABLED: "off" } : syntheticUsage(path);
  assert.equal(JSON.parse((await f.get("/desk/gomodel/admin/runtime/config")).body).CACHE_ENABLED, "off");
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

test("every refused family, method and malformed target makes zero upstream requests", async t => {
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
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const result = await f.get("/desk/gomodel/admin/usage/summary", { method });
    assert.equal(result.status, 405, method);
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
  for (const method of ["POST", "PUT", "PATCH", "DELETE"])
    assert.equal((await direct("/admin/usage/summary", method)).status, 405, method);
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
