import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProgress } from "../lib/poolrad-progress.mjs";

const progress = (merged_c_callables, locked_denominator) => JSON.stringify({ merged_c_callables, locked_denominator });

test("manifest parser accepts bounded integer totals and preserves strict validation", () => {
  for (const valid of [
    progress(415, 813),
    progress(415, 769),
    progress(0, 1),
    progress(10_000, 10_000),
  ]) assert.deepEqual(parseProgress(valid), JSON.parse(valid), valid);

  for (const invalid of [
    progress(0, 0),
    progress(0, -1),
    progress(0, 10_001),
    progress(382.5, 813),
    progress(814, 813),
    progress(-1, 769),
    '{"merged_c_callables":382,"locked_denominator":813,"unrelated":true}',
    '{"merged_c_callables":0,"merged_c_callables":382,"locked_denominator":813}',
    String.raw`{"merged_c_callables":0,"merged_c_callabl\u0065s":382,"locked_denominator":813}`,
    '{"merged_c_callables":382,"locked_denominator":815,"locked_denominator":813}',
    "not-json",
  ]) assert.equal(parseProgress(invalid), null, invalid);
  assert.equal(parseProgress(String.raw`{"locked_denominator":769,"merged_c_callabl\u0065s":415}`).merged_c_callables, 415);
});
