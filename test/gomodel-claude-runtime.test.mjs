import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile, chmod, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { claudeStageLayout, runClaudeStage } from "../lib/gomodel-claude-stage.mjs";
import { createClaudeRuntime } from "../scripts/gomodel-claude-runtime.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function setup(t, role, { swapProcesses = false, aliasSettings = false, refuseDirectProcess = false, controlStatus, configurationBytes, nodeExecutable = "/usr/bin/node" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "claude-worker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const epoch = "epoch";
  const layout = claudeStageLayout(root, epoch);
  const { run: runPath, base, project: cwd, tmp, registry, configuration, baseline, settings } = layout;
  for (const path of [runPath, join(base, "userdata"), cwd, tmp]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(registry);
  db.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  db.prepare("INSERT INTO bindings VALUES ('env', 'project', ?, 'thread', NULL)").run(role);
  db.close();
  await chmod(registry, 0o600);
  const adapterPath = join(root, "site-binding.mjs");
  const saved = JSON.stringify({ providerInstances: { claude: { driver: "claudeAgent" }, pi: { driver: "pi" } } });
  const bytes = await readFile(new URL("./fixtures/gomodel-claude-worker-site.mjs", import.meta.url));
  for (const [path, content] of [[settings, saved], [baseline, saved], [adapterPath, bytes]]) {
    await writeFile(path, content, { mode: 0o600 });
  }
  const identity = async path => {
    const info = await stat(path);
    return `${info.dev}:${info.ino}`;
  };
  const settingsIdentity = await identity(settings);
  const configurationData = { ...layout, swapProcesses, refuseDirectProcess, controlStatus,
    registrySha256: sha(await readFile(registry)), registryIdentity: await identity(registry), settingsIdentity };
  if (configurationBytes) {
    configurationData.site = { prompts: ["", "synthetic second prompt"] };
    const overhead = Buffer.byteLength(JSON.stringify(configurationData));
    configurationData.site.prompts[0] = "x".repeat(configurationBytes - overhead);
  }
  const config = JSON.stringify(configurationData);
  if (configurationBytes) assert.equal(Buffer.byteLength(config), configurationBytes);
  await writeFile(configuration, config, { mode: 0o600 });
  const node = await realpath(nodeExecutable);
  const pin = sha(await readFile(node));
  const pins = { t3: pin, gateway: pin, claude: pin };
  const release = { revision: "revision", tree: "tree", pushCi: "123" };
  const now = Date.now();
  const plan = {
    version: 1, approvalId: "one", epoch, operator: "test", host: "test", uid: process.getuid(),
    canaryReceipt: "7403528037", release, pins, artifacts: { t3: node, gateway: node, claude: node },
    lane: { environment: "env", project: "project", role: "writer", thread: "thread", instance: "claude",
      model: "claude-sonnet-4-6", tenant: "tenant", cwd, scope: "/projects/project/roles/writer" },
    configuration, configurationSha256: sha(config), baseline, baselineSha256: sha(saved), adapterSha256: sha(bytes),
    upstream: { provider: "anthropic", authMode: "api-key" }, custody: { shim: "shim", inference: "inference", provider: "provider" },
    budget: { messages: 2 }, ttlMs: 300_000,
    window: { notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 30_000).toISOString() },
    denials: ["missing-bearer", "outside-model", "outside-model-beta"],
  };
  await writeFile(join(runPath, "launch.json"), JSON.stringify(plan), { mode: 0o600 });
  await writeFile(join(root, "approval-one.json"), JSON.stringify({ decision: "approved", purpose: "claude-stage",
    id: plan.approvalId, epoch, planSha256: sha(JSON.stringify(plan)), custody: await identity(root),
    run: await identity(runPath) }), { mode: 0o600 });
  if (aliasSettings) {
    await rename(settings, settings + ".aliased");
    await symlink(settings + ".aliased", settings);
  }
  let attempts = 0;
  const receipt = await runClaudeStage({
    root, runPath, epoch, approvalId: plan.approvalId, operator: plan.operator, uid: plan.uid, host: plan.host,
    release, adapterPath, pins, loadAdapter: binding => createClaudeRuntime(binding, async () => async (_method, _path, input) => {
      assert.equal(input.body.max_tokens, 100_000);
      assert.equal(input.body.messages[0].content.length, 2 * 1024 * 1024 + 1);
      return {
        type: "text/event-stream", requestId: "req-" + ++attempts,
        body: (async function* () { yield Buffer.from("data: fixture\n\n"); })(),
      };
    }),
  });
  assert.equal(await readFile(settings, "utf8"), saved);
  const directEvents = refuseDirectProcess ? await readFile(join(tmp, "direct-events"), "utf8") : undefined;
  if (refuseDirectProcess) assert.equal(await identity(settings), settingsIdentity);
  const stagedEvents = await readFile(join(tmp, "staged-events"), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  assert.equal(await identity(settings), settingsIdentity);
  return { receipt, attempts, directEvents, stagedEvents };
}

