import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearQuotaRefusal, readQuotaRefusals } from "../lib/quota-refusals.mjs";
import { main as refusalMain } from "../scripts/provider-pacing-refusal.mjs";

const scratch = () => mkdtemp(join(tmpdir(), "qr-lint-"));
const OBSERVED = Date.parse("2026-12-09T21:47:00Z");
const iso = ms => new Date(ms).toISOString();
const MESSAGE = "Anthropic 1h limit reached ∙ resets 10am (Europe/Oslo)";

test("warns on stderr when recording a refusal without observedAt while a clear exists", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    // A clear already exists for the service.
    await clearQuotaRefusal(path, { service: "claude", reason: "vp ruling" }, OBSERVED + 3600000);
    // Record a refusal with no --observed-at. The CLI defaults observedAt to
    // now (== clearedAt), so the refusal will read as ended by that clear.
    const nowMs = OBSERVED + 3600000;
    const now = () => nowMs;
    const errors = [];
    const logs = [];
    const origError = console.error;
    const origLog = console.log;
    console.error = (...a) => errors.push(a.join(" "));
    console.log = (...a) => logs.push(a.join(" "));
    let code;
    try {
      code = await refusalMain(["--service", "claude", "--message", MESSAGE, "--resets-at", iso(nowMs + 2 * 3600000)], { PROVIDER_PACING_REFUSALS: path }, { now });
    } finally { console.error = origError; console.log = origLog; }
    // Warning only: the refusal was still recorded (behaviour unchanged).
    const stored = JSON.parse((await readFile(path, "utf8")).trim().split(/\n/).filter(Boolean).at(-1));
    assert.equal(stored.kind, "refusal");
    assert.equal(stored.service, "claude");
    assert.ok(errors.some(e => /warn/i.test(e) && /clear/i.test(e) && /ended/i.test(e)),
      "expected a stderr warning that the refusal will read as ended; got: " + JSON.stringify(errors));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
