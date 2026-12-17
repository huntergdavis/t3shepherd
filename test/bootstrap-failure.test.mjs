import test from "node:test";
import assert from "node:assert/strict";
import {
  BOOTSTRAP_FAILURE_STAGES,
  bootstrapFailureDiagnostic,
  bootstrapStageError,
} from "../lib/bootstrap-failure.mjs";

test("bootstrap failure diagnostics use only the approved stage allowlist and elapsed milliseconds", () => {
  assert.deepEqual(BOOTSTRAP_FAILURE_STAGES, [
    "descriptor-before",
    "ticket",
    "ws-open",
    "config",
    "shell-timeout",
    "ws-close",
    "ws-error",
    "descriptor-after",
    "validate",
  ]);
  for (const stage of BOOTSTRAP_FAILURE_STAGES) {
    const error = bootstrapStageError(stage, "raw SECRET ticket=https://owner.invalid/?token=private id=abc payload={bad}");
    const line = bootstrapFailureDiagnostic(error, 31_234.6);
    assert.equal(line, `[bootstrap-failure] stage=${stage} elapsedMs=31235`);
    assert.doesNotMatch(line, /SECRET|ticket=|https?:|token|private|id=|payload|raw/);
  }
  assert.equal(bootstrapFailureDiagnostic({ bootstrapStage: "not-approved", message: "SECRET" }, -1),
    "[bootstrap-failure] stage=validate elapsedMs=0");
});
