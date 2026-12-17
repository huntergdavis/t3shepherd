import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

test("GET and refresh POST bootstrap catches log only fixed stage and elapsedMs", async () => {
  const secret = "DO-NOT-LOG-ticket-url-id-payload";
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session")
      return res.end(JSON.stringify({ authenticated: true, permissions: ["access:write"] }));
    if (req.url === "/.well-known/t3/environment")
      return res.end(JSON.stringify({ environmentId: "fixture-environment" }));
    if (req.url === "/api/auth/websocket-ticket/rpc")
      return res.end(JSON.stringify({ ticket: "fixture-ticket" }));
    res.end("{}");
  });
  installBoundWebSocket(upstream, () => ({
    environment: { environmentId: "fixture-environment" },
    settings: { providerInstances: { shared: { driver: "bad slug", config: { secret } } } },
    shell: { projects: [], threads: [{ id: secret, providerInstanceId: "shared" }] },
  }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), "bootstrap-failure-route-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    env: { ...process.env, PORT: String(port), DESK_DATA: dir, T3_URL: `http://127.0.0.1:${upstream.address().port}` },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  try {
    for (let n = 0, ready = false; n < 100 && !ready; n++) {
      try { ready = (await fetch(origin + "/desk/")).ok; } catch {}
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const get = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
    assert.equal(get.status, 503);
    assert.deepEqual(await get.json(), { error: "T3 environment and project identity cannot be verified." });
    const post = await fetch(origin + "/desk/api/bootstrap", {
      method: "POST",
      headers: { cookie: "paired", origin, "content-type": "application/json" },
      body: JSON.stringify({ refresh: true }),
    });
    assert.equal(post.status, 503);
    assert.deepEqual(await post.json(), { error: "T3 environment and project identity cannot be verified." });
    for (let n = 0; n < 50 && stderr.match(/\[bootstrap-failure\]/g)?.length < 2; n++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    const lines = stderr.split("\n").filter((line) => line.startsWith("[bootstrap-failure]"));
    assert.equal(lines.length, 2, stderr);
    for (const line of lines) {
      assert.match(line, /^\[bootstrap-failure\] stage=validate elapsedMs=\d+$/);
      assert.equal(line.includes(secret), false);
      assert.doesNotMatch(line, /ticket|url|payload|fixture-environment|fixture-ticket|shared|bad slug/);
    }
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit");
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
