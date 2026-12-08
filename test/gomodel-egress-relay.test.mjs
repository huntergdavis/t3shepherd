import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { appendFile } from "node:fs/promises";
import { startClaudeAuthConnect, startClaudeAuthRelay } from "../scripts/gomodel-claude-native-auth.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatRoute, createFixtureClaudeStageEgress, createFixtureEgress, createFixturePiStageEgress, selectDialAddress, piOpencodePath, systemOneRoute, systemOneUpstreamPath } from "../lib/gomodel-egress-relay.mjs";

import { createPiStageRelay } from "../lib/gomodel-pi-stage-relay.mjs";
import { piUpstreamDiagnostic } from "../lib/gomodel-pi-diagnostics.mjs";
import { createClaudeMessagesGate } from "../lib/gomodel-claude-stage.mjs";
import { createQualificationPeer } from "../scripts/gomodel-qualification-ipc.mjs";

const credential = "synthetic-egress-provider-secret";
const sessionId = "019524cc-6c31-7000-8000-0123456789ab";
const permit = { requestId: "request", runId: "run", attemptId: "attempt", sessionId };
const address = (value, family) => ({ address: value, family });

test("DNS validates every result and selects only one checked IPv4 or IPv6 address", () => {
  const v4 = address("8.8.8.8", 4), v6 = address("2606:4700:4700::1111", 6);
  assert.deepEqual(selectDialAddress([v4, v6]), v4);
  assert.deepEqual(selectDialAddress([v6, v4]), v6);
  for (const denied of [
    address("127.0.0.1", 4), address("10.1.0.2", 4), address("172.16.0.2", 4),
    address("192.168.0.2", 4), address("100.64.0.2", 4), address("169.254.169.254", 4),
    address("224.0.0.1", 4), address("::1", 6), address("fc00::1", 6), address("fe80::1", 6),
    address("::ffff:127.0.0.1", 6), address("::ffff:8.8.8.8", 6), address("64:ff9b::808:808", 6),
    address("2001:db8::1", 6), address("2002:7f00:1::", 6), address("2606:4700::1", 4),
  ]) {
    assert.throws(() => selectDialAddress([v4, denied]), /unavailable/);
    assert.throws(() => selectDialAddress([denied, v6]), /unavailable/);
  }
  assert.throws(() => selectDialAddress([]), /unavailable/);
});

