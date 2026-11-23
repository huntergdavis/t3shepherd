import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cachedOpenCodeGoUsage, readOpenCodeGoUsage } from "../lib/opencode-go-usage.mjs";

test("Go usage reads the fixed endpoint and returns only allowance data", async () => {
  const result = await readOpenCodeGoUsage({
    env: { OPENCODE_GO_API_KEY: "fixture-key" },
    fetcher(url, options) {
      assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
      assert.equal(options.headers.Authorization, "Bearer fixture-key");
      assert.equal(options.redirect, "error");
      return Response.json({
        privateField: "must stay upstream",
        usage: {
          rolling: { percent: 0, resetsAt: "2026-11-20T00:00:00Z" },
          weekly: { percent: 100, resetsAt: "unavailable" },
          monthly: { percent: "invalid" },
        },
      });
    },
  });
  assert.ok(Date.parse(result.checkedAt));
  assert.deepEqual(result.windows, {
    rolling: { usedPercent: 0, remainingPercent: 100, resetsAt: "2026-11-20T00:00:00.000Z" },
    weekly: { usedPercent: 100, remainingPercent: 0, resetsAt: null },
  });
  assert.deepEqual(Object.keys(result).sort(), ["checkedAt", "windows"]);
});

test("Go usage never publishes error response contents", async () => {
  const result = await readOpenCodeGoUsage({
    env: { OPENCODE_GO_API_KEY: "fixture-key" },
    fetcher: () => Response.json({ message: "fixture-key" }, { status: 403 }),
  });
  assert.deepEqual(result, { unavailable: "OpenCode did not authorize Go usage for this key." });
});

test("Go usage refuses Pi command-backed credentials without contacting OpenCode", async t => {
  const authDir = await mkdtemp(join(process.cwd(), ".go-auth-"));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const pi = join(authDir, "pi");
  await mkdir(pi);
  await writeFile(join(pi, "auth.json"), JSON.stringify({
    "opencode-go": { type: "api_key", key: " !secret-helper --fixture-argument " },
  }));
  let calls = 0;
  const result = await readOpenCodeGoUsage({
    env: { XDG_DATA_HOME: authDir, PI_CODING_AGENT_DIR: pi },
    fetcher() { calls++; },
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, { unavailable: "Command-backed OpenCode Go keys are not supported." });
});

test("concurrent Go usage reads share one refresh and preserve the sample time", async () => {
  let reads = 0, now = 0;
  const go = cachedOpenCodeGoUsage(async () => ({ sample: ++reads }), () => now);
  const first = go();
  assert.equal(go(), first);
  assert.deepEqual(await first, { sample: 1 });
  now = 59_999;
  assert.deepEqual(await go(), { sample: 1 });
  now = 60_000;
  assert.deepEqual(await go(), { sample: 2 });
});
