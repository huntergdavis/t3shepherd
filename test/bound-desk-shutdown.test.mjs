import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bounded = (promise, label, ms = 3_000) => Promise.race([
  promise,
  wait(ms).then(() => { throw new Error(`${label} timed out`); }),
]);

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function reservePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForDesk(port, child, stderr) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`desk exited during startup: ${stderr()}`);
    const socket = net.connect(port, "127.0.0.1");
    try {
      await once(socket, "connect");
      socket.destroy();
      return;
    } catch {
      socket.destroy();
      await wait(40);
    }
  }
  throw new Error(`desk did not start: ${stderr()}`);
}

async function openRequest(port, request) {
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(request);
  let response = "";
  while (!response.includes("\r\n\r\n")) {
    const [chunk] = await once(socket, "data");
    response += chunk;
  }
  return { socket, response };
}

async function startDesk(t, upstreamPort, { preload } = {}) {
  const root = await mkdtemp(join(tmpdir(), "bound-desk-shutdown-"));
  for (const name of ["home", "tmp", "pi", "data"]) await mkdir(`${root}/${name}`);
  const port = await reservePort();
  const child = spawn(process.execPath, ["server.mjs"], {
    env: {
      HOME: `${root}/home`,
      TMPDIR: `${root}/tmp`,
      PI_CODING_AGENT_DIR: `${root}/pi`,
      DESK_DATA: `${root}/data`,
      PORT: String(port),
      T3_URL: `http://127.0.0.1:${upstreamPort}`,
      ...(preload ? { NODE_OPTIONS: `--import=${preload}` } : {}),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    await rm(root, { recursive: true, force: true });
  });
  await waitForDesk(port, child, () => stderr);
  return { child, port, stderr: () => stderr };
}

function closed(socket) {
  if (socket.destroyed || socket.readableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once("close", resolve);
    socket.once("end", () => {
      socket.destroy();
      resolve();
    });
  });
}

async function exited(child, timeoutMs) {
  const result = once(child, "exit").then(([code, signal]) => ({ code, signal }));
  return Promise.race([
    result,
    wait(timeoutMs).then(() => { throw new Error(`child did not exit within ${timeoutMs}ms`); }),
  ]);
}

test("SIGTERM closes idle HTTP and both sides of an upgraded WebSocket, then exits cleanly", { timeout: 15_000 }, async (t) => {
  let upstreamSocket;
  const upstream = http.createServer((req, res) => res.end("fixture"));
  upstream.on("upgrade", (req, socket) => {
    upstreamSocket = socket;
    const accept = createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => { upstream.closeAllConnections(); upstream.close(resolve); }));
  const desk = await startDesk(t, upstreamPort);
  const idle = await bounded(openRequest(desk.port, "GET /desk/ HTTP/1.1\r\nHost: 127.0.0.1:" + desk.port + "\r\nConnection: keep-alive\r\n\r\n"), "idle request");
  assert.match(idle.response, /^HTTP\/1\.1 200/);
  const key = randomBytes(16).toString("base64");
  const websocket = await bounded(openRequest(desk.port, "GET /socket HTTP/1.1\r\nHost: 127.0.0.1:" + desk.port + "\r\nOrigin: http://127.0.0.1:" + desk.port + "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " + key + "\r\n\r\n"), "websocket upgrade");
  assert.match(websocket.response, /^HTTP\/1\.1 101/);
  assert.ok(upstreamSocket);
  const idleClosed = closed(idle.socket);
  const clientClosed = closed(websocket.socket);
  const upstreamClosed = closed(upstreamSocket);
  const started = Date.now();
  desk.child.kill("SIGTERM");
  const result = await exited(desk.child, 2_000);
  await bounded(idleClosed, "idle socket closure");
  await bounded(clientClosed, "client websocket closure");
  await bounded(upstreamClosed, "upstream websocket closure");
  assert.deepEqual(result, { code: 0, signal: null }, desk.stderr());
  assert.ok(Date.now() - started < 2_000, "clean shutdown should not wait for the force cutoff");
});

test("SIGTERM exits through the unref'd last resort when an unrelated handle remains", { timeout: 25_000 }, async (t) => {
  const upstream = http.createServer((req, res) => res.end("fixture"));
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => { upstream.closeAllConnections(); upstream.close(resolve); }));
  const preload = new URL("./fixtures/retain-process-handle.mjs", import.meta.url).pathname;
  const desk = await startDesk(t, upstreamPort, { preload });
  const started = Date.now();
  desk.child.kill("SIGTERM");
  const result = await exited(desk.child, 10_000);
  const elapsed = Date.now() - started;
  assert.deepEqual(result, { code: 0, signal: null }, desk.stderr());
  assert.ok(elapsed >= 7_500, `last-resort exit ran too early: ${elapsed}ms`);
  assert.ok(elapsed < 10_000, `last-resort exit exceeded its bound: ${elapsed}ms`);
});

test("a repeated shutdown signal keeps forcing active connections immediately", { timeout: 20_000 }, async (t) => {
  let upstreamRequest;
  const upstream = http.createServer((req, res) => { upstreamRequest = { req, res }; });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => {
    upstreamRequest?.res.destroy();
    upstream.closeAllConnections();
    upstream.close(resolve);
  }));
  const desk = await startDesk(t, upstreamPort);
  const socket = net.connect(desk.port, "127.0.0.1");
  await once(socket, "connect");
  socket.write("GET /held HTTP/1.1\r\nHost: 127.0.0.1:" + desk.port + "\r\nConnection: keep-alive\r\n\r\n");
  for (let attempt = 0; attempt < 100 && !upstreamRequest; attempt++) await wait(10);
  assert.ok(upstreamRequest, "fixture did not receive the active request");
  const started = Date.now();
  desk.child.kill("SIGTERM");
  await wait(50);
  desk.child.kill("SIGTERM");
  const result = await exited(desk.child, 3_000);
  assert.deepEqual(result, { code: 0, signal: null }, desk.stderr());
  assert.ok(Date.now() - started < 3_000, "repeated signal should retain the immediate force path");
  socket.destroy();
});

test("SIGTERM gives an active HTTP request five seconds to drain, then forces a clean exit", { timeout: 25_000 }, async (t) => {
  let upstreamRequest;
  const upstream = http.createServer((req, res) => {
    upstreamRequest = { req, res };
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => {
    upstreamRequest?.res.destroy();
    upstream.closeAllConnections();
    upstream.close(resolve);
  }));
  const desk = await startDesk(t, upstreamPort);
  const socket = net.connect(desk.port, "127.0.0.1");
  await once(socket, "connect");
  socket.write("GET /held HTTP/1.1\r\nHost: 127.0.0.1:" + desk.port + "\r\nConnection: keep-alive\r\n\r\n");
  for (let attempt = 0; attempt < 100 && !upstreamRequest; attempt++) await wait(10);
  assert.ok(upstreamRequest, "fixture did not receive the active request");
  const socketClosed = closed(socket);
  const started = Date.now();
  desk.child.kill("SIGTERM");
  const result = await exited(desk.child, 7_000);
  await socketClosed;
  const elapsed = Date.now() - started;
  assert.deepEqual(result, { code: 0, signal: null }, desk.stderr());
  assert.ok(elapsed >= 4_500, `forced shutdown ran too early: ${elapsed}ms`);
  assert.ok(elapsed < 7_000, `forced shutdown exceeded its bound: ${elapsed}ms`);
});