async function fixture(t, ip, name = "fixture-upstream.invalid", captureHeaders = false) {
  const dir = await mkdtemp(join(tmpdir(), "gomodel-tls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = join(dir, "key"), certPath = join(dir, "cert");
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=Synthetic", "-addext", "subjectAltName=DNS:" + name,
    "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
  const cert = await readFile(certPath), key = await readFile(keyPath);
  const calls = [];
  const server = createServer({ cert, key }, async (req, res) => {
    calls.push({ path: req.url, authorization: req.headers.authorization, ip: req.socket.localAddress,
      ...(captureHeaders && { method: req.method, headers: req.headers }) });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { scenario } = JSON.parse(Buffer.concat(chunks));
    if (scenario === "claude-oauth" || scenario === "claude-oauth-reflection") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "request-id": "req_fixture_oauth" });
      if (scenario === "claude-oauth-reflection") {
        const token = req.headers.authorization.slice("Bearer ".length);
        res.write("event: content_block_delta\ndata: " + JSON.stringify({ text: "x".repeat(70 * 1024) + token }) + "\n\n");
      }
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      return;
    }
    if (scenario === "claude") {
      assert.equal(req.headers["x-api-key"], credential);
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers["anthropic-version"], "2023-06-01");
      assert.equal(req.headers["anthropic-beta"], "prompt-caching-2024-07-31");
      res.writeHead(200, { "Content-Type": "text/event-stream", "request-id": "req_fixture_claude" });
      res.write("event: content_block_delta\ndata: " + JSON.stringify({ delta: { text: "x".repeat(70 * 1024) } }) + "\n\n");
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      return;
    }
    if (["pi-clean", "pi-trailing", "pi-missing", "pi-credential", "pi-session"].includes(scenario)) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const id = scenario === "pi-credential" ? credential :
        scenario === "pi-session" ? req.headers["x-opencode-session"] : "completion";
      res.write("data: " + JSON.stringify({ id }) + "\n\n");
      if (scenario !== "pi-missing") res.write("data: [DONE]\n\n");
      res.end(scenario === "pi-trailing" ? "data: {}\n\n" : undefined);
      return;
    }
    if (scenario === "pi-shapes") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const value of [
        { choices: [{ delta: { content: "private visible", reasoning_content: "private reasoning" } }] },
        { choices: [{ delta: { tool_calls: [{ id: "private tool" }] } }] },
        { choices: [{ delta: {}, finish_reason: "private finish" }] },
        { usage: { total_tokens: 10 } },
      ]) res.write("data: " + JSON.stringify(value) + "\n\n");
      res.end("data: [DONE]\n\n");
      return;
    }
    if (scenario?.startsWith("pi-usage-")) {
      const complete = { prompt_tokens: 0, completion_tokens: 1_048_576,
        completion_tokens_details: { reasoning_tokens: 0, extra: "private details" }, id: "private id" };
      const samples = {
        "pi-usage-repeated": [complete, complete],
        "pi-usage-conflict": [{ prompt_tokens: 38 }, { completion_tokens: 16 }, complete],
        "pi-usage-invalid": [{ prompt_tokens: -1, completion_tokens: "16", completion_tokens_details: { reasoning_tokens: 0 } },
          { prompt_tokens: 1_048_577, completion_tokens: 1.5 }, { completion_tokens: 16, completion_tokens_details: { reasoning_tokens: 17 } }],
      };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (scenario === "pi-usage-deep") {
        const metadata = "[".repeat(6000) + '{"usage":{"prompt_tokens":99}}' + "]".repeat(6000);
        res.end('data: {"metadata":' + metadata + ',"usage":{"prompt_tokens":16}}\n\ndata: [DONE]\n\n');
        return;
      }
      if (scenario === "pi-usage-wire-rounding") {
        res.end('data: {"usage":{"prompt_tokens":1048576.00000000001,"completion_tokens":1.6e1,"completion_tokens_details":{"reasoning_tokens":1e-999}}}\n\ndata: [DONE]\n\n');
        return;
      }
      if (scenario === "pi-usage-signed-zero") {
        res.end('data: {"usage":{"prompt_tokens":0}}\n\ndata: {"usage":{"prompt_tokens":-0}}\n\ndata: [DONE]\n\n');
        return;
      }
      for (const usage of samples[scenario]) res.write("data: " + JSON.stringify({ usage }) + "\n\n");
      res.end("data: [DONE]\n\n");
      return;
    }
    if (scenario === "pi-malformed-type") {
      res.writeHead(200, { "Content-Type": "application/private; invalid=" }).end(credential);
      return;
    }
    if (scenario?.startsWith("pi-error-")) {
      const error = { type: "invalid_request_error", code: "unsupported_parameter", param: "max_tokens",
        message: "private body " + credential + " " + req.headers["x-opencode-session"] };
      const media = {
        "pi-error-json": "application/json", "pi-error-other-json": "application/private+json",
        "pi-error-html": "text/html", "pi-error-multiple": ["text/html", "application/json"],
      };
      res.writeHead(scenario === "pi-error-server" ? 500 : 400, {
        "Content-Type": media[scenario] ?? "application/problem+json; charset=utf-8", "X-Private": credential,
      });
      if (scenario === "pi-error-drip") {
        res.write('{"error":');
        const drip = setInterval(() => res.write(" "), 25);
        res.once("close", () => clearInterval(drip));
        return;
      }
      if (scenario === "pi-error-json") {
        return res.end(JSON.stringify({ title: credential, detail: credential, status: 400, [credential]: error }));
      }
      if (scenario === "pi-error-other-json") return res.end(JSON.stringify([credential, error]));
      if (scenario === "pi-error-html" || scenario === "pi-error-multiple") return res.end(credential);
      if (scenario === "pi-error-malformed") return res.end('{"error":' + credential);
      if (scenario === "pi-error-missing-envelope") return res.end("{}");
      if (scenario === "pi-error-null") return res.end('{"error":null}');
      if (scenario === "pi-error-array") return res.end('{"error":[]}');
      if (scenario === "pi-error-string") return res.end(JSON.stringify({ error: credential }));
      if (scenario === "pi-error-empty-object") return res.end('{"error":{}}');
      if (scenario === "pi-error-oversized") error.message += "x".repeat(9000);
      if (scenario === "pi-error-unknown") {
        Object.assign(error, { type: credential, code: "private-code", param: { value: credential } });
      }
      res.end(JSON.stringify({ error }));
      return;
    }
    if (scenario === "pi-idle") return;
    if (scenario === "pi-reset") {
      req.socket.destroy();
      return;
    }
    if (scenario === "pi-media") {
      res.writeHead(200, { "Content-Type": ['text/plain; sentinel=private', 'application/private'] }).end(credential);
      return;
    }
    if (scenario === "redirect") {
      res.writeHead(302, { Location: "/somewhere-else" }).end(credential);
      return;
    }
    if (scenario === "rate_limit") {
      res.writeHead(429, { "Content-Type": "text/plain" }).end(credential);
      return;
    }
    if (scenario === "bad_type") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end(credential);
      return;
    }
    if (scenario === "missing_type") {
      res.writeHead(200).end('data: {"type":"response.created"}\n\n');
      return;
    }
    if (scenario === "bad_json") {
      res.writeHead(200, { "Content-Type": "application/json" }).end("{broken");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(scenario === "echo" ? JSON.stringify({ output: credential }) : '{"ok":true}');
  });
  server.listen(0, ip);
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { cert, port: server.address().port, calls };
}

async function consume(stream) {
  let data = "";
  for await (const chunk of stream.body) data += chunk;
  return data;
}

test("fixed route and hostname, credential injection, no redirect and no address fallback", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const connect = createFixtureEgress({ ca: cert, port, credential });
  await assert.rejects(connect("GET", chatRoute, {}), /unavailable/);
  await assert.rejects(connect("POST", chatRoute + "?extra=1", {}), /unavailable/);
  await assert.rejects(connect("POST", "https://other.invalid" + chatRoute, {}), /unavailable/);
  await assert.rejects(createFixtureEgress({ ca: cert, port, credential, family: 6 })("POST", chatRoute, {}), /unavailable/);
  assert.deepEqual(calls, []);
  assert.equal(await consume(await connect("POST", chatRoute, {})), '{"ok":true}');
  await assert.rejects(connect("POST", chatRoute, { scenario: "redirect" }), /unavailable/);
  await assert.rejects(connect("POST", chatRoute, { scenario: "missing_type", stream: true }), /unavailable/);
  await assert.rejects(consume(await connect("POST", chatRoute, { scenario: "echo" })), /unavailable/);
  assert.deepEqual(calls, Array.from({ length: 4 }, () =>
    ({ path: chatRoute, authorization: "Bearer " + credential, ip: "127.0.0.1" })));
});

