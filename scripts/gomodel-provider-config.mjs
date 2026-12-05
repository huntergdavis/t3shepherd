import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isBearerToken } from "../lib/gomodel-claude-route.mjs";
import { normalizeSlug, resolveGoModelUrls } from "../lib/gomodel-contract.mjs";

const pilotPi = "pilot-pi";
const piAgentDir = "PI_CODING_AGENT_DIR";
const piShimToken = "T3SHEPHERD_PI_SHIM_TOKEN";
const bypassFlag = "T3SHEPHERD_BYPASS_GOMODEL";
const claudeShimRef = "${T3SHEPHERD_CLAUDE_SHIM_TOKEN}";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function selectedInstance(snapshot, provider) {
  const instances = snapshot?.providerInstances;
  if (isRecord(instances) && Object.hasOwn(instances, provider)) return instances[provider];
}

function attributedBase(shimUrl, project, role, driver) {
  return `${shimUrl}/attr/p/${normalizeSlug(project)}/r/${normalizeSlug(role)}/prov/${normalizeSlug(driver)}`;
}

function routedClaudeEnv(directEnv, baseUrl) {
  if (directEnv.ANTHROPIC_BASE_URL === baseUrl || directEnv.ANTHROPIC_AUTH_TOKEN === claudeShimRef) {
    throw new TypeError("Expected a direct Claude fixture baseline");
  }
  const env = { ...directEnv, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: claudeShimRef };
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GOMODEL_MASTER_KEY", "T3SHEPHERD_CLAUDE_SHIM_TOKEN"]) {
    delete env[name];
  }
  return env;
}

