import { isDeepStrictEqual } from "node:util";
import { normalizeSlug, resolveGoModelUrls } from "../lib/gomodel-contract.mjs";

const drivers = { "pilot-pi": "pi", claudeAgent: "claudeAgent", codex: "codex" };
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

function routedPiModels(models = {}, baseUrl) {
  if (!isRecord(models) || (models.providers !== undefined && !isRecord(models.providers))) {
    throw new TypeError("Expected a Pi models fixture with a provider map");
  }
  const providers = models.providers ?? {};
  if (Object.hasOwn(providers, "gomodel")) throw new TypeError("The Pi fixture already owns a gomodel provider");
  return {
    ...models,
    providers: {
      ...providers,
      gomodel: {
        baseUrl,
        api: "openai-completions",
        apiKey: "$T3SHEPHERD_PI_SHIM_TOKEN",
        discovery: { type: "openai-models-list" },
      },
    },
  };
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

// A provider fixture contains a launch { argv, env } and, for Pi, optional
// modelsConfig. These are in-memory inputs from a disposable direct baseline.
export function planProviderConfig(snapshot, provider, { shimUrl, project, role } = {}) {
  if (typeof provider !== "string" || !Object.hasOwn(drivers, provider)) {
    throw new TypeError("Provider cannot be staged in the routing fixture");
  }
  const instance = selectedInstance(snapshot, provider);
  if (instance?.driver !== drivers[provider] || !isRecord(instance.launch) ||
      !Array.isArray(instance.launch.argv) || instance.launch.argv.some(arg => typeof arg !== "string") ||
      !isRecord(instance.launch.env)) {
    throw new TypeError("Expected a matching provider instance and direct launch fixture");
  }
  if (typeof shimUrl !== "string") throw new TypeError("An explicit fixture shim origin is required");
  const shim = resolveGoModelUrls({ SHIM_URL: shimUrl }).shimUrl;
  const direct = structuredClone(instance);
  const routed = structuredClone(direct);

  switch (provider) {
    case "pilot-pi":
      routed.modelsConfig = routedPiModels(direct.modelsConfig, attributedBase(shim, project, role, "pi") + "/v1");
      break;
    case "claudeAgent":
      routed.launch.env = routedClaudeEnv(direct.launch.env, attributedBase(shim, project, role, "claudeAgent"));
      break;
    case "codex":
      routed.launch.argv = routedCodexArgs(direct.launch.argv, shim + "/shared/prov/codex/v1");
      break;
  }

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
    apply(current) { return replace(current, direct, routed); },
    restore(current) { return replace(current, routed, direct); },
    select(env = {}) {
      return structuredClone(env.T3SHEPHERD_BYPASS_GOMODEL === "1" ? direct : routed);
    },
  };
}
