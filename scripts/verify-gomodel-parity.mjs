#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { codexBasePath } from "../lib/gomodel-egress-relay.mjs";
import {
  codexFixture, codexFixtureBearer, codexFixtureEvents, codexFixtureProvider, codexFixtureUsage, readCodexFixtureRequest,
} from "./gomodel-codex-qualification-fixture.mjs";
import {
  openLoopback, qualifyThenRemoveScratch, readFixtureJson, requestLoopbackJson, startQualification, stopQualification,
} from "./gomodel-qualification-runtime.mjs";

// Run with --synthetic, an external TMPDIR, and GOMODEL_QUALIFICATION_BINARY set to pinned GoModel v0.2.8.
const script = fileURLToPath(import.meta.url);
const binarySha = "2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c";
const providerPath = "/v1/messages";
const gatewayPath = "/p/anthropic" + providerPath;
const model = "fixture-model";
const providerKey = "synthetic-anthropic-placeholder";
const master = "synthetic-parity-master";
const headers = {
  "content-type": "application/json",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "prompt-caching-2024-07-31",
};
const answer = "Synthetic café.";
const bufferedUsage = {
  create: {
    input_tokens: 7, output_tokens: 3, cache_creation_input_tokens: 48, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 48, ephemeral_1h_input_tokens: 0 },
  },
  read: { input_tokens: 8, output_tokens: 3, cache_read_input_tokens: 48 },
};
const checks = ["create", "read", "stream"];
const codexRequest = {
  model: codexFixture.selectedModel, input: "incremental", instructions: "Synthetic instructions.", stream: true, store: false,
};
const usageFile = "fixture.sqlite";

function fixtureRequest(check) {
  return {
    model, max_tokens: 16, stream: check === "stream",
    system: [{ type: "text", text: "Keep this synthetic prefix fixed.", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: check }],
  };
}

function message(fields) {
  return { id: "msg_fixture", type: "message", role: "assistant", model, ...fields };
}

function bufferedReply(check) {
  return message({ content: [{ type: "text", text: answer }], stop_reason: "end_turn", stop_sequence: null,
    usage: bufferedUsage[check] });
}

function event(type, fields = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

// The provider withholds the tail until the client sees this text delta.
const firstFrames = Buffer.from(
  event("message_start", { message: message({ content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 9, output_tokens: 1, cache_creation_input_tokens: 0 } }) }) +
  event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
  event("content_block_delta", { index: 0, delta: { type: "text_delta", text: answer } }),
);
const lastFrames = Buffer.from(
  event("content_block_stop", { index: 0 }) +
  event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }) +
  event("message_stop"),
);
const codexEvents = codexFixtureEvents();
const codexFirstFrames = Buffer.from(codexEvents.created + codexEvents.delta);
// Match the completed envelope, its wire usage and exactly one terminal marker.
const codexFinalFrames = Buffer.from(codexEvents.complete + "data: [DONE]\n\n");

async function listenFixture(serve) {
  const server = createServer((req, res) => {
    void serve(req, res).catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else res.writeHead(502).end();
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close() {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      return closed;
    },
  };
}

export async function createAnthropicParityFixture() {
  const calls = [];
  let finishStream;

  async function serve(req, res) {
    assert.equal(req.method, "POST");
    assert.equal(req.url, providerPath);
    assert.equal(req.headers["x-api-key"], providerKey);
    assert.equal(req.headers.authorization, undefined);
    for (const [name, value] of Object.entries(headers)) assert.equal(req.headers[name], value);
    const body = await readFixtureJson(req);
    const check = body?.messages?.[0]?.content;
    assert.ok(checks.includes(check));
    assert.deepEqual(body, fixtureRequest(check));
    calls.push(check);

    if (check !== "stream") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(bufferedReply(check)));
      return;
    }
    const tail = Promise.withResolvers();
    finishStream = tail.resolve;
    res.once("close", tail.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(firstFrames);
    await tail.promise;
    finishStream = undefined;
    if (!res.destroyed) res.end(lastFrames);
  }

  const fixture = await listenFixture(serve);
  return {
    direct: { origin: fixture.origin, headers: { "x-api-key": providerKey } },
    calls,
    releaseTail() {
      assert.ok(finishStream, "the provider must still be waiting to finish the stream");
      finishStream();
    },
    close: fixture.close,
  };
}

