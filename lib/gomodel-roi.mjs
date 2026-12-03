import { get } from "node:http";
import { isAbsolute } from "node:path";
import { readFixtureJson } from "../scripts/gomodel-qualification-runtime.mjs";
import { cachedUsageWindows, usageWindowDays } from "./gomodel-boundary.mjs";
import { normalizeSlug, resolveGoModelUrls } from "./gomodel-contract.mjs";
import { readIngressToken } from "./gomodel-ingress.mjs";

const daysByRoute = new Map(usageWindowDays.map(days => [`/desk/api/roi?days=${days}`, days]));
const fetchDeadlineMs = 5000;

export function roiDays(url) {
  return daysByRoute.get(url);
}

async function readIngress(origin, days, token, timeoutMs) {
  const response = await new Promise((resolve, reject) => {
    // The origin has a literal loopback address. Use a direct connection even
    // when Node's global agent is configured to proxy requests.
    const request = get(`${origin}/usage?days=${days}`, {
      agent: false,
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    }, resolve);
    request.once("error", reject);
  });
  if (response.statusCode !== 200 || response.headers["content-type"]?.split(";")[0] !== "application/json") {
    response.destroy();
    return;
  }
  return readFixtureJson(response);
}

export function createGoModelRoi(env = process.env, { timeoutMs = fetchDeadlineMs } = {}) {
  const { DESK_GOMODEL_PROJECT: project, DESK_GOMODEL_INGRESS_FILE: ingressFile, GOMODEL_URL } = env;
  let scope, readUsage;
  try {
    if (ingressFile && isAbsolute(ingressFile) && project === normalizeSlug(project)) {
      const { gomodelUrl } = resolveGoModelUrls({ GOMODEL_URL });
      scope = "/projects/" + project;
      readUsage = cachedUsageWindows(scope, async days => {
        const token = await readIngressToken(ingressFile);
        if (token) return readIngress(gomodelUrl, days, token, timeoutMs);
      });
    }
  } catch {
    // Invalid operator settings leave this read unavailable.
  }
  return async days => {
    if (!usageWindowDays.includes(days)) throw new RangeError("Unsupported UTC calendar window");
    const usage = await readUsage?.(days);
    return {
      status: usage ? "ok" : "degraded",
      errors: usage ? [] : [readUsage ? "usage_unavailable" : "usage_unconfigured"],
      scope: scope ?? null,
      window: {
        days, kind: "calendar", timeZone: "UTC",
        startDate: usage?.start_date ?? null, endDate: usage?.end_date ?? null,
      },
      totals: usage ? {
        requests: usage.total_requests,
        inputTokens: usage.total_input_tokens,
        outputTokens: usage.total_output_tokens,
        tokens: usage.total_tokens,
        uncachedInputTokens: usage.uncached_input_tokens,
        cachedInputTokens: usage.cached_input_tokens,
        cacheWriteInputTokens: usage.cache_write_input_tokens,
        providerCost: usage.total_cost,
        billedCost: usage.total_billed_cost,
      } : null,
    };
  };
}
