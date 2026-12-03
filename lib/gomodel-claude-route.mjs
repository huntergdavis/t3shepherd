import { resolveAttributedRoute } from "./gomodel-attributed-route.mjs";

export const claudeMessagesPath = "/v1/messages";

export function isBearerToken(value) {
  return typeof value === "string" && value.length <= 4096 && /^[A-Za-z0-9._~+\/-]+=*$/.test(value);
}

// Resolve only from the configured projections and the launcher's actual cwd.
// A per-thread listener needs a single current lane before it can stamp billing.
export async function resolveClaudeRoute(config, cwd) {
  const route = await resolveAttributedRoute(config, { cwd, provider: "claudeAgent" });
  if (!route) {
    throw new TypeError("Claude Messages requires one attributed lane at the configured working directory");
  }
  return route;
}
