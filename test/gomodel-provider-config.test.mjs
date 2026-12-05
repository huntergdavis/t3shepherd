import assert from "node:assert/strict";
import { test } from "node:test";
import { planPilotPiLaunch, planPilotPiProfile, planProviderConfig } from "../scripts/gomodel-provider-config.mjs";

const routing = { shimUrl: "http://127.0.0.1:43775/", project: "Example", role: "Writer" };
const pilotPi = "pilot-pi";
const stagedPiDir = "/fixture/pi-staged";
const piDirSetting = { name: "PI_CODING_AGENT_DIR", value: "/fixture/pi-direct", sensitive: false };
const secretReference = { provider: "fixture", reference: "fixture/pi-setting" };
const mcpArgs = [
  "-c", 'mcp_servers.sheep-recall.command="/fixture/recall mcp"',
  "-c", 'mcp_servers.t3shepard-team.command="/fixture/team-mcp.mjs"',
];
const example = {
  defaultModelSelection: { instanceId: "codex", model: "fixture-model" },
  threadTitleInstructions: "Original fixture instructions",
  projectSettingsOverrides: { example: { defaultModelSelection: { instanceId: pilotPi, model: "direct/fixture-model" } } },
  providerInstances: {
    "pilot-pi": {
      driver: "pi", displayName: "Pilot Pi", enabled: true, accentColor: "purple",
      config: { binaryPath: "/fixture/pi", launchArgs: "--thinking low", customModels: ["direct/fixture-model"] },
      environment: [
        { name: "FIXTURE_SETTING", value: "pi", sensitive: false },
        piDirSetting,
        { name: "FIXTURE_SECRET", value: "", secret: secretReference, sensitive: true },
      ],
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

for (const provider of [pilotPi, "claudeAgent", "codex"]) {
  test(`${provider} stages one entry, bypasses to the original launch, and restores idempotently`, () => {
    const baseline = structuredClone(example);
    const plan = provider === pilotPi
      ? planPilotPiProfile(baseline, stagedPiDir)
      : planProviderConfig(baseline, provider, routing);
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

test("Pi stages only the profile directory in the native provider instance environment", () => {
  const plan = planPilotPiProfile(example, stagedPiDir);
  const direct = example.providerInstances[pilotPi];
  const staged = plan.apply(example);
  assert.deepEqual(staged.providerInstances[pilotPi], {
    ...direct,
    environment: [
      direct.environment[0],
      { ...piDirSetting, value: stagedPiDir },
      direct.environment[2],
    ],
  });
  assert.equal(staged.providerInstances.antigravity, example.providerInstances.antigravity);
  assert.equal(staged.providerInstances["another-pi"], example.providerInstances["another-pi"]);
  assert.throws(() => planPilotPiProfile(staged, stagedPiDir + "/"), /different staged Pi profile/);
  assert.throws(() => planProviderConfig(example, pilotPi, routing), /discovery and routing are unqualified/);
});

test("Pi restores an originally absent profile override and an absent environment", () => {
  const baseline = structuredClone(example);
  const direct = baseline.providerInstances[pilotPi];
  direct.environment = direct.environment.filter(setting => setting.name !== piDirSetting.name);
  const withOtherVariables = planPilotPiProfile(baseline, stagedPiDir);
  assert.deepEqual(withOtherVariables.select().environment, [...direct.environment, { ...piDirSetting, value: stagedPiDir }]);
  assert.deepEqual(withOtherVariables.restore(withOtherVariables.apply(baseline)), baseline);

  delete direct.environment;
  const withoutEnvironment = planPilotPiProfile(baseline, stagedPiDir);
  assert.deepEqual(withoutEnvironment.select().environment, [{ ...piDirSetting, value: stagedPiDir }]);
  assert.deepEqual(withoutEnvironment.select({ T3SHEPHERD_BYPASS_GOMODEL: "1" }), direct);
  assert.deepEqual(withoutEnvironment.restore(withoutEnvironment.apply(baseline)), baseline);
});

test("pre-spawn Pi bypass prepares the saved settings, environment and thread model together", () => {
  const baseline = structuredClone(example);
  const directModelSelection = { instanceId: pilotPi, model: "direct/saved", options: { thinking: "low" } };
  const shimToken = "fixture-ingress";
  const directEnv = { PI_CODING_AGENT_DIR: "/fixture/host-direct" };
  const plan = planPilotPiLaunch(baseline, { stagedAgentDir: stagedPiDir, shimToken, directModelSelection, directEnv });
  const staged = plan.apply(baseline);
  assert.equal(plan.apply(staged), staged);
  const instance = staged.providerInstances[pilotPi];
  assert.deepEqual(instance.config, baseline.providerInstances[pilotPi].config);
  assert.deepEqual(instance.environment.at(-1), { name: "T3SHEPHERD_PI_SHIM_TOKEN", value: shimToken, sensitive: true });
  staged.threadTitleInstructions = "Later unrelated edit";
  const stagedBeforeBypass = structuredClone(staged);
  const env = {
    T3SHEPHERD_BYPASS_GOMODEL: "1", T3SHEPHERD_PI_SHIM_TOKEN: shimToken,
    PI_CODING_AGENT_DIR: stagedPiDir, FIXTURE_SETTING: "keep",
  };
  const expectedModel = structuredClone(directModelSelection);
  directModelSelection.model = "gomodel/shepherd/worker";
  const launch = plan.prepareBypass(staged, env);
  assert.deepEqual(launch, {
    settings: { ...baseline, threadTitleInstructions: staged.threadTitleInstructions },
    env: { ...directEnv, T3SHEPHERD_BYPASS_GOMODEL: "1", FIXTURE_SETTING: "keep" },
    modelSelection: expectedModel,
  });
  assert.equal(env.T3SHEPHERD_PI_SHIM_TOKEN, shimToken);
  assert.deepEqual(staged, stagedBeforeBypass);
  assert.deepEqual(plan.restore(staged), launch.settings);
  launch.modelSelection.options.thinking = "high";
  assert.deepEqual(plan.prepareBypass(launch.settings, env).modelSelection, expectedModel);
});

test("pre-spawn Pi bypass restores the captured host profile when the instance inherits it", () => {
  const baseline = structuredClone(example);
  delete baseline.providerInstances[pilotPi].environment;
  const inheritedDir = "/fixture/direct-private";
  const directEnv = { HOME: "/fixture/home", PI_CODING_AGENT_DIR: inheritedDir };
  const directModelSelection = { instanceId: pilotPi, model: "direct/saved" };
  const options = { stagedAgentDir: stagedPiDir, shimToken: "fixture-ingress", directModelSelection, directEnv };
  const plan = planPilotPiLaunch(baseline, options);
  const absent = planPilotPiLaunch(baseline, { ...options, directEnv: { HOME: directEnv.HOME } });
  directEnv.PI_CODING_AGENT_DIR = stagedPiDir;
  const flag = { HOME: directEnv.HOME, T3SHEPHERD_BYPASS_GOMODEL: "1" };
  const stagedEnv = { ...flag, PI_CODING_AGENT_DIR: stagedPiDir, T3SHEPHERD_PI_SHIM_TOKEN: "fixture-ingress" };

  assert.deepEqual(plan.prepareBypass(plan.apply(baseline), stagedEnv), {
    settings: baseline, env: { ...flag, PI_CODING_AGENT_DIR: inheritedDir }, modelSelection: directModelSelection,
  });
  assert.deepEqual(absent.prepareBypass(absent.apply(baseline), stagedEnv), {
    settings: baseline, env: flag, modelSelection: directModelSelection,
  });
});

test("the Pi canary can disable tools only in the staged launch", () => {
  for (const args of [undefined, '--thinking "off"']) {
    const baseline = structuredClone(example);
    const { config } = baseline.providerInstances[pilotPi];
    if (args === undefined) delete config.launchArgs;
    else config.launchArgs = args;
    const directModelSelection = { instanceId: pilotPi, model: "default" };
    const plan = planPilotPiLaunch(baseline, { stagedAgentDir: stagedPiDir, shimToken: "fixture-ingress",
      directEnv: {}, directModelSelection, disableStagedTools: true });
    const staged = plan.apply(baseline);
    assert.equal(staged.providerInstances[pilotPi].config.launchArgs, args ? "--no-tools " + args : "--no-tools");
    assert.equal(Object.hasOwn(config, "launchArgs"), args !== undefined);
    assert.equal(config.launchArgs, args);
    assert.deepEqual(plan.restore(staged), baseline);
    const env = { T3SHEPHERD_BYPASS_GOMODEL: "1" };
    assert.deepEqual(plan.prepareBypass(staged, env), { settings: baseline, env, modelSelection: directModelSelection });
  }
});

test("pre-spawn Pi bypass requires an explicit flag and a clean saved baseline", () => {
  const baseline = structuredClone(example);
  delete baseline.providerInstances[pilotPi].environment;
  const options = { stagedAgentDir: stagedPiDir, shimToken: "fixture-ingress", directEnv: {},
    directModelSelection: { instanceId: pilotPi, model: "default" } };
  const plan = planPilotPiLaunch(baseline, options);
  const staged = plan.apply(baseline);
  const bypassEnv = { T3SHEPHERD_BYPASS_GOMODEL: "1" };
  assert.throws(() => plan.prepareBypass(staged), /explicit Pilot Pi bypass/);
  assert.throws(() => plan.prepareBypass(staged, { T3SHEPHERD_BYPASS_GOMODEL: "true" }), /explicit Pilot Pi bypass/);
  assert.deepEqual(plan.prepareBypass(staged, bypassEnv), { settings: baseline, env: bypassEnv,
    modelSelection: options.directModelSelection });
  staged.providerInstances[pilotPi].config.launchArgs = "--thinking high";
  assert.throws(() => plan.prepareBypass(staged, bypassEnv), /changed since/);

  for (const directModelSelection of [
    undefined, { instanceId: "another-pi", model: "default" }, { instanceId: pilotPi, model: "gomodel/shepherd/worker" },
  ]) {
    assert.throws(() => planPilotPiLaunch(baseline, { ...options, directModelSelection }), /saved direct Pilot Pi model/);
  }
  assert.throws(() => planPilotPiLaunch(baseline, { ...options, shimToken: "" }), /fixture ingress token/);
  assert.throws(() => planPilotPiLaunch(baseline, { ...options, directEnv: undefined }), /saved direct Pi launch environment/);
  assert.throws(() => planPilotPiLaunch(baseline, { ...options, directEnv: { PI_CODING_AGENT_DIR: stagedPiDir + "/" } }),
    /different staged Pi profile/);
  baseline.providerInstances[pilotPi].environment = [{ name: "T3SHEPHERD_PI_SHIM_TOKEN", value: "leftover" }];
  assert.throws(() => planPilotPiLaunch(baseline, options), /without shim ingress/);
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
  const pi = planPilotPiProfile(example, stagedPiDir);
  const codex = planProviderConfig(example, "codex", routing);
  const staged = codex.apply(pi.apply(example));
  staged.threadTitleInstructions = "Edited fixture instructions";
  staged.providerInstances.antigravity = { ...staged.providerInstances.antigravity, displayName: "Direct Antigravity" };
  const restored = pi.restore(staged);
  assert.deepEqual(restored, {
    ...staged, providerInstances: { ...staged.providerInstances, [pilotPi]: example.providerInstances[pilotPi] },
  });

  staged.providerInstances[pilotPi].config.launchArgs = "--thinking high";
  assert.throws(() => pi.restore(staged), /changed since/);
  assert.deepEqual(pi.select({ T3SHEPHERD_BYPASS_GOMODEL: "1" }), example.providerInstances[pilotPi]);
  assert.throws(() => pi.apply({ ...example, providerInstances: {} }), /changed since/);
});

test("Pi refuses ambiguous, redacted, and non-Pi profile inputs", () => {
  assert.throws(() => planPilotPiProfile(example, "relative/staged"), /absolute staged Pi profile/);
  const baseline = structuredClone(example);
  const pi = baseline.providerInstances[pilotPi];
  pi.driver = "antigravity";
  assert.throws(() => planPilotPiProfile(baseline, stagedPiDir), /Pilot Pi fixture/);
  pi.driver = "pi";
  for (const environment of [
    [piDirSetting, piDirSetting],
    [{ ...piDirSetting, value: "", valueRedacted: true }],
    [{ ...piDirSetting, value: "", secret: secretReference }],
  ]) {
    pi.environment = environment;
    assert.throws(() => planPilotPiProfile(baseline, stagedPiDir), /one plain Pi profile directory/);
  }
});

test("disallows Antigravity, unintended instances, and invalid shim or attribution input", () => {
  for (const provider of ["antigravity", "agy", "another-pi", "opencode-go", "toString"]) {
    assert.throws(() => planProviderConfig(example, provider, routing), /cannot be staged/);
  }
  assert.throws(() => planProviderConfig(example, "codex"), /explicit fixture shim/);
  assert.throws(() => planProviderConfig(example, "codex", { shimUrl: "http://localhost:43775" }), /loopback/);
  assert.throws(() => planProviderConfig(example, "claudeAgent", { ...routing, role: "../owner" }), /attribution slug/);
  const wrongDriver = structuredClone(example);
  wrongDriver.providerInstances.codex.driver = "pi";
  assert.throws(() => planProviderConfig(wrongDriver, "codex", routing), /matching provider instance/);
});

test("refuses to recapture its staged routes or overwrite pre-existing provider overrides", () => {
  for (const provider of ["claudeAgent", "codex"]) {
    const staged = planProviderConfig(example, provider, routing).apply(example);
    assert.throws(() => planProviderConfig(staged, provider, routing), /already|direct Claude fixture/);
  }
  const baseline = structuredClone(example);
  for (const option of [
    ["-c", 'model_provider="openai"'],
    ['--config="model_providers".gomodel.name="Existing"'],
    ['-cmodel_providers={ fixture={ name="Existing" } }'],
  ]) {
    baseline.providerInstances.codex.launch.argv = [...mcpArgs, ...option, "app-server"];
    assert.throws(() => planProviderConfig(baseline, "codex", routing), /already overrides/);
  }
});
