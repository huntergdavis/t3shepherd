import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { connect } from "node:tls";

const { ANTHROPIC_BASE_URL, HTTPS_PROXY, CLAUDE_CONFIG_DIR, HOME, FIXTURE_EVENTS } = process.env;
assert.equal(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined);
const turn = Number(process.argv[3]);
const rejectedTurn = turn === 2 && process.env.FIXTURE_SHAPE_FAILURE === "true";
assert.equal(CLAUDE_CONFIG_DIR, join(HOME, ".claude"));
process.on("SIGTERM", () => {
  appendFileSync(FIXTURE_EVENTS, "claude-stopped\n");
  process.exit(0);
});

if (turn === 2 && !rejectedTurn) {
  const authority = "platform.claude.com:443";
  const proxy = request(HTTPS_PROXY, { method: "CONNECT", path: authority, headers: { host: authority } });
  proxy.end();
  const [reply, socket] = await once(proxy, "connect");
  assert.equal(reply.statusCode, 200);
  // Hold the encrypted tunnel mid-handshake. The synthetic upstream never responds.
  connect({ socket, servername: "platform.claude.com" }).on("error", () => {});
}

const response = await fetch(ANTHROPIC_BASE_URL + "/v1/messages?beta=true", {
  method: "POST", headers: { authorization: "Bearer synthetic-native-login-marker-204",
    "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" },
  body: JSON.stringify({ model: "claude-sonnet-4-6", stream: !rejectedTurn, max_tokens: 100_000,
    messages: [{ role: "user", content: "x".repeat(rejectedTurn ? 16 : 2 * 1024 * 1024 + 1) }] }),
});
assert.equal(response.status, 200);
await response.text();
const dir = join(CLAUDE_CONFIG_DIR, "projects");
mkdirSync(dir, { recursive: true });
const transcript = ["stream-fragment", "uuid"].map(uuid => JSON.stringify({
  type: "assistant", requestId: response.headers.get("request-id"), message: { id: "message" },
  sessionId: "session", uuid,
}));
writeFileSync(join(dir, "session.jsonl"), transcript.join("\n") + "\n");
