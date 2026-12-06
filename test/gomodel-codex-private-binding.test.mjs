import assert from "node:assert/strict";
import { test } from "node:test";
import { bindPrivateCodex } from "../scripts/gomodel-codex-private-binding.mjs";

test("private Codex requires a fresh scoped apply and restores saved home, settings and model", async t => {
  const base = "/private/codex";
  const lane = { base, cwd: base + "/project", project: "t3shepherd", role: "vp-codex",
    threadId: "codex-thread", environmentId: "private-codex" };
  const directSelection = { instanceId: "codex", model: "gpt-6.2-sol" };
  const directSettings = Buffer.from(JSON.stringify({ providerInstances: {
    codex: { enabled: true, driver: "codex", config: { binaryPath: "/pinned/codex",
      setupMode: "existing", homePath: base + "/codex-direct", launchArgs: "-c thread_unload=true" } },
  } }, null, 2));
  const directProfile = Buffer.from('model_provider = "openai"\n');
  const now = Date.now();
  const relay = { origin: "http://127.0.0.1:1", token: "synthetic-codex-relay", epoch: "fresh-private-slot",
    notBefore: new Date(now - 5000), deadline: new Date(now + 60000) };
  const applied = { epoch: relay.epoch, origin: relay.origin, scope: "/projects/t3shepherd/roles/vp-codex",
    model: "gpt-6.2-sol", ready: true, appliedAt: new Date(now - 1000) };
  const mcpArgs = ['mcp_servers.sheep-recall={command="/usr/bin/false",enabled=false}',
    'mcp_servers.t3shepard-team={command="/usr/bin/false",enabled=false}'];
  const options = { lane, directSettings, directProfile, directSelection, mcpArgs, relay,
    confirmApply: () => applied, observeRun: () => { throw new Error("no native lane"); }, verifyAppServer: () => false };
  await assert.rejects(bindPrivateCodex({ ...options, lane: { ...lane, project: "LookingGlassNX" } }), /refused/);
  await assert.rejects(bindPrivateCodex({ ...options, confirmApply: () => ({ ...applied, appliedAt: new Date(now - 10000) }) }), /refused/);
  await assert.rejects(bindPrivateCodex({ ...options, confirmApply: () => ({ ...applied, scope: "/projects/t3shepherd/roles/shared" }) }), /refused/);
  const binding = await bindPrivateCodex(options);
  t.after(binding.close);
  const settings = JSON.parse(binding.stagedSettings).providerInstances.codex.config;
  assert.equal(settings.homePath, base + "/codex-routed");
  assert.ok(settings.launchArgs.startsWith("-c thread_unload=true "));
  assert.ok(mcpArgs.every(arg => settings.launchArgs.includes(arg)));
  assert.match(binding.routedProfile, /\/shared\/prov\/codex\/v1/);
  assert.match(binding.routedProfile, /request_max_retries = 0\nstream_max_retries = 0/);
  const key = binding.appEnv.T3SHEPHERD_CODEX_PRIVATE_INGRESS;
  assert.notEqual(key, relay.token);
  assert.ok(!binding.routedProfile.includes(key) && !binding.stagedSettings.includes(key));
  const url = /base_url = "([^"]+)"/u.exec(binding.routedProfile)[1];
  for (const [bearer, status] of [["wrong-key", 401], [key, 503]]) {
    const response = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + bearer } });
    assert.equal(response.status, status);
  }
  let stopped = false;
  const restored = await binding.revert(() => {
    assert.ok(stopped);
    return { settings: binding.stagedSettings, profile: binding.routedProfile };
  }, () => { stopped = true; });
  assert.deepEqual(restored.settings, directSettings);
  assert.deepEqual(restored.profile, directProfile);
  assert.deepEqual(restored.modelSelection, directSelection);
});
