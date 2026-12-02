import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createGoModelBoundary, decisionsRoute } from "../lib/gomodel-boundary.mjs";
import { qualifyThenRemoveScratch, startQualification, stopQualification } from "../scripts/gomodel-qualification-runtime.mjs";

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
    { ...chat, stream: "true" },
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

test("forced PID-namespace teardown reaps a stand-in in a separate process group", async t => {
  if (process.platform !== "linux") return t.skip("requires Linux PID namespaces");
  const probe = spawnSync("/usr/bin/unshare", ["--map-root-user", "--net", "--pid", "--kill-child", "/usr/bin/true"],
    { encoding: "utf8", timeout: 3000 });
  if (probe.error?.code === "ENOENT" || /Operation not permitted|Permission denied/.test(probe.stderr ?? "")) {
    return t.skip("unprivileged Linux namespaces unavailable");
  }
  assert.equal(probe.status, 0);
  const descendant = 'read -r host_pid rest < /proc/self/stat; printf "%s\\n" "$host_pid"; exec /usr/bin/sleep 300';
  const worker = 'test "$$" = 1 || exit 2; /usr/bin/setsid /bin/sh -c "$1" & wait';
  const launcher = startQualification(["/bin/sh", "-c", worker, "stand-in", descendant],
    { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(launcher, "exit");
  try {
    const [buffer] = await Promise.race([
      once(launcher.stdout, "data", { signal: AbortSignal.timeout(10000) }),
      exited.then(() => { throw new Error("stand-in exited before readiness"); }),
    ]);
    const pid = buffer.toString().trim();
    assert.match(pid, /^[1-9][0-9]*$/);
    await lstat("/proc/" + pid);
    assert.equal(await stopQualification(launcher, { graceMs: 30, forceMs: 2500 }), true);
    assert.equal(launcher.signalCode, "SIGKILL");
    await assert.rejects(lstat("/proc/" + pid), { code: "ENOENT" });
  } finally {
    // Emergency cleanup applies only to this test's private namespace group.
    if (launcher.exitCode === null && launcher.signalCode === null) {
      await stopQualification(launcher, { graceMs: 0, forceMs: 2500 });
    }
  }
});

test("unconfirmed teardown retains scratch and withholds successful evidence", async t => {
  const run = await mkdtemp(join(tmpdir(), "gomodel-teardown-test-"));
  t.after(() => rm(run, { recursive: true, force: true }));
  await assert.rejects(qualifyThenRemoveScratch(run, async () => {
    throw new Error("Qualification process-tree exit could not be confirmed");
  }), /exit could not be confirmed/);
  assert.equal((await lstat(run)).isDirectory(), true);
  assert.deepEqual(await qualifyThenRemoveScratch(run, async () => ({ processTreeExitConfirmed: true })),
    { processTreeExitConfirmed: true });
  await assert.rejects(lstat(run), { code: "ENOENT" });
});

test("environment proxy receives no traffic from direct qualification transport", async t => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) return t.skip("Node lacks --use-env-proxy");
  let proxyHits = 0;
  const proxy = createServer((_req, res) => { proxyHits++; res.writeHead(502).end(); });
  proxy.on("connect", (_req, socket) => {
    proxyHits++;
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  const target = createServer((_req, res) => res.end('{"direct":true}'));
  for (const server of [proxy, target]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
  }
  const proxyUrl = "http://127.0.0.1:" + proxy.address().port;
  const fixtureUrl = "http://127.0.0.1:" + target.address().port;
  const binary = process.env.GOMODEL_QUALIFICATION_BINARY;
  const directModule = new URL("../scripts/gomodel-qualification-runtime.mjs", import.meta.url);
  const args = binary ? [fileURLToPath(new URL("../scripts/qualify-gomodel-boundary.mjs", import.meta.url)), binary] :
    ["--input-type=module", "--eval",
      `import {requestLoopbackJson} from ${JSON.stringify(directModule.href)};
      console.log(JSON.stringify(await requestLoopbackJson(${JSON.stringify(fixtureUrl)})));`];
  async function runWithProxy(args) {
    const child = spawn(process.execPath, ["--use-env-proxy", ...args], {
      env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: "" },
      stdio: ["ignore", "pipe", "pipe"], signal: AbortSignal.timeout(30_000),
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", part => { stdout += part; });
    child.stderr.on("data", part => { stderr += part; });
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr);
    return stdout;
  }
  // Verify that Node actually consults the local proxy under these settings.
  await runWithProxy(["--input-type=module", "--eval",
    `await fetch(${JSON.stringify(fixtureUrl)}, {signal: AbortSignal.timeout(3200)}).catch(() => {});`]);
  assert.ok(proxyHits > 0, "the environment-configured global client must hit the disposable proxy");
  proxyHits = 0;
  const stdout = await runWithProxy(args);
  assert.equal(proxyHits, 0);
  const result = JSON.parse(stdout);
  if (binary) {
    for (const field of ["syntheticHttpsEgress", "processTreeExitConfirmed", "placeholderAuthVerified",
      "incrementalStream", "clientAbortClosedUpstream", "idleStallClosedUpstream", "redirectRejected",
      "credentialEchoAndErrorsRejected", "streamCredentialEchoRejected", "persistedCredentialAbsent",
      "decisionKeyCrossUseDenied", "decisionUpstreamFailureSanitized"]) {
      assert.equal(result[field], true, field);
    }
    assert.equal(result.decisionSystemOnePath, "/zen/go/v1/systemone");
    assert.equal(result.decisionPredicateProbability, 0.75);
  } else {
    assert.deepEqual(result, { status: 200, body: { direct: true } });
  }
  t.diagnostic("Local proxy saw zero HTTP requests and zero CONNECTs");
});

test("Chat Completions streams frames as they arrive and retains trusted attribution", async t => {
  const { promise: firstRead, resolve } = Promise.withResolvers();
  const first = 'data: {"delta":"first"}\n\n';
  const last = "data: [DONE]\n\n";
  const handler = createGoModelBoundary({
    inferenceToken, deskToken, model, attribution, deskProject: "fixture-alpha",
    async infer({ headers, body }) {
      assert.equal(body.stream, true);
      assert.equal(headers["X-GoModel-User-Path"], scope + "/roles/worker");
      async function* frames() {
        yield first;
        await firstRead;
        yield last;
      }
      return { type: "text/event-stream", body: frames() };
    },
    readUsage() {},
  });
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { resolve(); server.closeAllConnections(); server.close(); });
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/v1/chat/completions", {
    method: "POST", headers: { ...spoof, Authorization: "Bearer " + inferenceToken, "Content-Type": "application/json" },
    body: JSON.stringify({ ...chat, stream: true }), signal: AbortSignal.timeout(3200),
  });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), first);
  resolve();
  assert.equal(Buffer.from((await reader.read()).value).toString(), last);
  assert.equal((await reader.read()).done, true);
});

