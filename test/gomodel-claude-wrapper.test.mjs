import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startGoModelAttributionShim } from "../lib/gomodel-attribution-shim.mjs";

const wrapper = fileURLToPath(new URL("../packaging/wrappers/claude", import.meta.url));
const binary = fileURLToPath(new URL("./fixtures/gomodel-fake-claude.mjs", import.meta.url));
const args = ["--print", "an argument with spaces", "", "quote' \" $literal", "--", "-flag-shaped"];
const writerBase = "/attr/p/alpha/r/writer/prov/claudeagent";
const route = writerBase + "/v1/messages";
const betaRoute = route + "?beta=true";
const gatewayRoute = "/p/anthropic/v1/messages";
const shimToken = "synthetic-claude-shim-token";
const gatewayToken = "synthetic-claude-gateway-token";
const directToken = "synthetic-claude-direct-token";
const directKey = "synthetic-claude-direct-api-key";
const firstFrame = 'event: content_block_delta\r\ndata: {"text":"Synthetic café 🧪"}\r\n\r\n';
const tail = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const timeout = { timeout: 45_000 };

function nativeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "gomodel-claude-"));
  const stateDbPath = join(dir, "statev2.sqlite");
  const registryDbPath = join(dir, "roles.sqlite");
  const projectRoot = join(dir, "project");
  const writerRoot = join(dir, "writer-worktree");
  const writerCwd = join(writerRoot, "src");
  const reviewerCwd = join(dir, "reviewer-worktree");
  const otherCwd = writerRoot + "-other";
  for (const path of [projectRoot, writerCwd, reviewerCwd, otherCwd]) mkdirSync(path, { recursive: true });
  const state = new DatabaseSync(stateDbPath);
  const registry = new DatabaseSync(registryDbPath);
  t.after(() => {
    state.close();
    registry.close();
    rmSync(dir, { recursive: true, force: true });
  });
  state.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, provider_instance_id TEXT, active_provider_thread_id TEXT,
      payload_json TEXT, archived_at TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, provider_instance_id TEXT,
      provider_thread_id TEXT, completed_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider_instance_id TEXT, driver TEXT
    );
  `);
  state.prepare("INSERT INTO projection_projects VALUES ('Alpha', ?, NULL, NULL)").run(projectRoot);
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  function addLane(thread, role, worktreePath, driver = "claudeAgent") {
    const instance = driver + "-" + thread;
    const providerThread = "provider-" + thread;
    state.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, 'Alpha', ?, ?, ?, NULL, NULL)")
      .run(thread, instance, providerThread, JSON.stringify({ worktreePath }));
    state.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, 'running', ?, ?, NULL)")
      .run("run-" + thread, thread, instance, providerThread);
    state.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)")
      .run(providerThread, thread, instance, driver);
    registry.prepare("INSERT INTO bindings VALUES ('environment', 'Alpha', ?, ?, NULL)").run(role, thread);
  }
  addLane("writer", "Writer", writerRoot);
  addLane("reviewer", "Reviewer", reviewerCwd);
  addLane("codex", "Coordinator", writerRoot, "codex");
  registry.exec("INSERT INTO bindings VALUES ('other', 'Alpha', 'Owner', 'writer', NULL)");
  return {
    addLane, state, otherCwd, reviewerCwd, writerCwd, writerRoot,
    config: { cwd: writerCwd, stateDbPath, registryDbPath, environmentId: "environment", shimToken, gatewayToken },
    env: {
      HOME: dir, TMPDIR: dir, PATH: dirname(process.execPath), NODE_NO_WARNINGS: "1", PWD: reviewerCwd,
      T3SHEPHERD_CLAUDE_BIN: binary, T3SHEPHERD_CLAUDE_STATE_DB: stateDbPath,
      T3SHEPHERD_CLAUDE_REGISTRY_DB: registryDbPath, T3SHEPHERD_CLAUDE_ENVIRONMENT_ID: "environment",
      T3SHEPHERD_CLAUDE_SHIM_TOKEN: shimToken, T3_THREAD_ID: "reviewer",
      ANTHROPIC_AUTH_TOKEN: directToken, ANTHROPIC_API_KEY: directKey,
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-claude-direct-oauth", GOMODEL_MASTER_KEY: "synthetic-claude-master",
    },
  };
}

async function listen(t, serve) {
  const server = createServer(serve).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, "listening");
  return { server, url: "http://127.0.0.1:" + server.address().port };
}

async function staged(t, native, { claude = native.config, reply = res => res.end() } = {}) {
  const calls = [];
  const gateway = await listen(t, (req, res) => {
    void text(req).then(body => {
      const { headers } = req;
      const authorized = headers.authorization === "Bearer " + gatewayToken && headers["x-api-key"] === undefined;
      const protocol = Object.fromEntries(
        ["anthropic-version", "anthropic-beta", "cache-control", "pragma", "if-none-match"]
          .map(name => [name, req.headersDistinct[name]]),
      );
      calls.push({
        path: req.url, method: req.method, authorized, protocol, body,
        userPath: headers["x-gomodel-user-path"], labels: headers["x-gomodel-labels"],
        callerClaims: "x-t3-run-id" in headers || "x-forwarded-host" in headers,
      });
      if (![gatewayRoute, gatewayRoute + "?beta=true"].includes(req.url) || !authorized) {
        res.writeHead(401).end("fixture gateway denied");
      }
      else reply(res);
    }).catch(() => res.destroy());
  });
  const shim = await startGoModelAttributionShim({ gomodelUrl: gateway.url, claude });
  t.after(shim.close);
  return { calls, gateway, shim };
}

function launch(t, cwd, env) {
  const child = spawn(wrapper, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const frame = Promise.withResolvers();
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", chunk => {
    stdout += chunk;
    if (stdout.includes(firstFrame)) frame.resolve();
  });
  const done = Promise.all([once(child, "close"), text(child.stderr)]).then(([[code, signal], stderr]) => ({
    code, signal, stdout, stderr,
  }));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await done.catch(() => {});
  });
  return { child, done, frame: frame.promise };
}

function transcript(result) {
  const newline = result.stdout.indexOf("\n");
  assert.notEqual(newline, -1);
  return { launch: JSON.parse(result.stdout.slice(0, newline)), body: result.stdout.slice(newline + 1) };
}

function envDigest(env) {
  const entries = Object.keys(env).sort().map(key => [key, env[key]]);
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

async function send(url, path, headers, method = "POST") {
  const req = request(url, { path, method, headers, agent: false });
  const reply = once(req, "response");
  req.end("{}");
  const [response] = await reply;
  return { status: response.statusCode, headers: response.headers, body: await text(response) };
}

test("Claude uses spawn cwd and streams exact Messages data before the fixture sends the tail", timeout, async t => {
  const native = nativeFixture(t);
  const held = Promise.withResolvers();
  t.after(held.resolve);
  const { calls, shim } = await staged(t, native, {
    reply(res) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": ["private", "no-cache"], etag: '"reply-tag"' });
      res.write(firstFrame);
      void held.promise.then(() => res.end(tail));
    },
  });
  const env = { ...native.env, SHIM_URL: shim.url };
  const running = launch(t, native.writerCwd, env);
  await Promise.race([running.frame, running.done.then(() => assert.fail("Claude exited before receiving the held frame"))]);
  held.resolve();
  const result = await running.done;
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  const expectedEnv = { ...env, ANTHROPIC_BASE_URL: shim.url + writerBase, ANTHROPIC_AUTH_TOKEN: shimToken };
  delete expectedEnv.ANTHROPIC_API_KEY;
  delete expectedEnv.CLAUDE_CODE_OAUTH_TOKEN;
  delete expectedEnv.GOMODEL_MASTER_KEY;
  delete expectedEnv.T3SHEPHERD_CLAUDE_SHIM_TOKEN;
  assert.deepEqual(transcript(result), {
    launch: {
      args, cwd: native.writerCwd, status: 200, envDigest: envDigest(expectedEnv),
      contentType: "text/event-stream", cacheControl: ["private", "no-cache"], etag: '"reply-tag"',
    },
    body: firstFrame + tail,
  });
  assert.deepEqual(calls, [{
    path: "/p/anthropic/v1/messages", method: "POST", authorized: true, callerClaims: false,
    userPath: "/projects/alpha/roles/writer", labels: "project:alpha,role:writer,provider:claudeagent",
    protocol: {
      "anthropic-version": ["2023-06-01"], "anthropic-beta": ["prompt-caching-2024-07-31", "fixture-beta, fixture-next"],
      "cache-control": ["max-age=0", "no-transform"], pragma: ["no-cache"], "if-none-match": ['"fixture-tag"'],
    },
    body: '{"stream":true,"system":[{"type":"text","text":"Synthetic café","cache_control":{"type":"ephemeral"}}]}',
  }]);
});

test("the same launcher resolves a second worktree and cannot change a listener's pinned path", timeout, async t => {
  const native = nativeFixture(t);
  const writer = await staged(t, native);
  const wrong = await launch(t, native.reviewerCwd, { ...native.env, SHIM_URL: writer.shim.url }).done;
  assert.equal(wrong.code, 9);
  assert.equal(transcript(wrong).launch.status, 400);
  assert.equal(writer.calls.length, 0);

  const reviewer = await staged(t, native, { claude: { ...native.config, cwd: native.reviewerCwd } });
  const result = await launch(t, native.reviewerCwd, { ...native.env, SHIM_URL: reviewer.shim.url }).done;
  assert.equal(result.code, 0);
  assert.equal(reviewer.calls.length, 1);
  assert.equal(reviewer.calls[0].userPath, "/projects/alpha/roles/reviewer");
  assert.equal(reviewer.calls[0].labels, "project:alpha,role:reviewer,provider:claudeagent");
});

test("unresolved, ambiguous, and invalid fixture context fails before launching Claude", timeout, async t => {
  const native = nativeFixture(t);
  let traffic = 0;
  const decoy = await listen(t, (_req, res) => res.writeHead(500).end());
  decoy.server.on("connection", () => traffic++);
  const env = { ...native.env, SHIM_URL: decoy.url };
  async function refused(cwd, input) {
    const result = await launch(t, cwd, input).done;
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Claude wrapper could not start/);
  }

  await refused(native.otherCwd, env);
  await refused(native.writerCwd, { ...env, SHIM_URL: "http://localhost:3775" });
  await refused(native.writerCwd, { ...env, T3SHEPHERD_CLAUDE_SHIM_TOKEN: "invalid token" });
  await refused(native.writerCwd, { ...env, T3SHEPHERD_CLAUDE_ENVIRONMENT_ID: "missing" });
  native.state.prepare("INSERT INTO projection_projects VALUES ('Beta', ?, NULL, NULL)").run(native.writerRoot);
  await refused(native.writerCwd, env);
  native.state.exec("DELETE FROM projection_projects WHERE project_id = 'Beta'");
  native.addLane("second", "Reviewer", native.writerRoot);
  await refused(native.writerCwd, env);
  await assert.rejects(
    startGoModelAttributionShim({ gomodelUrl: decoy.url, claude: native.config }), /requires one attributed lane/,
  );
  assert.equal(traffic, 0);
});

test("Claude accepts only the exact Messages targets with its own bearer", timeout, async t => {
  const native = nativeFixture(t);
  const { calls, gateway, shim } = await staged(t, native);
  const authorization = "Bearer " + shimToken;
  for (const path of [
    "/v1/messages", gatewayRoute, writerBase + "/v1/messages/count_tokens", route + "/",
    writerBase + "/v1/messages/count_tokens?beta=true", gatewayRoute + "?beta=true", "/admin/auth-keys?beta=true",
    route + "?", route + "?beta=false", route + "?beta=True", route + "?beta=%74rue",
    route + "?%62eta=true", betaRoute + "&beta=true", betaRoute + "&extra=1", betaRoute + "&",
    route.replace("/r/writer", "/r/Writer"), route.replace("/r/writer", "/r/reviewer"),
    betaRoute.replace("/r/writer", "/r/reviewer"),
    route.replace("/r/writer", "/r/../writer"), route.replace("/r/writer", "/r/writer%2Fowner"),
    route.replace("claudeagent", "codex"), shim.url + route, shim.url + betaRoute, "/shared/prov/codex/v1/responses",
  ]) assert.equal((await send(shim.url, path, { authorization })).status, 400, path);
  for (const target of [route, betaRoute]) {
    const wrongMethod = await send(shim.url, target, { authorization }, "GET");
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.allow, "POST");

    for (const headers of [
      {}, { authorization: "Bearer " + directToken }, { authorization: "Bearer " + gatewayToken },
      { "x-api-key": shimToken }, { authorization, "x-api-key": directKey },
      { "X-GoModel-User-Path": "/projects/alpha/roles/writer", "X-GoModel-Labels": "role:writer" },
    ]) assert.equal((await send(shim.url, target, headers)).status, 401);
    assert.equal((await send(shim.url, target, ["Authorization", authorization, "authorization", authorization])).status, 400);
    assert.equal((await send(shim.url, target, { authorization, connection: "authorization" })).status, 400);
  }
  await assert.rejects(startGoModelAttributionShim({
    gomodelUrl: gateway.url, claude: { ...native.config, gatewayToken: shimToken },
  }), /distinct shim and gateway/);
  await assert.rejects(startGoModelAttributionShim({
    gomodelUrl: gateway.url, claude: native.config, attribution: {},
  }), /one provider per shim listener/);
  const codex = await startGoModelAttributionShim({ gomodelUrl: gateway.url });
  t.after(codex.close);
  assert.equal((await send(codex.url, route, { authorization })).status, 400);
  assert.equal((await send(codex.url, betaRoute, { authorization })).status, 400);
  assert.equal(calls.length, 0);

  const response = await send(shim.url, betaRoute, {
    authorization, "anthropic-version": "2023-06-01", "anthropic-beta": "fixture-beta",
    "X-GoModel-User-Path": "/projects/alpha/roles/reviewer", "X-GoModel-Labels": "role:reviewer",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{
    path: gatewayRoute + "?beta=true", method: "POST", authorized: true, callerClaims: false,
    userPath: "/projects/alpha/roles/writer", labels: "project:alpha,role:writer,provider:claudeagent",
    protocol: {
      "anthropic-version": ["2023-06-01"], "anthropic-beta": ["fixture-beta"],
      "cache-control": undefined, pragma: undefined, "if-none-match": undefined,
    },
    body: "{}",
  }]);
});

test("a valid shim bearer cannot override a gateway denial", timeout, async t => {
  const native = nativeFixture(t);
  const { calls, shim } = await staged(t, native, {
    claude: { ...native.config, gatewayToken: "synthetic-wrong-gateway-token" },
  });
  const result = await launch(t, native.writerCwd, { ...native.env, SHIM_URL: shim.url }).done;
  assert.equal(result.code, 9);
  const { launch: observed, body } = transcript(result);
  assert.equal(observed.status, 401);
  assert.equal(body, "fixture gateway denied");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorized, false);
});

for (const mode of ["Claude client abort", "wrapper SIGTERM"]) {
  test(`${mode} closes the unfinished gateway response`, timeout, async t => {
    const native = nativeFixture(t);
    const closed = Promise.withResolvers();
    const { shim } = await staged(t, native, {
      reply(res) {
        res.once("close", () => closed.resolve(res.writableFinished));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(firstFrame);
      },
    });
    const terminate = mode === "wrapper SIGTERM";
    const env = { ...native.env, SHIM_URL: shim.url, FAKE_CLAUDE_ABORT: terminate ? "0" : "1" };
    const running = launch(t, native.writerCwd, env);
    if (terminate) {
      await Promise.race([running.frame, running.done.then(() => assert.fail("Claude exited before receiving the held frame"))]);
      assert.equal(running.child.kill("SIGTERM"), true);
      assert.equal((await running.done).signal, "SIGTERM");
    } else {
      assert.equal((await running.done).code, 0);
    }
    assert.equal(await closed.promise, false);
  });
}

test("bypass preserves all args and environment and makes zero connections to the shim", timeout, async t => {
  const native = nativeFixture(t);
  let shimConnections = 0;
  const decoy = await listen(t, (_req, res) => res.writeHead(500).end());
  decoy.server.on("connection", () => shimConnections++);
  const directCalls = [];
  const direct = await listen(t, (req, res) => {
    directCalls.push({
      path: req.url, bearer: req.headers.authorization === "Bearer " + directToken,
      apiKey: req.headers["x-api-key"] === directKey,
    });
    req.resume();
    res.end("direct fixture");
  });
  const env = {
    ...native.env, SHIM_URL: decoy.url, ANTHROPIC_BASE_URL: direct.url,
    T3SHEPHERD_BYPASS_GOMODEL: "1", T3SHEPHERD_CLAUDE_STATE_DB: "unusable", T3SHEPHERD_CLAUDE_SHIM_TOKEN: "",
  };
  const result = await launch(t, native.otherCwd, env).done;
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(transcript(result), {
    launch: { args, cwd: native.otherCwd, status: 200, envDigest: envDigest(env) },
    body: "direct fixture",
  });
  assert.deepEqual(directCalls, [{ path: "/v1/messages", bearer: true, apiKey: true }]);
  assert.equal(shimConnections, 0);
});
