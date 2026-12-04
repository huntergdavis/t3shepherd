import { once } from "node:events";
import { createServer } from "node:http";

export default async function syntheticDirect(pi) {
  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    req.resume();
    req.once("end", () => {
      const frame = (delta, finish_reason, usage) => "data: " + JSON.stringify({
        id: "chatcmpl-direct", created: 1, object: "chat.completion.chunk", model: "saved-direct",
        choices: usage ? [] : [{ index: 0, delta, finish_reason }], ...(usage && { usage }),
      }) + "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame({ role: "assistant", content: "Synthetic saved direct answer" }, null) + frame({}, "stop") +
        frame({}, null, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }) + "data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  pi.registerProvider("fixture-direct", {
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    apiKey: "synthetic-direct-no-provider-key",
    api: "openai-completions",
    models: [{ id: "saved-direct", name: "Synthetic saved direct", reasoning: false, input: ["text"],
      contextWindow: 8192, maxTokens: 256, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
}