function routedCodexArgs(directArgs, baseUrl) {
  const separator = directArgs.indexOf("--");
  const flags = separator === -1 ? directArgs : directArgs.slice(0, separator);
  for (const [index, arg] of flags.entries()) {
    const override = arg === "-c" || arg === "--config"
      ? flags[index + 1]
      : /^(?:-c=?|--config=)(.+)$/u.exec(arg)?.[1];
    const key = override?.split("=", 1)[0].replace(/["'\s]/gu, "");
    if (key === "model_provider" || key === "model_providers" ||
        key === "model_providers.gomodel" || key?.startsWith("model_providers.gomodel.")) {
      throw new TypeError("The Codex fixture already overrides the provider selection or gomodel block");
    }
  }
  return [
    "-c", "model_provider=gomodel",
    "-c", 'model_providers.gomodel.name="GoModel"',
    "-c", `model_providers.gomodel.base_url=${JSON.stringify(baseUrl)}`,
    "-c", 'model_providers.gomodel.env_key="T3SHEPHERD_CODEX_KEY"',
    "-c", 'model_providers.gomodel.wire_api="responses"',
    "-c", "model_providers.gomodel.requires_openai_auth=false",
    "-c", "model_providers.gomodel.supports_websockets=false",
    ...directArgs,
  ];
}

// Claude and Codex consume a synthetic launch { argv, env } from a disposable direct baseline.
export function planProviderConfig(snapshot, provider, { shimUrl, project, role } = {}) {
  if (provider === pilotPi) {
    throw new TypeError("Pilot Pi gateway discovery and routing are unqualified");
  }
  if (provider !== "claudeAgent" && provider !== "codex") {
    throw new TypeError("Provider cannot be staged in the routing fixture");
  }
  const instance = selectedInstance(snapshot, provider);
  if (instance?.driver !== provider || !isRecord(instance.launch) ||
      !Array.isArray(instance.launch.argv) || instance.launch.argv.some(arg => typeof arg !== "string") ||
      !isRecord(instance.launch.env)) {
    throw new TypeError("Expected a matching provider instance and direct launch fixture");
  }
  if (typeof shimUrl !== "string") throw new TypeError("An explicit fixture shim origin is required");
  const shim = resolveGoModelUrls({ SHIM_URL: shimUrl }).shimUrl;
  const direct = structuredClone(instance);
  const routed = structuredClone(direct);

  switch (provider) {
    case "claudeAgent":
      routed.launch.env = routedClaudeEnv(direct.launch.env, attributedBase(shim, project, role, "claudeAgent"));
      break;
    case "codex":
      routed.launch.argv = routedCodexArgs(direct.launch.argv, shim + "/shared/prov/codex/v1");
      break;
  }
  return providerPlan(provider, direct, routed);
}

// The caller prepares a disposable Pi profile separately. T3 passes this
// directory override to Pi using the selected provider instance's environment.
export function planPilotPiProfile(snapshot, stagedAgentDir) {
  const direct = structuredClone(selectedInstance(snapshot, pilotPi));
  if (direct?.driver !== "pi" || (direct.environment !== undefined && !Array.isArray(direct.environment))) {
    throw new TypeError("Expected a Pilot Pi fixture with a provider instance environment");
  }
  if (typeof stagedAgentDir !== "string" || !isAbsolute(stagedAgentDir)) {
    throw new TypeError("Expected an absolute staged Pi profile directory");
  }
  const environment = direct.environment ?? [];
  const matches = environment.filter(variable => variable?.name === piAgentDir);
  const [previous] = matches;
  if (matches.length > 1 || (previous &&
      (typeof previous.value !== "string" || previous.secret !== undefined || previous.valueRedacted === true))) {
    throw new TypeError("Expected at most one plain Pi profile directory setting");
  }
  if (previous && isAbsolute(previous.value) && resolve(previous.value) === resolve(stagedAgentDir)) {
    throw new TypeError("Expected a different staged Pi profile directory");
  }
  const variable = { ...previous, name: piAgentDir, value: stagedAgentDir, sensitive: previous?.sensitive ?? false };
  const staged = {
    ...direct,
    environment: previous ? environment.map(entry => entry === previous ? variable : entry) : [...environment, variable],
  };
  return providerPlan(pilotPi, direct, staged);
}

// Prepare the settings, environment and thread model for a fresh disposable T3 launch.
export function planPilotPiLaunch(snapshot, {
  stagedAgentDir, shimToken, directModelSelection, directEnv, disableStagedTools = false,
} = {}) {
  const staged = planPilotPiProfile(snapshot, stagedAgentDir).select();
  const direct = structuredClone(selectedInstance(snapshot, pilotPi));
  if (!isRecord(directEnv)) throw new TypeError("Expected the saved direct Pi launch environment");
  const directAgentDir = directEnv[piAgentDir];
  if (directAgentDir !== undefined && typeof directAgentDir !== "string") {
    throw new TypeError("Expected a plain inherited Pi profile directory");
  }
  if (directAgentDir && isAbsolute(directAgentDir) && resolve(directAgentDir) === resolve(stagedAgentDir)) {
    throw new TypeError("Expected a different staged Pi profile directory from the inherited direct directory");
  }
  if (direct.environment?.some(row => row?.name === piShimToken)) {
    throw new TypeError("Expected a saved direct Pi entry without shim ingress");
  }
  if (!isBearerToken(shimToken)) {
    throw new TypeError("Expected a staged Pi fixture ingress token");
  }
  const { instanceId, model } = directModelSelection ?? {};
  if (instanceId !== pilotPi || typeof model !== "string" || !model || model.trim() !== model ||
      /^gomodel(?:\/|$)/iu.test(model)) {
    throw new TypeError("Expected the saved direct Pilot Pi model selection");
  }
  const savedModel = structuredClone(directModelSelection);
  if (disableStagedTools) {
    const args = staged.config.launchArgs;
    staged.config.launchArgs = args ? "--no-tools " + args : "--no-tools";
  }
  staged.environment.push({ name: piShimToken, value: shimToken, sensitive: true });
  const plan = providerPlan(pilotPi, direct, staged);

  return {
    apply: plan.apply,
    restore: plan.restore,
    prepareBypass(current, env) {
      if (env?.[bypassFlag] !== "1") throw new TypeError("Expected explicit Pilot Pi bypass");
      const launchEnv = { ...env };
      delete launchEnv[piShimToken];
      if (directAgentDir === undefined) delete launchEnv[piAgentDir];
      else launchEnv[piAgentDir] = directAgentDir;
      return {
        settings: plan.restore(current),
        env: launchEnv,
        modelSelection: structuredClone(savedModel),
      };
    },
  };
}

function providerPlan(provider, direct, staged) {
  function replace(currentSnapshot, expected, replacement) {
    const current = selectedInstance(currentSnapshot, provider);
    if (isDeepStrictEqual(current, replacement)) return currentSnapshot;
    if (!isDeepStrictEqual(current, expected)) throw new TypeError("Provider fixture changed since this plan was prepared");
    return {
      ...currentSnapshot,
      providerInstances: { ...currentSnapshot.providerInstances, [provider]: structuredClone(replacement) },
    };
  }

  return {
    apply(current) { return replace(current, direct, staged); },
    restore(current) { return replace(current, staged, direct); },
    select(env = {}) {
      return structuredClone(env[bypassFlag] === "1" ? direct : staged);
    },
  };
}
