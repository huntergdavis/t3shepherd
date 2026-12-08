import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startGoModelAttributionShim } from "../lib/gomodel-attribution-shim.mjs";
import { piLaneFixture } from "./fixtures/gomodel-pi-lane.mjs";

const chat = "/v1/chat/completions";
const basePath = "/attr/p/example/r/writer/prov/pi";
const path = basePath + chat;
const alias = "shepherd/worker";
const providerModel = "opencode-go/fixture-model";
const shimToken = "synthetic-pi-ingress";
const gatewayToken = "synthetic-pi-private-gateway";
const first = 'data: {"choices":[{"delta":{"content":"café"}}]}\r\n\r\n';
const tail = "data: [DONE]\n\n";
const timeout = { timeout: 15_000 };

function config(t) {
  const lane = piLaneFixture(t);
  return { ...lane, pi: { ...lane.config, shimToken, gatewayToken, enabledModels: [alias, providerModel] } };
}

async function listen(t, handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => res.destroy());
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function start(t, origin, pi) {
  const shim = await startGoModelAttributionShim({ gomodelUrl: origin, pi });
  t.after(shim.close);
  return shim;
}

function open(origin, { target = path, method = "POST", headers = {} } = {}) {
  const client = request(origin, { path: target, method, agent: false, headers: {
    authorization: "Bearer " + shimToken, "content-type": "application/json", ...headers,
  } });
  return { client, incoming: once(client, "response").then(([res]) => res) };
}

async function send(origin, options, body = JSON.stringify({ model: alias })) {
  const { client, incoming } = open(origin, options);
  client.end(options?.method === "GET" ? undefined : body);
  const res = await incoming;
  return { status: res.statusCode, headers: res.headers, text: await text(res) };
}

