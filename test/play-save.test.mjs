import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openDosFileSaveStore, openPlaySaveStore, playSaveLimit } from "../lib/play-save.mjs";
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

const identity = "a".repeat(64);
const snapshot = Buffer.from([0, 255, 13, 10, 42]);
const replacement = Buffer.from([1, 2, 0, 3]);

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "play-save-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the quick-save connection uses a DELETE journal and EXTRA synchronization", t => {
  let connection;
  const store = openPlaySaveStore(scratch(t), identity, filename => {
    connection = new DatabaseSync(filename);
    return connection;
  });
  t.after(store.close);
  assert.equal(connection.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
  assert.equal(connection.prepare("PRAGMA synchronous").get().synchronous, 3, "SQLite EXTRA");
  assert.ok(store.save(null, snapshot));
});

test("a failed SQLite update preserves the durable bytes and version across reopen", t => {
  const directory = scratch(t);
  let store = openPlaySaveStore(directory, identity);
  const version = store.save(null, snapshot);
  store.close();
  const dbPath = join(directory, "play", "quick-save.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TRIGGER fail_write BEFORE UPDATE ON quick_saves
      BEGIN SELECT RAISE(ABORT,'synthetic write failure'); END`);
  } finally { db.close(); }
  store = openPlaySaveStore(directory, identity);
  try { assert.throws(() => store.save(version, replacement), /synthetic write failure/); }
  finally { store.close(); }
  store = openPlaySaveStore(directory, identity);
  try {
    assert.deepEqual({ ...store.metadata() }, { revision: version, bytes: snapshot.length });
    assert.deepEqual(Buffer.from(store.load().snapshot), snapshot);
    assert.equal(statSync(dbPath).mode & 0o777, 0o600);
  } finally { store.close(); }
  const differentBuild = openPlaySaveStore(directory, "b".repeat(64));
  try { assert.equal(differentBuild.load(), undefined); }
  finally { differentBuild.close(); }
});

test("a symbolic link cannot stand in for the private save database", t => {
  const directory = scratch(t);
  const play = join(directory, "play");
  mkdirSync(play, { mode: 0o700 });
  symlinkSync(join(directory, "target"), join(play, "quick-save.db"));
  assert.throws(() => openPlaySaveStore(directory, identity), { code: "ELOOP" });
});

test("js-dos writes cannot replace legacy emulator snapshots even with the same slot key", t => {
  const dir = scratch(t);
  const legacy = openPlaySaveStore(dir, identity);
  const dos = openDosFileSaveStore(dir, identity);
  t.after(legacy.close);
  t.after(dos.close);
  const oldVersion = legacy.save(null, snapshot);
  assert.equal(dos.metadata(), undefined);
  assert.ok(dos.save(null, replacement));
  assert.equal(legacy.metadata().revision, oldVersion);
  assert.deepEqual(Buffer.from(legacy.load().snapshot), snapshot);
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("paired owners share confirmed saves while unauthorized, stale, oversized and interrupted writes leave them intact", async t => {
  let revokedReads = 0, environment = "fixture";
  const upstream = http.createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({environmentId: environment}));
    }
    assert.equal(req.url, "/api/auth/session");
    const session = req.headers.cookie;
    if (session === "swap") environment = "other";
    const permitted = ["owner-a", "owner-b", "swap"].includes(session) ||
      (session === "revoked" && ++revokedReads === 1);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ authenticated: Boolean(session), permissions: permitted ? ["access:write"] : [] }));
  });
  const upstreamPort = await listen(upstream);
  const reserve = http.createServer();
  const port = await listen(reserve);
  await new Promise(resolve => reserve.close(resolve));
  const directory = scratch(t);
  const origin = "http://127.0.0.1:" + port;
  const child = spawn(process.execPath, ["server.mjs"], { env: {
    ...process.env, PORT: String(port), DESK_DATA: directory, DESK_ORIGINS: "", DESK_PLAY_URL: "",
    DESK_PLAY_SAVE_ID: identity, DESK_PLAY_ENVIRONMENT_ID: "fixture", T3_URL: "http://127.0.0.1:" + upstreamPort,
  }, stdio: "ignore" });
  const exited = once(child, "exit");
  try {
    let ready;
    const deadline = Date.now() + 15_000;
    while (!ready && Date.now() < deadline && child.exitCode === null) {
      try { ready = (await fetch(origin + "/desk/", { signal: AbortSignal.timeout(1000) })).ok; }
      catch { await delay(50); }
    }
    assert.ok(ready, "fixture desk started");
    function read(cookie, method = "GET", playIdentity = identity) {
      return fetch(origin + "/desk/api/play/save", { method, headers: { cookie, "x-play-identity": playIdentity } });
    }
    function write(version, body, extra = {}, cookie = "owner-a") {
      return fetch(origin + "/desk/api/play/save", { method: "PUT", body, headers: {
        cookie, origin, "content-type": "application/octet-stream", "x-play-identity": identity,
        ...(version === "*" ? { "if-none-match": "*" } : version ? { "if-match": version } : {}), ...extra,
      } });
    }
    assert.equal((await read("")).status, 401);
    assert.equal((await read("reader")).status, 403);
    assert.equal((await read("swap")).status, 503, "the environment is verified again after owner authorization");
    assert.equal((await read("owner-a")).status, 503, "the configured slot belongs to the original environment");
    environment = "fixture";
    assert.equal((await read("owner-a", "HEAD")).status, 404);
    assert.equal((await write("*", snapshot, { origin: "https://outside.invalid" })).status, 403);
    assert.equal((await write(null, snapshot)).status, 428);
    const created = await write("*", snapshot);
    assert.equal(created.status, 204);
    const first = created.headers.get("etag");
    assert.ok(first);
    const other = await read("owner-b");
    assert.equal(other.status, 200);
    assert.equal(other.headers.get("etag"), first);
    assert.equal(other.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await other.arrayBuffer()), snapshot);
    assert.equal((await read("owner-b", "GET", "f".repeat(64))).status, 409);
    const changed = await write(first, replacement, {}, "owner-b");
    assert.equal(changed.status, 204);
    const latest = changed.headers.get("etag");
    assert.notEqual(latest, first);
    assert.equal((await write(first, snapshot)).status, 412);
    assert.equal((await write("*", snapshot)).status, 412);
    assert.equal((await write(latest, snapshot, {}, "revoked")).status, 403);
    assert.equal((await write(latest, snapshot, { "content-type": "application/json" })).status, 415);

    const oversized = await new Promise((resolve, reject) => {
      const req = http.request(origin + "/desk/api/play/save", { method: "PUT", headers: {
        cookie: "owner-a", origin, "content-type": "application/octet-stream",
        "x-play-identity": identity, "if-match": latest, "content-length": playSaveLimit + 1,
      } }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.flushHeaders();
    });
    assert.equal(oversized, 413, "reject from headers without waiting for the body");
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.end("PUT /desk/api/play/save HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\n" +
      "Cookie: owner-a\r\nOrigin: " + origin + "\r\nContent-Type: application/octet-stream\r\n" +
      "X-Play-Identity: " + identity + "\r\nIf-Match: " + latest + "\r\nContent-Length: 10\r\n\r\npartial");
    socket.resume();
    await once(socket, "close");

    const confirmed = await read("owner-a");
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.headers.get("etag"), latest);
    assert.deepEqual(Buffer.from(await confirmed.arrayBuffer()), replacement);
  } finally {
    child.kill("SIGTERM");
    await exited;
    await new Promise(resolve => upstream.close(resolve));
  }
});

test("an unsafe quick-save directory disables Play while leaving the desk and owner bootstrap available", async t => {
  const env = { environmentId: "fixture", orchestrationProtocolVersion: 2, capabilities: { issues: false } };
  const upstream = http.createServer((req, res) => {
    const replies = {
      "/api/auth/session": { authenticated: true, permissions: ["access:write"] },
      "/api/auth/websocket-ticket/rpc": { ticket: "fixture" },
      "/.well-known/t3/environment": env,
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(replies[req.url] ?? {}));
  });
  installBoundWebSocket(upstream, () => ({ environment: env, settings: {},
    shell: { snapshotSequence: 1, projects: [], threads: [] },
  }));
  const upstreamPort = await listen(upstream);
  const reserve = http.createServer();
  const port = await listen(reserve);
  await new Promise(resolve => reserve.close(resolve));
  const directory = scratch(t);
  mkdirSync(join(directory, "play"), { mode: 0o700 });
  chmodSync(join(directory, "play"), 0o755);
  const origin = "http://127.0.0.1:" + port;
  const child = spawn(process.execPath, ["server.mjs"], { env: {
    ...process.env, PORT: String(port), DESK_DATA: directory, DESK_ORIGINS: "", DESK_PLAY_URL: "",
    DESK_PLAY_SAVE_ID: identity, DESK_PLAY_ENVIRONMENT_ID: "fixture", T3_URL: "http://127.0.0.1:" + upstreamPort,
  }, stdio: "ignore" });
  const exited = once(child, "exit");
  try {
    let ready;
    const deadline = Date.now() + 15_000;
    while (!ready && Date.now() < deadline && child.exitCode === null) {
      try { ready = await fetch(origin + "/desk/", { signal: AbortSignal.timeout(1000) }); }
      catch { await delay(50); }
    }
    assert.equal(ready?.status, 200);
    assert.equal(ready.headers.get("cross-origin-embedder-policy"), null);
    await ready.text();
    const bootstrap = await fetch(origin + "/desk/api/bootstrap");
    assert.equal(bootstrap.status, 200);
    const { paired, desk } = await bootstrap.json();
    assert.equal(paired, true);
    assert.equal(desk.browserPlay, undefined);
    assert.match(desk.browserPlayError, /quick-save storage is unavailable/);
    assert.ok(!desk.browserPlayError.includes(directory));
    assert.equal((await fetch(origin + "/desk/play/")).status, 404);
    assert.equal((await fetch(origin + "/desk/api/play/save", { headers: { "X-Play-Identity": identity } })).status, 404);
  } finally {
    child.kill();
    await exited;
    await new Promise(resolve => upstream.close(resolve));
  }
});
