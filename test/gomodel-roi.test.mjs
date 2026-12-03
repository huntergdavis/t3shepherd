import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createGoModelBoundary } from "../lib/gomodel-boundary.mjs";
import { createGoModelRoi } from "../lib/gomodel-roi.mjs";

const token = "synthetic-desk-ingress-token";
const project = "fixture-alpha";
const scope = "/projects/" + project;
const windows = {
  1: { input: 0, output: 0, requests: 0, cached: 0, written: 0, cost: null, billed: null },
  7: { input: 7, output: 3, requests: 1, cached: 4, written: 2, cost: null, billed: null },
  30: { input: 70, output: 30, requests: 10, cached: 0, written: 0, cost: 0, billed: 0.04 },
};
const dayMs = 86_400_000;

function summary(days) {
  const today = Math.floor(Date.now() / dayMs) * dayMs;
  const { input, output, requests, cached, written, cost, billed } = windows[days];
  return {
    scope, start_date: new Date(today - (days - 1) * dayMs).toISOString().slice(0, 10),
    end_date: new Date(today).toISOString().slice(0, 10),
    total_requests: requests, total_input_tokens: input, total_output_tokens: output, total_tokens: input + output,
    uncached_input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: written,
    total_cost: cost, total_billed_cost: billed,
  };
}

function degraded(days, error = "usage_unavailable", reportScope = scope) {
  return { status: "degraded", errors: [error], scope: reportScope,
    window: { days, kind: "calendar", timeZone: "UTC", startDate: null, endDate: null }, totals: null };
}

async function fixtureServer(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return "http://127.0.0.1:" + server.address().port;
}

