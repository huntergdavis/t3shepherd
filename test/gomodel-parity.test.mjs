import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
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
  checkAnthropicUsage, checkCodexUsage, checkDecisionUsage, checkManagedKeyBoundary, collectParityResult,
  compareAnthropicParity, compareCodexParity, createAnthropicParityFixture,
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
      direct: { cache_creation_input_tokens: 0, cache_read_input_tokens: 48, delta_before_completion: true },
      gateway: { cache_creation_input_tokens: 0, cache_read_input_tokens: 48, delta_before_completion: true },
    },
  },
};

const anthropicUsage = {
  endpoint: "/p/anthropic/v1/messages", user_path: "/projects/fixture-claude/roles/writer",
  provider_name: "anthropic", model: "fixture-model", labels: ["project:fixture-claude", "provider:claudeagent", "role:writer"],
  requests: 3, input_tokens: 24, output_tokens: 9, total_tokens: 33,
  turns: {
    create: { input_tokens: 7, output_tokens: 3, total_tokens: 10,
      cache_creation_input_tokens: 48, cache_read_input_tokens: null },
    read: { input_tokens: 8, output_tokens: 3, total_tokens: 11,
      cache_creation_input_tokens: null, cache_read_input_tokens: 48 },
    stream: { input_tokens: 9, output_tokens: 3, total_tokens: 12,
      cache_creation_input_tokens: null, cache_read_input_tokens: 48 },
  },
};

const codexStream = { delta_before_completion: true, done_events: 1,
  response_usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } };
const codexUsage = { requests: 1, user_path: "/projects/fixture-codex", provider_name: "fixture-codex",
  model: "fixture-model", input_tokens: 7, output_tokens: 3, total_tokens: 10 };
