const reasoningFields = ["reasoning_content", "reasoning", "reasoning_text"];
const finishReasons = new Map([
  ["stop", "stop"], ["end", "stop"], ["length", "length"], ["tool_calls", "tool"],
  ["function_call", "tool"], ["content_filter", "filtered"], ["network_error", "error"],
]);
const nonempty = value => typeof value === "string" && value.length > 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Only aggregates from parsed frames are retained. Until a JSON frame has
// been observed, callers report null rather than false for any field.
export function createPiStreamObservation() {
  let state;
  return {
    record(chunk) {
      if (!object(chunk)) return;
      state ??= { visible: false, reasoning: false, tool: false, emptyDelta: false, usage: false, finish: "absent" };
      state.usage ||= object(chunk.usage);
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
    snapshot: () => state && { ...state },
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
