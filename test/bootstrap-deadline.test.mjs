import test from "node:test";
import assert from "node:assert/strict";
import {
  api,
  DESK_BOOTSTRAP_FETCH_ABORT_MS,
  DESK_FETCH_ABORT_MS,
  DESK_FULL_SHELL_FETCH_ABORT_MS,
} from "../public/t3.js";

test("initial GET bootstrap and the full-shell refresh receive budgets aligned to the slow-shell server path", async (t) => {
  const bounds = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    bounds.push(ms);
    return new AbortController().signal;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));

  await api("/desk/api/bootstrap");
  await api("/desk/api/bootstrap", { refresh: true });
  await api("/desk/api/status");

  assert.equal(DESK_BOOTSTRAP_FETCH_ABORT_MS, 210_000);
  assert.deepEqual(bounds, [DESK_BOOTSTRAP_FETCH_ABORT_MS, DESK_FULL_SHELL_FETCH_ABORT_MS, DESK_FULL_SHELL_FETCH_ABORT_MS]);
});