function cacheTokens(usage) {
  const tokens = {};
  for (const field of ["cache_creation_input_tokens", "cache_read_input_tokens"]) {
    const count = usage[field] ?? null;
    assert.ok(count === null || (Number.isSafeInteger(count) && count >= 0));
    tokens[field] = count;
  }
  return tokens;
}

async function checkedTranscript(response, first, last, releaseTail) {
  const transcript = Buffer.concat([first, last]);
  let size = 0;
  let released = false;
  const chunks = [];
  for await (const chunk of response) {
    size += chunk.length;
    assert.ok(size <= transcript.length);
    chunks.push(chunk);
    if (!released && size >= first.length) {
      assert.equal(size, first.length, "completion must still be withheld");
      assert.ok(Buffer.concat(chunks, size).equals(first));
      releaseTail();
      released = true;
    }
  }
  const actual = Buffer.concat(chunks, size);
  assert.ok(response.complete && released && actual.equals(transcript), "the full SSE transcript must survive");
  return actual;
}

async function checkedStream(response, releaseTail) {
  const actual = await checkedTranscript(response, firstFrames, lastFrames, releaseTail);
  // The first frame is the verified message_start event, which carries the cache fields.
  const start = JSON.parse(actual.toString("utf8").split("\n", 2)[1].slice("data: ".length));
  return { ...cacheTokens(start.message.usage), delta_before_completion: true };
}

export async function compareAnthropicParity(fixture, gateway) {
  const evidence = { create: {}, read: {}, stream: {} };
  for (const [leg, client, path] of [["direct", fixture.direct, providerPath], ["gateway", gateway, gatewayPath]]) {
    for (const check of checks) {
      const stream = check === "stream";
      try {
        const response = await openLoopback(client.origin + path, {
          method: "POST", headers: { ...headers, ...client.headers }, body: fixtureRequest(check),
          signal: AbortSignal.timeout(4000),
        });
        try {
          assert.equal(response.statusCode, 200);
          assert.equal(response.headers["content-type"]?.split(";", 1)[0],
            stream ? "text/event-stream" : "application/json");
          if (stream) {
            evidence[check][leg] = await checkedStream(response, fixture.releaseTail);
          } else {
            const body = await readFixtureJson(response);
            assert.deepEqual(body, bufferedReply(check));
            evidence[check][leg] = cacheTokens(body.usage);
          }
        } finally {
          response.destroy();
        }
      } catch {
        return { status: "fail", leg, check };
      }
    }
  }
  if (fixture.calls.join(",") !== [...checks, ...checks].join(",")) return { status: "fail", check: "upstream-calls" };
  return { status: "pass", checks: evidence };
}

async function createCodexParityFixture(placeholder) {
  let finishStream;
  let calls = 0;
  const fixture = await listenFixture(async (req, res) => {
    calls++;
    assert.equal(calls, 1);
    const request = await readCodexFixtureRequest(req, placeholder);
    assert.equal(request?.sessionId, undefined);
    assert.deepEqual(request?.body, {
      model: codexFixture.model, instructions: codexRequest.instructions, stream: true, store: false,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: codexRequest.input }] }],
    });
    const tail = Promise.withResolvers();
    finishStream = tail.resolve;
    res.once("close", tail.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(codexFirstFrames);
    await tail.promise;
    finishStream = undefined;
    // The pinned gateway supplies the final [DONE] after upstream EOF.
    if (!res.destroyed) res.end(codexEvents.complete);
  });
  return {
    ...fixture,
    get calls() { return calls; },
    releaseTail() {
      assert.ok(finishStream, "the provider must still be waiting to finish the stream");
      finishStream();
    },
  };
}