test("explicit IPv6 fixture dials IPv6 while verifying the fixed TLS name", async t => {
  let endpoint;
  try { endpoint = await fixture(t, "::1"); }
  catch (error) {
    if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") return t.skip("IPv6 loopback unavailable");
    throw error;
  }
  const open = createFixtureEgress({ ca: endpoint.cert, port: endpoint.port, credential, family: 6 });
  assert.equal(await consume(await open("POST", chatRoute, {})), '{"ok":true}');
  assert.equal(endpoint.calls[0].ip, "::1");
});

const relayModule = new URL("../lib/gomodel-egress-relay.mjs", import.meta.url).href;

async function isolated(source, env = {}) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", source], {
    env: { PATH: process.env.PATH, ...env },
    signal: AbortSignal.timeout(15_000),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", part => { stdout += part; });
  child.stderr.on("data", part => { stderr += part; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout);
}

test("relay rejects an untrusted CA and a trusted wrong hostname under ambient TLS override", async t => {
  const trusted = await fixture(t, "127.0.0.1");
  const other = await fixture(t, "127.0.0.1");
  const wrongName = await fixture(t, "127.0.0.1", "wrong-name.invalid");
  const cases = [
    { port: trusted.port, ca: trusted.cert },
    { port: other.port, ca: trusted.cert },
    { port: wrongName.port, ca: wrongName.cert },
  ].map(({ ca, ...entry }) => ({ ...entry, ca: ca.toString("base64") }));
  const result = await isolated(`
    import assert from "node:assert/strict";
    import { chatRoute, createFixtureEgress } from ${JSON.stringify(relayModule)};
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, "0");
    const results = [];
    for (const { port, ca } of ${JSON.stringify(cases)}) {
      const open = createFixtureEgress({ port, ca: Buffer.from(ca, "base64"), credential: ${JSON.stringify(credential)} });
      try {
        const response = await open("POST", chatRoute, {});
        for await (const _ of response.body) {}
        results.push("accepted");
      } catch { results.push("rejected"); }
    }
    console.log(JSON.stringify(results));
  `, { NODE_TLS_REJECT_UNAUTHORIZED: "0" });
  assert.deepEqual(result, ["accepted", "rejected", "rejected"]);
  assert.equal(trusted.calls.length, 1);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(wrongName.calls, []);
});

test("each fixed origin resolves once and dials only the validated address", async () => {
  const result = await isolated(`
    import assert from "node:assert/strict";
    import { createRequire, syncBuiltinESMExports } from "node:module";
    const require = createRequire(import.meta.url);
    let answers, hostname, lookups = 0;
    const dials = [];
    require("node:dns/promises").lookup = async (host, options) => {
      assert.equal(host, hostname);
      assert.deepEqual(options, { all: true, order: "verbatim" });
      lookups++;
      return answers;
    };
    require("node:tls").connect = options => {
      dials.push({ host: options.host, family: options.family, port: options.port, servername: options.servername,
        fallback: options.autoSelectFamily, verified: options.rejectUnauthorized });
      throw new Error("synthetic terminal dial failure");
    };
    syncBuiltinESMExports();
    const { chatRoute, createOpenAiEgress, systemOneRoute, createSystemOneEgress } = await import(${JSON.stringify(relayModule)});
    const ipv4 = { address: "8.8.8.8", family: 4 };
    const ipv6 = { address: "2606:4700:4700::1111", family: 6 };
    for (const [host, route, create] of [
      ["api.openai.com", chatRoute, createOpenAiEgress],
      ["opencode.ai", systemOneRoute, createSystemOneEgress],
    ]) {
      hostname = host;
      const open = create(${JSON.stringify(credential)});
      for (const { set, expected } of [
        { set: [ipv4, ipv6], expected: ipv4 },
        { set: [ipv6, ipv4], expected: ipv6 },
        { set: [{ address: "::1", family: 6 }] },
        { set: [ipv4, { address: "127.0.0.1", family: 4 }] },
        { set: [{ address: "10.0.0.1", family: 4 }, ipv6] },
        { set: [] },
      ]) {
        answers = set;
        const before = dials.length, priorLookups = lookups;
        let phase;
        await assert.rejects(open("POST", route, {}, undefined, next => { phase = next; }), /unavailable/);
        assert.equal(phase, expected ? "transport" : "before_connection");
        assert.equal(lookups, priorLookups + 1);
        assert.deepEqual(dials.slice(before), expected ? [{
          host: expected.address, family: expected.family, port: 443, servername: hostname,
          fallback: false, verified: true,
        }] : []);
      }
    }
    console.log(JSON.stringify({ lookups, dials: dials.length }));
  `);
  assert.deepEqual(result, { lookups: 12, dials: 4 });
});

