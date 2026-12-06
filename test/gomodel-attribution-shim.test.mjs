import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { startGoModelAttributionShim } from "../lib/gomodel-attribution-shim.mjs";

const route = "/shared/prov/codex/v1/responses";
const userPath = "x-gomodel-user-path";
const labels = "x-gomodel-labels";
const unattributed = ["/unattributed/roles/codex", "role:codex,provider:codex"];
const writer = ["/projects/alpha/roles/writer", "project:alpha,role:writer,provider:codex"];
const attributionBudgetMs = 25;
const timeout = { timeout: 8000 };

function controlAttributionTime(t) {
  // Keep the worker and HTTP I/O real while advancing the deadline only on cue.
  const clock = { now: 0 };
  t.mock.method(performance, "now", () => clock.now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return clock;
}

function nativeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "gomodel-attribution-"));
  const stateDbPath = join(dir, "statev2.sqlite");
  const registryDbPath = join(dir, "roles.sqlite");
  const state = new DatabaseSync(stateDbPath);
  const registry = new DatabaseSync(registryDbPath);
  t.after(() => {
    state.close();
    registry.close();
    rmSync(dir, { recursive: true, force: true });
  });
  state.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, provider_instance_id TEXT,
      active_provider_thread_id TEXT, archived_at TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT,
      provider_instance_id TEXT, provider_thread_id TEXT, completed_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider_instance_id TEXT,
      provider_session_id TEXT, driver TEXT
    );
    INSERT INTO projection_projects VALUES ('alpha', NULL, NULL), ('beta', NULL, NULL);
  `);
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  function addLane(thread, role, project = "alpha") {
    const instance = "codex_" + thread;
    const providerThread = "provider-" + thread;
    state.prepare(`INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL, NULL)`)
      .run(thread, project, instance, providerThread);
    state.prepare(`INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, 'running', ?, ?, NULL)`)
      .run("run-" + thread, thread, instance, providerThread);
    state.prepare(`INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, 'trusted-session', 'codex')`)
      .run(providerThread, thread, instance);
    registry.prepare("INSERT INTO bindings VALUES ('environment', ?, ?, ?, NULL)").run(project, role, thread);
  }
  addLane("writer", "Writer");
  // Same native session spelling, different binding environment.
  registry.exec("INSERT INTO bindings VALUES ('other', 'alpha', 'Coordinator', 'writer', NULL)");
  return {
    state, registry, addLane,
    attribution: { stateDbPath, registryDbPath, environmentId: "environment", hints: { sessionId: "trusted-session" } },
  };
}

async function fixture(t, handler, attribution, nativeCodex) {
  const gateway = createServer(handler).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => {
    gateway.close(resolve);
    gateway.closeAllConnections();
  }));
  await once(gateway, "listening");
  const gomodelUrl = `http://127.0.0.1:${gateway.address().port}`;
  const shim = await startGoModelAttributionShim({ gomodelUrl, attribution, nativeCodex });
  t.after(shim.close);
  return { ...shim, gomodelUrl };
}

function open(url, { path = route, method = "POST", headers } = {}) {
  const req = request(url, { path, method, headers, agent: false });
  return { req, reply: once(req, "response").then(([response]) => response) };
}

async function send(url, options = {}) {
  const { req, reply } = open(url, options);
  req.end(options.body ?? "{}");
  const response = await reply;
  return { status: response.statusCode, headers: response.headers, body: await text(response) };
}

