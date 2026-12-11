import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearQuotaRefusal, readQuotaRefusals } from "../lib/quota-refusals.mjs";
import { main as refusalMain } from "../scripts/provider-pacing-refusal.mjs";

const scratch = () => mkdtemp(join(tmpdir(), "qr-lint-"));
const OBSERVED = Date.parse("2026-12-09T21:47:00Z");
const HOUR = 3600 * 1000;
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

test("an already-ended refusal exits 0, prints the already-reads-as-ended message, and writes one row", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    const nowMs = OBSERVED + 3600000;
    await clearQuotaRefusal(path, { service: "claude", reason: "vp ruling" }, nowMs);
    const now = () => nowMs;
    const errors = [];
    const logs = [];
    const origError = console.error;
    const origLog = console.log;
    console.error = (...a) => errors.push(a.join(" "));
    console.log = (...a) => logs.push(a.join(" "));
    let code;
    try {
      code = await refusalMain(["--service", "claude", "--message", MESSAGE, "--resets-at", iso(nowMs + 2 * HOUR)], { PROVIDER_PACING_REFUSALS: path }, { now });
    } finally { console.error = origError; console.log = origLog; }
    assert.equal(code, 0);
    assert.ok(logs.some(l => /already reads as ended/i.test(l)), "expected already-reads-as-ended message; got: " + JSON.stringify(logs));
    const lines = (await readFile(path, "utf8")).trim().split(/\n/).filter(Boolean).map(JSON.parse);
    assert.equal(lines.filter(e => e.kind === "refusal").length, 1, "exactly one refusal row written");
    assert.equal(lines.filter(e => e.kind === "clear").length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an older same-service clear does NOT warn", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    const clearMs = OBSERVED;
    const nowMs = OBSERVED + 3600000;
    await clearQuotaRefusal(path, { service: "claude", reason: "vp ruling" }, clearMs);
    const now = () => nowMs;
    const errors = [];
    const logs = [];
    const origError = console.error;
    const origLog = console.log;
    console.error = (...a) => errors.push(a.join(" "));
    console.log = (...a) => logs.push(a.join(" "));
    let code;
    try {
      code = await refusalMain(["--service", "claude", "--message", MESSAGE, "--resets-at", iso(nowMs + 2 * HOUR)], { PROVIDER_PACING_REFUSALS: path }, { now });
    } finally { console.error = origError; console.log = origLog; }
    assert.equal(code, 0);
    assert.ok(!errors.some(e => /warn/i.test(e) && /clear/i.test(e) && /ended/i.test(e)),
      "expected no warning for an older clear; got: " + JSON.stringify(errors));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a same-or-newer same-service clear warns", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    // Clear is newer than the effective observedAt (now).
    const clearMs = OBSERVED + 2 * 3600000;
    const nowMs = OBSERVED + 3600000;
    await clearQuotaRefusal(path, { service: "claude", reason: "vp ruling" }, clearMs);
    const now = () => nowMs;
    const errors = [];
    const logs = [];
    const origError = console.error;
    const origLog = console.log;
    console.error = (...a) => errors.push(a.join(" "));
    console.log = (...a) => logs.push(a.join(" "));
    let code;
    try {
      code = await refusalMain(["--service", "claude", "--message", MESSAGE, "--resets-at", iso(nowMs + 3 * HOUR)], { PROVIDER_PACING_REFUSALS: path }, { now });
    } finally { console.error = origError; console.log = origLog; }
    assert.equal(code, 0);
    assert.ok(errors.some(e => /warn/i.test(e) && /clear/i.test(e) && /ended/i.test(e)),
      "expected a warning for a same-or-newer clear; got: " + JSON.stringify(errors));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
