import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { createWarmBootstrap, loadWarmBootstrapBearer } from "../lib/warm-bootstrap.mjs";
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
function clock() {
  let time = 0, serial = 0;
  const timers = new Map();
  return {
    now: () => time,
    schedule(fn, delay) {
      const timer = { id: ++serial, at: time + delay, fn, unref() {} };
      timers.set(timer.id, timer);
      return timer;
    },
    cancel(timer) { if (timer) timers.delete(timer.id); },
    advance(ms) {
      const target = time + ms;
      while (true) {
        const next = [...timers.values()].filter(timer => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        timers.delete(next.id);
        time = next.at;
        next.fn();
      }
      time = target;
    },
  };
}
function harness() {
  const sockets = [];
  class FixtureSocket {
    constructor(url) {
      this.url = String(url); this.readyState = 0; this.sent = [];
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    emit(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
    close() { this.readyState = 3; }
    drop() { this.readyState = 3; this.onclose?.(); }
  }
  return { sockets, FixtureSocket };
}
const config = environmentId => ({ environment: { environmentId }, settings: { providerInstances: { p: { driver: "pi" } } } });
const shell = (count = 1, sequence = 1) => ({ schemaVersion: 1, snapshotSequence: sequence,
  projects: [{ id: "project", title: "Project", workspaceRoot: "/fixture" }],
  threads: Array.from({ length: count }, (_, i) => ({ id: `thread-${i}`, projectId: "project", providerInstanceId: "p" })),
  archivedThreads: [] });
function startFixture({ environmentId = "env-A", count = 1, random = () => 0 } = {}) {
  const time = clock(), wire = harness();
  const manager = createWarmBootstrap({ t3: new URL("http://127.0.0.1:1"), bearerToken: "synthetic.bearer",
    fetcher: async () => Response.json({ ticket: "fixture" }), WebSocketClass: wire.FixtureSocket,
    now: time.now, schedule: time.schedule, cancel: time.cancel, random });
  manager.start();
  const ready = async (socket, env = environmentId, rows = shell(count)) => {
    await flush();
    socket ??= wire.sockets.at(-1);
    socket.emit({ _tag: "Chunk", requestId: "config", values: [{ version: 1, type: "snapshot", config: config(env) }] });
    socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "snapshot", snapshot: rows }] });
    return socket;
  };
  return { manager, time, wire, ready };
}

test("warm bootstrap is opt-in and never reads FD 3 while off", () => {
  let statReads = 0, bearerReads = 0;
  assert.equal(loadWarmBootstrapBearer({}, { stat: () => { statReads++; }, read: () => { bearerReads++; } }), null);
  assert.deepEqual({ statReads, bearerReads }, { statReads: 0, bearerReads: 0 });
  assert.equal(loadWarmBootstrapBearer({ DESK_WARM_BOOTSTRAP: "1" }, {
    stat: () => ({ isFile: () => true, size: 10, mode: 0o100644 }), read: () => { bearerReads++; },
  }), null);
  assert.equal(bearerReads, 0, "an unsafe credential file is not read");
  assert.equal(loadWarmBootstrapBearer({ DESK_WARM_BOOTSTRAP: "1" }, {
    stat: () => ({ isFile: () => true, size: 20, mode: 0o100600 }), read: () => "fixture-token\n",
  }), "fixture-token");
});

test("3350-row generation follows the pinned shell reducer cursor and never caches request overlays", async t => {
  const f = startFixture({ count: 3350 }); t.after(() => f.manager.stop());
  const socket = await f.ready();
  let lease = f.manager.read("env-A");
  assert.equal(lease.bound.shell.threads.length, 3350);
  assert.equal(lease.bound.shell.snapshotSequence, 1);
  socket.emit({ _tag: "Pong" });
  assert.equal(f.manager.isCurrent(lease), true, "heartbeats keep the same state generation");
  lease.bound.shell.projects[0].title = "request overlay";
  lease.bound.shell.threads[0].projectId = "request overlay";
  assert.equal(f.manager.read("env-A").bound.shell.projects[0].title, "Project");
  assert.equal(f.manager.read("env-A").bound.shell.threads[0].projectId, "project");
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "thread.updated", sequence: 4, location: "active",
    thread: { id: "new", projectId: "project", providerInstanceId: "p" } }] });
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "thread.removed", sequence: 3, location: "active", threadId: "new" }] });
  lease = f.manager.read("env-A");
  assert.equal(lease.bound.shell.snapshotSequence, 4, "filtered application sequence gaps are valid");
  assert.equal(lease.bound.shell.threads.at(-1).id, "new");
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "thread.removed", sequence: 5, location: "active", threadId: "new" }] });
  assert.equal(f.manager.read("env-A").bound.shell.snapshotSequence, 5);
  assert.equal(f.manager.read("env-A").bound.shell.threads.some(row => row.id === "new"), false);
});