test("System One relay permits one buffered path and maps it to the OpenCode Go prefix", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const open = createFixtureEgress({ ca: cert, port, credential, systemOne: true });
  for (const route of [chatRoute, "/v1/decisions", systemOneUpstreamPath, systemOneRoute + "/permute",
    systemOneRoute + "?scope=/"]) {
    await assert.rejects(open("POST", route, {}), /unavailable/);
  }
  await assert.rejects(open("POST", systemOneRoute, { stream: false }), /unavailable/);
  assert.deepEqual(calls, []);
  assert.equal(await consume(await open("POST", systemOneRoute, {})), '{"ok":true}');
  assert.deepEqual(calls, [{ path: systemOneUpstreamPath, authorization: "Bearer " + credential, ip: "127.0.0.1" }]);
});

test("System One reports only bounded phase and observed numeric status", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const open = createFixtureEgress({ ca: cert, port, credential, systemOne: true });
  for (const [scenario, expectedPhase, expectedStatus] of [
    ["rate_limit", "http_status", 429],
    ["bad_type", "response_headers", 200],
    ["bad_json", "response_body", 200],
    ["echo", "response_body", 200],
    ["ok", "body_validated", 200],
  ]) {
    let phase, status;
    const attempt = async () => consume(await open("POST", systemOneRoute, { scenario }, undefined, (next, code) => {
      phase = next;
      if (code !== undefined) status = code;
    }));
    if (scenario === "ok") assert.equal(await attempt(), '{"ok":true}');
    else await assert.rejects(attempt(), /^Error: Provider relay unavailable$/);
    assert.deepEqual({ phase, status }, { phase: expectedPhase, status: expectedStatus });
  }
  assert.equal(calls.length, 5);
});

test("Claude relay preserves the literal Messages route and only forwards the selected model", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const model = "claude-sonnet-4-6";
  const open = createFixtureClaudeStageEgress({ ca: cert, port, credential, model });
  const request = { version: "2023-06-01", beta: "prompt-caching-2024-07-31",
    body: { model, stream: true, scenario: "claude", max_tokens: 100_000,
      messages: [{ role: "user", content: "x".repeat(2 * 1024 * 1024 + 1) }] } };
  await assert.rejects(open("POST", "/v1/messages?beta=false", request));
  await assert.rejects(open("POST", "/v1/messages?beta=true", { ...request, body: { ...request.body, model: "other" } }));
  assert.deepEqual(calls, []);
  for (const path of ["/v1/messages", "/v1/messages?beta=true"]) {
    const stream = await open("POST", path, request);
    assert.equal(stream.requestId, "req_fixture_claude");
    const frames = await consume(stream);
    assert.match(frames, /message_stop/);
    assert.ok(frames.includes("x".repeat(70 * 1024)));
  }
  assert.deepEqual(calls.map(({ path }) => path), ["/v1/messages", "/v1/messages?beta=true"]);
});

test("isolated worker IPC can forward only the two admitted Claude attempts", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const model = "claude-sonnet-4-6", approvals = [];
  const plan = { lane: { model }, budget: { messages: 2, maxOutputPerTurn: 16 } };
  const gate = createClaudeMessagesGate({
    plan,
    open: createFixtureClaudeStageEgress({ ca: cert, port, credential, model }),
    observeAttempt: async () => ({ runId: "native-" + approvals.length }),
    admit: async request => { approvals.push(request); return true; },
  });
  const parent = new EventEmitter(), worker = new EventEmitter();
  for (const [source, destination] of [[parent, worker], [worker, parent]]) {
    source.connected = true;
    source.send = message => queueMicrotask(() => destination.emit("message", structuredClone(message)));
  }
  const signal = new AbortController().signal;
  createQualificationPeer(parent, () => ({ status: 403 }), gate.forward);
  const peer = createQualificationPeer(worker, () => ({ status: 403 }));
  const input = { path: "/v1/messages?beta=true", version: "2023-06-01", beta: "prompt-caching-2024-07-31",
    runId: "untrusted", body: { model, stream: true, max_tokens: 16, scenario: "claude" } };
  for (let i = 0; i < 2; i++) {
    const stream = await peer.stream("claude-messages", input, signal);
    assert.equal(stream.requestId, "req_fixture_claude");
    assert.match(await consume(stream), /message_stop/);
  }
  await assert.rejects(peer.stream("claude-messages", input, signal));
  assert.equal(gate.attempts(), 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(approvals.map(({ runId }) => runId), ["native-0", "native-1"]);
});