test("Pi pins the lane and relays Chat Completions SSE before upstream EOF", timeout, async t => {
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const calls = [];
  const gateway = await listen(t, async (req, res) => {
    const body = await text(req);
    calls.push({ body, request: `${req.method} ${req.url}`, length: Number(req.headers["content-length"]),
      authorized: req.headers.authorization === "Bearer " + gatewayToken,
      userPath: req.headers["x-gomodel-user-path"], labels: req.headers["x-gomodel-labels"],
      session: req.headers["session-id"], cache: req.headers["cache-control"],
      callerClaims: "x-t3-run-id" in req.headers || "x-forwarded-host" in req.headers,
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(first);
    await release.promise;
    res.end(tail);
  });
  const { pi } = config(t);
  const shim = await start(t, gateway.url, pi);
  assert.equal(shim.piBaseUrl, shim.url + basePath + "/v1");
  const { client, incoming } = open(shim.url, { headers: {
    "x-gomodel-user-path": "/projects/spoof/roles/owner", "x-gomodel-labels": "project:spoof",
    "x-t3-run-id": "other-pi-thread", "x-forwarded-host": "fixture.invalid",
    "session-id": "fixture-session", "cache-control": "no-cache",
  } });
  const body = JSON.stringify({
    model: providerModel, messages: [{ role: "user", content: "café" + "x".repeat(1024 * 1024) }],
    stream: true, max_completion_tokens: 64, store: false, stream_options: { include_usage: true },
  });
  // A large integer in a tool schema must survive request inspection.
  const wireBody = body.slice(0, -1) + ',"tools":[{"function":{"parameters":{"maximum":9007199254740993}}}]}';
  client.end(wireBody);
  const response = await incoming;
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "text/event-stream");
  response.setEncoding("utf8");
  const chunks = response[Symbol.asyncIterator]();
  let firstFrame = "";
  while (!firstFrame.endsWith("\r\n\r\n")) {
    const { done, value } = await chunks.next();
    assert.equal(done, false);
    firstFrame += value;
  }
  assert.equal(firstFrame, first);
  assert.equal(response.complete, false);
  release.resolve();
  let terminal = "";
  for await (const chunk of chunks) terminal += chunk;
  assert.equal(terminal, tail);
  assert.equal(response.complete, true);
  assert.deepEqual(calls, [{
    body: wireBody, request: "POST " + chat, length: Buffer.byteLength(wireBody), authorized: true,
    userPath: "/projects/example/roles/writer", labels: "project:example,role:writer,provider:pi",
    session: "fixture-session", cache: "no-cache", callerClaims: false,
  }]);
});

test("staged Pi gets visible SSE early and receives DONE only after gateway EOF", timeout, async t => {
  for (const complete of [true, false]) {
    await t.test(complete ? "clean EOF" : "truncated HTTP", async t => {
      const marker = "data: [DONE]\r\n\r\n";
      const receivedText = Promise.withResolvers();
      const receivedDone = Promise.withResolvers();
      const gateway = await listen(t, async (req, res) => {
        await text(req);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(first);
        await receivedText.promise;
        res.write(marker.slice(0, 9));
        res.write(marker.slice(9));
        await Promise.race([receivedDone.promise, delay(100)]);
        if (complete) res.end();
        else res.destroy();
      });
      const { pi } = config(t);
      const shim = await start(t, gateway.url, { ...pi, admit: () => true });
      const { client, incoming } = open(shim.url);
      client.end(JSON.stringify({ model: alias, stream: true }));
      const response = await incoming;
      let wire = "";
      response.on("data", chunk => {
        wire += chunk;
        if (wire.startsWith(first)) receivedText.resolve();
        if (wire.includes(marker)) receivedDone.resolve();
      });
      if (complete) {
        await once(response, "end");
        assert.equal(wire, first + marker);
        assert.equal(response.complete, true);
      } else {
        const [error] = await once(response, "error");
        assert.equal(error.code, "ECONNRESET");
        assert.equal(wire, first);
      }
    });
  }
});

test("Pi denies alternate paths, credentials and model selectors before connecting to GoModel", timeout, async t => {
  let connections = 0;
  const gateway = await listen(t, (_req, res) => res.end());
  gateway.server.on("connection", () => { connections++; });
  const { pi } = config(t);
  const shim = await start(t, gateway.url, pi);
  for (const target of [
    basePath + "/v1/models", basePath + "/v1/responses", basePath + "/v1/usage", "/v1/usage",
    "/admin/auth-keys", chat, "/shared/prov/codex/v1/responses", path + "?extra=1", path + "/",
    path.replace("/writer/", "/reviewer/"), path.replace("/writer/", "/%77riter/"),
  ]) {
    assert.equal((await send(shim.url, { target, method: target.endsWith("models") ? "GET" : "POST" })).status, 400, target);
  }
  const get = await send(shim.url, { method: "GET" });
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, "POST");
  for (const headers of [
    { authorization: "" }, { authorization: "Bearer " + gatewayToken }, { "x-api-key": shimToken },
  ]) {
    assert.equal((await send(shim.url, { headers })).status, 401);
  }
  for (const headers of [
    { authorization: ["Bearer " + shimToken, "Bearer " + gatewayToken] }, { connection: "authorization" },
  ]) {
    assert.equal((await send(shim.url, { headers })).status, 400);
  }
  for (const model of ["shepherd/decision", "openai/fixture-worker", "opencode-go/fixture-model-extra", "Shepherd/worker"]) {
    assert.equal((await send(shim.url, {}, JSON.stringify({ model }))).status, 403);
  }
  for (const body of ["{", "{}", '{"model":null}', '{"model":"shepherd/worker","Model":"openai/fixture-worker"}',
    Buffer.from([0xff])]) {
    assert.equal((await send(shim.url, {}, body)).status, 400);
  }
  assert.equal((await send(shim.url, {}, '{"model":"shepherd/worker","model":"openai/fixture-worker"}')).status, 403);
  assert.equal((await send(shim.url, { headers: { "content-encoding": "gzip" } })).status, 415);
  assert.equal((await send(shim.url, {}, Buffer.alloc(1024 * 1024 + 1, 32))).status, 400);

  const oversized = open(shim.url, { headers: { "transfer-encoding": "chunked" } });
  oversized.client.write(Buffer.alloc(1024 * 1024, 32));
  oversized.client.end(" ");
  const response = await oversized.incoming;
  assert.equal(response.statusCode, 400);
  await text(response);

  const partial = open(shim.url, { headers: { expect: "100-continue", "content-length": "64" } });
  const ready = once(partial.client, "continue");
  partial.client.flushHeaders();
  await ready;
  await new Promise(resolve => partial.client.write('{"model":"shepherd/worker"', resolve));
  partial.client.destroy();
  await assert.rejects(partial.incoming, { code: "ECONNRESET" });
  assert.equal(connections, 0);
});

