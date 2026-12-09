// Field-level projection of the allowlisted aggregate reads (#403). The
// sidecar relays only these fields, typed as the pinned release's usage
// structs declare them (internal/usage/reader.go, endpoint_usage.go). Unknown
// fields are dropped; a known field of the wrong type, a malformed row or an
// oversized answer makes the whole read unavailable rather than a false zero.

const count = "count", cost = "cost", text = "text", date = "date";
const fields = (kind, ...names) => names.map((name) => [name, kind]);
const groupCache = [
  ...fields(count, "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens",
    "local_cached_input_tokens", "local_cached_output_tokens"),
  ...fields(cost, "cached_input_cost"),
];
const usageRow = [
  ...fields(count, "requests", "input_tokens", "output_tokens", "total_tokens"),
  ...fields(cost, "input_cost", "output_cost", "total_cost", "billed_cost"),
  ...groupCache,
];
const object = (...spec) => ({ object: new Map(spec) });
const rows = (...spec) => ({ rows: new Map(spec) });

const SCHEMAS = new Map([
  ["/admin/usage/summary", object(
    ...fields(count, "total_requests", "total_input_tokens", "total_output_tokens", "total_tokens",
      "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens", "rewrite_tokens_saved"),
    ...fields(cost, "total_input_cost", "total_output_cost", "total_cost", "total_billed_cost", "rewrite_cost_saved"))],
  ["/admin/usage/daily", rows(["date", date],
    ...fields(count, "requests", "input_tokens", "output_tokens", "total_tokens",
      "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens"),
    ...fields(cost, "input_cost", "output_cost", "total_cost", "billed_cost"))],
  ["/admin/usage/models", rows(...fields(text, "model", "provider", "provider_name"), ...usageRow)],
  ["/admin/usage/user-paths", rows(...fields(text, "user_path"), ...usageRow)],
  ["/admin/usage/labels", rows(...fields(text, "label"), ...usageRow)],
  ["/admin/usage/endpoints", rows(...fields(text, "endpoint", "operation"), ...usageRow)],
  ["/admin/cache/overview", {
    nested: new Map([
      ["summary", object(...fields(count, "total_hits", "exact_hits", "semantic_hits", "total_input_tokens",
        "total_output_tokens", "total_tokens"), ...fields(cost, "total_saved_cost")).object],
      ["daily", rows(["date", date], ...fields(count, "hits", "exact_hits", "semantic_hits", "input_tokens",
        "output_tokens", "total_tokens"), ...fields(cost, "saved_cost")).rows],
    ]),
  }],
]);

const maxRows = 20_000;
const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function valid(kind, value) {
  if (kind === count) return Number.isSafeInteger(value) && value >= 0;
  if (kind === cost) return value === null || (typeof value === "number" && Number.isFinite(value));
  if (kind === date) return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  return typeof value === "string" && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
}

function projectObject(spec, value) {
  if (!isPlain(value)) return undefined;
  const out = {};
  for (const [name, kind] of spec) {
    if (!Object.hasOwn(value, name)) continue;
    if (!valid(kind, value[name])) return undefined;
    out[name] = value[name];
  }
  return out;
}

function projectRows(spec, value) {
  if (!Array.isArray(value) || value.length > maxRows) return undefined;
  const out = [];
  for (const row of value) {
    const projected = projectObject(spec, row);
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
  const summary = projectObject(schema.nested.get("summary"), value.summary ?? {});
  const daily = projectRows(schema.nested.get("daily"), value.daily ?? []);
  return summary && daily ? { summary, daily } : undefined;
}

export const PROJECTED_PATHS = Object.freeze([...SCHEMAS.keys()]);