test("bounded Claude OAuth uses the approved mode and stock Messages contract", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1", undefined, true);
  const oauth = "sk-ant-oat01-" + "a".repeat(72);
  const model = "claude-sonnet-4-6";
  const options = { ca: cert, port, model };
  assert.throws(() => createFixtureClaudeStageEgress({ ...options, credential: oauth, authMode: "api-key" }));
  assert.throws(() => createFixtureClaudeStageEgress({ ...options, credential, authMode: "oauth" }));
  assert.throws(() => createFixtureClaudeStageEgress({ ...options, credential: oauth, authMode: "auto" }));
  const open = createFixtureClaudeStageEgress({ ...options, credential: oauth, authMode: "oauth" });
  const path = "/v1/messages?beta=true";
  const beta = "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14";
  const input = { path, beta, version: "2023-06-01",
    body: { model, stream: true, max_tokens: 8, scenario: "claude-oauth" } };
  const signal = AbortSignal.timeout(5000);
  for (const [target, headers] of [
    ["/v1/messages", input], [path, { ...input, beta: undefined }],
    [path, { ...input, beta: beta + ",oauth-2025-04-20" }],
    [path, { ...input, version: "2024-01-01" }],
    [path, { ...input, body: { ...input.body, model: "outside-approved-model" } }],
  ]) await assert.rejects(open("POST", target, headers, signal), /unavailable/);
  assert.equal(calls.length, 0);

  const gate = createClaudeMessagesGate({
    plan: { lane: { model }, budget: { messages: 2, maxOutputPerTurn: 16 } },
    admit: async () => true, observeAttempt: async () => ({}), open, signal,
  });
  t.after(() => gate.stop());
  const accepted = await gate.forward("claude-messages", { ...input,
    headers: { authorization: "Bearer caller", "x-api-key": "caller", "x-app": "caller" },
  }, signal);
  assert.match(await consume(accepted), /message_stop/);
  const { headers } = calls[0];
  assert.equal(calls[0].path, path);
  assert.equal(headers.authorization, "Bearer " + oauth);
  assert.equal(headers["x-api-key"], undefined);
  assert.equal(headers["anthropic-beta"], beta);
  assert.equal(headers["anthropic-version"], input.version);
  assert.equal(headers["user-agent"], "claude-cli/2.1.326 (external, sdk-cli)");
  assert.equal(headers["x-app"], "cli");
  assert.equal(headers.accept, "application/json");

  const reflected = await gate.forward("claude-messages", { ...input,
    body: { ...input.body, scenario: "claude-oauth-reflection" },
  }, signal);
  await assert.rejects(consume(reflected), { message: "Provider relay unavailable" });
  await assert.rejects(gate.forward("claude-messages", input, signal), /refused/);
  assert.equal(calls.length, 2);
});

test("Pi transport withholds provider credential and requires one terminal frame and clean EOF", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const connect = createFixturePiStageEgress({ ca: cert, port, credential }, "approved");
  const request = (scenario, model = "approved") =>
    connect("POST", chatRoute, { model, stream: true, scenario }, AbortSignal.timeout(5000), undefined, sessionId);
  await assert.rejects(request("pi-clean", "outside"), /unavailable/);
  assert.deepEqual(calls, []);
  await assert.rejects(connect("POST", "/zen/go/v1/chat/completions", { model: "approved", stream: true }), /unavailable/);
  assert.deepEqual(calls, []);
  const clean = await request("pi-clean");
  assert.equal(await consume(clean), 'data: {"id":"completion"}\n\ndata: [DONE]\n\n');
  await clean.closed;
  for (const scenario of ["pi-trailing", "pi-missing", "pi-credential", "pi-session"]) {
    const invalid = await request(scenario);
    await assert.rejects(consume(invalid), /unavailable/);
    await invalid.closed;
  }
  assert.ok(calls.every(call => call.path === "/inference/go/v1/chat/completions" && call.authorization === "Bearer " + credential));
});

test("Pi egress binds the admitted session and refuses caller headers", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1", undefined, true);
  const options = { ca: cert, port, credential };
  const mappedModel = "deepseek-v4.1-flash";
  const body = { model: mappedModel, messages: [], stream: true, max_tokens: 8, scenario: "pi-error-known" };
  const signal = AbortSignal.timeout(5000);
  const gate = createPiStageRelay({
    plan: { lane: { model: "approved", mappedModel },
      budget: { uploadBytes: 1024, totalTokens: 2048, outputTokens: 16 } },
    signal, open: createFixturePiStageEgress(options, mappedModel),
  });
  t.after(() => gate.close());
  for (const invalid of [undefined, "", "fake-session", sessionId + "\n", "x".repeat(513)]) {
    assert.throws(() => gate.grant(JSON.stringify({ ...body, model: "approved" }), { ...permit, sessionId: invalid }),
      { message: "pi_stage_relay_refused" });
  }
  gate.grant(JSON.stringify({ ...body, model: "approved" }), permit);
  const input = { body: JSON.stringify(body) };
  await assert.rejects(gate.forward("pi-chat-completions", {
    ...input, headers: { "x-opencode-client": "different", "x-opencode-session": "synthetic-session" },
  }, signal), /refused/);
  assert.equal(calls.length, 0);

  await assert.rejects(gate.forward("pi-chat-completions", input, signal), { message: "Provider relay unavailable" });
  await assert.rejects(gate.forward("pi-chat-completions", input, signal), /refused/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, piOpencodePath);

  const standard = createFixtureEgress(options);
  await assert.rejects(standard("POST", chatRoute, body, signal, undefined, sessionId), { message: "Provider relay unavailable" });
  assert.equal(calls.length, 2);
  const standardHeaders = {
    authorization: "Bearer " + credential,
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(input.body)),
    host: "fixture-upstream.invalid:" + port,
    connection: "close",
  };
  assert.deepEqual({ ...calls[1].headers }, standardHeaders);
  assert.deepEqual({ ...calls[0].headers }, {
    ...standardHeaders, "x-opencode-client": "pi", "x-opencode-session": sessionId,
  });
  assert.ok(!JSON.stringify(gate.upstream()).includes(sessionId));
});

