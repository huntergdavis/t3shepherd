import { buildAttributionHeaders, normalizeSlug } from "./gomodel-contract.mjs";

// Pin a per-thread listener to the current registered lane in the configured projections.
export async function resolveAttributedRoute({ stateDbPath, registryDbPath, environmentId }, hints) {
  const { createT3AttributionResolver } = await import("./t3-attribution-resolver.mjs");
  const resolve = createT3AttributionResolver({ stateDbPath, registryDbPath, environmentId, ttlMs: 0 });
  const { project, role, ambiguous } = resolve(hints);
  if (ambiguous || project === "unattributed" || role === "unassigned") return;
  const provider = normalizeSlug(hints.provider);
  return {
    basePath: `/attr/p/${project}/r/${role}/prov/${provider}`,
    headers: buildAttributionHeaders({ project, role, provider }),
  };
}