test("streams upload and SSE bytes before either producer finishes, preserving end-to-end headers", timeout, async t => {
  controlAttributionTime(t);
  const native = nativeFixture(t);
  const firstUpload = Promise.withResolvers();
  const releaseTail = Promise.withResolvers();
  const prefix = '{"input":"synthetic-upload';
  const suffix = ' α","stream":true}';
  const frame = Buffer.from("event: response.delta\r\ndata: a 🧪\r\n\r\n");
  const tail = "event: response.completed\ndata: done\n\n";
  let received;
  const shim = await fixture(t, (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      body += chunk;
      if (body.length >= prefix.length) firstUpload.resolve(body);
    });
    req.once("end", () => {
      received = { method: req.method, path: req.url, headers: req.headers, body };
      res.writeHead(200, {
        "content-type": "text/event-stream", "cache-control": "private, no-cache",
        "x-request-id": "fixture-id", connection: "close, x-hop", "x-hop": "discard",
      });
      res.write(frame);
      void releaseTail.promise.then(() => res.end(tail));
    });
  }, native.attribution);
  t.after(() => releaseTail.resolve());

  const passedHeaders = {
    authorization: "Bearer synthetic-shim-scoped-key",
    "x-api-key": "synthetic-shim-api-key",
    "content-type": "application/json",
    "anthropic-beta": "prompt-caching-2024-07-31, fixture-beta",
    "anthropic-version": "2023-06-01",
    "openai-beta": "responses=fixture",
    "cache-control": "no-transform",
    pragma: "no-cache",
    "session-id": "untrusted-cache-session",
  };
  const { req, reply } = open(shim.url, {
    headers: {
      ...passedHeaders, "X-GoModel-User-Path": "/system/forged", "X-Gomodel-Labels": "role:owner",
      "x-goModel-extra": "caller-value", "x-forwarded-host": "caller.invalid",
      "x-t3-run-id": "run-spoofed", host: "caller.invalid", connection: "content-encoding",
      "content-encoding": "discard",
    },
  });
  req.write(prefix);
  assert.equal(await firstUpload.promise, prefix);
  req.end(suffix);
  const response = await reply;
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "text/event-stream");
  assert.equal(response.headers["cache-control"], "private, no-cache");
  assert.equal(response.headers["x-request-id"], "fixture-id");
  assert.equal(response.headers["x-hop"], undefined);

  const stream = response[Symbol.asyncIterator]();
  const chunks = [];
  let bytes = 0;
  while (bytes < frame.length) {
    const item = await stream.next();
    assert.equal(item.done, false);
    chunks.push(item.value);
    bytes += item.value.length;
  }
  assert.deepEqual(Buffer.concat(chunks), frame);
  releaseTail.resolve();
  const remaining = [];
  for await (const chunk of stream) remaining.push(chunk);
  assert.equal(Buffer.concat(remaining).toString(), tail);

  assert.equal(received.method, "POST");
  assert.equal(received.path, "/v1/responses");
  assert.equal(received.body, prefix + suffix);
  for (const [name, value] of Object.entries(passedHeaders)) assert.equal(received.headers[name], value, name);
  for (const name of ["x-gomodel-extra", "x-forwarded-host", "x-t3-run-id", "content-encoding"]) {
    assert.equal(received.headers[name], undefined, name);
  }
  assert.equal(received.headers.host, new URL(shim.gomodelUrl).host);
  assert.deepEqual([received.headers[userPath], received.headers[labels]], writer);
});

test("a proven single project can be shared, while cross-project ambiguity and a locked database fall back", timeout, async t => {
  controlAttributionTime(t);
  const native = nativeFixture(t);
  const seen = [];
  const shim = await fixture(t, (req, res) => {
    seen.push([req.headers[userPath], req.headers[labels]]);
    res.end();
  }, native.attribution);
  assert.equal((await send(shim.url)).status, 200);
  native.addLane("reviewer", "Reviewer");
  assert.equal((await send(shim.url)).status, 200);
  native.registry.exec("BEGIN EXCLUSIVE");
  try {
    assert.equal((await send(shim.url)).status, 200);
  } finally {
    native.registry.exec("ROLLBACK");
  }
  assert.equal((await send(shim.url)).status, 200);
  native.addLane("other", "Writer", "beta");
  assert.equal((await send(shim.url)).status, 200);
  const shared = ["/projects/alpha/roles/shared", "project:alpha,role:shared,provider:codex"];
  assert.deepEqual(seen, [
    writer, shared, unattributed, shared, unattributed,
  ]);
});

test("HTTP hints cannot supply trusted context or stand in for the upstream credential", timeout, async t => {
  const seen = [];
  const shim = await fixture(t, (req, res) => {
    seen.push([req.headers[userPath], req.headers[labels], req.headers.authorization, req.headers["content-length"]]);
    res.writeHead(req.headers.authorization === "Bearer synthetic-shim-scoped-key" ? 200 : 401);
    res.end("fixture gateway response");
  });
  const headers = {
    "X-GoModel-User-Path": "/projects/alpha/roles/owner", "X-GoModel-Labels": "project:alpha,role:owner",
    "session-id": "trusted-session", "content-length": "2",
  };
  const denied = await send(shim.url, { headers });
  assert.equal(denied.status, 401);
  assert.equal(denied.body, "fixture gateway response");
  assert.equal((await send(shim.url, { headers: { ...headers, authorization: "Bearer synthetic-shim-scoped-key" } })).status, 200);
  assert.deepEqual(seen, [
    [...unattributed, undefined, "2"], [...unattributed, "Bearer synthetic-shim-scoped-key", "2"],
  ]);
});