const decisionTokens = { input_tokens: 9, output_tokens: 3, total_tokens: 12 };
const decisionUsage = {
  source: "/admin/usage/breakdown", user_path: "/projects/fixture-decisions/roles/decision-router",
  provider_name: "opencode-decisions", model: "gpt-6-luna-decision",
  labels: ["project:fixture-decisions", "provider:opencode-decisions", "role:decision-router", "vmodel:shepherd/decision"],
  requests: 1, ...decisionTokens,
};
const decisions = {
  system_one_path: "/v1/systemone", model: "gpt-6-luna-decision",
  predicate: { name: "urgent", type: "predicate", probability: 0.75 }, response_usage: decisionTokens,
  native_usage: decisionUsage, out_of_range: { native_status: 200, boundary_status: 502 },
};
const managedBoundary = {
  admin_breakdown: { path: "/admin/usage/breakdown", statuses: { anthropic: 403, codex: 403, decisions: 403 } },
  anthropic_passthrough: { path: "/p/anthropic/v1/messages", statuses: { codex: 403, decisions: 403 } },
  decision_chat: { path: "/v1/chat/completions", model: "anthropic/fixture-model", status: 400, code: "model_access_denied" },
};
const publicBoundary = {
  decision_token_denials: {
    "/usage": 403, "/usage?days=1": 403, "/usage?days=7": 403, "/usage?days=30": 403,
    "/v1/usage": 403, "/admin/usage/breakdown": 403, "/admin/auth-keys": 403,
  },
  desk_token_decisions_status: 403,
  desk_usage: { status: 200, scope: "/projects/fixture-decisions", requests: 1 },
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

test("requires one non-billable native Anthropic row per gateway response with the expected scope and counts", async t => {
  const state = await mkdtemp(join(tmpdir(), "gomodel-anthropic-parity-usage-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const db = new DatabaseSync(join(state, "fixture.sqlite"));
  try {
    db.exec(`CREATE TABLE usage (
      provider_id TEXT, user_path TEXT, provider_name TEXT, model TEXT, labels TEXT, cache_type TEXT, billable INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, raw_data TEXT, endpoint TEXT
    )`);
    const insert = db.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const [turn, counts] of Object.entries(anthropicUsage.turns).reverse()) {
      const { input_tokens, output_tokens, total_tokens, ...cacheTokens } = counts;
      const rawData = Object.fromEntries(Object.entries(cacheTokens).filter(([, count]) => count !== null));
      insert.run("msg_fixture_" + turn, anthropicUsage.user_path, anthropicUsage.provider_name, anthropicUsage.model,
        JSON.stringify(anthropicUsage.labels.toReversed()), null, 0, input_tokens, output_tokens, total_tokens,
        JSON.stringify(rawData), anthropicUsage.endpoint);
    }
    assert.deepEqual(await checkAnthropicUsage(state), { status: "pass", usage: anthropicUsage });
    db.exec("CREATE TEMP TABLE original_usage AS SELECT * FROM usage");

    for (const [name, sql] of [
      ["missing turn", "DELETE FROM usage WHERE provider_id = 'msg_fixture_create'"],
      ["duplicate turn", "UPDATE usage SET provider_id = 'msg_fixture_create' WHERE provider_id = 'msg_fixture_read'"],
      ["extra row", "INSERT INTO usage SELECT * FROM usage WHERE provider_id = 'msg_fixture_create'"],
      ["wrong endpoint", "UPDATE usage SET endpoint = '/v1/messages' WHERE provider_id = 'msg_fixture_stream'"],
      ["wrong scope", "UPDATE usage SET user_path = '/projects/synthetic-hidden-marker'"],
      ["wrong provider", "UPDATE usage SET provider_name = 'other'"],
      ["wrong model", "UPDATE usage SET model = 'other'"],
      ["wrong labels", "UPDATE usage SET labels = '[]'"],
      ["response cache hit", "UPDATE usage SET cache_type = 'exact'"],
      ["billable row", "UPDATE usage SET billable = 1"],
      ["wrong total", "UPDATE usage SET total_tokens = 13 WHERE provider_id = 'msg_fixture_stream'"],
      ["missing cache count", "UPDATE usage SET raw_data = NULL WHERE provider_id = 'msg_fixture_stream'"],
    ]) {
      db.exec(sql);
      assert.deepEqual(await checkAnthropicUsage(state), { status: "fail", leg: "gateway", check: "anthropic-usage" }, name);
      db.exec("DELETE FROM usage; INSERT INTO usage SELECT * FROM original_usage");
    }
  } finally {
    db.close();
  }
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

test("checks Decisions accounting from the native breakdown, including scope and every label", async t => {
  const dimensions = { row_dimension: "user_path", column_dimension: "label" };
  const empty = { ...dimensions, rows: [], columns: [], cells: [] };
  const columns = decisionUsage.labels.toReversed().map(key => ({ key }));
  const cells = columns.map((_label, column) => ({ row: 0, column, requests: 1, ...decisionTokens }));
  const breakdown = { ...dimensions, rows: [{ key: decisionUsage.user_path }], columns, cells };
  let reply = breakdown;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(requests.length === 1 ? empty : reply));
  }).listen(0, "127.0.0.1");
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: "Bearer synthetic-admin" };
  assert.deepEqual(await checkDecisionUsage(origin, headers), { status: "pass", usage: decisionUsage });
  assert.equal(requests.length, 2, "waits for the buffered usage write");
  for (const request of requests) {
    const url = new URL(request, origin);
    assert.equal(url.pathname, decisionUsage.source);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      rows: "user_path", columns: "label", metric: "requests", cache_mode: "all",
      endpoint: "/v1/decisions", model: decisionUsage.model, provider: decisionUsage.provider_name,
    });
  }

  const [first, ...rest] = cells;
  for (const [name, invalid] of [
    ["missing usage", empty],
    ["spoofed scope", { ...breakdown, rows: [{ key: "/projects/synthetic-hidden-marker" }] }],
    ["missing label", { ...breakdown, columns: columns.slice(1), cells: cells.slice(0, -1) }],
    ["duplicate requests", { ...breakdown, cells: [{ ...first, requests: 2 }, ...rest] }],
    ["duplicate label cell", { ...breakdown, cells: [first, ...rest.slice(1), first] }],
    ["wrong token total", { ...breakdown, cells: [{ ...first, total_tokens: 11 }, ...rest] }],
  ]) {
    reply = invalid;
    assert.deepEqual(await checkDecisionUsage(origin, headers, 0),
      { status: "fail", leg: "gateway", check: "decisions-usage" }, name);
  }
});

