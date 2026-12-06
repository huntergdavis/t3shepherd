import assert from "node:assert/strict";
import { test } from "node:test";
import { bindPrivateClaude } from "../scripts/gomodel-claude-private-binding.mjs";

test("private Claude config uses only scoped OAuth ingress and restores the saved direct bytes", async t => {
  const lane = { base: "/private/claude", cwd: "/private/claude/project", project: "t3shepherd",
    role: "vp-claude", threadId: "claude-thread", environmentId: "private-claude" };
  const directSelection = { instanceId: "claudeAgent", model: "claude-sonnet-4-6" };
  const directSettings = Buffer.from(JSON.stringify({ providerInstances: {
    claudeAgent: { enabled: true, driver: "claudeAgent", config: { binaryPath: "/pinned/claude", launchArgs: "saved" },
      environment: [{ name: "ANTHROPIC_API_KEY", value: "synthetic-direct-only" },
        { name: "PRESERVED", value: "fixture-value" }] },
  } }, null, 2));
  const options = { lane, directSelection, directSettings,
    gateway: { origin: "http://127.0.0.1:1", token: "synthetic-gateway", model: "claude-sonnet-4-6", authMode: "oauth" },
    observeRun: () => { throw new Error("no native lane"); }, verifyChild: () => false };
  await assert.rejects(bindPrivateClaude({ ...options, lane: { ...lane, project: "LookingGlassNX" } }), /refused/);
  const binding = await bindPrivateClaude(options);
  t.after(binding.close);
  const entry = JSON.parse(binding.stagedSettings).providerInstances.claudeAgent;
  const env = Object.fromEntries(entry.environment.map(({ name, value }) => [name, value]));
  assert.equal(entry.config.launchArgs, "saved");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.PRESERVED, "fixture-value");
  assert.notEqual(env.CLAUDE_CODE_OAUTH_TOKEN, options.gateway.token);
  assert.match(env.ANTHROPIC_BASE_URL, /\/attr\/p\/t3shepherd\/r\/vp-claude\/prov\/claudeagent$/);
  for (const [key, status] of [["wrong-key", 401], [env.CLAUDE_CODE_OAUTH_TOKEN, 403]]) {
    const response = await fetch(env.ANTHROPIC_BASE_URL + "/v1/messages?beta=true",
      { method: "POST", headers: { authorization: "Bearer " + key } });
    assert.equal(response.status, status);
  }
  let stopped = false;
  const reverted = await binding.revert(() => { assert.ok(stopped); return binding.stagedSettings; },
    async () => { stopped = true; });
  assert.deepEqual(reverted.settings, directSettings);
  assert.deepEqual(reverted.modelSelection, directSelection);
});
