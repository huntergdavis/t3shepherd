import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "t3.js"), "utf8");

test("Pong/keepalive frames reset the shell handshake timer before the first Chunk", () => {
  // The handshake timer must be reset on any server frame (including Pong),
  // not only when the first Chunk arrives.
  assert.match(
    source,
    /socket\.onmessage = \(\{ data \}\) => \{[\s\S]*?if \(handshakeTimer\) \{[\s\S]*?handshakeTimer = setTimeout\(reconnect, DESK_FETCH_ABORT_MS\);[\s\S]*?for \(const frame/,
  );
  // The timer is still cleared when the first Chunk arrives.
  assert.match(source, /clearTimeout\(handshakeTimer\);\s*\n\s*handshakeTimer = null;/);
});