test("Pi upstream observations separate admitted request settings from validated stream shapes", async t => {
  const { cert, port } = await fixture(t, "127.0.0.1");
  const open = createFixturePiStageEgress({ ca: cert, port, credential }, "mapped");
  const signal = AbortSignal.timeout(5000);
  const gate = createPiStageRelay({ plan: { lane: { model: "approved", mappedModel: "mapped" },
    budget: { uploadBytes: 1024, totalTokens: 2048, outputTokens: 16 } }, signal, open });
  t.after(() => gate.close());
  const body = { model: "approved", messages: [], stream: true, max_tokens: 8, scenario: "pi-shapes",
    thinking: { type: "enabled" }, reasoning_effort: "private setting" };
  assert.equal(gate.progress().request, undefined);
  gate.grant(JSON.stringify(body), permit);
  assert.deepEqual(gate.progress().request, { thinking: "enabled", effort: "other", maxOutput: 16 });
  assert.equal(gate.progress().stream, undefined);
  const response = await gate.forward("pi-chat-completions", { body: JSON.stringify({ ...body, model: "mapped" }) }, signal);
  const iterator = response.body[Symbol.asyncIterator]();
  try {
    assert.match((await iterator.next()).value.toString(), /private visible/);
    assert.equal(gate.progress().bodyObserved, true);
    assert.equal(gate.progress().completed, false);
    assert.deepEqual(gate.progress().stream, {
      visible: true, reasoning: true, tool: false, emptyDelta: false, usage: false, finish: "absent",
    });
    while (!(await iterator.next()).done) {}
  } finally {
    await iterator.return();
  }
  assert.deepEqual(gate.progress().stream, {
    visible: true, reasoning: true, tool: true, emptyDelta: true, usage: true, finish: "other",
  });
  assert.doesNotMatch(JSON.stringify(gate.progress()), /private|mapped|approved/);
  await assert.rejects(gate.forward("pi-chat-completions", { body: JSON.stringify({ ...body, model: "mapped" }) }, signal));
});

test("Pi snapshots bounded upstream usage before stream completion and suppresses conflicts", async t => {
  const { cert, port } = await fixture(t, "127.0.0.1");
  const open = createFixturePiStageEgress({ ca: cert, port, credential }, "mapped");
  const complete = { prompt_tokens: 0, completion_tokens: 1_048_576, completion_tokens_details: { reasoning_tokens: 0 } };
  for (const [scenario, first, final] of [
    ["pi-usage-repeated", complete, complete],
    ["pi-usage-deep", { prompt_tokens: 16 }, { prompt_tokens: 16 }],
    ["pi-usage-wire-rounding", { completion_tokens: 16 }, { completion_tokens: 16 }],
    ["pi-usage-signed-zero", { prompt_tokens: 0 }, { prompt_tokens: 0 }],
    ["pi-usage-conflict", { prompt_tokens: 38 }, undefined],
    ["pi-usage-invalid", undefined, { completion_tokens: 16 }],
  ]) {
    const signal = AbortSignal.timeout(5000);
    const gate = createPiStageRelay({ plan: { lane: { model: "approved", mappedModel: "mapped" },
      budget: { uploadBytes: 1024, totalTokens: 2048, outputTokens: 16 } }, signal, open });
    t.after(() => gate.close());
    const body = { model: "approved", messages: [], stream: true, max_tokens: 8, scenario };
    gate.grant(JSON.stringify(body), permit);
    const response = await gate.forward("pi-chat-completions", { body: JSON.stringify({ ...body, model: "mapped" }) }, signal);
    const iterator = response.body[Symbol.asyncIterator]();
    try {
      const frame = await iterator.next();
      assert.equal(frame.done, false);
      if (scenario === "pi-usage-wire-rounding") {
        assert.match(frame.value.toString(), /1048576\.00000000001.*1\.6e1.*1e-999/);
      }
      assert.equal(gate.progress().completed, false);
      assert.equal(gate.progress().stream.usage, true);
      assert.deepEqual(gate.progress().stream.usageCounts, first);
      while (!(await iterator.next()).done) {}
      assert.equal(gate.progress().completed, true);
      assert.deepEqual(gate.progress().stream.usageCounts, final);
      assert.doesNotMatch(JSON.stringify(gate.progress()), /private/);
    } finally {
      await iterator.return();
    }
  }
});

