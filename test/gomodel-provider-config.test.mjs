import assert from "node:assert/strict";
import { test } from "node:test";
import { planProviderConfig } from "../scripts/gomodel-provider-config.mjs";

const routing = { shimUrl: "http://127.0.0.1:43775/", project: "Example", role: "Writer" };
const mcpArgs = [
  "-c", 'mcp_servers.sheep-recall.command="/fixture/recall mcp"',
  "-c", 'mcp_servers.t3shepard-team.command="/fixture/team-mcp.mjs"',
];
const example = {
  defaultProvider: "codex",
  appearance: { theme: "dark" },
  providerInstances: {
    "pilot-pi": {
      driver: "pi", displayName: "Pilot Pi", enabled: true,
      launch: { argv: ["--no-session"], env: { FIXTURE_SETTING: "pi" } },
      modelsConfig: {
        $schema: "https://fixture.invalid/models.schema.json",
        providers: { direct: { baseUrl: "https://pi.fixture.invalid/v1", models: [{ id: "fixture-model" }] } },
      },
    },
    claudeAgent: {
      driver: "claudeAgent", enabled: true,
      launch: {
        argv: ["--print", "a fixture prompt with spaces", ""],
        env: {
          ANTHROPIC_BASE_URL: "https://claude.fixture.invalid",
          ANTHROPIC_AUTH_TOKEN: "fixture-claude-direct", ANTHROPIC_API_KEY: "fixture-api-key",
          CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth", GOMODEL_MASTER_KEY: "fixture-master",
          T3SHEPHERD_CLAUDE_SHIM_TOKEN: "fixture-shim-bearer", FIXTURE_SETTING: "claude",
        },
      },
    },
    codex: {
      driver: "codex", enabled: true,
      launch: { argv: [...mcpArgs, "-c", 'model="fixture-model"', "app-server"], env: { FIXTURE_SETTING: "codex" } },
    },
    antigravity: {
      driver: "antigravity", enabled: true, config: { binaryPath: "/fixture/agy" },
      launch: { argv: [], env: { FIXTURE_SETTING: "direct" } },
    },
    "another-pi": { driver: "pi", enabled: false, config: { binaryPath: "/fixture/other-pi" } },
  },
};

for (const provider of ["pilot-pi", "claudeAgent", "codex"]) {
  test(`${provider} stages one entry, bypasses to the original launch, and restores idempotently`, () => {
    const baseline = structuredClone(example);
    const plan = planProviderConfig(baseline, provider, routing);
    const staged = plan.apply(baseline);
    const instance = staged.providerInstances[provider];
    const savedStage = structuredClone(staged);
    const direct = baseline.providerInstances[provider];
    assert.notDeepEqual(instance, direct);
    assert.deepEqual({
      ...staged, providerInstances: { ...staged.providerInstances, [provider]: direct },
    }, baseline);
    assert.deepEqual(baseline, example);
    assert.equal(plan.apply(staged), staged);
    assert.deepEqual(plan.select(), instance);
    assert.deepEqual(plan.select({ T3SHEPHERD_BYPASS_GOMODEL: "true" }), instance);
    assert.deepEqual(plan.select({ T3SHEPHERD_BYPASS_GOMODEL: "1" }), direct);
    assert.deepEqual(staged, savedStage);

    const restored = plan.restore(staged);
    assert.deepEqual(restored, baseline);
    assert.equal(plan.restore(restored), restored);
    assert.deepEqual(plan.apply(restored), staged);
  });
}

test("Pi adds attributed discovery and leaves direct models and launch settings in place", () => {
  const pi = planProviderConfig(example, "pilot-pi", routing).select();
  const direct = example.providerInstances["pilot-pi"];
  assert.deepEqual(pi.modelsConfig, {
    ...direct.modelsConfig,
    providers: {
      ...direct.modelsConfig.providers,
      gomodel: {
        baseUrl: "http://127.0.0.1:43775/attr/p/example/r/writer/prov/pi/v1",
        api: "openai-completions", apiKey: "$T3SHEPHERD_PI_SHIM_TOKEN",
        discovery: { type: "openai-models-list" },
      },
    },
  });
  assert.deepEqual(pi.launch, direct.launch);

  const withoutModels = structuredClone(example);
  delete withoutModels.providerInstances["pilot-pi"].modelsConfig;
  const plan = planProviderConfig(withoutModels, "pilot-pi", routing);
  assert.deepEqual(plan.restore(plan.apply(withoutModels)), withoutModels);
});

