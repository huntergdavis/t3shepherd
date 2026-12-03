import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openLoopback, readFixtureJson, stopQualification } from "../scripts/gomodel-qualification-runtime.mjs";
import { collectParityResult, compareAnthropicParity, createAnthropicParityFixture } from "../scripts/verify-gomodel-parity.mjs";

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

const script = fileURLToPath(new URL("../scripts/verify-gomodel-parity.mjs", import.meta.url));
const scope = "synthetic-anthropic-passthrough";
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

test("pinned GoModel preserves the Anthropic fixture on its native passthrough route", { skip: !binary, timeout: 35_000 }, t => {
  const result = cli("--synthetic", binary);
  assert.deepEqual(result, { code: 0, report: { scope, ...pass } });
  t.diagnostic(JSON.stringify(result.report));
});