test("Pi reports bounded upstream diagnostics from one synthetic attempt", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const open = createFixturePiStageEgress({ ca: cert, port, credential, idleMs: 250 }, "mapped");
  const unknownMedia = { fields: "unknown", base: "unknown", syntax: "unknown" };
  const statusRefused = { status: 400, media: { fields: "single", base: "other", syntax: "valid" }, failure: "status" };
  const refused = (subtype, json = "unavailable", error = "unavailable") => ({
    ...statusRefused, media: { ...statusRefused.media, subtype }, json, error,
  });
  const object = keys => ({ shape: "object", keys });
  const problem = (json, error) => refused("problem-json", json, error);
  const errorKey = object({ error: true });
  const unknownError = { type: "unknown", code: "unknown", param: "unknown" };
  for (const [scenario, expected] of [
    ["pi-idle", { status: "unknown", media: unknownMedia, failure: "timeout" }],
    ["pi-reset", { status: "unknown", media: unknownMedia, failure: "transport" }],
    ["bad_type", { status: 200, media: { fields: "single", base: "other", syntax: "valid" }, failure: "media" }],
    ["pi-malformed-type", { status: 200, media: { fields: "single", base: "other", syntax: "malformed" }, failure: "media" }],
    ["pi-media", { status: 200, media: { ...unknownMedia, fields: "multiple" }, failure: "media" }],
    ["missing_type", { status: 200, media: { ...unknownMedia, fields: "missing" }, failure: "media" }],
    ["rate_limit", { ...refused("plain-text"), status: 429 }],
    ["pi-error-html", refused("html")],
    ["pi-error-multiple", { ...refused("unavailable"), media: { ...unknownMedia, fields: "multiple", subtype: "unavailable" } }],
    ["pi-error-json", refused("json", object({ title: true, status: true, detail: true }))],
    ["pi-error-other-json", refused("other-json", { shape: "array" })],
    ["pi-error-known", problem(errorKey, {
      type: "invalid_request_error", code: "unsupported_parameter", param: "max_tokens",
    })],
    ["pi-error-unknown", problem(errorKey, unknownError)],
    ["pi-error-malformed", problem()],
    ["pi-error-missing-envelope", problem(object({}))],
    ["pi-error-null", problem(errorKey)],
    ["pi-error-array", problem(errorKey)],
    ["pi-error-string", problem(errorKey)],
    ["pi-error-empty-object", problem(errorKey, unknownError)],
    ["pi-error-oversized", problem()],
    ["pi-error-drip", problem()],
    ["pi-error-server", { ...statusRefused, status: 500 }],
  ]) {
    const original = { model: "approved", stream: true, max_tokens: 8, messages: [], scenario };
    const input = { body: JSON.stringify({ ...original, model: "mapped" }) };
    const signal = AbortSignal.timeout(5000);
    const gate = createPiStageRelay({
      plan: { lane: { model: "approved", mappedModel: "mapped" },
        budget: { uploadBytes: 1024, totalTokens: 2048, outputTokens: 16 } },
      signal, open,
    });
    const before = calls.length;
    try {
      await assert.rejects(gate.forward("pi-chat-completions", input, signal));
      assert.deepEqual(piUpstreamDiagnostic(gate.upstream()), { status: "not-reached",
        media: { fields: "not-reached", base: "not-reached", syntax: "not-reached" }, failure: "not-reached" });
      gate.grant(JSON.stringify(original), permit);
      const started = performance.now();
      await assert.rejects(gate.forward("pi-chat-completions", input, signal), { message: "Provider relay unavailable" });
      if (scenario === "pi-error-drip") assert.ok(performance.now() - started < 2000);
      assert.deepEqual(piUpstreamDiagnostic(gate.upstream()), expected, scenario);
      assert.doesNotMatch(JSON.stringify(gate.upstream()), /private|synthetic-egress-provider-secret/);
      assert.ok(!JSON.stringify(gate.upstream()).includes(sessionId));
      await assert.rejects(gate.forward("pi-chat-completions", input, signal));
      assert.equal(calls.length, before + 1);
    } finally {
      await gate.close();
    }
  }
});

test("Pi reports payload refusal and pre-transport cancellation without dialing or allowing a retry", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const open = createFixturePiStageEgress({ ca: cert, port, credential }, "mapped");
  for (const failure of ["payload-limit", "cancelled"]) {
    await t.test(failure, async () => {
      const disconnect = new AbortController();
      const gate = createPiStageRelay({
        plan: { lane: { model: "approved", mappedModel: "mapped" },
          budget: { uploadBytes: 128 * 1024, totalTokens: 256 * 1024, outputTokens: 16 } },
        signal: AbortSignal.timeout(5000),
        open(method, path, body, signal, observe, ownedSessionId) {
          return open(method, path, body, signal, (event, value) => {
            observe(event, value);
            if (failure === "cancelled" && event === "before_connection") disconnect.abort();
          }, ownedSessionId);
        },
      });
      const original = { model: "approved", stream: true, max_tokens: 8,
        messages: [{ role: "user", content: "x".repeat(failure === "payload-limit" ? 64 * 1024 : 1) }] };
      const input = { body: JSON.stringify({ ...original, model: "mapped" }) };
      try {
        gate.grant(JSON.stringify(original), permit);
        await assert.rejects(gate.forward("pi-chat-completions", input, disconnect.signal));
        assert.deepEqual(gate.progress(), {
          granted: true, forwardReceived: true, attempted: true, egressEntered: true,
          transportStarted: false, tlsConnected: false, streamOpened: false, bodyObserved: false, completed: false,
          request: { thinking: "absent", effort: "absent", maxOutput: 16 },
        });
        await assert.rejects(gate.forward("pi-chat-completions", input, AbortSignal.timeout(5000)));
        assert.equal(gate.evidence().attempts, 1);
        assert.deepEqual(calls, []);
        assert.deepEqual(piUpstreamDiagnostic(gate.upstream()), {
          status: "unknown", media: { fields: "unknown", base: "unknown", syntax: "unknown" }, failure,
        });
      } finally {
        await gate.close();
      }
    });
  }
});

