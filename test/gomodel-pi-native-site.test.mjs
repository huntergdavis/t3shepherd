import assert from "node:assert/strict";
import { test } from "node:test";
import { observePiUsageRows } from "../scripts/gomodel-pi-native-site.mjs";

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