test("a busy resolver falls back without waiting for its reply or queueing duplicate lookups", timeout, async t => {
  const clock = controlAttributionTime(t);
  const native = nativeFixture(t);
  const post = Worker.prototype.postMessage;
  const held = Promise.withResolvers();
  let holdReply = true;
  const intercept = t.mock.method(Worker.prototype, "postMessage", function (message) {
    if (holdReply) {
      held.resolve({ worker: this, message });
      return;
    }
    // The next lookup can still use a reply just inside its own budget.
    const elapsed = attributionBudgetMs - 1;
    clock.now += elapsed;
    t.mock.timers.tick(elapsed);
    post.call(this, message);
  });
  const shim = await fixture(t, (req, res) => res.end(req.headers[userPath]), native.attribution);
  const first = send(shim.url);
  const { worker, message } = await held.promise;
  const second = send(shim.url);
  clock.now += attributionBudgetMs;
  t.mock.timers.tick(attributionBudgetMs);
  assert.deepEqual((await Promise.all([first, second])).map(response => response.body), [
    unattributed[0], unattributed[0],
  ]);
  assert.equal((await send(shim.url)).body, unattributed[0]);
  assert.equal(intercept.mock.callCount(), 1);
  holdReply = false;
  const late = once(worker, "message");
  post.call(worker, message);
  await late;
  assert.equal((await send(shim.url)).body, writer[0]);
  assert.equal(intercept.mock.callCount(), 2);
});

test("a valid resolver reply at the deadline falls back before the timer callback runs", timeout, async t => {
  const clock = controlAttributionTime(t);
  const native = nativeFixture(t);
  const post = Worker.prototype.postMessage;
  const received = Promise.withResolvers();
  t.mock.method(Worker.prototype, "postMessage", function (message) {
    this.once("message", received.resolve);
    // Advance the monotonic clock while the timeout callback is still pending.
    clock.now += attributionBudgetMs;
    post.call(this, message);
  });
  const shim = await fixture(t, (req, res) => res.end(req.headers[userPath]), native.attribution);
  assert.equal((await send(shim.url)).body, unattributed[0]);
  assert.deepEqual(await received.promise, { project: "alpha", role: "writer", ambiguous: false });
});

test("shutdown while correlation is pending closes the client before dialing the gateway", timeout, async t => {
  controlAttributionTime(t);
  const native = nativeFixture(t);
  const pending = Promise.withResolvers();
  t.mock.method(Worker.prototype, "postMessage", () => pending.resolve());
  let calls = 0;
  const shim = await fixture(t, (_req, res) => { calls++; res.end(); }, native.attribution);
  const { req, reply } = open(shim.url);
  const ended = assert.rejects(reply);
  req.end("{}");
  await pending.promise;
  await shim.close();
  await ended;
  assert.equal(calls, 0);
});

test("only the exact Responses operation and unambiguous credential headers reach the gateway", timeout, async t => {
  let calls = 0;
  const shim = await fixture(t, (_req, res) => { calls++; res.end(); });
  for (const path of [
    "/admin/auth-keys", "/v1/responses", "/shared/prov/other/v1/responses", "/attr/p/a/r/b/prov/codex/v1/responses",
    route + "?provider=other", route + "/..", route.replace("/v1", "%2fv1"), "http://other.invalid" + route,
  ]) assert.equal((await send(shim.url, { path })).status, 400, path);
  const wrongMethod = await send(shim.url, { method: "GET" });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, "POST");
  for (const headers of [
    ["Authorization", "Bearer one", "authorization", "Bearer two", "Content-Length", "2"],
    { authorization: "Bearer one", connection: "authorization" },
    { "x-api-key": "one", connection: "x-api-key" },
  ]) assert.equal((await send(shim.url, { headers })).status, 400);

  const socket = createConnection(new URL(shim.url).port, "127.0.0.1");
  const response = text(socket);
  socket.write(`POST ${route} HTTP/1.1\r\nHost: localhost\r\nmalformed-header\r\n\r\n`);
  assert.match(await response, /^HTTP\/1\.1 400 /);
  assert.equal(calls, 0);
});

test("disconnect during upload aborts the incomplete gateway request", timeout, async t => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const shim = await fixture(t, req => {
    req.once("data", () => started.resolve());
    req.on("error", () => {});
    req.once("close", () => closed.resolve(req.complete));
  });
  const { req, reply } = open(shim.url);
  const ended = assert.rejects(reply);
  req.write("synthetic upload prefix");
  await started.promise;
  req.destroy();
  await ended;
  assert.equal(await closed.promise, false);
});

test("the gateway can deny an incomplete upload without waiting for the caller to finish", timeout, async t => {
  const closed = Promise.withResolvers();
  const shim = await fixture(t, (req, res) => {
    req.on("error", () => {});
    req.socket.once("close", () => closed.resolve(req.complete));
    req.once("data", () => {
      res.writeHead(401, { "www-authenticate": "Bearer" }).end("fixture denial");
    });
  });
  const { req, reply } = open(shim.url);
  req.write("synthetic upload prefix");
  const res = await reply;
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers["www-authenticate"], "Bearer");
  assert.equal(await text(res), "fixture denial");
  assert.equal(await closed.promise, false);
});