export async function compareCodexParity(fixture, gateway) {
  try {
    const response = await openLoopback(gateway.origin + codexFixture.route, {
      method: "POST", headers: gateway.headers, body: codexRequest, signal: AbortSignal.timeout(4000),
    });
    try {
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-type"]?.split(";", 1)[0], "text/event-stream");
      await checkedTranscript(response, codexFirstFrames, codexFinalFrames, fixture.releaseTail);
      assert.equal(fixture.calls, 1);
      return { status: "pass", stream: { delta_before_completion: true, done_events: 1, response_usage: codexFixtureUsage } };
    } finally {
      response.destroy();
    }
  } catch {
    return { status: "fail", leg: "gateway", check: "codex-stream" };
  }
}

export async function checkCodexUsage(state) {
  try {
    // A fresh store receives one Responses call. Read after graceful shutdown
    // flushes usage, and validate scope/model on the stored row itself.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(state, usageFile), { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT user_path, provider_name, model, input_tokens, output_tokens, total_tokens
        FROM usage WHERE endpoint = ? LIMIT 2
      `).all(codexFixture.route);
      assert.equal(rows.length, 1);
      const usage = { ...rows[0] };
      assert.deepEqual(usage, { user_path: codexFixture.userPath, provider_name: codexFixture.provider,
        model: codexFixture.model, ...codexFixtureUsage });
      return { status: "pass", usage: { requests: rows.length, ...usage } };
    } finally {
      db.close();
    }
  } catch {
    return { status: "fail", leg: "gateway", check: "codex-usage" };
  }
}

async function exerciseInNamespace(state, binary) {
  assert.ok(process.pid === 1 && process.connected);
  const ip = (...args) => execFileSync("/usr/bin/ip", args, { encoding: "utf8", timeout: 2000 });
  const links = JSON.parse(ip("-j", "link", "show"));
  assert.ok(links.length === 1 && links[0].ifname === "lo");
  ip("link", "set", "lo", "up");
  process.umask(0o077);

  const port = "18080";
  const origin = "http://127.0.0.1:" + port;
  const placeholder = codexFixtureBearer(codexFixture.placeholderAccount);
  const anthropic = await createAnthropicParityFixture();
  let codex, backend, exited, anthropicResult, codexResult;
  try {
    codex = await createCodexParityFixture(placeholder);
    await writeFile(join(state, "config.yaml"), JSON.stringify({
      server: { port, master_key: "${GOMODEL_MASTER_KEY}", auth_verify_enabled: true,
        enable_passthrough_routes: true, enabled_passthrough_providers: ["anthropic"], realtime_enabled: false },
      admin: { endpoints_enabled: true, ui_enabled: false },
      offline: true, resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
      logging: { enabled: false, log_headers: false, log_bodies: false },
      session: { enabled: true, auto_detect: false, builtin_rules: true },
      usage: { enabled: true },
      storage: { type: "sqlite", sqlite: { path: join(state, usageFile) } },
      providers: {
        anthropic: { type: "anthropic", base_url: anthropic.direct.origin + "/v1",
          api_key: "${ANTHROPIC_API_KEY}", models: [model], models_mode: "allowlist", billable: false },
        [codexFixture.provider]: codexFixtureProvider(codex.origin + codexBasePath),
      },
    }), { flag: "wx", mode: 0o600 });
    backend = spawn(binary, [], {
      cwd: state, stdio: "ignore",
      env: { PATH: "/usr/bin:/bin", HOME: state, TMPDIR: state, GOMODEL_OFFLINE: "true",
        GOMODEL_MASTER_KEY: master, ANTHROPIC_API_KEY: providerKey, CHATGPT_API_KEY: placeholder },
    });
    exited = once(backend, "close").catch(() => [null]);
    const admin = { authorization: "Bearer " + master, "content-type": "application/json" };
    const deadline = performance.now() + 10_000;
    while (true) {
      const verified = await requestLoopbackJson(origin + "/v1/auth/verify", { headers: admin }).catch(() => null);
      if (verified?.status === 200 && verified.body?.method === "master_key") break;
      assert.ok(backend.exitCode === null && !backend.signalCode && performance.now() < deadline);
      await pause(80);
    }
    const issued = await requestLoopbackJson(origin + "/admin/auth-keys", {
      headers: admin, method: "POST", body: {
        name: "fixture-anthropic-parity", allowed_models: ["anthropic/" + model],
        dashboard_access: false, passthrough_access: true,
      },
    });
    assert.ok(issued.status === 201 && typeof issued.body?.value === "string");
    anthropicResult = await compareAnthropicParity(anthropic, { origin, headers: { authorization: "Bearer " + issued.body.value } });
    if (anthropicResult.status !== "pass") return anthropicResult;

    const codexKey = await requestLoopbackJson(origin + "/admin/auth-keys", {
      headers: admin, method: "POST", body: {
        name: "fixture-codex-inference", allowed_models: [codexFixture.selectedModel], user_path: codexFixture.userPath,
        dashboard_access: false, passthrough_access: false,
      },
    });
    assert.ok(codexKey.status === 201 && typeof codexKey.body?.value === "string");
    codexResult = await compareCodexParity(codex, { origin, headers: {
      "content-type": "application/json", authorization: "Bearer " + codexKey.body.value,
    } });
    if (codexResult.status !== "pass") return codexResult;
  } finally {
    try {
      await Promise.all([anthropic.close(), codex?.close()]);
    } finally {
      if (backend) {
        backend.kill("SIGTERM");
        const [code, signal] = await exited;
        assert.ok(code === 0 && !signal, "clean GoModel teardown");
      }
    }
  }
  const native = await checkCodexUsage(state);
  if (native.status !== "pass") return native;
  return { status: "pass", checks: { ...anthropicResult.checks, codex: { ...codexResult.stream, native_usage: native.usage } } };
}

export async function collectParityResult(state, child, signal = AbortSignal.timeout(25_000)) {
  return qualifyThenRemoveScratch(state, async () => {
    const failure = { status: "fail", check: "fixture-runtime" };
    const [result] = await Promise.race([
      once(child, "message", { signal }), once(child, "exit").then(() => []),
    ]).catch(() => [failure]);
    // An unconfirmed stop rejects and retains state. A confirmed forced stop
    // still fails the check, but its disposable files can now be removed.
    if (child.pid) {
      const forced = await stopQualification(child);
      if (forced || (result && child.exitCode !== 0)) return failure;
    }
    return result ?? { status: "fail", check: "fixture-namespace" };
  });
}

async function runSynthetic(binary) {
  try {
    assert.ok(isAbsolute(binary));
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    assert.equal(hash.digest("hex"), binarySha);
  } catch {
    return { status: "fail", check: "pinned-binary" };
  }
  const state = await mkdtemp(join(tmpdir(), "gomodel-parity-"));
  const child = startQualification(["--fork", process.execPath, script, "--fixture-worker", state, binary], {
    env: { PATH: "/usr/bin:/bin", HOME: state, TMPDIR: state }, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  return collectParityResult(state, child);
}

if (process.argv[1] === script) {
  const [mode, state, binary] = process.argv.slice(2);
  if (mode === "--fixture-worker" && process.pid === 1 && process.connected) {
    const result = await exerciseInNamespace(state, binary).catch(() => ({ status: "fail", check: "fixture-gateway" }));
    process.send(result, () => { if (process.connected) process.disconnect(); });
  } else {
    const result = mode === "--synthetic" && process.argv.length === 3
      ? await runSynthetic(process.env.GOMODEL_QUALIFICATION_BINARY ?? "").catch(() => ({ status: "fail", check: "fixture-runtime" }))
      : { status: "fail", check: "synthetic-mode-required" };
    console.log(JSON.stringify({ scope: "synthetic-gomodel-parity", ...result }));
    process.exitCode = result.status === "pass" ? 0 : 1;
  }
}