async function credentials(t) {
  const dir = await mkdtemp(join(tmpdir(), "desk-roi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "fixture-ingress");
  await writeFile(file, token + "\n", { mode: 0o600 });
  return { dir, env: { DESK_GOMODEL_PROJECT: project, DESK_GOMODEL_INGRESS_FILE: file } };
}

function json(res, value, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

test("real Desk route verifies owner and environment around scoped ingress reads and cache hits", async t => {
  const { dir, env } = await credentials(t);
  let environmentId = "env-alpha", revoked = false, available = true, onRead;
  const t3 = await fixtureServer(t, (req, res) => {
    if (req.url === "/.well-known/t3/environment") return json(res, { environmentId });
    if (req.url !== "/api/auth/session") return json(res, {}, 404);
    const cookie = req.headers.cookie;
    const owner = cookie === "session=owner" && !revoked;
    return json(res, { authenticated: owner || cookie === "session=reader",
      permissions: owner ? ["access:write"] : ["access:read"] });
  });
  const boundary = createGoModelBoundary({
    attribution: { project }, deskProject: project, deskToken: token,
    decision: { token: "synthetic-separate-decision-token", invoke() {} },
    readUsage(days) {
      if (!available) return { status: 502, body: null };
      onRead?.(days);
      return { status: 200, body: { user_path: scope, usage: summary(days ?? 30) } };
    },
  });
  const calls = [];
  const ingress = await fixtureServer(t, (req, res) => {
    calls.push({ method: req.method, path: req.url, authorized: req.headers.authorization === "Bearer " + token,
      cookie: req.headers.cookie, scopeHeader: req.headers["x-gomodel-user-path"], labels: req.headers["x-gomodel-labels"] });
    void boundary(req, res);
  });
  const reserve = createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), PORT: String(port), DESK_DATA: join(dir, "desk"),
      T3_URL: t3, GOMODEL_URL: ingress, ...env },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  for (let i = 0; ; i++) {
    const ready = await fetch(origin + "/desk/", { signal: AbortSignal.timeout(500) }).catch(() => null);
    if (ready?.ok) { await ready.body.cancel(); break; }
    assert.ok(i < 60 && child.exitCode === null, "fixture Desk must start");
    await delay(40);
  }
  const asset = await fetch(origin + "/desk/roi-panel.js", { signal: AbortSignal.timeout(5000) });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-type"), "text/javascript");
  assert.match(await asset.text(), /export function mountRoiPanel/);
  const read = async (query, cookie = "session=owner", method = "GET") => {
    const post = method === "POST";
    const response = await fetch(origin + "/desk/api/roi" + query, { method, signal: AbortSignal.timeout(7000),
      headers: { Cookie: cookie, Authorization: "Bearer synthetic-browser-token",
        ...(post && { Origin: origin, "Content-Type": "application/json" }),
        "X-GoModel-User-Path": "/projects/other", "X-GoModel-Labels": "role:owner" },
      body: post ? "{}" : undefined });
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await read("?days=1", "")).status, 401);
  assert.equal((await read("?days=1", "session=reader")).status, 403);
  for (const query of ["", "?days=0", "?days=01", "?days=%31", "?days=1&days=7", "?days=7&scope=other", "?window=24h"]) {
    assert.equal((await read(query)).status, 400);
  }
  assert.equal((await read("?days=1", "session=owner", "POST")).status, 404);
  assert.deepEqual(calls, []);

  const zero = await read("?days=1");
  const { startDate, endDate } = zero.body.window;
  assert.match(endDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(startDate, endDate);
  assert.deepEqual(zero, { status: 200, body: { environmentId, status: "ok", errors: [], scope,
    window: { days: 1, kind: "calendar", timeZone: "UTC", startDate, endDate },
    totals: { requests: 0, inputTokens: 0, outputTokens: 0, tokens: 0, uncachedInputTokens: 0,
      cachedInputTokens: 0, cacheWriteInputTokens: 0, providerCost: null, billedCost: null } } });
  assert.deepEqual(calls, [{ method: "GET", path: "/usage?days=1", authorized: true,
    cookie: undefined, scopeHeader: undefined, labels: undefined }]);
  assert.equal((await read("?days=1", "session=reader")).status, 403);
  assert.deepEqual(await read("?days=1"), zero);
  assert.equal(calls.length, 1);

  available = false;
  assert.deepEqual(await read("?days=7"), { status: 200, body: { environmentId, ...degraded(7) } });
  available = true;
  onRead = () => { revoked = true; };
  const denied = await read("?days=7");
  assert.equal(denied.status, 401);
  assert.equal(denied.body.totals, undefined);
  revoked = false;
  onRead = () => { environmentId = "env-beta"; };
  const switched = await read("?days=30");
  assert.equal(switched.status, 503);
  assert.equal(switched.body.totals, undefined);
  assert.deepEqual(calls.map(call => call.path), ["/usage?days=1", "/usage?days=7", "/usage?days=7", "/usage?days=30"]);
});

test("adapter scopes its cache by window and rejects stale or malformed ingress reports", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2024-03-01T00:01:00Z") });
  let monotonic = 100;
  t.mock.method(performance, "now", () => monotonic);
  const { env } = await credentials(t);
  let reply, calls = 0;
  const origin = await fixtureServer(t, (req, res) => {
    calls++;
    if (reply) return reply(req, res);
    return json(res, { ...summary(Number(req.url.split("=")[1])), budget: "private-fixture" });
  });
  const read = createGoModelRoi({ ...env, GOMODEL_URL: origin });
  const [week, sameWeek] = await Promise.all([read(7), read(7)]);
  assert.deepEqual(week, sameWeek);
  assert.equal(calls, 1);
  assert.deepEqual(week, { status: "ok", errors: [], scope,
    window: { days: 7, kind: "calendar", timeZone: "UTC", startDate: "2024-02-24", endDate: "2024-03-01" },
    totals: { requests: 1, inputTokens: 7, outputTokens: 3, tokens: 10, uncachedInputTokens: 7,
      cachedInputTokens: 4, cacheWriteInputTokens: 2, providerCost: null, billedCost: null } });
  const month = await read(30);
  assert.deepEqual([month.window.startDate, month.totals.providerCost, month.totals.billedCost], ["2024-02-01", 0, 0.04]);
  assert.equal(calls, 2);
  await assert.rejects(read("7&cache_mode=all"), RangeError);

  reply = (_req, res) => json(res, { detail: token }, 403);
  assert.deepEqual(await read(7), week);
  monotonic += 30_000;
  for (const scenario of [
    reply,
    (_req, res) => res.writeHead(302, { Location: "/redirect-target" }).end(),
    (_req, res) => json(res, { ...summary(7), scope: "/projects/other" }),
    (_req, res) => json(res, { ...summary(7), start_date: "2024-02-23", end_date: "2024-02-29" }),
    (_req, res) => json(res, { ...summary(7), total_requests: undefined }),
    (_req, res) => json(res, { ...summary(7), total_billed_cost: "0" }),
    (_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end("{malformed"),
    (_req, res) => json(res, { ...summary(7), padding: "a".repeat(65_536) }),
  ]) {
    reply = scenario;
    const before = calls;
    assert.deepEqual(await read(7), degraded(7));
    assert.equal(calls, before + 1);
  }
  reply = undefined;
  assert.deepEqual(await read(7), week);
  t.mock.timers.tick(dayMs);
  assert.equal((await read(7)).window.endDate, "2024-03-02");
});

test("unconfigured and unsafe credential sources degrade without a gateway request", async t => {
  const { dir, env } = await credentials(t);
  let calls = 0;
  const origin = await fixtureServer(t, (_req, res) => { calls++; json(res, summary(1)); });
  const config = { ...env, GOMODEL_URL: origin };
  assert.deepEqual(await createGoModelRoi({})(1), degraded(1, "usage_unconfigured", null));
  for (const GOMODEL_URL of [origin + "/unexpected", origin.replace("127.0.0.1", "localhost")]) {
    assert.deepEqual(await createGoModelRoi({ ...config, GOMODEL_URL })(1), degraded(1, "usage_unconfigured", null));
  }
  const file = env.DESK_GOMODEL_INGRESS_FILE;
  const link = join(dir, "fixture-link");
  await symlink(file, link);
  assert.deepEqual(await createGoModelRoi({ ...config, DESK_GOMODEL_INGRESS_FILE: link })(1), degraded(1));
  await chmod(file, 0o644);
  assert.deepEqual(await createGoModelRoi(config)(1), degraded(1));
  await chmod(file, 0o600);
  await writeFile(file, "x".repeat(130));
  assert.deepEqual(await createGoModelRoi(config)(1), degraded(1));
  assert.equal(calls, 0);
});

test("a stalled ingress body hits the deadline and the next request can recover", async t => {
  const { env } = await credentials(t);
  let stalled = true;
  const origin = await fixtureServer(t, (_req, res) => {
    if (!stalled) return json(res, summary(1));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"scope":');
  });
  const read = createGoModelRoi({ ...env, GOMODEL_URL: origin }, { timeoutMs: 1000 });
  assert.deepEqual(await read(1), degraded(1));
  stalled = false;
  assert.equal((await read(1)).status, "ok");
});

test("the ingress bearer stays on loopback under Node's environment proxy", {
  skip: !process.allowedNodeEnvironmentFlags.has("--use-env-proxy"),
}, async t => {
  const { env } = await credentials(t);
  const origin = await fixtureServer(t, (req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + token);
    json(res, summary(1));
  });
  const proxyHeaders = [];
  const proxy = await fixtureServer(t, (req, res) => {
    proxyHeaders.push(req.headers.authorization);
    res.writeHead(403).end();
  });
  const moduleUrl = new URL("../lib/gomodel-roi.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--use-env-proxy", "--input-type=module", "--eval", `
    import { get } from "node:http";
    import { createGoModelRoi } from ${JSON.stringify(moduleUrl)};
    await new Promise((resolve, reject) => get(process.env.GOMODEL_URL, res => {
      res.resume().once("end", resolve);
    }).once("error", reject));
    process.exitCode = (await createGoModelRoi()(1)).status === "ok" ? 0 : 1;
  `], { env: { ...env, GOMODEL_URL: origin, HTTP_PROXY: proxy, NO_PROXY: "" },
    stdio: "ignore", signal: AbortSignal.timeout(10_000) });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.deepEqual(proxyHeaders, [undefined]);
});
