import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPiStage } from "../lib/gomodel-pi-stage.mjs";

const sha = data => createHash("sha256").update(data).digest("hex");

async function fixture(t, edit = () => {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-approved-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const epoch = "epoch";
  const approvalId = "approval";
  const runPath = join(root, "run-" + epoch);
  await mkdir(runPath, { mode: 0o700 });
  const save = (path, content, mode = 0o600) => writeFile(path, content, { mode });
  const artifacts = {};
  const pins = {};
  for (const role of ["t3", "node", "pi", "gateway"]) {
    artifacts[role] = join(root, role);
    await save(artifacts[role], role, 0o700);
    pins[role] = sha(role);
  }
  const adapterPath = join(root, "site-binding.mjs");
  const configuration = join(runPath, "configuration.json");
  const baseline = join(runPath, "baseline.json");
  for (const file of [adapterPath, configuration, baseline]) await save(file, "{}");
  const release = { revision: "revision", tree: "tree", pushCi: "123" };
  const now = Date.now();
  const plan = {
    version: 1, approvalId, epoch, host: "test", operator: "test", uid: process.getuid(), release: {...release},
    artifacts, pins: {...pins}, configuration, baseline,
    configurationSha256: sha("{}"), baselineSha256: sha("{}"), adapterSha256: sha("{}"),
    lane: { project: "example", role: "writer", cwd: root, environment: "env", thread: "thread",
      instance: "pilot-pi", provider: "pi", model: "shepherd/worker", mappedModel: "mapped", mappedProvider: "openai" },
    budget: { turns: 1, bypass: 1, restore: 1, uploadBytes: 128, outputTokens: 16, totalTokens: 128 },
    window: { notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 30_000).toISOString() },
    denials: ["missing-bearer", "wrong-model", "wrong-endpoint", "wrong-lane"],
  };
  await edit(plan);
  const inode = async path => { const { dev, ino } = await stat(path); return dev + ":" + ino; };
  await save(join(runPath, "launch.json"), JSON.stringify(plan));
  await save(join(root, "approval-" + approvalId + ".json"), JSON.stringify({
    decision: "approved", purpose: "pi-stage", id: approvalId, epoch, planSha256: sha(JSON.stringify(plan)),
    custody: await inode(root), run: await inode(runPath),
  }));
  let starts = 0, stops = 0, permits = 0, observations = 0;
  const run = () => runPiStage({
    root, runPath, approvalId, epoch, release, pins, adapterPath, operator: plan.operator, host: plan.host, uid: plan.uid,
    loadAdapter: async () => async ({ admit }) => {
      starts++;
      return {
        async exercise() {
          const observe = () => { observations++; };
          const request = value => Buffer.from(JSON.stringify(value));
          const { signal } = new AbortController();
          for (const body of [
            request({ model: plan.lane.model, stream: true, max_tokens: 17 }),
            request({ model: plan.lane.model, stream: true }),
            request({ model: plan.lane.model, stream: true, max_tokens: 8, max_completion_tokens: 8 }),
            request({ model: plan.lane.model, stream: true, max_tokens: 8, MAX_TOKENS: 17 }),
            request({ model: "outside", stream: true, max_tokens: 16 }),
            request({ model: plan.lane.model, stream: true, max_tokens: 16, extra: "x".repeat(128) }),
          ]) if (await admit(body, observe, signal)) permits++;
          throw new Error("synthetic exercise failure");
        },
        async close() { stops++; return true; },
      };
    },
  });
  return { run, spent: () => readFile(join(root, "spent-approval-" + approvalId)), counts: () => [starts, stops, permits, observations] };
}

test("competing Pi consumers spend once and failed exercise closes its adapter", async t => {
  const stage = await fixture(t);
  const results = await Promise.allSettled([stage.run(), stage.run()]);
  assert.equal(results.filter(row => row.status === "rejected").length, 1);
  const { value } = results.find(row => row.status === "fulfilled");
  assert.equal(value.result, "incomplete");
  assert.equal(value.cleanup, true);
  assert.deepEqual(stage.counts(), [1, 1, 0, 0]);
  await assert.rejects(stage.run(), { code: "EEXIST" });
  await stage.spent();
});

for (const [label, edit] of [
  ["release mismatch", plan => { plan.release.tree = "wrong"; }],
  ["artifact digest mismatch", plan => writeFile(plan.artifacts.pi, "wrong")],
  ["expired decision", plan => { plan.window = { notBefore: new Date(0).toISOString(), deadline: new Date(1).toISOString() }; }],
]) {
  test("Pi refuses " + label + " before spending or starting", async t => {
    const stage = await fixture(t, edit);
    await assert.rejects(stage.run());
    await assert.rejects(stage.spent(), { code: "ENOENT" });
    assert.deepEqual(stage.counts(), [0, 0, 0, 0]);
  });
}
