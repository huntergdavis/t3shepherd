import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GOMODEL_URL, TAGGING_HEADER, USER_PATH_HEADER, VIRTUAL_MODELS } from "../lib/gomodel-contract.mjs";
import { goModelAsset } from "../lib/gomodel-release.mjs";

const bootstrap = new URL("../scripts/gomodel-bootstrap-keys.mjs", import.meta.url);
const stagedFixture = `import { runStagedBootstrap } from ${JSON.stringify(bootstrap.href)};
await runStagedBootstrap(process.argv.slice(1), process.env);`;
const install = new URL("../scripts/gomodel-install.sh", import.meta.url).pathname;
const master = "synthetic-private-master";
const diagnostic = "synthetic-private-diagnostic";
const modelsByName = {
  "claude-agent": ["anthropic/"],
  codex: ["chatgpt/"],
  "pilot-pi": ["gemini/"],
  "decision-router": ["shepherd/decision"],
};

async function scratch(t) {
  const home = await mkdtemp(join(tmpdir(), "gomodel-fixture-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, keys: join(home, ".config", "t3shepard", "gomodel", "keys") };
}

function launched(exec, args, env, fdValue) {
  const child = spawn(exec, args, { env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe", ...(fdValue === undefined ? [] : ["pipe"])] });
  // A held CLI may exit without reading the synthetic credential on FD 3.
  child.stdio[3]?.on("error", error => {
    if (error.code !== "EPIPE" && error.code !== "ECONNRESET") throw error;
  });
  child.stdio[3]?.end(fdValue);
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  return once(child, "close").then(([status]) => ({ status, output }));
}

async function gateway(t, onPost) {
  const rows = new Map();
  const posts = [];
  const requests = [];
  const server = createServer(async (req, res) => {
    const path = req.url;
    const token = req.headers.authorization?.slice(7);
    requests.push({ path, token });
    const json = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path === "/v1/auth/verify") {
      if (token === master) return json(200, { valid: true, method: "master_key" });
      const row = rows.get(token);
      return row ? json(200, { valid: true, method: "api_key", key_id: row.id, user_path: row.user_path }) :
        json(401, { error: diagnostic });
    }
    if (token !== master || path !== "/admin/auth-keys") return json(403, { error: diagnostic });
    if (req.method === "GET") return json(200, [...rows.values()]);
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    posts.push(data);
    // Match the pinned release: the legacy flags stay on read beside the
    // api_access list they map to, and an unset user_path is omitted. The id
    // is exposed by auth/verify and the plaintext only by the POST.
    const { dashboard_access, passthrough_access, ...scope } = data;
    const api_access = ["standard", ...(passthrough_access ? ["passthrough"] : []), ...(dashboard_access ? ["admin"] : [])];
    const row = { ...scope, api_access, dashboard_access: !!dashboard_access, passthrough_access: !!passthrough_access,
      active: true, enabled: true, id: "id-" + posts.length };
    const value = "sk_gom_fixture_" + posts.length;
    if (onPost && await onPost({ res, json, rows, row, value, data })) return;
    rows.set(value, row);
    json(201, { ...row, value });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = "http://127.0.0.1:" + server.address().port;
  const launch = (entry, home, fd, extra) => launched(process.execPath,
    [...entry, ...(fd ? ["--master-key-fd=3"] : [])],
    { HOME: home, GOMODEL_URL: url, ...(fd ? {} : { GOMODEL_MASTER_KEY: master }), ...extra },
    fd ? master + "\n" : undefined);
  const run = (home, fd = false, extra = {}) => launch(["--input-type=module", "--eval", stagedFixture, "--"], home, fd, extra);
  const cli = (home, fd = false) => launch([bootstrap.pathname], home, fd);
  return { rows, posts, requests, run, cli };
}

// A scope refusal names the conflicting key's id, which is not a credential;
// keyId allows exactly that quoted id and nothing else.
function redacted(result, keyId) {
  const output = keyId === undefined ? result.output : result.output.replaceAll(JSON.stringify(keyId), "");
  assert.doesNotMatch(output, /synthetic-private|sk_gom_fixture_|\{"|id-\d/);
}

function scopeRefusal(name, id, actual, expected) {
  return "A GoModel managed key conflicts with the configured scope: key " + name + " id " + JSON.stringify(id) +
    " has api_access " + JSON.stringify(actual) + ", expected " + JSON.stringify(expected) + ".";
}

test("release configuration follows the merged contract and prevents unsafe service activation", async () => {
  const config = JSON.parse((await readFile(new URL("../packaging/gomodel.config.yaml.example", import.meta.url), "utf8"))
    .split("\n").filter(line => !line.startsWith("#")).join("\n"));
  assert.equal(config.server.port, new URL(GOMODEL_URL).port);
  assert.equal(config.server.master_key, "${GOMODEL_MASTER_KEY}");
  assert.equal(config.server.user_path_header, USER_PATH_HEADER);
  assert.equal(config.server.auth_verify_enabled, true);
  assert.equal(config.server.enable_passthrough_routes, true);
  assert.deepEqual(config.server.enabled_passthrough_providers, ["anthropic"]);
  assert.equal(config.server.realtime_enabled, false);
  assert.equal(config.storage.type, "sqlite");
  assert.equal(config.storage.sqlite.path, "${HOME}/.local/share/t3shepard/gomodel/gomodel.sqlite");
  assert.deepEqual(config.logging, { log_headers: false, log_bodies: false });
  assert.equal(config.usage.enabled, true);
  assert.equal(config.budgets.enabled, true);
  assert.deepEqual(config.tagging.headers, [{ header: TAGGING_HEADER, delimiter: ",", do_not_pass: true }]);
  assert.equal(config.providers["opencode-decisions"].base_url, "https://opencode.ai/zen/go");
  assert.equal(config.providers["opencode-decisions"].type, "jev");
  assert.equal(config.providers["opencode-decisions"].models_mode, "allowlist");
  assert.equal(config.providers["opencode-go"].type, "opencode_go");
  assert.equal(config.providers["opencode-go"].billable, false);
  assert.equal(config.providers["opencode-decisions"].billable, false);
  assert.equal(config.providers.chatgpt.billable, false);
  assert.deepEqual(config.virtual_models, [{ source: VIRTUAL_MODELS.decision, strategy: "failover",
    session_affinity: false, targets: ["gpt-6-luna-decision", "jev-1.14", "gemini-decision-1"]
      .map(name => ({ model: "opencode-decisions/" + name })) }, {
    source: VIRTUAL_MODELS.mid, strategy: "failover", session_affinity: false,
    targets: [{ model: "opencode-go/qwen4-max" }, { model: "opencode-go/kimi-k3.1-pro" }],
  }]);
  const service = await readFile(new URL("../packaging/t3shepherd-gomodel.service", import.meta.url), "utf8");
  for (const setting of ["RefuseManualStart=yes", "AssertPathExists=!/", "UMask=0077", "NoNewPrivileges=yes",
    "Restart=on-failure", "RestartSec=5", "EnvironmentFile=%h/.config/t3shepard/gomodel/env"]) {
    assert.ok(service.split("\n").includes(setting));
  }
  assert.doesNotMatch(service, /^\[Install\]/m);
});

test("normal bootstrap CLI refuses issuance without contacting the gateway or writing a key directory", async t => {
  const { home } = await scratch(t);
  const fixture = await gateway(t);
  for (const fd of [false, true]) {
    const result = await fixture.cli(home, fd);
    assert.equal(result.status, 1);
    assert.match(result.output, /key issuance is disabled/);
    redacted(result);
  }
  assert.deepEqual(fixture.requests, []);
  assert.deepEqual(await readdir(home), []);
});

test("bootstrap verifies distinct scoped inference keys, mode 0600 and idempotent FD retry", async t => {
  const { home, keys } = await scratch(t);
  const fixture = await gateway(t);
  const first = await fixture.run(home);
  assert.equal(first.status, 0);
  redacted(first);
  assert.deepEqual(fixture.posts.map(({ name }) => name), Object.keys(modelsByName));
  for (const [index, body] of fixture.posts.entries()) {
    assert.equal(Object.hasOwn(body, "user_path"), false);
    assert.equal(body.dashboard_access, false);
    assert.equal(body.passthrough_access, body.name === "claude-agent");
    assert.deepEqual(body.allowed_models, modelsByName[body.name]);
    const path = join(keys, body.name + ".key");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(await readFile(path, "utf8"), "sk_gom_fixture_" + (index + 1) + "\n");
  }
  assert.deepEqual(fixture.posts.map(body => body.labels),
    [["provider:claudeagent"], ["provider:codex"], ["provider:pilot-pi"], undefined]);
  assert.equal((await stat(keys)).mode & 0o777, 0o700);
  assert.equal((await readdir(keys)).length, 4);
  // Model interruption after the token is stored but before intent cleanup.
  const pending = join(keys, ".codex.pending");
  await writeFile(pending, "GoModel key issuance pending\n", { mode: 0o600 });
  const retry = await fixture.run(home, true);
  assert.equal(retry.status, 0);
  assert.equal(fixture.posts.length, 4);
  assert.equal((await readdir(keys)).length, 4);
  redacted(retry);
});

test("a concurrent bootstrap cannot mint another key", async t => {
  const { home } = await scratch(t);
  const { promise: entered, resolve: signalPost } = Promise.withResolvers();
  const { promise: held, resolve: releasePost } = Promise.withResolvers();
  const fixture = await gateway(t, async () => { signalPost(); await held; });
  const first = fixture.run(home);
  await entered;
  try {
    const conflicting = await fixture.run(home);
    assert.equal(conflicting.status, 1);
    assert.match(conflicting.output, /bootstrap lock/);
    assert.equal(fixture.posts.length, 1);
  } finally { releasePost(); }
  assert.equal((await first).status, 0);
  assert.equal(fixture.posts.length, 4);
});

test("uncertain post stays pending and never resends, even without a visible row", async t => {
  for (const committed of [false, true]) {
    const { home, keys } = await scratch(t);
    const fixture = await gateway(t, ({ res, rows, row, value, data }) => {
      if (data.name !== "codex") return false;
      if (committed) rows.set(value, row);
      res.destroy();
      return true;
    });
    const first = await fixture.run(home);
    const retry = await fixture.run(home);
    assert.equal(first.status, 1);
    assert.equal(retry.status, 1);
    assert.match(retry.output, /pending issuance/);
    redacted(first);
    redacted(retry);
    assert.equal(fixture.posts.length, 2);
    assert.deepEqual((await readdir(keys)).sort(), [".codex.pending", "claude-agent.key"]);
    assert.equal((await stat(join(keys, ".codex.pending"))).mode & 0o777, 0o600);
  }
});

test("existing scope conflicts and unsafe files fail before any new POST", async t => {
  const { home, keys } = await scratch(t);
  const fixture = await gateway(t);
  await mkdir(keys, { recursive: true, mode: 0o700 });
  await chmod(join(keys, ".."), 0o700);
  const unsafe = join(keys, "pilot-pi.key");
  await symlink(join(home, "nonexistent"), unsafe);
  assert.equal((await fixture.run(home)).status, 1);
  assert.equal(fixture.posts.length, 0);
  await rm(unsafe);
  fixture.rows.set("foreign", { name: "desk-reader", dashboard_access: true });
  assert.match((await fixture.run(home)).output, /Unexpected Desk reader/);
  fixture.rows.clear();
  fixture.rows.set("foreign", { name: "codex", user_path: "/" });
  assert.equal((await fixture.run(home)).status, 1);
  assert.equal(fixture.posts.length, 0);
});

test("local key must match the returned identity and cannot adopt an explicit root path", async t => {
  const { home, keys } = await scratch(t);
  const fixture = await gateway(t);
  assert.equal((await fixture.run(home)).status, 0);
  const path = join(keys, "codex.key");
  await writeFile(path, "sk_gom_fixture_1\n");
  assert.match((await fixture.run(home)).output, /identity verification/);
  await writeFile(path, "sk_gom_fixture_2\n");
  fixture.rows.get("sk_gom_fixture_2").user_path = "/";
  assert.match((await fixture.run(home)).output, /conflicts with the configured scope/);
  assert.equal(fixture.posts.length, 4);
});

// Keys by issuance order: claude-agent holds passthrough, codex does not.
const passthroughToken = "sk_gom_fixture_1";
const standardToken = "sk_gom_fixture_2";

test("an existing key is adopted only when its canonical api_access matches the configured scope", async t => {
  const { home } = await scratch(t);
  const fixture = await gateway(t);
  assert.equal((await fixture.run(home)).status, 0);
  const codex = fixture.rows.get(standardToken);
  const claude = fixture.rows.get(passthroughToken);
  assert.deepEqual(codex.api_access, ["standard"]);
  assert.deepEqual(claude.api_access, ["standard", "passthrough"]);
  // Canonical match, and the same entries in another order, are adopted.
  claude.api_access = ["passthrough", "standard"];
  const accepted = await fixture.run(home);
  assert.equal(accepted.status, 0);
  redacted(accepted);
  // Each row below keeps legacy flags that match the descriptor. The flags are
  // true only for a whole group, so a pattern under /p leaves passthrough off.
  const mismatches = [
    [codex, ["standard", "/p/openai/*"]],
    [codex, ["standard", "POST /v1/embeddings"]],
    [codex, ["standard", "GET /v1/files/*/content"]],
    [codex, ["standard", "passthrough"]],
    [codex, ["standard", "admin"]],
    [codex, ["openai"]],
    [codex, ["standard", "standard"]],
    [codex, ["Standard"]],
    [codex, []],
    [codex, null],
    [codex, "standard"],
    [codex, [["standard"]]],
    [claude, ["standard", "passthrough", "/p/openai/*"]],
    [claude, ["standard", "passthrough", "admin"]],
    [claude, ["standard", "/p/anthropic/*"]],
    [claude, ["standard"]],
  ];
  for (const [row, access] of mismatches) {
    const saved = row.api_access;
    row.api_access = access;
    const result = await fixture.run(home);
    assert.equal(result.status, 1, JSON.stringify(access));
    const [name, expected] = row === codex ? ["codex", ["standard"]] : ["claude-agent", ["standard", "passthrough"]];
    assert.ok(result.output.includes(scopeRefusal(name, row.id, access, expected)), result.output);
    redacted(result, row.id);
    row.api_access = saved;
  }
  // Server text cannot reach the terminal raw: JSON escapes C0 controls, and
  // the refusal also escapes C1 controls and line separators.
  codex.api_access = ["standard", "\u009b2J\u001b[2J\u2028\n"];
  const hostile = await fixture.run(home);
  assert.equal(hostile.status, 1);
  assert.ok(hostile.output.includes(String.raw`has api_access ["standard","\u009b2J\u001b[2J\u2028\n"], expected ["standard"].`),
    hostile.output);
  assert.doesNotMatch(hostile.output, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
  codex.api_access = ["standard"];
  assert.equal(fixture.posts.length, 4);
  assert.equal((await fixture.run(home)).status, 0);
});

test("a row without api_access, from a release before the list, is still checked by its legacy flags", async t => {
  const { home } = await scratch(t);
  const fixture = await gateway(t);
  assert.equal((await fixture.run(home)).status, 0);
  for (const row of fixture.rows.values()) delete row.api_access;
  assert.equal((await fixture.run(home)).status, 0);
  const codex = fixture.rows.get(standardToken);
  codex.passthrough_access = true;
  assert.match((await fixture.run(home)).output, /conflicts with the configured scope/);
  codex.passthrough_access = false;
  codex.dashboard_access = true;
  assert.match((await fixture.run(home)).output, /conflicts with the configured scope/);
  assert.equal(fixture.posts.length, 4);
});

test("an issued key whose canonical api_access is wider is never stored and its intent stays pending", async t => {
  const { home, keys } = await scratch(t);
  const fixture = await gateway(t, ({ row, data }) => {
    if (data.name === "codex") row.api_access = [...row.api_access, "/p/openai/*"];
    return false;
  });
  const first = await fixture.run(home);
  assert.equal(first.status, 1);
  assert.ok(first.output.includes(scopeRefusal("codex", "id-2", ["standard", "/p/openai/*"], ["standard"])), first.output);
  redacted(first, "id-2");
  assert.equal(fixture.rows.get(standardToken).passthrough_access, false);
  const retry = await fixture.run(home);
  assert.equal(retry.status, 1);
  redacted(retry);
  assert.equal(fixture.posts.length, 2);
  assert.deepEqual((await readdir(keys)).sort(), [".codex.pending", "claude-agent.key"]);
});

test("bootstrap refuses invalid origin and suppresses upstream diagnostics", async t => {
  const { home } = await scratch(t);
  const fixture = await gateway(t, ({ json }) => {
    json(400, { error: diagnostic, echo: master });
    return true;
  });
  const rejected = await fixture.run(home, false, { GOMODEL_URL: "http://localhost:8080" });
  assert.equal(rejected.status, 1);
  assert.equal(fixture.requests.length, 0);
  redacted(rejected);
  const remote = await fixture.run(home);
  assert.equal(remote.status, 1);
  redacted(remote);
  assert.equal(fixture.posts.length, 1);
});

test("offline installer rejects a bad archive and never replaces an existing executable", async t => {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) return t.skip("Linux release installer");
  const { home } = await scratch(t);
  const archive = join(home, "fixture.tar.gz");
  await writeFile(archive, "invalid");
  await truncate(archive, goModelAsset(process.arch === "x64" ? "amd64" : "arm64").archiveSize);
  const run = () => launched("bash", [install, "--archive", archive], { HOME: home });
  const bad = await run();
  assert.equal(bad.status, 1);
  assert.match(bad.output, /archive hash mismatch/);
  const bin = join(home, ".local", "bin");
  assert.deepEqual(await readdir(bin), []);
  const existing = join(bin, "gomodel");
  await writeFile(existing, "unrelated existing executable", { mode: 0o700 });
  const conflict = await run();
  assert.equal(conflict.status, 1);
  assert.match(conflict.output, /incompatible GoModel executable/);
  assert.equal(await readFile(existing, "utf8"), "unrelated existing executable");
});

test("installer reads its pin with the caller's absolute node, scrubbed, as on a hosted tool cache", async t => {
  if (process.platform !== "linux" || !process.arch.match(/^(x64|arm64)$/)) return t.skip("Linux release installer");
  const { home } = await scratch(t);
  // CI's setup-node installs node outside /usr/bin and /bin. A wrapper there
  // records each use at a fixed path: env -i leaves it no environment.
  const cache = join(home, "hostedtoolcache", "node", "22", "x64", "bin");
  await mkdir(cache, { recursive: true });
  const used = join(home, "toolcache-node-used");
  await writeFile(join(cache, "node"), `#!/bin/sh\n: >> ${JSON.stringify(used)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
    { mode: 0o700 });
  const archive = join(home, "fixture.tar.gz");
  await writeFile(archive, "invalid");
  await truncate(archive, goModelAsset(process.arch === "x64" ? "amd64" : "arm64").archiveSize);
  // Ambient runtime options would abort the pin reader if they reached it.
  const ambient = { HOME: home, NODE_OPTIONS: "--require=/nonexistent/ambient-preload.cjs", NODE_PATH: "/nonexistent" };
  const run = (PATH, cwd) => {
    const child = spawn("bash", [install, "--archive", archive], { cwd, env: { ...ambient, PATH },
      stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    return once(child, "close").then(([status]) => ({ status, output }));
  };
  const bad = await run(cache + ":" + process.env.PATH);
  assert.equal(bad.status, 1);
  assert.match(bad.output, /archive hash mismatch/);
  assert.ok((await stat(used)).isFile(), "the pin reader must be the caller's PATH node");
  const bin = join(home, ".local", "bin");
  assert.deepEqual(await readdir(bin), []);
  // A relative PATH entry would make the reader depend on the working directory.
  await rm(used);
  const relative = await run("hostedtoolcache/node/22/x64/bin:" + process.env.PATH, home);
  assert.equal(relative.status, 1);
  assert.match(relative.output, /absolute executable path/);
  await assert.rejects(stat(used));
  const existing = join(bin, "gomodel");
  await writeFile(existing, "unrelated existing executable", { mode: 0o700 });
  const conflict = await run(cache + ":" + process.env.PATH);
  assert.equal(conflict.status, 1);
  assert.match(conflict.output, /incompatible GoModel executable/);
  assert.equal(await readFile(existing, "utf8"), "unrelated existing executable");
});