const namespaceTest = { timeout: 50_000, skip: process.env.T3SHEPHERD_CLAUDE_WORKER_TEST !== "1" };
test("disposable Claude worker binds exact descendants, routes over IPC, stops and restores", namespaceTest, async t => {
  const { receipt, attempts, stagedEvents } = await setup(t, "Writer", { configurationBytes: 263070 });
  assert.equal(attempts, 2);
  assert.equal(stagedEvents, "cancel run-3\nstop\n");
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
  const { receipt, attempts } = await setup(t, "Writer", { swapProcesses: true });
  assert.equal(attempts, 0);
  assert.equal(receipt.result, "incomplete");
  assert.equal(receipt.teardown?.nativeStopped, true);
  assert.equal(receipt.restore?.baselineReadBack, true);
});

test("dispatcher refusal skips direct verification and still stops the direct process", namespaceTest, async t => {
  const { receipt, attempts, directEvents } = await setup(t, "Writer", { refuseDirectProcess: true });
  assert.equal(attempts, 2);
  assert.equal(receipt.result, "incomplete");
  assert.equal(receipt.teardown?.processGroupExited, true);
  assert.equal(receipt.restore, null);
  assert.equal(directEvents, "stop\n");
});

for (const controlStatus of ["completed", "failed", "interrupted", "race"]) {
  test("legacy worker restores after owned control " + controlStatus, namespaceTest, async t => {
    const { receipt, attempts, stagedEvents } = await setup(t, "Writer", { controlStatus });
    assert.equal(attempts, 2);
    assert.equal(receipt.result, "qualified");
    assert.equal(receipt.teardown?.nativeStopped, true);
    assert.equal(receipt.restore?.baselineReadBack, true);
    assert.equal(receipt.restore?.directProcessExited, true);
    assert.equal(stagedEvents, controlStatus === "race" ? "cancel run-3\nstop\n" : "stop\n");
  });
}

for (const controlStatus of ["foreign", "competing"]) {
  test("legacy worker refuses restore attestation for a " + controlStatus + " run", namespaceTest, async t => {
    const { receipt, attempts, stagedEvents } = await setup(t, "Writer", { controlStatus });
    assert.equal(attempts, 2);
    assert.equal(receipt.result, "incomplete");
    assert.equal(receipt.teardown, null);
    assert.equal(receipt.restore, null);
    assert.equal(stagedEvents, "stop\n");
  });
}

test("canonical settings path rejects a symlink to the pinned inode before egress", async t => {
  const { receipt, attempts } = await setup(t, "Writer", { aliasSettings: true, nodeExecutable: process.execPath });
  assert.equal(attempts, 0);
  assert.equal(receipt.result, "incomplete");
  assert.equal(receipt.teardown, null);
});
