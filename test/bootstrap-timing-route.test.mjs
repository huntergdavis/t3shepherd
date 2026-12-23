import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

// Confirms the live wiring: server.mjs bootstrap route -> createBootstrapTiming
// -> record on response finish. A local request drives the real route.
test("bootstrap route records aggregate timing on response finish (no identifiers)", async () => {
  let descriptorReads = 0;
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") return res.end(JSON.stringify({ authenticated: true, permissions: ["access:write"] }));
    if (req.url === "/.well-known/t3/environment") {
      descriptorReads++;
      return res.end(JSON.stringify({ environmentId: "env-bootstrap-timing" }));
    }
    if (req.url === "/api/auth/websocket-ticket/rpc") return res.end(JSON.stringify({ ticket: "fixture" }));
    res.end("{}");
  });
  installBoundWebSocket(upstream, () => ({
    environment: { environmentId: "env-bootstrap-timing" },
    settings: { providerInstances: { shared: { driver: "pi", displayName: "Agent" } } },
    shell: { snapshotSequence: 1, projects: [{ id: "p", title: "Pilot" }], threads: [{ id: "t1", projectId: "p", providerInstanceId: "shared" }] },
  }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const dir = await mkdtemp(path.join(os.tmpdir(), "bootstrap-timing-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    env: { ...process.env, PORT: String(port), DESK_DATA: dir, T3_URL: "http://127.0.0.1:" + upstream.address().port },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });

  const origin = "http://127.0.0.1:" + port;
  try {
    for (let n = 0, ready = false; n < 100 && !ready; n++) {
      try { ready = (await fetch(origin + "/desk/")).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 40)); }
    }
    // Emit policy: first aggregate line at the 3rd completed sample.
    for (let i = 0; i < 3; i++) {
      const res = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
      assert.equal(res.status, 200);
      await res.json();
    }
    assert.equal(descriptorReads, 6, "the off/cold path keeps its two descriptor reads per request");
    // record() runs on response "finish"; wait for the async log to land on stderr.
    for (let n = 0; n < 50 && !stderr.includes("[bootstrap-timing]"); n++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const line = stderr.split("\n").find((l) => l.includes("[bootstrap-timing]"));
    assert.ok(line, `expected a bootstrap timing log line, got stderr:\n${stderr}`);
    assert.match(line, /^\[bootstrap-timing\] count=3 contentEncoding=none /);
    for (const name of [
      "descriptorBeforeMs",
      "readBoundSnapshotTotalMs",
      "firstShellChunkMs",
      "localProcessingMs",
      "serializedBytes",
      "responseFinishMs",
    ]) {
      assert.match(line, new RegExp(`${name}\\{n=3 p50=[^ ]+ p95=[^ ]+ max=[^ ]+\\}`));
    }
    for (const forbidden of [
      "env-bootstrap-timing",
      "/desk/api/bootstrap",
      "t1",
      "shared",
      "Agent",
      "Pilot",
      "paired",
      "https://",
      "thread",
      "requestId",
    ]) {
      assert.equal(line.includes(forbidden), false, `log line leaked ${forbidden}`);
    }
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit");
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("throwing timing logger cannot break the current or next bootstrap", async () => {
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") return res.end(JSON.stringify({ authenticated: true, permissions: ["access:write"] }));
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId: "env-bootstrap-throw" }));
    if (req.url === "/api/auth/websocket-ticket/rpc") return res.end(JSON.stringify({ ticket: "fixture" }));
    res.end("{}");
  });
  installBoundWebSocket(upstream, () => ({
    environment: { environmentId: "env-bootstrap-throw" },
    settings: { providerInstances: {} },
    shell: { snapshotSequence: 1, projects: [], threads: [] },
  }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const dir = await mkdtemp(path.join(os.tmpdir(), "bootstrap-timing-throw-"));
  const preload = new URL("./fixtures/throw-bootstrap-timing-log.mjs", import.meta.url).pathname;
  const child = spawn(process.execPath, ["server.mjs"], {
    env: {
      ...process.env,
      PORT: String(port),
      DESK_DATA: dir,
      T3_URL: "http://127.0.0.1:" + upstream.address().port,
      NODE_OPTIONS: `--import=${preload}`,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const origin = "http://127.0.0.1:" + port;
  try {
    for (let n = 0, ready = false; n < 100 && !ready; n++) {
      try { ready = (await fetch(origin + "/desk/")).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 40)); }
    }
    for (let i = 0; i < 4; i++) {
      const res = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
      assert.equal(res.status, 200, `bootstrap ${i + 1} failed: ${stderr}`);
      assert.equal((await res.json()).paired, true);
    }
    assert.equal(child.exitCode, null, stderr);
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit");
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