test("requires native authorization denials and discards private error details", async t => {
  const keys = {
    anthropic: { authorization: "Bearer synthetic-anthropic" },
    codex: { authorization: "Bearer synthetic-codex" },
    decisions: { authorization: "Bearer synthetic-decisions" },
  };
  const routes = [
    ["GET /admin/usage/breakdown", keys.anthropic.authorization],
    ["GET /admin/usage/breakdown", keys.codex.authorization],
    ["GET /admin/usage/breakdown", keys.decisions.authorization],
    ["POST /p/anthropic/v1/messages", keys.codex.authorization],
    ["POST /p/anthropic/v1/messages", keys.decisions.authorization],
    ["POST /v1/chat/completions", keys.decisions.authorization],
  ];
  const seen = [];
  let fault;
  const server = createServer((req, res) => {
    req.resume();
    const route = req.method + " " + req.url.split("?", 1)[0];
    seen.push([route, req.headers.authorization]);
    const chat = route === "POST /v1/chat/completions";
    const currentFault = fault?.route === route && fault.credential === req.headers.authorization ? fault : undefined;
    const status = currentFault?.status ?? (chat ? 400 : 403);
    const code = currentFault?.code ?? (chat ? "model_access_denied" : "forbidden");
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code, detail: "synthetic-private-detail" } }));
  }).listen(0, "127.0.0.1");
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await checkManagedKeyBoundary(origin, keys), { status: "pass", evidence: managedBoundary });
  assert.deepEqual(seen, routes);

  for (const [probe, status, code, check] of [
    [0, 200, "unexpected-access", "managed-key-admin"],
    [1, 404, "not-found", "managed-key-admin"],
    [2, 200, "unexpected-access", "managed-key-admin"],
    [3, 200, "unexpected-access", "managed-key-passthrough"],
    [4, 404, "not-found", "managed-key-passthrough"],
    [5, 400, "bad-request", "managed-decision-model"],
  ]) {
    const [route, credential] = routes[probe];
    fault = { route, credential, status, code };
    assert.deepEqual(await checkManagedKeyBoundary(origin, keys), { status: "fail", leg: "gateway", check });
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

function cli(mode, pinnedBinary = "", temp = process.env.TMPDIR) {
  const result = spawnSync(process.execPath, [script, mode], {
    encoding: "utf8", timeout: 33_000,
    env: { TMPDIR: temp, GOMODEL_QUALIFICATION_BINARY: pinnedBinary },
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, "");
  return { code: result.status, report: JSON.parse(result.stdout) };
}

test("CLI rejects live mode and requires a pinned executable for synthetic mode", () => {
  assert.deepEqual(cli("--live"), { code: 1, report: { scope, status: "fail", check: "synthetic-mode-required" } });
  assert.deepEqual(cli("--synthetic"), { code: 1, report: { scope, status: "fail", check: "pinned-binary" } });
});

test("pinned GoModel passes Anthropic, Codex, Decisions and key boundary parity with teardown",
  { skip: !binary, timeout: 35_000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), "gomodel-parity-cli-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const result = cli("--synthetic", binary, temp);
  assert.deepEqual(result, { code: 0, report: { scope, status: "pass", checks: {
    ...pass.checks, anthropic_native_usage: anthropicUsage, codex: { ...codexStream, native_usage: codexUsage }, decisions,
    key_boundary: { managed: managedBoundary, public_fixture: publicBoundary },
  } } });
  assert.deepEqual(await readdir(temp), []);
  t.diagnostic(JSON.stringify(result.report));
});
