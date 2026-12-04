import assert from "node:assert/strict";
import { test } from "node:test";
import { observePiUsageRows, scopedPiSession } from "../scripts/gomodel-pi-native-site.mjs";

test("Pi usage polling records duplicate rows before refusing qualification", () => {
  const milestones = { usageRowObserved: false };
  assert.throws(() => observePiUsageRows([{}, {}], milestones), { message: "pi_native_site_refused" });
  assert.equal(milestones.usageRowObserved, true);
});

test("Pi usage polling keeps waiting when no rows are observed", () => {
  const milestones = { usageRowObserved: false };
  assert.equal(observePiUsageRows([], milestones), false);
  assert.equal(milestones.usageRowObserved, false);
  assert.equal(observePiUsageRows([{}], milestones), true);
  assert.equal(milestones.usageRowObserved, true);
});

test("native session binding accepts only the current waiting receipt", () => {
  const request = { requestId: "request", runId: "run", threadId: "thread", environmentId: "environment", pid: 42 };
  const sessionId = "019524cc-6c31-7000-8000-0123456789ab";
  assert.equal(scopedPiSession({ request: { ...request }, sessionId }, request), sessionId);
  for (const field of Object.keys(request)) {
    assert.throws(() => scopedPiSession({ request: { ...request, [field]: "other" }, sessionId }, request),
      { message: "pi_native_site_refused" });
  }
  for (const malformed of [undefined, "", sessionId + "\n", "x".repeat(1000)]) {
    assert.throws(() => scopedPiSession({ request, sessionId: malformed }, request),
      { message: "pi_native_site_refused" });
  }
  assert.throws(() => scopedPiSession(undefined, request), { message: "pi_native_site_refused" });
});