test("a successful SSE frame reaches the client while the upload is open", timeout, async t => {
  const prefix = '{"input":"synthetic';
  const suffix = ' upload","stream":true}';
  const frame = 'data: {"type":"response.output_text.delta","delta":"fixture"}\n\n';
  const completion = 'data: {"type":"response.completed"}\n\n';
  let upload;
  let received = "";
  const shim = await fixture(t, (req, res) => {
    upload = req;
    req.setEncoding("utf8");
    req.on("error", () => {});
    req.on("data", chunk => {
      received += chunk;
      if (received.length >= prefix.length && !res.headersSent) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(frame);
      }
    });
    req.once("end", () => res.end(completion));
  });

  const { req, reply } = open(shim.url, { headers: { "content-type": "application/json" } });
  t.after(() => { req.destroy(); });
  req.write(prefix);
  const response = await reply;
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "text/event-stream");
  response.setEncoding("utf8");
  const stream = response[Symbol.asyncIterator]();
  let firstFrame = "";
  while (firstFrame.length < frame.length) {
    const { done, value } = await stream.next();
    assert.equal(done, false, "SSE ended before the first frame");
    firstFrame += value;
  }
  assert.equal(firstFrame, frame);
  assert.equal(req.writableEnded, false);
  assert.equal(req.destroyed, false);
  assert.equal(upload.complete, false);
  assert.equal(received, prefix);
  assert.equal(response.complete, false);

  // Receipt of the first frame releases the upload tail and then the response completion.
  req.end(suffix);
  assert.equal(await text(stream), completion);
  assert.equal(received, prefix + suffix);
  assert.equal(upload.complete, true);
  assert.equal(response.complete, true);
});

for (const mode of ["client disconnect", "shim shutdown"]) {
  test(`${mode} cancels the gateway response after streaming has begun`, timeout, async t => {
    const closed = Promise.withResolvers();
    const shim = await fixture(t, (req, res) => {
      req.resume();
      req.once("end", () => {
        res.once("close", () => closed.resolve(res.writableFinished));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
      });
    });
    const { req, reply } = open(shim.url);
    req.end("{}");
    const res = await reply;
    await once(res, "data");
    res.on("error", () => {});
    if (mode === "client disconnect") res.destroy();
    else {
      const closing = shim.close();
      assert.equal(shim.close(), closing);
      await closing;
    }
    assert.equal(await closed.promise, false);
  });
}

test("an upstream failure yields an empty 502 before headers and a truncated response after headers", timeout, async t => {
  let calls = 0;
  const shim = await fixture(t, (req, res) => {
    calls++;
    if (calls === 1) req.socket.destroy();
    else if (calls === 2) req.socket.end("HTTP/1.1 099 Invalid\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    else {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: partial\n\n", () => setImmediate(() => res.destroy()));
    }
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const failed = await send(shim.url);
    assert.equal(failed.status, 502);
    assert.equal(failed.body, "");
  }
  const { req, reply } = open(shim.url);
  req.end("{}");
  const res = await reply;
  assert.equal(res.statusCode, 200);
  await assert.rejects(text(res));
  assert.equal(res.complete, false);
});

test("an explicit literal loopback origin is required before the shim opens a listener", async () => {
  for (const gomodelUrl of [
    undefined, "http://localhost:8181", "http://0.0.0.0:8181", "http://127.0.0.1:8181/admin", "https://127.0.0.1:8181",
  ]) await assert.rejects(startGoModelAttributionShim({ gomodelUrl }), TypeError);
});

test("native Codex checks its bearer and projection readiness before forwarding", timeout, async t => {
  const { attribution } = nativeFixture(t);
  const key = "synthetic-native-codex";
  let ready = false, checks = 0, forwarded = 0;
  const { url } = await fixture(t, (req, res) => {
    forwarded++;
    assert.equal(req.headers.authorization, "Bearer synthetic-private-relay");
    res.end("fixture");
  }, attribution, {
    shimToken: key, gatewayToken: "synthetic-private-relay",
    resolveProjection(signal) {
      assert.equal(signal.aborted, false);
      checks++;
      return ready ? { project: "alpha", role: "writer", ambiguous: false } : undefined;
    },
  });
  assert.equal((await send(url)).status, 401);
  assert.equal(checks, 0);
  const headers = { authorization: "Bearer " + key };
  assert.equal((await send(url, { headers })).status, 503);
  assert.equal(checks, 1);
  assert.equal(forwarded, 0);
  ready = true;
  assert.equal((await send(url, { headers })).status, 200);
  assert.equal(forwarded, 1);
});
