import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computePacing, readProviderPacing } from "../lib/provider-pacing.mjs";
import { alarmConditions, alarmMessage, alarmTransitions } from "../lib/provider-alarm.mjs";
import { parseQuotaRefusal, readQuotaRefusals, recordQuotaRefusal } from "../lib/quota-refusals.mjs";
import { main as refusalMain } from "../scripts/provider-pacing-refusal.mjs";

// #431. Synthetic fixtures only: no provider is called and no credential read.
const OBSERVED = Date.parse("2026-12-09T21:47:00Z"); // 13:47 PST
const HOUR = 3600 * 1000;
const iso = ms => new Date(ms).toISOString();
const MESSAGE = "Third-party quota reached for this model. Resets in 162h53m.";
const RESET = "2026-12-16T16:40:00.000Z"; // 162h53m after 21:47Z

// agy /usage reads 50% of the weekly pool, one day before its reset: eligible on its own.
const poolRow = (now, extra = {}) => ({
  service: "antigravity-claude-gpt", label: "Antigravity Claude/GPT pool", tiers: ["FRONTIER"], state: "reported",
  observedAt: iso(now - 60_000),
  windows: [{ window: "weekly", usedPercent: 50, resetsAt: iso(now + 24 * HOUR), kind: "long" }],
  ...extra,
});

const scratch = () => mkdtemp(join(tmpdir(), "pacing-431-"));

test("parses a quota refusal into an absolute UTC reset", () => {
  assert.deepEqual(parseQuotaRefusal(MESSAGE, OBSERVED), { resetText: "Resets in 162h53m", resetsAt: RESET });
  assert.equal(parseQuotaRefusal("Quota exceeded. Resets in 1d 2h 30m", OBSERVED).resetsAt, iso(OBSERVED + 26.5 * HOUR));
  assert.equal(parseQuotaRefusal("Resets in 3h", OBSERVED), null, "no quota/limit wording");
  assert.equal(parseQuotaRefusal("quota reached", OBSERVED), null, "no reset");
  assert.equal(parseQuotaRefusal(MESSAGE, NaN), null);
});

test("a refusal caps the service despite an optimistic reading, and expires at reset", () => {
  const now = OBSERVED + HOUR;
  const refusal = { observedAt: iso(OBSERVED), resetsAt: RESET, source: "agent refusal" };
  assert.equal(computePacing([poolRow(now)], { now }).services[0].eligible, true, "control: eligible without the refusal");
  const capped = computePacing([poolRow(now, { quotaRefusal: refusal })], { now });
  const row = capped.services[0];
  assert.equal(row.capped, true);
  assert.equal(row.eligible, false);
  assert.equal(row.action, "capped (quota refusal)");
  assert.deepEqual(row.quotaRefusal, refusal);
  assert.equal(capped.recommendations.FRONTIER.service, null);
  // An unavailable reading is still capped by the refusal.
  const unavailable = computePacing([{ service: "antigravity-claude-gpt", state: "unavailable", quotaRefusal: refusal }], { now });
  assert.equal(unavailable.services[0].action, "capped (quota refusal)");
  // At the reset the record no longer applies.
  const later = Date.parse(RESET);
  const expired = computePacing([poolRow(later, { quotaRefusal: refusal })], { now: later }).services[0];
  assert.equal(expired.quotaRefusal, undefined);
  assert.equal(expired.eligible, true);
});

test("the alarm raises on a refusal and clears at reset", () => {
  const now = OBSERVED + HOUR;
  const refusal = { observedAt: iso(OBSERVED), resetsAt: RESET, source: "agent refusal" };
  const before = alarmConditions(computePacing([poolRow(now)], { now }));
  const report = computePacing([poolRow(now, { quotaRefusal: refusal })], { now });
  const during = alarmConditions(report);
  assert.deepEqual(during["antigravity-claude-gpt"], ["capped", "quota-refusal"]);
  const changes = alarmTransitions(before, during);
  assert.equal(changes.length, 1);
  assert.match(alarmMessage(changes, report), /agent quota refusal until 2026-12-16T16:40:00\.000Z/);
  const later = Date.parse(RESET) + 1000;
  const after = alarmConditions(computePacing([poolRow(later, { quotaRefusal: refusal })], { now: later }));
  assert.deepEqual(alarmTransitions(during, after)[0].after, []);
});

