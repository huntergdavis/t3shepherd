import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureQuotaRefusal, parseQuotaRefusal, readQuotaRefusals } from "../lib/quota-refusals.mjs";
import { main as refusalMain } from "../scripts/provider-pacing-refusal.mjs";

// #437. Synthetic fixtures only: no provider is called and no credential read.
const OBSERVED = Date.parse("2026-12-09T21:47:00Z"); // 13:47 PST
const HOUR = 3600 * 1000;
const iso = ms => new Date(ms).toISOString();
const MESSAGE = "Third-party quota reached for this model. Resets in 162h53m.";

const scratch = () => mkdtemp(join(tmpdir(), "pacing-437-"));

test("parses a refusal with 'and' between units (#437)", () => {
  // Reported in #437 comment: "Resets in 2 hours and 3 minutes" parsed to 2h only.
  assert.deepEqual(parseQuotaRefusal("Quota hit. Resets in 2 hours and 3 minutes", OBSERVED),
    { resetText: "Resets in 2 hours and 3 minutes", resetsAt: iso(OBSERVED + 2 * HOUR + 3 * 60 * 1000) });
  assert.deepEqual(parseQuotaRefusal("Quota hit. Resets in 1 day and 2 hours and 30 minutes", OBSERVED),
    { resetText: "Resets in 1 day and 2 hours and 30 minutes", resetsAt: iso(OBSERVED + 26.5 * HOUR) });
  // Existing separators still work.
  assert.equal(parseQuotaRefusal("Quota hit. Resets in 2 days, 3 hours", OBSERVED).resetsAt, iso(OBSERVED + 51 * HOUR));
});

test("captureQuotaRefusal records a refusal from raw output and stores only the reset fragment", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "refusals.json");
    const now = OBSERVED + 1000;
    const kept = await captureQuotaRefusal(path, { service: "antigravity-claude-gpt", message: MESSAGE, observedAt: iso(OBSERVED) }, now);
    assert.equal(kept.resetsAt, "2026-12-16T16:40:00.000Z");
    assert.equal(kept.resetText, "Resets in 162h53m");
    const stored = await readFile(path, "utf8");
    assert.doesNotMatch(stored, /Third-party/, "the full provider message is not stored");
    assert.match(stored, /Resets in 162h53m/);
    // No quota refusal in the output: no-op, no file write.
    const none = join(dir, "none.json");
    assert.equal(await captureQuotaRefusal(none, { service: "claude", message: "all good here" }, now), null);
    await assert.rejects(readFile(none, "utf8"));
    // A parsed refusal whose reset is already past is not captured as an active cap.
    const past = await captureQuotaRefusal(path, {
      service: "claude", message: "Quota hit. Resets in 1h", observedAt: "2026-12-01T00:00:00Z",
    }, now);
    assert.equal(past, null);
    assert.deepEqual(Object.keys(await readQuotaRefusals(path, now)), ["antigravity-claude-gpt"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("CLI capture records from raw output, is a no-op when no refusal is found, and reads --message-file", async () => {
  const dir = await scratch();
  const logs = [], errors = [];
  const { log, error } = console;
  console.log = line => logs.push(line); console.error = line => errors.push(line);
  try {
    const env = { PROVIDER_PACING_REFUSALS: join(dir, "refusals.json") };
    const now = () => OBSERVED + 1000;

    // No refusal in output: exit 0, nothing recorded.
    assert.equal(await refusalMain(["capture", "--service", "claude", "--message", "everything fine"], env, { now }), 0);
    assert.match(logs.at(-1), /no quota refusal captured for claude/);
    await assert.rejects(readFile(env.PROVIDER_PACING_REFUSALS, "utf8"));

    // Raw output containing a refusal is captured; only the reset fragment is stored.
    assert.equal(await refusalMain(["capture", "--service", "antigravity-claude-gpt", "--message", MESSAGE, "--observed-at", iso(OBSERVED)], env, { now }), 0);
    assert.match(logs.at(-1), /until 2026-12-16T16:40:00\.000Z/);
    const stored = await readFile(env.PROVIDER_PACING_REFUSALS, "utf8");
    assert.doesNotMatch(stored, /Third-party/);

    // --message-file reads raw output from a file.
    const out = join(dir, "agent-output.txt");
    await writeFile(out, "some noise\nQuota reached. Resets in 2 hours and 3 minutes\nmore noise\n");
    assert.equal(await refusalMain(["capture", "--service", "codex", "--message-file", out, "--observed-at", iso(OBSERVED)], env, { now }), 0);
    assert.match(logs.at(-1), /until 2026-12-09T23:50:00\.000Z/);
    const active = await readQuotaRefusals(env.PROVIDER_PACING_REFUSALS, OBSERVED + 1000);
    assert.equal(active.codex.resetText, "Resets in 2 hours and 3 minutes");

    // Bad service / bad time / missing message are usage errors.
    assert.equal(await refusalMain(["capture", "--service", "nope", "--message", MESSAGE], env, { now }), 2);
    assert.equal(await refusalMain(["capture", "--service", "claude", "--message", MESSAGE, "--observed-at", "nope"], env, { now }), 2);
    assert.equal(await refusalMain(["capture", "--service", "claude"], env, { now }), 2);
  } finally {
    console.log = log; console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});
