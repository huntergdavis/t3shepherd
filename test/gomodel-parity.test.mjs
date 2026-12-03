import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { setImmediate as immediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { codexFixtureEvents } from "../scripts/gomodel-codex-qualification-fixture.mjs";
import { openLoopback, readFixtureJson, stopQualification } from "../scripts/gomodel-qualification-runtime.mjs";
import {
  checkCodexUsage, collectParityResult, compareAnthropicParity, compareCodexParity, createAnthropicParityFixture,
} from "../scripts/verify-gomodel-parity.mjs";

const pass = {
  status: "pass",
  checks: {
    create: {
      direct: { cache_creation_input_tokens: 48, cache_read_input_tokens: 0 },
      gateway: { cache_creation_input_tokens: 48, cache_read_input_tokens: 0 },
    },
    read: {
      direct: { cache_creation_input_tokens: null, cache_read_input_tokens: 48 },
      gateway: { cache_creation_input_tokens: null, cache_read_input_tokens: 48 },
    },
    stream: {
      direct: { cache_creation_input_tokens: 0, cache_read_input_tokens: null, delta_before_completion: true },
      gateway: { cache_creation_input_tokens: 0, cache_read_input_tokens: null, delta_before_completion: true },
    },
  },
};

const codexStream = { delta_before_completion: true, done_events: 1,
  response_usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } };
const codexUsage = { requests: 1, user_path: "/projects/fixture-codex", provider_name: "fixture-codex",
  model: "fixture-model", input_tokens: 7, output_tokens: 3, total_tokens: 10 };

async function mockParity(t, { mutateUsage, bufferStream, dropCompletion } = {}) {
  const fixture = await createAnthropicParityFixture();
  let truncatedResponse;
  t.after(fixture.close);
  const server = createServer((req, res) => {
    void forward(req, res).catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else res.writeHead(502).end();
    });
  }).listen(0, "127.0.0.1");
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");

  async function forward(req, res) {
    assert.equal(req.url, "/p/anthropic/v1/messages");
    const body = await readFixtureJson(req);
    const abort = new AbortController();
    res.once("close", () => { if (!res.writableFinished) abort.abort(); });
    const upstream = await openLoopback(fixture.direct.origin + "/v1/messages", {
      method: req.method,
      headers: {
        ...fixture.direct.headers,
        "content-type": req.headers["content-type"],
        "anthropic-version": req.headers["anthropic-version"],
        "anthropic-beta": req.headers["anthropic-beta"],
      },
      body, signal: abort.signal,
    });
    res.writeHead(upstream.statusCode, { "content-type": upstream.headers["content-type"] ?? "application/json" });
    if (body.stream && bufferStream) {
      res.end(await buffer(upstream));
    } else if (!body.stream && mutateUsage) {
      const reply = await readFixtureJson(upstream);
      mutateUsage(body.messages[0].content, reply.usage);
      res.end(JSON.stringify(reply));
    } else {
      if (body.stream && dropCompletion) truncatedResponse = res;
      await pipeline(upstream, res);
    }
  }

  return compareAnthropicParity({
    ...fixture,
    releaseTail() {
      // End the gateway leg as soon as the client sees its delta, before the provider's final frames.
      truncatedResponse?.end();
      fixture.releaseTail();
    },
  }, { origin: `http://127.0.0.1:${server.address().port}` });
}

test("compares both buffered turns and an incremental Anthropic stream through loopback", async t => {
  assert.deepEqual(await mockParity(t), pass);
});

test("detects omission of a reported zero", async t => {
  const result = await mockParity(t, { mutateUsage(_turn, usage) { delete usage.cache_read_input_tokens; } });
  assert.deepEqual(result, { status: "fail", leg: "gateway", check: "create" });
});

test("detects reporting an unavailable count as zero", async t => {
  const result = await mockParity(t, { mutateUsage(turn, usage) {
    if (turn === "read") usage.cache_creation_input_tokens = 0;
  } });
  assert.deepEqual(result, { status: "fail", leg: "gateway", check: "read" });
});

