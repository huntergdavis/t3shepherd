// Synthetic admin usage answers, in the pinned GoModel release's shapes, for the #403 dashboard
// fixtures: two models from two providers, several days, provider prompt
// cache splits, and null, zero and nonzero costs. No real data.
const days = ["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"];
const models = [
  { model: "claude-fixture-4", provider: "anthropic", provider_name: "anthropic", input_tokens: 120000, output_tokens: 8000,
    input_cost: 3.6, output_cost: 1.2, total_cost: 4.8, billed_cost: null },
  { model: "gpt-fixture-5", provider: "openai", provider_name: "openai", input_tokens: 64000, output_tokens: 6000,
    input_cost: 0, output_cost: 0, total_cost: 0, billed_cost: 0 },
  { model: "local-fixture", provider: "ollama", provider_name: "ollama", input_tokens: 1000, output_tokens: 100,
    input_cost: null, output_cost: null, total_cost: null, billed_cost: null },
];

export const SYNTHETIC_TOTAL_COST = 4.8;

// Native period labels for each interval, as the pinned release emits them.
export const PERIOD_LABELS = Object.freeze({
  daily: days, weekly: ["2026-W48", "2026-W49", "2026-W50"], monthly: ["2026-11", "2026-12"], yearly: ["2025", "2026"],
});

export function syntheticUsage(path, query = "") {
  const interval = new URLSearchParams(query).get("interval") ?? "daily";
  const labels = PERIOD_LABELS[interval] ?? days;
  if (path === "/admin/usage/summary") return {
    total_requests: 42, total_input_tokens: 185000, total_output_tokens: 14100, total_tokens: 199100,
    uncached_input_tokens: 85000, cached_input_tokens: 90000, cache_write_input_tokens: 10000,
    total_input_cost: 3.6, total_output_cost: 1.2, total_cost: SYNTHETIC_TOTAL_COST, total_billed_cost: null,
    rewrite_tokens_saved: 0, rewrite_cost_saved: null,
  };
  if (path === "/admin/usage/daily") return labels.map((date, i) => ({
    date, requests: 6 + i, input_tokens: 30000 + i * 1000, output_tokens: 2500 + i * 100, total_tokens: 32500 + i * 1100,
    uncached_input_tokens: 14000, cached_input_tokens: 15000 + i * 1000, cache_write_input_tokens: 1000,
    input_cost: i === 0 ? null : 0.7, output_cost: i === 0 ? null : 0.25, total_cost: i === 0 ? null : 0.95 + i * 0.01,
    billed_cost: null,
  }));
  if (path === "/admin/usage/models") return models;
  if (path === "/admin/usage/user-paths") return [
    { user_path: "/projects/t3shepherd", input_tokens: 150000, output_tokens: 12000, total_tokens: 162000,
      input_cost: 3, output_cost: 1, total_cost: 4, billed_cost: null },
    { user_path: "/projects/poolrad", input_tokens: 35000, output_tokens: 2100, total_tokens: 37100,
      input_cost: 0.6, output_cost: 0.2, total_cost: 0.8, billed_cost: null },
  ];
  if (path === "/admin/usage/labels") return [{ label: "role:writer", requests: 30, input_tokens: 150000, output_tokens: 12000,
    total_tokens: 162000, input_cost: 3, output_cost: 1, total_cost: 4, billed_cost: null }];
  if (path === "/admin/usage/endpoints") return [{ endpoint: "/v1/messages", operation: "messages", requests: 42,
    input_tokens: 185000, output_tokens: 14100, total_tokens: 199100, input_cost: 3.6, output_cost: 1.2,
    total_cost: SYNTHETIC_TOTAL_COST, billed_cost: null }];
  // Runtime flags, with settings that must never cross the sidecar.
  if (path === "/admin/runtime/config") return { CACHE_ENABLED: "on", LOGGING_ENABLED: "on",
    DASHBOARD_LIVE_LOGS_ENABLED: "on", REDIS_URL: "redis://:SYNTHETIC_REDIS_SECRET@127.0.0.1:6379/0" };
  if (path === "/admin/cache/overview") return { summary: { total_hits: 0, exact_hits: 0, semantic_hits: 0,
    total_input_tokens: 0, total_output_tokens: 0, total_tokens: 0, total_saved_cost: null },
    daily: labels.map((date, i) => ({ date, hits: i, exact_hits: i, semantic_hits: 0, input_tokens: 10 * i,
      output_tokens: i, total_tokens: 11 * i, saved_cost: i ? 0.01 * i : null })) };
  return undefined;
}