test("Decisions allows only the distinct token and one text predicate under trusted scope", async t => {
  const token = "synthetic-decision-router-token";
  const body = { model: "shepherd/decision", input: "Synthetic ticket.",
    questions: [{ name: "urgent", type: "predicate", instructions: "Is this urgent?" }] };
  const answer = { name: "urgent", type: "predicate", probability: 0.75 };
  const seen = [];
  const { call } = await fixture(t, {
    decision: {
      token,
      async invoke(input) {
        seen.push(input);
        return { status: 200, body: { answers: [answer] } };
      },
    },
  });
  const post = (path, credential, payload) => call(path, credential, { method: "POST", headers: spoof, body: payload });
  for (const wrong of [inferenceToken, deskToken]) {
    assert.equal((await post(decisionsRoute, wrong, body)).status, 403);
  }
  for (const path of ["/v1/systemone", "/v1/chat/completions", decisionsRoute + "?x=1", "/admin/auth-keys"]) {
    assert.equal((await post(path, token, body)).status, 403);
  }
  assert.equal((await call("/usage", token)).status, 403);
  for (const invalid of [
    { ...body, model: "opencode-decisions/gpt-6-luna-decision" },
    { ...body, input: [{ type: "input_image" }] },
    { ...body, stream: true },
    { ...body, metadata: { tags: ["role:owner"] } },
    { ...body, questions: [{ ...body.questions[0], type: "choice" }] },
  ]) assert.equal((await post(decisionsRoute, token, invalid)).status, 400);
  assert.deepEqual(seen, []);
  assert.deepEqual(await post(decisionsRoute, token, body), { status: 200, body: { answers: [answer] } });
  assert.deepEqual(seen, [{
    body, headers: {
      "X-GoModel-User-Path": scope + "/roles/decision-router",
      "X-GoModel-Labels": "project:fixture-alpha,role:decision-router,provider:opencode-decisions,vmodel:shepherd/decision",
    },
  }]);
});