test("detects a gateway that waits for stream completion before forwarding a delta", { timeout: 8000 }, async t => {
  assert.deepEqual(await mockParity(t, { bufferStream: true }), { status: "fail", leg: "gateway", check: "stream" });
});

test("detects a stream that ends after a delta but before completion", async t => {
  assert.deepEqual(await mockParity(t, { dropCompletion: true }), { status: "fail", leg: "gateway", check: "stream" });
});

async function mockCodex(t, { bufferStream = false, mutateTail = tail => tail } = {}) {
  const { created, delta, complete } = codexFixtureEvents();
  const tail = Promise.withResolvers();
  const done = "data: [DONE]\n\n";
  let calls = 0, released = false;
  const server = createServer((req, res) => {
    void serve(req, res).catch(() => res.destroy());
  }).listen(0, "127.0.0.1");
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");

  async function serve(req, res) {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/responses");
    assert.equal((await readFixtureJson(req)).stream, true);
    calls++;
    res.once("close", tail.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (!bufferStream) {
      res.write(created + delta.slice(0, -1));
      await immediate();
      assert.equal(released, false, "the delta frame is still incomplete");
      res.write(delta.slice(-1));
    }
    await tail.promise;
    if (!res.destroyed) res.end((bufferStream ? created + delta : "") + mutateTail(complete + done, done));
  }

  const result = await compareCodexParity({
    get calls() { return calls; },
    releaseTail() {
      released = true;
      tail.resolve();
    },
  }, { origin: `http://127.0.0.1:${server.address().port}`, headers: { "content-type": "application/json" } });
  return { result, released };
}

test("releases Codex completion after a complete delta frame and requires one DONE", async t => {
  assert.deepEqual(await mockCodex(t), { result: { status: "pass", stream: codexStream }, released: true });
});

const codexStreamFailure = { status: "fail", leg: "gateway", check: "codex-stream" };
test("fails if Codex is buffered until completion", { timeout: 8000 }, async t => {
  assert.deepEqual(await mockCodex(t, { bufferStream: true }), { result: codexStreamFailure, released: false });
});

for (const [name, mutateTail] of [
  ["no completion", () => ""],
  ["truncated frame", tail => tail.slice(0, -1)],
  ["no DONE", (tail, done) => tail.slice(0, -done.length)],
  ["duplicate DONE", (tail, done) => tail + done],
  ["incorrect response total", tail => tail.replace('"total_tokens":10', '"total_tokens":"synthetic-hidden-marker"')],
  ["missing response total", tail => tail.replace(',"total_tokens":10', "")],
]) {
  test(`rejects Codex SSE with ${name}`, async t => {
    assert.deepEqual(await mockCodex(t, { mutateTail }), { result: codexStreamFailure, released: true });
  });
}

test("requires exactly one native Codex usage row with the expected scope, model and counts", async t => {
  const state = await mkdtemp(join(tmpdir(), "gomodel-codex-parity-usage-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const db = new DatabaseSync(join(state, "fixture.sqlite"));
  try {
    db.exec(`CREATE TABLE usage (
      endpoint TEXT, user_path TEXT, provider_name TEXT, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER
    )`);
    const insert = db.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?)");
    insert.run("/p/anthropic/v1/messages", "/", "anthropic", "fixture-model", 9, 3, 12);
    const codexRow = ["/v1/responses", codexUsage.user_path, codexUsage.provider_name, codexUsage.model, 7, 3, 10];
    const failed = { status: "fail", leg: "gateway", check: "codex-usage" };
    assert.deepEqual(await checkCodexUsage(state), failed, "usage in another endpoint cannot satisfy the gate");

    for (const [field, index, value] of [
      ["scope", 1, "/projects/synthetic-hidden-marker"], ["model", 3, "wrong-model"],
      ["input", 4, 8], ["output", 5, 2], ["total", 6, 11], ["missing total", 6, null],
    ]) {
      const wrongRow = [...codexRow];
      wrongRow[index] = value;
      insert.run(...wrongRow);
      assert.deepEqual(await checkCodexUsage(state), failed, field);
      db.exec("DELETE FROM usage WHERE endpoint = '/v1/responses'");
    }
    insert.run(...codexRow);
    assert.deepEqual(await checkCodexUsage(state), { status: "pass", usage: codexUsage });
    insert.run(...codexRow);
    assert.deepEqual(await checkCodexUsage(state), failed, "duplicate native usage");
  } finally {
    db.close();
  }
});

for (const forced of [false, true]) {
  test(`a result deadline removes scratch after confirmed ${forced ? "forced" : "graceful"} exit`,
    { timeout: 12_000 }, async t => {
      const state = await mkdtemp(join(tmpdir(), "gomodel-parity-deadline-"));
      t.after(() => rm(state, { recursive: true, force: true }));
      await writeFile(join(state, "config.yaml"), "{}", { mode: 0o600 });
      const standIn = spawn(process.execPath, ["-e", `
        setInterval(() => {}, 1000);
        process.on("disconnect", () => { ${forced ? "" : "process.exit(0);"} });
        process.send("ready");
      `], { detached: true, env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"] });
      try {
        const [ready] = await once(standIn, "message", { signal: AbortSignal.timeout(5000) });
        assert.equal(ready, "ready");
        const signal = AbortSignal.timeout(0);
        assert.deepEqual(await collectParityResult(state, standIn, signal),
          { status: "fail", check: "fixture-runtime" });
        if (forced) assert.equal(standIn.signalCode, "SIGKILL");
        else assert.equal(standIn.exitCode, 0);
        await assert.rejects(stat(state), { code: "ENOENT" });
      } finally {
        if (standIn.pid && standIn.exitCode === null && standIn.signalCode === null) {
          await stopQualification(standIn, { graceMs: 0 });
        }
      }
    });
}

test("a passing stream and usage result still fails on unsuccessful fixture teardown", { timeout: 7000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), "gomodel-parity-exit-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const standIn = spawn(process.execPath, ["-e", `
    process.on("disconnect", () => process.exit(2));
    process.send({ status: "pass", checks: { codex: ${JSON.stringify({ ...codexStream, native_usage: codexUsage })} } });
  `], { detached: true, env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  try {
    assert.deepEqual(await collectParityResult(state, standIn, AbortSignal.timeout(4000)),
      { status: "fail", check: "fixture-runtime" });
    assert.equal(standIn.exitCode, 2);
    await assert.rejects(stat(state), { code: "ENOENT" });
  } finally {
    if (standIn.pid && standIn.exitCode === null && standIn.signalCode === null) {
      await stopQualification(standIn, { graceMs: 0 });
    }
  }
});

const script = fileURLToPath(new URL("../scripts/verify-gomodel-parity.mjs", import.meta.url));
const scope = "synthetic-gomodel-parity";
const binary = process.env.GOMODEL_QUALIFICATION_BINARY;

function cli(mode, pinnedBinary = "") {
  const result = spawnSync(process.execPath, [script, mode], {
    encoding: "utf8", timeout: 33_000,
    env: { TMPDIR: process.env.TMPDIR, GOMODEL_QUALIFICATION_BINARY: pinnedBinary },
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, "");
  return { code: result.status, report: JSON.parse(result.stdout) };
}

test("CLI rejects live mode and requires a pinned executable for synthetic mode", () => {
  assert.deepEqual(cli("--live"), { code: 1, report: { scope, status: "fail", check: "synthetic-mode-required" } });
  assert.deepEqual(cli("--synthetic"), { code: 1, report: { scope, status: "fail", check: "pinned-binary" } });
});

test("pinned GoModel passes Anthropic passthrough, Codex streaming and native Codex usage", { skip: !binary, timeout: 35_000 }, t => {
  const result = cli("--synthetic", binary);
  assert.deepEqual(result, { code: 0, report: { scope, status: "pass", checks: {
    ...pass.checks, codex: { ...codexStream, native_usage: codexUsage },
  } } });
  t.diagnostic(JSON.stringify(result.report));
});
