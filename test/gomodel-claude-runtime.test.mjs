import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { runClaudeStage } from "../lib/gomodel-claude-stage.mjs";
import { createClaudeRuntime } from "../scripts/gomodel-claude-runtime.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function setup(t, role, swapProcesses = false) {
  const root = await mkdtemp(join(tmpdir(), "claude-worker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runPath = join(root, "run-one");
  const site = join(runPath, "site");
  const base = join(site, "t3");
  const cwd = join(site, "project");
  await mkdir(join(base, "userdata"), { recursive: true, mode: 0o700 });
  await mkdir(cwd, { mode: 0o700 });
  const registry = join(site, "registry.sqlite");
  const db = new DatabaseSync(registry);
  db.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  db.prepare("INSERT INTO bindings VALUES ('env', 'project', ?, 'thread', NULL)").run(role);
  db.close();
  await chmod(registry, 0o600);
  const configuration = join(runPath, "configuration.json");
  const baseline = join(runPath, "direct.json");
  const settings = join(base, "userdata/settings.json");
  const adapterPath = join(root, "site-binding.mjs");
  const saved = JSON.stringify({ providerInstances: { claude: { driver: "claudeAgent" }, pi: { driver: "pi" } } });
  const config = JSON.stringify({ root: site, base, registry, swapProcesses, registrySha256: sha(await readFile(registry)) });
  const bytes = await readFile(new URL("./fixtures/gomodel-claude-worker-site.mjs", import.meta.url));
  for (const [path, content] of [[settings, saved], [baseline, saved], [configuration, config], [adapterPath, bytes]]) {
    await writeFile(path, content, { mode: 0o600 });
  }
  const node = await realpath("/usr/bin/node");
  const pin = sha(await readFile(node));
  const pins = { t3: pin, gateway: pin, claude: pin };
  const release = { revision: "revision", tree: "tree", pushCi: "123" };
  const now = Date.now();
  const plan = {
    version: 1, approvalId: "one", epoch: "epoch", operator: "test", host: "test", uid: process.getuid(),
    canaryReceipt: "7403528037", release, pins, artifacts: { t3: node, gateway: node, claude: node },
    lane: { environment: "env", project: "project", role: "writer", thread: "thread", instance: "claude",
      model: "claude-sonnet-4-6", tenant: "tenant", cwd, scope: "/projects/project/roles/writer" },
    configuration, configurationSha256: sha(config), baseline, baselineSha256: sha(saved), adapterSha256: sha(bytes),
    custody: { shim: "shim", inference: "inference", provider: "provider" },
    budget: { messages: 2, maxOutputPerTurn: 16, maxTokens: 160 }, ttlMs: 300_000,
    window: { notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 30_000).toISOString() },
    denials: ["missing-bearer", "outside-model", "outside-model-beta"],
  };
  const identity = async path => {
    const info = await stat(path);
    return `${info.dev}:${info.ino}`;
  };
  await writeFile(join(runPath, "launch.json"), JSON.stringify(plan), { mode: 0o600 });
  await writeFile(join(root, "approval-one.json"), JSON.stringify({ decision: "approved", purpose: "claude-stage",
    id: plan.approvalId, planSha256: sha(JSON.stringify(plan)), custody: await identity(root),
    run: await identity(runPath) }), { mode: 0o600 });
  let attempts = 0;
  const receipt = await runClaudeStage({
    root, runPath, approvalId: plan.approvalId, operator: plan.operator, uid: plan.uid, host: plan.host,
    release, adapterPath, pins, loadAdapter: binding => createClaudeRuntime(binding, async () => async () => ({
      type: "text/event-stream", requestId: "req-" + ++attempts,
      body: (async function* () { yield Buffer.from("data: fixture\n\n"); })(),
    })),
  });
  assert.equal(await readFile(settings, "utf8"), saved);
  return { receipt, attempts };
}

const namespaceTest = { timeout: 50_000, skip: process.env.T3SHEPHERD_CLAUDE_WORKER_TEST !== "1" };
test("disposable Claude worker binds exact descendants, routes over IPC, stops and restores", namespaceTest, async t => {
  const { receipt, attempts } = await setup(t, "Writer");
  assert.equal(attempts, 2);
  assert.equal(receipt.result, "qualified");
  assert.equal(receipt.teardown.processGroupExited, true);
  assert.equal(receipt.restore.sameEnvironment, true);
  assert.doesNotMatch(JSON.stringify(receipt), /synthetic|run-1|attempt-1|tenant/);
});

test("wrong scoped role blocks worker egress and restores disposable settings", namespaceTest, async t => {
  const { receipt, attempts } = await setup(t, "Other");
  assert.equal(attempts, 0);
  assert.equal(receipt.result, "incomplete");
  assert.equal(receipt.teardown?.nativeStopped, true);
  assert.equal(receipt.restore?.baselineReadBack, true);
});


test("matching executable bytes cannot substitute a sibling for the Claude descendant", namespaceTest, async t => {
  const { receipt, attempts } = await setup(t, "Writer", true);
  assert.equal(attempts, 0);
  assert.equal(receipt.result, "incomplete");
  assert.equal(receipt.teardown?.nativeStopped, true);
  assert.equal(receipt.restore?.baselineReadBack, true);
});
