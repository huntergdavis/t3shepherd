import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readClaudeStageExecutable, runClaudeStage } from "../lib/gomodel-claude-stage.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const targets = ["missing-bearer", "outside-model", "outside-model-beta"];

async function fixture(t, upstream = { provider: "anthropic", authMode: "api-key" }) {
  const root = await mkdtemp(join(tmpdir(), "claude-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const approvalId = "approved";
  const runPath = join(root, "run-epoch");
  await mkdir(runPath, { mode: 0o700 });
  const now = Date.now();
  const release = { revision: "revision", tree: "tree", pushCi: "123" };
  const pins = {}, artifacts = {};
  for (const role of ["t3", "claude", "gateway", "t3Archive", "gatewayArchive"]) {
    artifacts[role] = join(root, role);
    await writeFile(artifacts[role], role, { mode: 0o700 });
    pins[role] = sha(role);
  }
  const adapterPath = join(root, "runtime.mjs");
  await writeFile(adapterPath, "runtime");
  const lane = { environment: "env", project: "project", role: "writer", thread: "thread", instance: "claude",
    model: "claude-sonnet-4-6", tenant: "tenant", cwd: root, scope: "/projects/project/roles/writer" };
  const plan = {
    version: 1, epoch: "epoch", approvalId, operator: "hunter", host: "cell", uid: process.getuid(),
    canaryReceipt: "7403528037", release, lane, pins, artifacts, configuration: artifacts.t3Archive,
    configurationSha256: pins.t3Archive, baseline: artifacts.gatewayArchive, baselineSha256: pins.gatewayArchive,
    adapterSha256: sha("runtime"), upstream, custody: { shim: "shim", inference: "inference", provider: "provider" },
    budget: { messages: 2, maxOutputPerTurn: 16, maxTokens: 160 }, ttlMs: 300_000, denials: targets,
    window: { notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 60000).toISOString() },
  };
  const identity = async path => {
    const info = await stat(path);
    return `${info.dev}:${info.ino}`;
  };
  await writeFile(join(runPath, "launch.json"), JSON.stringify(plan), { mode: 0o600 });
  await writeFile(join(root, "approval-approved.json"), JSON.stringify({
    decision: "approved", purpose: "claude-stage", id: approvalId, epoch: plan.epoch, planSha256: sha(JSON.stringify(plan)),
    custody: await identity(root), run: await identity(runPath),
  }), { mode: 0o600 });
  const pids = { t3: 11, claude: 12, gateway: 13 };
  const runtime = {
    async stage(_plan, { admit }) {
      const turns = [];
      for (const ordinal of [1, 2]) {
        const request = {
          lane, epoch: plan.epoch, configurationSha256: plan.configurationSha256, method: "POST",
          path: "/v1/messages?beta=true", stream: true, runId: "run-" + ordinal, attemptId: "attempt-" + ordinal,
          maxOutput: 16, tokenReservation: 80, pids,
        };
        if (!await admit(request)) break;
        const wire = {
          path: request.path, gatewayPath: "/p/anthropic" + request.path, upstreamPath: request.path, maxOutput: request.maxOutput, ingressId: "in-" + ordinal, upstreamId: "up-" + ordinal,
          gatewayId: "gw-" + ordinal, requestId: "req-" + ordinal, messageId: "msg-" + ordinal,
          status: 200, sse: true, deltaBeforeCompletion: true, stopEvents: 1, cleanEof: true,
          prefixSha256: sha("prefix"), startedAt: now + ordinal * 2, finishedAt: now + ordinal * 2 + 1,
          baseInput: 7, output: 3, create5m: null, create1h: null, create: ordinal === 1 ? 48 : null, read: ordinal === 2 ? 48 : 0,
        };
        const native = {
          matches: 1, rowId: "row-" + ordinal, messageId: wire.messageId, gatewayId: wire.gatewayId,
          endpoint: "/p/anthropic/v1/messages", provider: "anthropic", scope: lane.scope, model: lane.model,
          baseInput: 7, output: 3, total: 10, create: wire.create || null, read: wire.read || null,
        };
        turns.push({ runId: request.runId, attemptId: request.attemptId, itemId: "item-" + ordinal,
          sessionId: "session", providerTurnId: "turn-" + ordinal, wire, native });
      }
      return { turns, upstreamAttempts: turns.length, nativeRows: turns.length,
        denials: targets.map((target, index) => ({ target, status: index ? 400 : 401,
          code: "model_access_denied", upstreamAdded: 0, rowsAdded: 0 })) };
    },
    async stop() {
      return { nativeStopped: true, listenerClosed: true, processGroupExited: true, connections: 0, accessRevoked: true };
    },
    async restore(_plan, { readClaude }) {
      await readClaude(pids.claude);
      return { baselineSha256: plan.baselineSha256, environment: lane.environment, otherProvidersUnchanged: true,
        directLaunch: true, directProcessExited: true, relayAdded: 0, shimAdded: 0, gatewayAdded: 0 };
    },
  };
  return {
    runtime, plan, options: { root, runPath, approvalId, epoch: plan.epoch, adapterPath, release, pins, uid: plan.uid,
      operator: plan.operator, host: plan.host, now: () => now, loadAdapter: async () => runtime,
      processDigest: async pid => pins[Object.keys(pids).find(role => pids[role] === pid)] },
  };
}

test("approved pair produces sanitized evidence and consumes the approval", async t => {
  const { options } = await fixture(t);
  const receipt = await runClaudeStage(options);
  assert.equal(receipt.result, "qualified");
  assert.equal(receipt.processReadback.claude, options.pins.claude);
  assert.deepEqual(receipt.turns.map(({ create, read }) => [create, read]), [[48, 0], [null, 48]]);
  assert.equal(receipt.turns[1].readShare, null);
  assert.equal(receipt.restore.gatewayAdded, 0);
  assert.doesNotMatch(JSON.stringify(receipt), /run-1|session|tenant|scope/);
  await assert.rejects(runClaudeStage(options), { code: "EEXIST" });
});

test("the approved Claude plan must explicitly bind Anthropic and one auth mode", async t => {
  for (const upstream of [
    null, { provider: "other", authMode: "oauth" }, { provider: "anthropic", authMode: "auto" },
    { provider: "anthropic", authMode: "oauth", endpoint: "other" },
  ]) {
    const { options } = await fixture(t, upstream);
    await assert.rejects(runClaudeStage(options), /claude_stage_refused/);
  }
});

test("mismatched stock Claude launch digest refuses admission and still stops", async t => {
  const { options } = await fixture(t);
  const read = options.processDigest;
  options.processDigest = pid => pid === 12 ? sha("wrong Claude") : read(pid);
  const receipt = await runClaudeStage(options);
  assert.equal(receipt.result, "incomplete");
  assert.equal(receipt.admissions, 0);
  assert.equal(receipt.teardown.nativeStopped, true);
  assert.equal(receipt.restore, null);
});

test("expired or mismatched approval does not load the adapter", async t => {
  const { options } = await fixture(t);
  await assert.rejects(runClaudeStage({ ...options, now: () => Date.now() + 120000 }));
  await assert.rejects(runClaudeStage({ ...options, host: "other" }));
  await assert.rejects(runClaudeStage({ ...options, epoch: options.approvalId }));
  await assert.rejects(runClaudeStage({ ...options, approvalId: options.epoch }));
  await writeFile(options.adapterPath, "wrong");
  await assert.rejects(runClaudeStage(options));
  await writeFile(options.adapterPath, "runtime");
  assert.equal((await runClaudeStage(options)).result, "qualified");
});

test("unexpected attempt, usage joins and teardown cannot qualify", async t => {
  for (const variant of ["attempt", "join", "teardown"]) {
    const { options, runtime } = await fixture(t);
    const stage = runtime.stage;
    runtime.stage = async (...args) => {
      const result = await stage(...args);
      if (variant === "attempt") assert.equal(await args[1].admit({}), false);
      if (variant === "join") result.turns[1].native.matches = 2;
      return result;
    };
    if (variant === "teardown") runtime.stop = async () => { throw new Error("SENSITIVE_VALUE"); };
    const receipt = await runClaudeStage(options);
    assert.equal(receipt.result, "incomplete");
    assert.ok(receipt.restore, "attempt direct restore after stage or teardown failure");
    assert.doesNotMatch(JSON.stringify(receipt), /SENSITIVE_VALUE/);
  }
});

test("Linux exe readback hashes the running executable", async () => {
  assert.equal(await readClaudeStageExecutable(process.pid), sha(await readFile(process.execPath)));
});

test("concurrent invocations can exercise an approval only once", async t => {
  const { options } = await fixture(t);
  const results = await Promise.allSettled([runClaudeStage(options), runClaudeStage(options)]);
  assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(results.find(result => result.status === "fulfilled").value.result, "qualified");
});

test("a direct restore claim alone cannot qualify", async t => {
  const { options, runtime } = await fixture(t);
  const restore = runtime.restore;
  runtime.restore = plan => restore(plan, { readClaude: async () => {} });
  const receipt = await runClaudeStage(options);
  assert.equal(receipt.phase, "restore");
  assert.equal(receipt.restore, null);
});