test("config changes, malformed updates, snapshot-required and stale heartbeat drop immediately", async () => {
  for (const invalid of [
    { requestId: "config", values: [{ version: 1, type: "settingsUpdated", payload: { settings: {} } }] },
    { requestId: "shell", values: [{ kind: "snapshot-required" }] },
    { requestId: "shell", values: [{ kind: "future.update", sequence: 2 }] },
  ]) {
    const f = startFixture();
    const socket = await f.ready();
    assert.ok(f.manager.read("env-A"));
    socket.emit({ _tag: "Chunk", ...invalid });
    assert.equal(f.manager.read("env-A"), null);
    f.manager.stop();
  }
  const stale = startFixture();
  await stale.ready();
  stale.time.advance(15_000);
  assert.equal(stale.manager.read("env-A"), null);
  stale.manager.stop();
});

test("drop/restart replaces the generation and an environment switch cannot serve the old one", async t => {
  const f = startFixture(); t.after(() => f.manager.stop());
  const first = await f.ready();
  const old = f.manager.read("env-A");
  first.drop();
  assert.equal(f.manager.read("env-A"), null);
  f.time.advance(1000);
  await flush();
  assert.equal(f.wire.sockets.length, 2);
  await f.ready(f.wire.sockets[1], "env-B", shell(2, 9));
  assert.equal(f.manager.read("env-A"), null);
  assert.equal(f.manager.read("env-B").bound.shell.snapshotSequence, 9);
  assert.equal(f.manager.isCurrent(old), false);
});

test("GET bootstrap keeps per-request owner auth before reading a warm generation", async t => {
  let warmConfig = 0, warmShell = 0, bearerTickets = 0, cookieTickets = 0;
  const upstreamSockets = new Set();
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") {
      const owner = req.headers.cookie === "owner";
      return res.end(JSON.stringify({ authenticated: owner, permissions: owner ? ["access:write"] : [] }));
    }
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId: "env-A" }));
    if (req.url === "/api/auth/websocket-ticket/rpc") {
      if (req.headers.authorization) bearerTickets++; else cookieTickets++;
      return res.end(JSON.stringify({ ticket: "fixture" }));
    }
    res.end("{}");
  });
  upstream.on("connection", socket => { upstreamSockets.add(socket); socket.on("close", () => upstreamSockets.delete(socket)); });
  installBoundWebSocket(upstream, () => ({ environment: { environmentId: "env-A" },
    settings: config("env-A").settings, shell: shell(2),
    onSubscribeConfig: () => warmConfig++, onShell: () => warmShell++ }));
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const reserve = http.createServer(); reserve.listen(0, "127.0.0.1"); await once(reserve, "listening");
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), "warm-bootstrap-route-"));
  const credential = path.join(dir, "reader"); await writeFile(credential, "synthetic-reader", { mode: 0o600 });
  const fd = openSync(credential, "r");
  const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(port), DESK_DATA: dir,
    DESK_WARM_BOOTSTRAP: "1", T3_URL: `http://127.0.0.1:${upstream.address().port}` },
    stdio: ["ignore", "ignore", "ignore", fd] });
  const exited = once(child, "exit");
  closeSync(fd);
  t.after(async () => {
    child.kill("SIGTERM");
    await exited;
    for (const socket of upstreamSockets) socket.destroy();
    await new Promise(resolve => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200 && !(warmConfig && warmShell); i++) {
    try { await fetch(origin + "/desk/"); } catch {}
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(warmConfig && warmShell && bearerTickets === 1);
  const signedOut = await (await fetch(origin + "/desk/api/bootstrap")).json();
  assert.deepEqual(signedOut, { paired: false });
  assert.equal(cookieTickets, 0, "signed-out GET opens no owner socket");
  const owner = await (await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner" } })).json();
  assert.equal(owner.paired, true);
  assert.equal(owner.shell.threads.length, 2);
  assert.equal(cookieTickets, 0, "warm owner GET needs no cold socket");
});
