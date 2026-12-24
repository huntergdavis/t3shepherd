import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { filterT3McpSpawnContext, omitT3McpBearer } from "../lib/t3-mcp-child-env.mjs";

const exec = promisify(execFile);
const sentinel = "made-up-t3-bearer-sentinel-574";
const worker = resolve("test/fixtures/t3-mcp-child-env-worker.mjs");
const piRoot = join(homedir(), ".pi", "agent", "install", "releases", "1.11.0",
  "node_modules", "@earendil-works", "pi-coding-agent", "dist");
const piPackage = join(piRoot, "index.js");
const piCli = join(piRoot, "bundle", "cli.js");

async function fixture(t) {
  const root = await mkdtemp("/home/hunter/workspace/t3shepherd-scratch/t3-mcp-child-env-");
  await chmod(root, 0o700);
  const home = join(root, "home");
  const temp = join(root, "tmp");
  const agent = join(root, "agent");
  await Promise.all([mkdir(home), mkdir(temp), mkdir(agent)]);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, temp, agent };
}

function cleanEnv(f) {
  return {
    HOME: f.home,
    TMPDIR: f.temp,
    PATH: "/usr/bin:/bin",
    PI_CODING_AGENT_DIR: f.agent,
    T3_MCP_BEARER_TOKEN: sentinel,
    FIXTURE_KEEP: "kept",
    NODE_NO_WARNINGS: "1",
  };
}

test("filter removes exactly the T3 bearer from a copied environment", () => {
  const original = { T3_MCP_BEARER_TOKEN: sentinel, FIXTURE_KEEP: "kept", EMPTY: "" };
  const filtered = omitT3McpBearer(original);
  assert.deepEqual(filtered, { FIXTURE_KEEP: "kept", EMPTY: "" });
  assert.equal(original.T3_MCP_BEARER_TOKEN, sentinel);
  assert.deepEqual(filterT3McpSpawnContext({ command: "x", cwd: "/fixture", env: original }),
    { command: "x", cwd: "/fixture", env: filtered });
});

test("isolated Pi 1.11.0 shell backends filter built-in bash, descendants, and user_bash", async t => {
  const f = await fixture(t);
  const { stdout, stderr } = await exec(process.execPath, [worker, f.root, piPackage], {
    cwd: f.root,
    env: cleanEnv(f),
    timeout: 30_000,
  });
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), { bash: true, userBash: true, parent: true });
});

test("stock Pi 1.11.0 auto-discovers the proposed two-file profile layout", async t => {
  const f = await fixture(t);
  await mkdir(join(f.agent, "extensions"));
  await mkdir(join(f.agent, "lib"));
  await copyFile(resolve("extensions/t3-mcp-child-env.js"), join(f.agent, "extensions/t3-mcp-child-env.js"));
  await copyFile(resolve("lib/t3-mcp-child-env.mjs"), join(f.agent, "lib/t3-mcp-child-env.mjs"));
  const { stderr } = await exec(process.execPath, [piCli, "--help"], {
    cwd: f.root,
    env: cleanEnv(f),
    timeout: 15_000,
  });
  assert.equal(stderr, "");
});

test("stock Pi keeps parent bearer available for authenticated loopback MCP", async t => {
  const f = await fixture(t);
  let authenticated = 0;
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${sentinel}`);
    authenticated++;
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    if (message.id === undefined) {
      res.writeHead(202, { "mcp-session-id": "fixture-session" }).end();
      return;
    }
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : message.method === "tools/list" ? { tools: [] } : {};
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-session" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  await writeFile(join(f.agent, "mcp.json"), JSON.stringify({ mcpServers: { t3_fixture: {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    headers: { Authorization: "Bearer \${T3_MCP_BEARER_TOKEN}" },
  } } }));
  const { stderr } = await exec(process.execPath, [piCli, "mcp", "list"], {
    cwd: f.root,
    env: cleanEnv(f),
    timeout: 15_000,
  });
  assert.equal(stderr, "");
  assert.ok(authenticated >= 2);
});

test("unsupported direct child_process in another extension remains OPEN", async t => {
  const f = await fixture(t);
  const script = join(f.root, "other-extension.cjs");
  await writeFile(script, "process.stdout.write(JSON.stringify({token:Object.hasOwn(process.env,'T3_MCP_BEARER_TOKEN'),keep:process.env.FIXTURE_KEEP}))");
  const child = spawn(process.execPath, [script], { env: cleanEnv(f), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolveCode, reject) => {
    child.once("error", reject);
    child.once("exit", resolveCode);
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output), { token: true, keep: "kept" });
});
