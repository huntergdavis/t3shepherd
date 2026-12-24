import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

async function run(config) {
  const payloads = [];
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") return res.end(JSON.stringify({ authenticated: true, permissions: ["access:write"] }));
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId: "fixture-environment" }));
    if (req.url === "/api/auth/websocket-ticket/rpc") return res.end(JSON.stringify({ ticket: "fixture-ticket" }));
    res.end("{}");
  });
  installBoundWebSocket(upstream, () => ({
    environment: { environmentId: "fixture-environment" }, settings: { providerInstances: { p: { driver: "pi" } } }, config,
    shell: { snapshotSequence: 1, projects: [{ id: "project", title: "Project", workspaceRoot: "/fixture-root-not-present" }],
      threads: [{ id: "thread", projectId: "project", providerInstanceId: "p" }], archivedThreads: [] },
    onShell: payload => payloads.push(payload),
  }));
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const reserve = http.createServer(); reserve.listen(0, "127.0.0.1"); await once(reserve, "listening");
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), "status-shell-filter-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    env: { ...process.env, PORT: String(port), DESK_DATA: dir, T3_URL: `http://127.0.0.1:${upstream.address().port}` }, stdio: "ignore" });
  try {
    for (let n = 0, ready = false; n < 100 && !ready; n++) {
      try { ready = (await fetch(origin + "/desk/")).ok; } catch {}
      if (!ready) await new Promise(resolve => setTimeout(resolve, 40));
    }
    const headers = { cookie: "paired" };
    const status = await (await fetch(origin + "/desk/api/status", { headers })).json();
    const afterStatus = payloads.length;
    const bootstrap = await fetch(origin + "/desk/api/bootstrap", { headers });
    const refresh = await fetch(origin + "/desk/api/bootstrap", { method: "POST", headers: { ...headers, origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }) });
    return { status, statusPayloads: payloads.slice(0, afterStatus), laterPayloads: payloads.slice(afterStatus),
      bootstrapStatus: bootstrap.status, refreshStatus: refresh.status };
  } finally {
    child.kill("SIGTERM"); await once(child, "exit");
    await new Promise(resolve => upstream.close(resolve)); await rm(dir, { recursive: true, force: true });
  }
}

test("GET status requests the filtered shell only when T3 advertises shellThreadFamilies; bootstrap and refresh stay full", async () => {
  const on = await run({ shellThreadFamilies: true });
  assert.deepEqual(on.statusPayloads, [{ omitIdleSubagents: true }]);
  assert.deepEqual(on.laterPayloads, [{}, {}], "bootstrap and identity refresh request the original payload");
  assert.equal(on.bootstrapStatus, 200); assert.equal(on.refreshStatus, 200);
  const off = await run({});
  assert.deepEqual(off.statusPayloads, [{}]);
  assert.deepEqual(off.laterPayloads, [{}, {}]);
  const stable = body => JSON.parse(JSON.stringify({ ...body, host: undefined, workspaceUsage: Object.fromEntries(
    Object.entries(body.workspaceUsage).map(([root, usage]) => [root, { ...usage, checkedAt: undefined }])) }));
  assert.deepEqual(stable(on.status), stable(off.status), "the status body does not depend on the filter");
  assert.equal(on.status.environmentId, "fixture-environment");
  assert.ok(Object.hasOwn(on.status.workspaceUsage, "/fixture-root-not-present") || Object.keys(on.status.workspaceUsage).length === 0);
});