test("Pi egress uses the approved byte budget without changing other provider caps", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1");
  const uploadBytes = 128 * 1024;
  const options = { ca: cert, port, credential };
  const open = createFixturePiStageEgress({ ...options, uploadBytes }, "mapped");
  const payload = { model: "mapped", stream: true, max_tokens: 8, scenario: "pi-clean",
    messages: [{ role: "user", content: "🐑" }] };
  const content = payload.messages[0];
  const baseBytes = Buffer.byteLength(JSON.stringify(payload));
  const signal = AbortSignal.timeout(5000);

  content.content += "x".repeat(uploadBytes - baseBytes + 1);
  assert.equal(Buffer.byteLength(JSON.stringify(payload)), uploadBytes + 1);
  const events = [];
  await assert.rejects(open("POST", chatRoute, payload, signal, (...event) => events.push(event), sessionId), /unavailable/);
  assert.deepEqual(events, [["before_connection"], ["failure", "payload-limit"]]);
  assert.deepEqual(calls, []);

  content.content = content.content.slice(0, -1);
  assert.equal(Buffer.byteLength(JSON.stringify(payload)), uploadBytes);
  const legacy = createFixtureEgress({ ...options, uploadBytes });
  await assert.rejects(legacy("POST", chatRoute, payload, signal), /unavailable/);
  assert.deepEqual(calls, []);

  const plan = { lane: { model: "source", mappedModel: "mapped" },
    budget: { uploadBytes, totalTokens: 256 * 1024, outputTokens: 16 } };
  const gate = createPiStageRelay({ plan, signal, open });
  const wire = JSON.stringify(payload);
  try {
    gate.grant(JSON.stringify({ ...payload, model: plan.lane.model }),
      permit);
    const stream = await gate.forward("pi-chat-completions", { body: wire }, signal);
    assert.equal(await consume(stream), 'data: {"id":"completion"}\n\ndata: [DONE]\n\n');
    await assert.rejects(gate.forward("pi-chat-completions", { body: wire }, signal));
    assert.equal(gate.evidence().attempts, 1);
    assert.equal(gate.evidence().completed, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, piOpencodePath);
  } finally {
    await gate.close();
  }
});

test("native Claude Messages relay preserves client bearer and beta over trusted TLS", async t => {
  const { cert, port, calls } = await fixture(t, "127.0.0.1", undefined, true);
  const model = "claude-sonnet-4-6";
  const open = createFixtureClaudeStageEgress({ ca: cert, port, model, authMode: "native" });
  const authorization = "Bearer synthetic-native-header-marker";
  const beta = "claude-code-20250219, oauth-2025-04-20";
  const input = { authorization, beta, version: "2023-06-01",
    body: { model, stream: true, max_tokens: 8, scenario: "claude-oauth" } };
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(open("POST", "/v1/messages?beta=true", { ...input, authorization: undefined }, signal));
  const reply = await open("POST", "/v1/messages?beta=true", input, signal);
  assert.match(await consume(reply), /message_stop/);
  assert.equal(reply.requestId, "req_fixture_oauth");
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].headers.authorization, calls[0].headers["anthropic-beta"],
    calls[0].headers["x-api-key"]], [authorization, beta, undefined]);
});

test("Claude auth tunnel refuses other authorities and TLS names before dialing", { timeout: 10000 }, async t => {
  const host = "platform.claude.com";
  const { cert, port, calls } = await fixture(t, "127.0.0.1", host);
  const directory = await mkdtemp(join(tmpdir(), "claude-auth-tunnel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = join(directory, "auth.ndjson");
  let dialCount = 0, logged = Promise.resolve();
  const stop = await startClaudeAuthRelay(directory, {
    dial() { dialCount++; return tcpConnect(port, "127.0.0.1"); },
    record(row) { logged = logged.then(() => appendFile(log, JSON.stringify(row) + "\n", { mode: 0o600 })); },
  });
  const proxy = await startClaudeAuthConnect(directory);
  async function tunnel(authority) {
    const req = httpRequest(proxy.url, { method: "CONNECT", path: authority, headers: { host: authority } });
    req.end();
    const [response, socket] = await once(req, "connect");
    return { status: response.statusCode, socket };
  }
  try {
    for (const authority of ["api.anthropic.com:443", host + ":80", host + ".invalid:443", "127.0.0.1:443"]) {
      const { status, socket } = await tunnel(authority);
      assert.equal(status, 403);
      socket.destroy();
    }
    const denied = await tunnel(host + ":443");
    const wrong = tlsConnect({ socket: denied.socket, servername: "fixture-upstream.invalid", ca: cert });
    await assert.rejects(once(wrong, "secureConnect"));
    assert.equal(dialCount, 0);
    const approved = await tunnel(host + ":443");
    assert.equal(approved.status, 200);
    const secure = tlsConnect({ socket: approved.socket, servername: host, ca: cert });
    await once(secure, "secureConnect");
    const marker = "synthetic-auth-body-marker-204";
    const body = JSON.stringify({ scenario: "claude-oauth", marker });
    secure.write("POST /oauth/token HTTP/1.1\r\nHost: " + host +
      "\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: " +
      Buffer.byteLength(body) + "\r\n\r\n" + body);
    assert.match(await consume({ body: secure }), /message_stop/);
    assert.equal(dialCount, 1);
    assert.equal(calls.length, 1);
    await proxy.stop();
    await stop();
    await logged;
    const bytes = await readFile(log, "utf8");
    assert.ok(!bytes.includes(marker));
    for (const row of bytes.trim().split("\n").map(JSON.parse)) {
      assert.deepEqual(Object.keys(row), ["host", "time", "sentBytes", "receivedBytes"]);
      assert.equal(row.host, host);
    }
  } catch (error) {
    await Promise.allSettled([proxy.stop(), stop()]);
    throw error;
  }
});
