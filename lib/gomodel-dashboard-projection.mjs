// Field-level projection of the allowlisted aggregate reads (#403). The
// sidecar relays only the fields the pinned release's usage structs declare
// (internal/usage/reader.go, endpoint_usage.go), with their types:
// - required: always serialized (no omitempty); a missing one is a malformed
//   answer, so the page cannot render it as zero;
// - nullable: required, but null is a valid value (pointer fields: costs);
// - optional: omitempty fields, relayed only when present.
// Undeclared fields are dropped. A wrong type, a missing required field or a
// malformed row makes the whole read unavailable rather than a false zero.
// The only size limit is the sidecar's transport byte bound.

const kinds = {
  count: (value) => Number.isSafeInteger(value) && value >= 0,
  cost: (value) => typeof value === "number" && Number.isFinite(value),
  text: (value) => typeof value === "string" && !/[\u0000-\u001f\u007f]/.test(value),
  // Native period labels: YYYY-MM-DD daily, YYYY-Www weekly (ISO), YYYY-MM
  // monthly, YYYY yearly.
  period: (value) => typeof value === "string" &&
    /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?|-W(?:0[1-9]|[1-4]\d|5[0-3]))?$/.test(value),
};

const field = (presence) => (kind, ...names) => names.map((name) => [name, { kind, presence }]);
const required = field("required"), nullable = field("nullable"), optional = field("optional");
const groupCache = [
  ...optional("count", "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens",
    "local_cached_input_tokens", "local_cached_output_tokens"),
  ...optional("cost", "cached_input_cost"),
];
const costs = nullable("cost", "input_cost", "output_cost", "total_cost", "billed_cost");
const spec = (...entries) => new Map(entries);

const SCHEMAS = new Map([
  ["/admin/usage/summary", { object: spec(
    ...required("count", "total_requests", "total_input_tokens", "total_output_tokens", "total_tokens",
      "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens", "rewrite_tokens_saved"),
    ...nullable("cost", "total_input_cost", "total_output_cost", "total_cost", "total_billed_cost", "rewrite_cost_saved")) }],
  ["/admin/usage/daily", { rows: spec(
    ...required("period", "date"),
    ...required("count", "requests", "input_tokens", "output_tokens", "total_tokens"),
    ...optional("count", "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens"),
    ...costs) }],
  ["/admin/usage/models", { rows: spec(
    ...required("text", "model", "provider"), ...optional("text", "provider_name"),
    ...required("count", "input_tokens", "output_tokens"), ...costs, ...groupCache) }],
  ["/admin/usage/user-paths", { rows: spec(
    ...required("text", "user_path"),
    ...required("count", "input_tokens", "output_tokens", "total_tokens"), ...costs, ...groupCache) }],
  ["/admin/usage/labels", { rows: spec(
    ...required("text", "label"),
    ...required("count", "requests", "input_tokens", "output_tokens", "total_tokens"), ...costs, ...groupCache) }],
  ["/admin/usage/endpoints", { rows: spec(
    ...required("text", "endpoint"), ...optional("text", "operation"),
    ...required("count", "requests", "input_tokens", "output_tokens", "total_tokens"), ...costs, ...groupCache) }],
  ["/admin/cache/overview", { overview: {
    summary: spec(...required("count", "total_hits", "exact_hits", "semantic_hits", "total_input_tokens",
      "total_output_tokens", "total_tokens"), ...nullable("cost", "total_saved_cost")),
    daily: spec(...required("period", "date"), ...required("count", "hits", "exact_hits", "semantic_hits",
      "input_tokens", "output_tokens", "total_tokens"), ...nullable("cost", "saved_cost")),
  } }],
]);

const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function projectObject(fields, value) {
  if (!isPlain(value)) return undefined;
  const out = {};
  for (const [name, { kind, presence }] of fields) {
    if (!Object.hasOwn(value, name)) {
      if (presence === "optional") continue;
      return undefined;
    }
    const item = value[name];
    if (!(kinds[kind](item) || (presence === "nullable" && item === null))) return undefined;
    out[name] = item;
  }
  return out;
}

function projectRows(fields, value) {
  if (!Array.isArray(value)) return undefined;
  const out = [];
  for (const row of value) {
    const projected = projectObject(fields, row);
    if (!projected) return undefined;
    out.push(projected);
  }
  return out;
}

// projectAggregate returns the projected value for an allowlisted path, or
// undefined when the answer does not fit its schema.
export function projectAggregate(path, value) {
  const schema = SCHEMAS.get(path);
  if (!schema) return undefined;
  if (schema.object) return projectObject(schema.object, value);
  if (schema.rows) return projectRows(schema.rows, value);
  if (!isPlain(value)) return undefined;
  const summary = projectObject(schema.overview.summary, value.summary);
  const daily = projectRows(schema.overview.daily, value.daily);
  return summary && daily ? { summary, daily } : undefined;
}

export const PROJECTED_PATHS = Object.freeze([...SCHEMAS.keys()]);
