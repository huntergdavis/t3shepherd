import assert from "node:assert/strict";
import { test } from "node:test";
import { rpc } from "../public/t3.js";

test("an RPC error closes the socket once even if close synchronously emits an error", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "fixture" }));
  const originalSocket = globalThis.WebSocket;
  const originalLocation = globalThis.location;
  let closes = 0;
  globalThis.location = new URL("https://desk.test/desk/");
  globalThis.WebSocket = class {
    constructor() {
      queueMicrotask(() => this.onerror?.());
    }

    close() {
      closes++;
      // Bound the fake's reentry so a regression reports the duplicate close.
      if (closes === 1) this.onerror?.();
    }
  };
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    if (originalLocation === undefined) delete globalThis.location;
    else globalThis.location = originalLocation;
  });

  await assert.rejects(rpc("fixture", {}), { message: "T3 connection failed." });
  assert.equal(closes, 1, "finish must close the socket exactly once");
});
