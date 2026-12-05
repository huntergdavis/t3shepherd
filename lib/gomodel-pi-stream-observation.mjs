import { isDeepStrictEqual } from "node:util";

const reasoningFields = ["reasoning_content", "reasoning", "reasoning_text"];
const finishReasons = new Map([
  ["stop", "stop"], ["end", "stop"], ["length", "length"], ["tool_calls", "tool"],
  ["function_call", "tool"], ["content_filter", "filtered"], ["network_error", "error"],
]);
const nonempty = value => typeof value === "string" && value.length > 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_048_576;

// Validate the decimal on the wire before a rounded Number can enter the diagnostic.
export function piUsageNumberReviver(key, value, context) {
  if (typeof value !== "number" ||
      !["prompt_tokens", "completion_tokens", "reasoning_tokens"].includes(key)) return value;
  if (!tokenCount(value) || !context?.source) return null;
  const [, sign, whole, fraction = "", exponent = "0"] =
    /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(context.source);
  const digits = whole + fraction;
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  if (end === 0) return 0;
  const decimalPlaces = fraction.length - (digits.length - end);
  return !sign && Number(exponent) >= decimalPlaces ? value : null;
}

export function piUsageCounts(usage) {
  if (!object(usage)) return undefined;
  const counts = {};
  for (const field of ["prompt_tokens", "completion_tokens"]) {
    if (Object.hasOwn(usage, field) && tokenCount(usage[field])) counts[field] = usage[field] === 0 ? 0 : usage[field];
  }
  const details = Object.hasOwn(usage, "completion_tokens_details") && usage.completion_tokens_details;
  if (object(details) && Object.hasOwn(details, "reasoning_tokens") && tokenCount(details.reasoning_tokens) &&
      (!Object.hasOwn(usage, "completion_tokens") || details.reasoning_tokens <= (counts.completion_tokens ?? -1))) {
    counts.completion_tokens_details = { reasoning_tokens: details.reasoning_tokens === 0 ? 0 : details.reasoning_tokens };
  }
  return Object.keys(counts).length ? counts : undefined;
}

// Only aggregates from parsed frames are retained. Until a JSON frame has
// been observed, callers report null rather than false for any field.
export function createPiStreamObservation({ includeUsageCounts = false } = {}) {
  let state, usageCounts, conflictingUsage = false;
  return {
    record(chunk) {
      if (!object(chunk)) return;
      state ??= { visible: false, reasoning: false, tool: false, emptyDelta: false, usage: false, finish: "absent" };
      state.usage ||= object(chunk.usage);
      if (includeUsageCounts && !conflictingUsage && Object.hasOwn(chunk, "usage")) {
        const counts = piUsageCounts(chunk.usage);
        if (counts && usageCounts && !isDeepStrictEqual(usageCounts, counts)) {
          conflictingUsage = true;
          usageCounts = undefined;
        } else if (counts) {
          usageCounts = counts;
        }
      }
      for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
        if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
          const finish = finishReasons.get(choice.finish_reason) ?? "other";
          if (state.finish === "absent") state.finish = finish;
          else if (state.finish !== finish) state.finish = "mixed";
        }
        const delta = choice?.delta;
        if (!object(delta)) continue;
        const visible = nonempty(delta.content);
        const reasoning = reasoningFields.some(field => nonempty(delta[field]));
        const tool = (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) || object(delta.function_call);
        state.visible ||= visible;
        state.reasoning ||= reasoning;
        state.tool ||= tool;
        state.emptyDelta ||= !visible && !reasoning && !tool &&
          Object.keys(delta).every(key => key === "role" || key === "content" || reasoningFields.includes(key) ||
            key === "tool_calls" || key === "function_call");
      }
    },
    snapshot: () => state && { ...state, ...(usageCounts && { usageCounts: piUsageCounts(usageCounts) }) },
  };
}

const thinkingModes = new Set(["enabled", "disabled", "adaptive"]);
const efforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const category = (value, allowed) => allowed.has(value) ? value : "other";
export function piRequestObservation(body, maxOutput) {
  return {
    thinking: Object.hasOwn(body, "thinking") ? category(body.thinking?.type, thinkingModes) : "absent",
    effort: Object.hasOwn(body, "reasoning_effort") ? category(body.reasoning_effort, efforts) : "absent",
    maxOutput,
  };
}
