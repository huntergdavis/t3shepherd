#!/usr/bin/env node
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";

try {
  const env = process.env;
  const url = new URL(env.ANTHROPIC_BASE_URL + "/v1/messages");
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) {
    throw new Error("The fake executable requires a disposable loopback server");
  }
  const headers = {
    "content-type": "application/json", accept: "text/event-stream",
    "anthropic-version": "2023-06-01", "anthropic-beta": ["prompt-caching-2024-07-31", "fixture-beta, fixture-next"],
    "cache-control": ["max-age=0", "no-transform"], pragma: "no-cache", "if-none-match": '"fixture-tag"',
    "x-gomodel-user-path": "/projects/forged/roles/owner", "X-GoModel-Labels": "role:owner",
    "x-t3-run-id": "forged-run", "x-forwarded-host": "forged.invalid",
  };
  if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = "Bearer " + env.ANTHROPIC_AUTH_TOKEN;
  if (env.ANTHROPIC_API_KEY) headers["x-api-key"] = env.ANTHROPIC_API_KEY;
  const controller = new AbortController();
  const req = request(url, { method: "POST", headers, agent: false, signal: controller.signal });
  const reply = once(req, "response");
  req.end('{"stream":true,"system":[{"type":"text","text":"Synthetic café","cache_control":{"type":"ephemeral"}}]}');
  const [res] = await reply;

  // Capture exact launch behavior without printing environment values.
  const entries = Object.keys(env).sort().map(key => [key, env[key]]);
  const envDigest = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  console.log(JSON.stringify({
    args: process.argv.slice(2), cwd: process.cwd(), envDigest, status: res.statusCode,
    cacheControl: res.headersDistinct["cache-control"], etag: res.headers.etag, contentType: res.headers["content-type"],
  }));
  for await (const chunk of res) {
    process.stdout.write(chunk);
    if (env.FAKE_CLAUDE_ABORT === "1") {
      controller.abort();
      break;
    }
  }
  process.exitCode = res.statusCode === 200 ? 0 : 9;
} catch {
  process.stderr.write("Fake Claude fixture request failed.\n");
  process.exitCode = 10;
}