test("Pi relays gateway denials and returns an error for a redirect", timeout, async t => {
  const calls = [];
  const gateway = await listen(t, async (req, res) => {
    calls.push(await text(req));
    if (calls.length === 1) res.writeHead(403, { "content-type": "application/json" }).end('{"error":"fixture denied"}');
    else res.writeHead(307, { location: "/admin/auth-keys" }).end();
  });
  const { pi } = config(t);
  const shim = await start(t, gateway.url, pi);
  const denied = await send(shim.url, {}, '{"model":"other-model","model":"shepherd/worker"}');
  assert.equal(denied.status, 403);
  assert.equal(denied.text, '{"error":"fixture denied"}');
  const redirected = await send(shim.url);
  assert.equal(redirected.status, 502);
  assert.equal(redirected.headers.location, undefined);
  assert.deepEqual(calls, ['{"model":"shepherd/worker"}', '{"model":"shepherd/worker"}']);
});

test("Pi client abort and shim shutdown close active gateway SSE streams", timeout, async t => {
  for (const stop of ["client", "shim"]) {
    const closed = Promise.withResolvers();
    const gateway = await listen(t, async (req, res) => {
      await text(req);
      res.once("close", () => closed.resolve(res.writableFinished));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(first);
    });
    const { pi } = config(t);
    const shim = await start(t, gateway.url, pi);
    const { client, incoming } = open(shim.url);
    client.end(JSON.stringify({ model: alias, stream: true }));
    const response = await incoming;
    response.on("error", () => {});
    await once(response, "data");
    if (stop === "client") response.destroy();
    else await shim.close();
    assert.equal(await closed.promise, false, stop);
  }
});

test("Pi opt-in requires an explicit loopback gateway, distinct bearers and one Pilot Pi lane", timeout, async t => {
  const { pi, addLane } = config(t);
  const gateway = await listen(t, (_req, res) => res.end());
  const options = { gomodelUrl: gateway.url, pi };
  const defaultShim = await start(t, gateway.url);
  assert.equal(defaultShim.piBaseUrl, undefined);
  assert.equal((await send(defaultShim.url)).status, 400);
  await assert.rejects(startGoModelAttributionShim({ ...options, gomodelUrl: "http://localhost:8080" }), /literal loopback/);
  await assert.rejects(startGoModelAttributionShim({ ...options, attribution: {} }), /one provider/);
  await assert.rejects(startGoModelAttributionShim({ ...options, claude: {} }), /one provider/);
  await assert.rejects(startGoModelAttributionShim({ ...options, pi: { ...pi, gatewayToken: shimToken } }), /distinct/);
  for (const enabledModels of [[], ["opencode-go/"], ["opencode-go/*"], ["shepherd/decision"]]) {
    await assert.rejects(startGoModelAttributionShim({ ...options, pi: { ...pi, enabledModels } }), /exact enabled/);
  }
  await assert.rejects(startGoModelAttributionShim({ ...options, pi: { ...pi, environmentId: "other" } }), /one Pilot Pi lane/);
  addLane("duplicate-writer-thread", "Writer");
  await assert.rejects(startGoModelAttributionShim(options), /one Pilot Pi lane/);
});
