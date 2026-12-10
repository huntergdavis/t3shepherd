import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const server = fileURLToPath(new URL("../scripts/team-mcp.mjs", import.meta.url));

function makeDesk(t) {
  const desk = mkdtempSync(join(tmpdir(), "tier-mcp-"));
  t.after(() => rmSync(desk, { recursive: true, force: true }));
  const db = new DatabaseSync(join(desk, "roles.db"));
  db.exec("CREATE TABLE bindings(environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT, approval_authority INTEGER);"
    + "CREATE TABLE scoped_project_names(id TEXT, environment_id TEXT, title TEXT, repository TEXT, canonical TEXT);");
  db.close();
  return desk;
}

async function callMcp(requests, env = {}) {
  const child = spawn(process.execPath, [server], {
    cwd: env.DESK_DATA || tmpdir(),
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdout = [];
  const stderr = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => stdout.push(chunk));
  child.stderr.on("data", chunk => stderr.push(chunk));
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  for (const request of requests) child.stdin.write(JSON.stringify(request) + "\n");
  child.stdin.end();
  const exit = await closed;
  const messages = stdout.join("").split("\n").map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line));
  return { messages, stderr: stderr.join(""), exit };
}

const byId = (messages, id) => messages.find(message => message.id === id);

test("recommend_model_tier is listed as a read-only advisory tool", async t => {
  const desk = makeDesk(t);
  const { messages, exit } = await callMcp([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  ], { DESK_DATA: desk });

  assert.equal(exit.signal, null);
  const list = byId(messages, 2);
  assert.ok(list, "tools/list response");
  const tools = list.result.tools;
  const tool = tools.find(entry => entry.name === "recommend_model_tier");
  assert.ok(tool, "recommend_model_tier tool is listed");
  assert.match(tool.description, /advisory/i);
  assert.match(tool.description, /read-only/i);
  assert.match(tool.description, /no (live )?provider calls|offline/i);
  assert.deepEqual(tool.inputSchema.required, ["paths"]);
  assert.equal(tool.inputSchema.properties.paths.type, "array");
  assert.equal(tool.inputSchema.additionalProperties, false);
});

test("recommend_model_tier returns offline advice shape with policy warning and no side effects", async t => {
  const desk = makeDesk(t);
  const before = readdirSync(desk).sort();
  const tierTablePath = join(desk, "missing-model-tiers.md");
  const { messages, exit } = await callMcp([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "recommend_model_tier", arguments: { paths: ["lib/widget.mjs"] } } },
  ], { DESK_DATA: desk, MODEL_TIER_TABLE_PATH: tierTablePath });

  assert.equal(exit.signal, null);
  const response = byId(messages, 3);
  assert.ok(response, "tool call response");
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, undefined);
  assert.equal(response.result.content.length, 1);
  assert.equal(response.result.content[0].type, "text");
  const advice = JSON.parse(response.result.content[0].text);
  assert.deepEqual(advice, {
    workflow: "model_tier",
    tier: "standard_impl",
    provider: null,
    model: null,
    effort: "medium",
    needs_strong_reviewer: true,
    source: "fallback",
    confidence: 0,
    reason: "client-unavailable",
    ruleId: null,
    policyWarning: { code: "tier-table-missing", usingPrevious: false },
  });
  assert.deepEqual(readdirSync(desk).sort(), before);
});

test("recommend_model_tier uses deterministic rules offline and never dispatches", async t => {
  const desk = makeDesk(t);
  const tierTablePath = join(desk, "missing-model-tiers.md");
  const { messages } = await callMcp([
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recommend_model_tier", arguments: { paths: ["docs/guide.md"] } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "recommend_model_tier", arguments: { paths: ["src/auth/session.mjs"] } } },
  ], { DESK_DATA: desk, MODEL_TIER_TABLE_PATH: tierTablePath });

  const doc = JSON.parse(byId(messages, 1).result.content[0].text);
  assert.deepEqual([doc.tier, doc.source, doc.ruleId, doc.needs_strong_reviewer, doc.effort, doc.policyWarning.code],
    ["standard_impl", "rule", "single-doc", false, "medium", "tier-table-missing"]);
  assert.equal("decisionId" in doc, false);
  assert.equal("ledger_status" in doc, false);

  const sensitive = JSON.parse(byId(messages, 2).result.content[0].text);
  assert.deepEqual([sensitive.tier, sensitive.source, sensitive.ruleId, sensitive.needs_strong_reviewer, sensitive.effort],
    ["deep_design_debug", "rule", "sensitive-path", true, "high"]);
});
