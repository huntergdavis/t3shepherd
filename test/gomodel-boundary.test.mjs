import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createGoModelBoundary } from "../lib/gomodel-boundary.mjs";

const inferenceToken = "synthetic-inference-token";
const deskToken = "synthetic-desk-reader-token";
const model = "openai/fixture-model";
const chat = { model, messages: [{ role: "user", content: "fixture" }] };
const attribution = { project: "Fixture-Alpha", role: "Worker", provider: "OpenAI", vmodel: "shepherd/worker" };
const scope = "/projects/fixture-alpha";
const spoof = {
  "X-GoModel-User-Path": "/projects/fixture-beta",
  "X-GoModel-Labels": "role:owner",
  "X-LiteLLM-Tags": "role:owner",
};

async function fixture(t, overrides = {}) {
  const calls = [];
  const handler = createGoModelBoundary({
    inferenceToken, deskToken, model, attribution, deskProject: "Fixture-Alpha",
    infer: async (input) => {
      calls.push({ infer: input });
      return { status: 200, body: { choices: [] } };
    },
    readUsage: async (...args) => {
      calls.push({ readUsage: args });
      return { status: 200, body: { user_path: scope, usage: { total_requests: 1 }, budgets: ["private fixture"] } };
    },
    ...overrides,
  });
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function call(path, token, options = {}) {
    const { method = "GET", headers = {}, body } = options;
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method, headers: {
        ...headers,
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(3200),
    });
    return { status: response.status, body: await response.json() };
  }
  return { call, calls };
}

test("inference sends only the trusted scope and declared non-streaming model", async t => {
  const { calls, call } = await fixture(t);
  const response = await call("/v1/chat/completions", inferenceToken, { method: "POST", headers: spoof, body: chat });
  assert.deepEqual(response, { status: 200, body: { choices: [] } });
  assert.deepEqual(calls, [{ infer: {
    headers: {
      "X-GoModel-User-Path": scope + "/roles/worker",
      "X-GoModel-Labels": "project:fixture-alpha,role:worker,provider:openai,vmodel:shepherd/worker",
    },
    body: chat,
  } }]);
});

test("inference rejects caller model, tag metadata, unsupported shapes and large requests", async t => {
  const { calls, call } = await fixture(t);
  for (const body of [
    { ...chat, model: "openai/other-model" },
    { ...chat, metadata: { tags: ["role:owner"] } },
    { ...chat, messages: [{ ...chat.messages[0], name: "spoofed-actor" }] },
    { ...chat, stream: true },
    { ...chat, messages: [{ role: "tool", content: "fixture" }] },
    { ...chat, messages: [{ role: "user", content: "a".repeat(65_536) }] },
  ]) {
    assert.equal((await call("/v1/chat/completions", inferenceToken, { method: "POST", body })).status, 400);
  }
  assert.deepEqual(calls, []);
});

test("exact method, path and credential allowlist denies gateway, usage and cross-role routes", async t => {
  const { calls, call } = await fixture(t);
  for (const [path, method, token] of [
    ["/usage", "GET", undefined],
    ["/usage", "GET", inferenceToken],
    ["/usage", "POST", deskToken],
    ["/usage?user_path=/projects/fixture-beta", "GET", deskToken],
    ["/v1/usage", "GET", inferenceToken],
    ["/v1/usage", "GET", deskToken],
    ["/admin/usage/summary", "GET", inferenceToken],
    ["/admin/auth-keys", "POST", deskToken],
    ["/v1/chat/completions", "POST", deskToken],
    ["/v1/chat/completions/", "POST", inferenceToken],
    ["/v1/chat/completions", "GET", inferenceToken],
    ["/v1/chat/completions?user_path=/", "POST", inferenceToken],
    ["/%75sage", "GET", deskToken],
  ]) {
    assert.deepEqual(await call(path, token, { method, headers: spoof }), { status: 403, body: { error: "denied" } });
  }
  assert.deepEqual(calls, []);
});

test("Desk receives only the fixed-scope projection without relaying caller data", async t => {
  const { calls, call } = await fixture(t);
  assert.deepEqual(await call("/usage", deskToken, { headers: spoof }), {
    status: 200, body: { scope, requests: 1 },
  });
  assert.deepEqual(calls, [{ readUsage: [] }]);
});

test("a mismatched backend scope or failure is withheld", async t => {
  const { call } = await fixture(t, {
    infer: async () => { throw new Error("private fixture diagnostics"); },
    readUsage: async () => ({ status: 200, body: { user_path: "/", usage: { total_requests: 100 } } }),
  });
  assert.deepEqual(await call("/usage", deskToken), { status: 502, body: { error: "usage unavailable" } });
  assert.deepEqual(await call("/v1/chat/completions", inferenceToken, { method: "POST", body: chat }),
    { status: 502, body: { error: "gateway unavailable" } });
});

test("a shared frontend credential or missing trusted scope fails at construction", () => {
  const config = { inferenceToken, deskToken, model, attribution, deskProject: "fixture-alpha", infer() {}, readUsage() {} };
  assert.throws(() => createGoModelBoundary({ ...config, deskToken: inferenceToken }), /Distinct/);
  assert.throws(() => createGoModelBoundary({ ...config, attribution: { role: "worker" } }), /Explicit/);
  assert.throws(() => createGoModelBoundary({ ...config, deskProject: "../fixture" }), /slug/);
});