test("records are written privately, keep the later reset, and expire on read", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "sub", "refusals.json");
    const now = OBSERVED + 1000;
    await recordQuotaRefusal(path, { service: "antigravity-claude-gpt", observedAt: iso(OBSERVED), resetsAt: RESET, resetText: "Resets in 162h53m" }, now);
    await recordQuotaRefusal(path, { service: "antigravity-claude-gpt", resetsAt: iso(OBSERVED + HOUR) }, now);
    await recordQuotaRefusal(path, { service: "claude", resetsAt: iso(OBSERVED + 2 * HOUR) }, now);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const stored = JSON.parse(await readFile(path, "utf8"));
    assert.equal(stored.version, 1);
    assert.deepEqual(stored.refusals.map(item => [item.service, item.resetsAt]),
      [["antigravity-claude-gpt", RESET], ["claude", iso(OBSERVED + 2 * HOUR)]]);
    assert.deepEqual(Object.keys(await readQuotaRefusals(path, OBSERVED + 3 * HOUR)), ["antigravity-claude-gpt"]);
    await assert.rejects(recordQuotaRefusal(path, { service: "claude", resetsAt: iso(OBSERVED - HOUR) }, now), /future/);
    await assert.rejects(recordQuotaRefusal(path, { service: "claude", resetsAt: "2026-12-16 15:00" }, now), /ISO UTC/);
    await assert.rejects(recordQuotaRefusal("relative.json", { service: "claude", resetsAt: RESET }, now), /absolute/);
    // Missing, relative or malformed files mean no refusals.
    assert.deepEqual(await readQuotaRefusals(join(dir, "missing.json"), now), {});
    assert.deepEqual(await readQuotaRefusals("relative.json", now), {});
    await writeFile(join(dir, "bad.json"), "{not json");
    assert.deepEqual(await readQuotaRefusals(join(dir, "bad.json"), now), {});
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the CLI records a refusal that readProviderPacing then applies", async () => {
  const dir = await scratch();
  const logs = [], errors = [];
  const { log, error } = console;
  console.log = line => logs.push(line); console.error = line => errors.push(line);
  try {
    const env = { PROVIDER_PACING_REFUSALS: join(dir, "refusals.json") };
    const now = () => OBSERVED + 1000;
    assert.equal(await refusalMain(["--service", "antigravity-claude-gpt", "--message", MESSAGE, "--observed-at", iso(OBSERVED)], env, { now }), 0);
    assert.match(logs.at(-1), /until 2026-12-16T16:40:00\.000Z/);
    assert.equal(await refusalMain(["--service", "nope", "--resets-at", RESET], env, { now }), 2);
    assert.equal(await refusalMain(["--service", "claude", "--message", "quota reached"], env, { now }), 2);
    assert.equal(await refusalMain(["--service", "claude", "--resets-at", "2026-12-16T07:00:00-08:00"], env, { now }), 2);
    assert.equal(await refusalMain(["--service"], env, { now }), 2);
    const stored = await readFile(env.PROVIDER_PACING_REFUSALS, "utf8");
    assert.doesNotMatch(stored, /Third-party/, "the full provider message is not stored");
    const report = await readProviderPacing({ env, now, readers: {
      claude: () => ({ state: "unavailable", reason: "fixture" }),
      codex: () => ({ state: "unavailable", reason: "fixture" }),
      go: () => ({ unavailable: "fixture" }),
      antigravity: () => ({ state: "checked", checkedAt: iso(OBSERVED), gemini: { state: "unavailable" },
        claudeGpt: { state: "reported", windows: [{ window: "weekly", remainingFraction: 0.5, resetsAt: iso(OBSERVED + 5 * 24 * HOUR) }] } }),
    } });
    const pool = report.services.find(item => item.service === "antigravity-claude-gpt");
    assert.equal(pool.action, "capped (quota refusal)");
    assert.equal(pool.quotaRefusal.resetsAt, RESET);
  } finally {
    console.log = log; console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});
