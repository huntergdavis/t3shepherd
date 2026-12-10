import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cachedOpenCodeGoUsage, readOpenCodeGoUsage } from "../lib/opencode-go-usage.mjs";
import usageExample from "./fixtures/opencode-go-usage.json" with { type: "json" };

test("Go usage reads the upstream shape as percentage points and UTC reset instants", async () => {
  const result = await readOpenCodeGoUsage({
    env: { OPENCODE_GO_API_KEY: "fixture-key" },
    fetcher: () => Response.json(usageExample),
  });
  assert.deepEqual(result.windows, {
    rolling: { usedPercent: 13, remainingPercent: 87, resetsAt: "2026-11-25T12:01:02.123Z" },
    weekly: { usedPercent: 27, remainingPercent: 73, resetsAt: "2026-11-30T00:00:00.000Z" },
    monthly: { usedPercent: 100, remainingPercent: 0, resetsAt: "2026-12-01T23:59:59.000Z" },
  });
});

test("Go usage uses the caller-provided now for checkedAt (#402 wiring)", async () => {
  const result = await readOpenCodeGoUsage({
    env: { OPENCODE_GO_API_KEY: "fixture-key" },
    fetcher: () => Response.json(usageExample),
    now: () => Date.parse("2026-12-08T22:45:00.000Z"),
  });
  assert.equal(result.checkedAt, "2026-12-08T22:45:00.000Z");
});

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
          weekly: { percent: 100, resetsAt: "2026-11-30T00:00:00" },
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

test("Go usage refuses Pi environment references and escapes but preserves literal keys", async t => {
  const authDir = await mkdtemp(join(process.cwd(), ".go-auth-"));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const env = { XDG_DATA_HOME: authDir, PI_CODING_AGENT_DIR: authDir, GO_PRIVATE_NAME: "fixture-secret" };
  const authFile = join(authDir, "auth.json");
  const writePiKey = key => writeFile(authFile, JSON.stringify({
    "opencode-go": { type: "api_key", key, env: { GO_PRIVATE_NAME: "embedded-fixture-secret" } },
  }));
  for (const key of ["$GO_PRIVATE_NAME", "${GO_PRIVATE_NAME}", "prefix-$GO_PRIVATE_NAME/suffix",
    "prefix-${GO_PRIVATE_NAME}-suffix", "$$GO_PRIVATE_NAME", "$!helper", "$$$GO_PRIVATE_NAME"]) {
    await writePiKey(key);
    let calls = 0;
    const result = await readOpenCodeGoUsage({ env, fetcher() { calls++; } });
    assert.equal(calls, 0, "Pi config values must stay local");
    assert.deepEqual(result, { unavailable: "OpenCode Go needs a resolved API key rather than a Pi config reference." });
  }
  const key = "fixture-key-$5";
  await writePiKey(key);
  const result = await readOpenCodeGoUsage({ env, fetcher(_url, options) {
    assert.equal(options.headers.Authorization, "Bearer " + key);
    return Response.json({ usage: { rolling: { percent: 13 } } });
  } });
  assert.equal(result.windows?.rolling.usedPercent, 13);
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