test("Claude renders the pinned Messages base and a shim reference while preserving argv", () => {
  const claude = planProviderConfig(example, "claudeAgent", routing).select();
  assert.deepEqual(claude.launch, {
    argv: example.providerInstances.claudeAgent.launch.argv,
    env: {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:43775/attr/p/example/r/writer/prov/claudeagent",
      ANTHROPIC_AUTH_TOKEN: "${T3SHEPHERD_CLAUDE_SHIM_TOKEN}",
      FIXTURE_SETTING: "claude",
    },
  });
});

test("Codex prepends Responses overrides while preserving the MCP and app-server arguments", () => {
  const codex = planProviderConfig(example, "codex", routing).select();
  const direct = example.providerInstances.codex.launch;
  assert.deepEqual(codex.launch, {
    env: direct.env,
    argv: [
      "-c", "model_provider=gomodel",
      "-c", 'model_providers.gomodel.name="GoModel"',
      "-c", 'model_providers.gomodel.base_url="http://127.0.0.1:43775/shared/prov/codex/v1"',
      "-c", 'model_providers.gomodel.env_key="T3SHEPHERD_CODEX_KEY"',
      "-c", 'model_providers.gomodel.wire_api="responses"',
      "-c", "model_providers.gomodel.requires_openai_auth=false",
      "-c", "model_providers.gomodel.supports_websockets=false",
      ...mcpArgs, "-c", 'model="fixture-model"', "app-server",
    ],
  });
});

test("restoring Pi preserves a later Codex stage and unrelated settings edits", () => {
  const pi = planProviderConfig(example, "pilot-pi", routing);
  const codex = planProviderConfig(example, "codex", routing);
  const staged = codex.apply(pi.apply(example));
  staged.appearance = { theme: "light" };
  const restored = pi.restore(staged);
  assert.deepEqual(restored, { ...codex.apply(example), appearance: { theme: "light" } });

  staged.providerInstances["pilot-pi"].displayName = "Edited after staging";
  assert.throws(() => pi.restore(staged), /changed since/);
  assert.deepEqual(pi.select({ T3SHEPHERD_BYPASS_GOMODEL: "1" }), example.providerInstances["pilot-pi"]);
  assert.throws(() => pi.apply({ ...example, providerInstances: {} }), /changed since/);
});

test("disallows Antigravity, unintended instances, and invalid shim or attribution input", () => {
  for (const provider of ["antigravity", "agy", "another-pi", "opencode-go", "toString"]) {
    assert.throws(() => planProviderConfig(example, provider, routing), /cannot be staged/);
  }
  assert.throws(() => planProviderConfig(example, "codex"), /explicit fixture shim/);
  assert.throws(() => planProviderConfig(example, "codex", { shimUrl: "http://localhost:43775" }), /loopback/);
  assert.throws(() => planProviderConfig(example, "pilot-pi", { ...routing, role: "../owner" }), /attribution slug/);
  const wrongDriver = structuredClone(example);
  wrongDriver.providerInstances.codex.driver = "pi";
  assert.throws(() => planProviderConfig(wrongDriver, "codex", routing), /matching provider instance/);
});

test("refuses to recapture its staged routes or overwrite pre-existing provider overrides", () => {
  for (const provider of ["pilot-pi", "claudeAgent", "codex"]) {
    const staged = planProviderConfig(example, provider, routing).apply(example);
    assert.throws(() => planProviderConfig(staged, provider, routing), /already|direct Claude fixture/);
  }
  const baseline = structuredClone(example);
  baseline.providerInstances["pilot-pi"].modelsConfig.providers.gomodel = { baseUrl: "https://custom.fixture.invalid" };
  assert.throws(() => planProviderConfig(baseline, "pilot-pi", routing), /already owns/);
  for (const option of [
    ["-c", 'model_provider="openai"'],
    ['--config="model_providers".gomodel.name="Existing"'],
    ['-cmodel_providers={ fixture={ name="Existing" } }'],
  ]) {
    baseline.providerInstances.codex.launch.argv = [...mcpArgs, ...option, "app-server"];
    assert.throws(() => planProviderConfig(baseline, "codex", routing), /already overrides/);
  }
});
