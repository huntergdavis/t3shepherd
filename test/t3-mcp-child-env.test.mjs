import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  filterT3McpSpawnContext,
  normalizePiShellPath,
  omitT3McpBearer,
} from "../lib/t3-mcp-child-env.mjs";

const exec = promisify(execFile);
const sentinel = "made-up-t3-bearer-sentinel-574";
const worker = resolve("test/fixtures/t3-mcp-child-env-worker.mjs");
const fallbackWorker = resolve("test/fixtures/t3-mcp-child-env-fallback-worker.mjs");
const piRoot = process.env.PI_1_11_DIST;
const integration = typeof piRoot === "string" && piRoot.startsWith("/");
const piPackage = integration ? join(piRoot, "index.js") : undefined;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "t3-mcp-child-env-"));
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

async function deployExtension(f) {
  await mkdir(join(f.agent, "extensions"));
  await mkdir(join(f.agent, "lib"));
  await copyFile(resolve("extensions/t3-mcp-child-env.js"), join(f.agent, "extensions/t3-mcp-child-env.js"));
  await copyFile(resolve("lib/t3-mcp-child-env.mjs"), join(f.agent, "lib/t3-mcp-child-env.mjs"));
}

test("shell path normalization matches stock tilde and file URL forms", () => {
  const home = "/synthetic/home";
  assert.equal(normalizePiShellPath("~", home), home);
  assert.equal(normalizePiShellPath("~/mybash", home), join(home, "mybash"));
  assert.equal(normalizePiShellPath("file:///synthetic/mybash", home), "/synthetic/mybash");
});

test("filter removes exactly the T3 bearer from a copied environment", () => {
  const original = { T3_MCP_BEARER_TOKEN: sentinel, FIXTURE_KEEP: "kept", EMPTY: "" };
  const filtered = omitT3McpBearer(original);
  assert.deepEqual(filtered, { FIXTURE_KEEP: "kept", EMPTY: "" });
  assert.equal(original.T3_MCP_BEARER_TOKEN, sentinel);
  assert.deepEqual(filterT3McpSpawnContext({ command: "x", cwd: "/fixture", env: original }),
    { command: "x", cwd: "/fixture", env: filtered });
});

test("user_bash fallback preserves stock parent variables when options.env is absent", async t => {
  const f = await fixture(t);
  const { stdout, stderr } = await exec(process.execPath, [fallbackWorker], {
    cwd: f.root,
    env: {
      HOME: f.home,
      TMPDIR: f.temp,
      PATH: "/usr/bin:/bin",
      PI_CODING_AGENT_DIR: f.agent,
      T3_MCP_BEARER_TOKEN: sentinel,
      T3_MCP_FILTER_FIXTURE_KEEP: "kept",
      NODE_NO_WARNINGS: "1",
    },
    timeout: 10_000,
  });
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), { passed: true });
});

test("isolated Pi extension preserves stock shell settings, PATH, handlers, and reduced tools", { skip: !integration }, async t => {
  const f = await fixture(t);
  await deployExtension(f);
  const shell = join(f.home, "fixture-shell");
  await writeFile(shell, "#!/bin/sh\nexport PI_FILTER_SHELL_MARKER=custom\nexec /bin/bash \"$@\"\n");
  await chmod(shell, 0o700);
  for (const configuredShell of ["~/fixture-shell", pathToFileURL(shell).href]) {
    const active = await exec(process.execPath, [worker, f.root, f.agent, piPackage, configuredShell, "active"], {
      cwd: f.root,
      env: cleanEnv(f),
      timeout: 60_000,
    });
    assert.equal(active.stderr, "");
    assert.deepEqual(JSON.parse(active.stdout), { bash: true, userBash: true, parent: true });
  }
  const reduced = await exec(process.execPath, [worker, f.root, f.agent, piPackage, pathToFileURL(shell).href, "reduced"], {
    cwd: f.root,
    env: cleanEnv(f),
    timeout: 60_000,
  });
  assert.equal(reduced.stderr, "");
  assert.deepEqual(JSON.parse(reduced.stdout), { reduced: true });
});

test("loaded filter and stock Pi authenticated MCP tools/call work together", { skip: !integration }, async t => {
  const f = await fixture(t);
  await deployExtension(f);
  let toolsCall = 0;
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization === `Bearer ${sentinel}`, true);
    if (req.method === "DELETE") return void res.writeHead(204).end();
    if (req.method === "GET") return void res.writeHead(405).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    if (message.id === undefined) return void res.writeHead(202, { "mcp-session-id": "fixture-session" }).end();
    let result = {};
    if (message.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    } else if (message.method === "tools/list") {
      result = { tools: [{ name: "ping", description: "synthetic", inputSchema: { type: "object", properties: {} } }] };
    } else if (message.method === "tools/call") {
      toolsCall++;
      result = { content: [{ type: "text", text: "synthetic-ok" }] };
    }
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-session" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  await writeFile(join(f.agent, "mcp.json"), JSON.stringify({ mcpServers: { t3_fixture: {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    headers: { Authorization: "Bearer \${T3_MCP_BEARER_TOKEN}" },
  } } }));
  const script = join(f.root, "call-mcp.mjs");
  await writeFile(script, `import { pathToFileURL } from "node:url";
const { createAgentSession, createMcpExtension, DefaultResourceLoader, SessionManager } = await import(pathToFileURL(${JSON.stringify(piPackage)}).href);
const loader = new DefaultResourceLoader({ cwd: ${JSON.stringify(f.root)}, agentDir: ${JSON.stringify(f.agent)}, extensionFactories: [createMcpExtension()] });
await loader.reload();
const { session } = await createAgentSession({ resourceLoader: loader, sessionManager: SessionManager.inMemory(${JSON.stringify(f.root)}) });
await session.bindExtensions({});
try { const bash = session.getToolDefinition("bash"); if (!bash) throw new Error("filtered bash unavailable"); const shellResult = await bash.execute("shell", { command: process.execPath + " -e \\\"process.stdout.write(String(Object.hasOwn(process.env,'T3_MCP_BEARER_TOKEN')))\\\"" }, undefined, undefined, { cwd: ${JSON.stringify(f.root)}, sessionManager: session.sessionManager }); if (shellResult.structuredContent.output !== "false") throw new Error("filtered shell proof failed"); const ready = Date.now() + 10000; while (!session.getToolDefinition("mcp__t3_fixture__ping") && Date.now() < ready) await new Promise(r => setTimeout(r, 20)); const tool = session.getToolDefinition("mcp__t3_fixture__ping"); if (!tool) throw new Error("fixture MCP tool unavailable"); const result = await tool.execute("fixture", {}, undefined, undefined, {}); if (result.isError) throw new Error("fixture MCP call failed"); } finally { session.dispose(); }
`);
  await exec(process.execPath, [script], { cwd: f.root, env: cleanEnv(f), timeout: 60_000 });
  assert.equal(toolsCall, 1);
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
