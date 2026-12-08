import { isDeepStrictEqual } from "node:util";

export const codexCanary = Object.freeze({
  provider: "codex",
  model: "gpt-6.2-sol",
  selectedModel: "codex/gpt-6.2-sol",
  userPath: "/projects/t3shepherd/roles/vp-canary",
  route: "/v1/responses",
  prompt: "Reply with the single word CANARY.",
});

export const canaryRefused = () => new Error("Codex canary refused");
const maxFrameBytes = 64 * 1024;
const maxStreamBytes = 1024 * 1024;
const doneFrame = "data: [DONE]\n\n";
const canaryContent = [{ type: "input_text", text: codexCanary.prompt }];

export function canaryRequest(model = codexCanary.model) {
  return {
    model, stream: true, store: false,
    instructions: "Answer the supplied test message briefly.",
    input: [{ type: "message", role: "user", content: canaryContent.map(item => ({ ...item })) }],
  };
}

export function matchesCanaryTurn(body) {
  if (body?.model !== codexCanary.model || body.stream !== true || body.store !== false ||
      Object.hasOwn(body, "previous_response_id")) return false;
  if (body.input === codexCanary.prompt) return true;
  if (!Array.isArray(body.input)) return false;
  const users = body.input.filter(item => item?.role === "user");
  const prompt = users.at(-1);
  if (prompt?.type !== "message" || !isDeepStrictEqual(prompt.content, canaryContent)) return false;
  if (users.length === 1) return true;
  // Stock Codex puts its fresh environment context in a separate user item.
  // Accept only that prelude and rebuild the outbound request from canaryRequest.
  const [context] = users;
  if (users.length !== 2 || context.type !== "message" || !Array.isArray(context.content) ||
      context.content.length !== 1) return false;
  const [part] = context.content;
  return (
    part?.type === "input_text" && typeof part.text === "string" &&
    part.text.startsWith("<environment_context>") && part.text.trimEnd().endsWith("</environment_context>")
  );
}

export function codexCanaryProfile(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw canaryRefused();
  return [
    'model = "' + codexCanary.model + '"',
    'model_provider = "shepherd_canary"',
    'web_search = "disabled"',
    '[analytics]',
    'enabled = false',
    '[model_providers.shepherd_canary]',
    'name = "Shepherd Codex canary"',
    'base_url = "http://127.0.0.1:' + port + '/v1"',
    'env_key = "T3SHEPHERD_CODEX_CANARY_KEY"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '',
  ].join("\n");
}

function tokenUsage(usage) {
  const { input_tokens, output_tokens, total_tokens } = usage ?? {};
  if (![input_tokens, output_tokens, total_tokens].every(value => Number.isSafeInteger(value) && value >= 0) ||
      input_tokens + output_tokens !== total_tokens) throw canaryRefused();
  return { input_tokens, output_tokens, total_tokens };
}

export async function* observeCanaryStream(body, receipt, started, verifyCompletion, {
  requireDone = true, nativeEnrollment = false, onRefusal,
} = {}) {
  const elapsed = () => Math.round(performance.now() - started);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  function refuse(check) {
    onRefusal?.(check);
    return canaryRefused();
  }
  function decode(chunk, options) {
    try { return decoder.decode(chunk, options); }
    catch (error) { onRefusal?.("sse-encoding"); throw error; }
  }
  let bytes = 0, buffered = "", terminal;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (!nativeEnrollment && bytes > maxStreamBytes) throw refuse("sse-stream-size");
    buffered += decode(chunk, { stream: true });
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(buffered))) {
      const end = separator.index + separator[0].length;
      const frame = buffered.slice(0, separator.index);
      buffered = buffered.slice(end);
      if (Buffer.byteLength(frame) > maxFrameBytes) throw refuse("sse-frame-size");
      if (receipt.doneEvents) throw refuse("sse-terminal-order");
      if (!frame || frame.startsWith(":") && !frame.includes("\n")) continue;
      const lines = frame.split(/\r?\n/);
      const data = lines.at(-1);
      if (!data.startsWith("data:") || lines.length > 2 ||
          (lines.length === 2 && !lines[0].startsWith("event:"))) throw refuse("sse-event-fields");
      if (data === "data: [DONE]") {
        if (lines.length !== 1 || !terminal) throw refuse("sse-terminal-order");
        receipt.doneEvents++;
        continue;
      }
      if (terminal) throw refuse("sse-terminal-order");
      let item;
      try { item = JSON.parse(data.slice(5)); }
      catch (error) { onRefusal?.("sse-event-json"); throw error; }
      if (!item || typeof item.type !== "string" ||
          (lines.length === 2 && lines[0].slice(6).trim() !== item.type)) throw refuse("sse-event-type");
      if (["error", "response.failed", "response.incomplete", "response.cancelled"].includes(item.type)) {
        throw refuse("provider-terminal-event");
      }
      if (item.type === "response.completed") {
        if (receipt.firstDeltaMs === null || item.response?.status !== "completed") throw refuse("sse-completion-state");
        try { receipt.responseUsage = tokenUsage(item.response.usage); }
        catch (error) { if (!nativeEnrollment) throw error; }
        verifyCompletion?.(item.response.id, receipt.responseUsage);
        receipt.completedMs = elapsed();
        terminal = frame + "\n\n";
      } else {
        if (item.type === "response.output_text.delta" && typeof item.delta === "string" && item.delta.length) {
          receipt.firstDeltaMs ??= elapsed();
        }
        yield frame + "\n\n";
      }
    }
    if (Buffer.byteLength(buffered) > maxFrameBytes) throw refuse("sse-frame-size");
  }
  if (buffered + decode()) throw refuse("sse-trailing-frame");
  if (!terminal) throw refuse("sse-completion-missing");
  if (requireDone && receipt.doneEvents !== 1) throw refuse("sse-done-missing");
  // Keep completion and DONE together after verifying the gateway's EOF.
  yield terminal + doneFrame;
  receipt.cleanEof = true;
}

export async function readCanaryUsage(path, expected) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(
      "SELECT endpoint, user_path, provider_name, model, input_tokens, output_tokens, total_tokens FROM usage LIMIT 2",
    ).all();
    if (rows.length !== 1) throw canaryRefused();
    const { endpoint, user_path, provider_name, model, ...usage } = rows[0];
    if (endpoint !== codexCanary.route || user_path !== codexCanary.userPath ||
        provider_name !== codexCanary.provider || model !== codexCanary.model ||
        !isDeepStrictEqual(tokenUsage(usage), expected)) throw canaryRefused();
    return { requests: 1, ...expected };
  } finally {
    db.close();
  }
}
