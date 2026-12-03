import { buildAttributionHeaders, normalizeSlug } from "./gomodel-contract.mjs";

const driver = "claudeAgent";
const provider = normalizeSlug(driver);
export const claudeMessagesPath = "/v1/messages";

export function isBearerToken(value) {
  return typeof value === "string" && value.length <= 4096 && /^[A-Za-z0-9._~+\/-]+=*$/.test(value);
}

// Resolve only from the configured projections and the launcher's actual cwd.
// A per-thread listener needs a single current lane before it can stamp billing.
export async function resolveClaudeRoute({ stateDbPath, registryDbPath, environmentId }, cwd) {
  const { createT3AttributionResolver } = await import("./t3-attribution-resolver.mjs");
  const resolve = createT3AttributionResolver({ stateDbPath, registryDbPath, environmentId, ttlMs: 0 });
  const { project, role, ambiguous } = resolve({ cwd, provider: driver });
  if (ambiguous || project === "unattributed" || role === "unassigned") {
    throw new TypeError("Claude Messages requires one attributed lane at the configured working directory");
  }
  return {
    basePath: `/attr/p/${project}/r/${role}/prov/${provider}`,
    headers: buildAttributionHeaders({ project, role, provider }),
  };
}
