import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cachedProviderPacing, computePacing, readProviderPacing } from "../lib/provider-pacing.mjs";
import { alarmConditions, alarmMessage, alarmTransitions } from "../lib/provider-alarm.mjs";
import { clearQuotaRefusal, parseQuotaRefusal, readQuotaRefusals, recordQuotaRefusal } from "../lib/quota-refusals.mjs";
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
  assert.equal(parseQuotaRefusal("Quota hit. Resets in 2 days, 3 hours", OBSERVED).resetsAt, iso(OBSERVED + 51 * HOUR));
  assert.equal(parseQuotaRefusal("Quota hit. Resets in 3 months", OBSERVED), null, "month is not minutes");
  assert.equal(parseQuotaRefusal("Quota hit. Resets in 2 weeks", OBSERVED), null);
  assert.equal(parseQuotaRefusal("Quota hit. Resets in 5mo", OBSERVED), null);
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
    const storedLines = (await readFile(path, "utf8")).trim().split(/\n/).filter(Boolean).map(JSON.parse);
    assert.equal(storedLines.length, 3);
    assert.deepEqual(storedLines.map(item => [item.service, item.resetsAt]),
      [["antigravity-claude-gpt", RESET], ["antigravity-claude-gpt", iso(OBSERVED + HOUR)], ["claude", iso(OBSERVED + 2 * HOUR)]]);
    assert.equal((await readQuotaRefusals(path, now))["antigravity-claude-gpt"].resetsAt, RESET, "the later reset wins");
    assert.deepEqual(Object.keys(await readQuotaRefusals(path, OBSERVED + 3 * HOUR)), ["antigravity-claude-gpt"]);
    await recordQuotaRefusal(path, { service: "codex", resetsAt: iso(OBSERVED + 4 * HOUR) }, OBSERVED + 3 * HOUR);
    assert.deepEqual((await readFile(path, "utf8")).trim().split(/\n/).filter(Boolean).map(JSON.parse).map(item => item.service),
      ["antigravity-claude-gpt", "antigravity-claude-gpt", "claude", "codex"], "records are appended, not dropped on write");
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
    assert.equal(await refusalMain(["--service", "claude", "--message", "quota reached. Resets in 1h", "--observed-at", "2026-12-01T00:00:00Z"], env, { now }), 2,
      "an --observed-at that yields a past reset is a usage error");
    assert.match(errors.at(-1), /not in the future/);
    for (const bad of ["2026-13-45T99:99Z", "2026-12-16T25:00:00Z"]) {
      assert.equal(await refusalMain(["--service", "claude", "--resets-at", bad], env, { now }), 2, bad);
      assert.match(errors.at(-1), /Usage:/);
    }
    assert.equal(await refusalMain(["--service", "claude", "--message", MESSAGE, "--observed-at", "2026-13-45T99:99Z"], env, { now }), 2);
    const stored = await readFile(env.PROVIDER_PACING_REFUSALS, "utf8");
    assert.doesNotMatch(stored, /Third-party/, "the full provider message is not stored");
    const report = await readProviderPacing({ env, now, readers: {
      claude: () => ({ state: "unavailable", reason: "fixture" }),
      codex: () => ({ state: "unavailable", reason: "fixture" }),
      go: () => ({ unavailable: "fixture" }),
      antigravity: () => ({ state: "checked", checkedAt: iso(OBSERVED), gemini: { state: "unavailable" },
        claudeGpt: { state: "reported", windows: [{ window: "weekly", remainingFraction: 0.5, resetsAt: iso(OBSERVED + 5 * 24 * HOUR) }] } }),
      openrouterFree: () => null,
    } });
    const pool = report.services.find(item => item.service === "antigravity-claude-gpt");
    assert.equal(pool.action, "capped (quota refusal)");
    assert.equal(pool.quotaRefusal.resetsAt, RESET);
  } finally {
    console.log = log; console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a VP/owner clear appends an audited row and ends earlier refusals only", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "refusals.json");
    await recordQuotaRefusal(path, { service: "antigravity-claude-gpt", observedAt: iso(OBSERVED), resetsAt: RESET }, OBSERVED);
    await recordQuotaRefusal(path, { service: "claude", observedAt: iso(OBSERVED), resetsAt: RESET }, OBSERVED);
    const clear = await clearQuotaRefusal(path, { service: "antigravity-claude-gpt", reason: "  VP ruling:\n pool verified usable " }, OBSERVED + HOUR);
    assert.deepEqual(clear, { service: "antigravity-claude-gpt", clearedAt: iso(OBSERVED + HOUR), reason: "VP ruling: pool verified usable" });
    assert.deepEqual(Object.keys(await readQuotaRefusals(path, OBSERVED + HOUR)), ["claude"]);
    const storedLines = (await readFile(path, "utf8")).trim().split(/\n/).filter(Boolean).map(JSON.parse);
    assert.equal(storedLines.filter(e => e.kind === "refusal").length, 2, "cleared refusals stay recorded until their reset");
    assert.deepEqual(storedLines.filter(e => e.kind === "clear").map(e => e.service), ["antigravity-claude-gpt"]);
    // A refusal observed after the clear applies again; the clear row stays.
    await recordQuotaRefusal(path, { service: "antigravity-claude-gpt", observedAt: iso(OBSERVED + 2 * HOUR), resetsAt: RESET }, OBSERVED + 2 * HOUR);
    assert.equal((await readQuotaRefusals(path, OBSERVED + 2 * HOUR))["antigravity-claude-gpt"].observedAt, iso(OBSERVED + 2 * HOUR));
    assert.equal((await readFile(path, "utf8")).trim().split(/\n/).filter(Boolean).filter(l => JSON.parse(l).kind === "clear").length, 1);
    await assert.rejects(clearQuotaRefusal(path, { service: "claude", reason: "  " }, OBSERVED), /reason/);
    // CLI path.
    const logs = [], errors = [];
    const { log, error } = console;
    console.log = line => logs.push(line); console.error = line => errors.push(line);
    try {
      const env = { PROVIDER_PACING_REFUSALS: path };
      const now = () => OBSERVED + 3 * HOUR;
      assert.equal(await refusalMain(["clear", "claude", "--reason", "owner: subscription renewed"], env, { now }), 0);
      assert.match(logs.at(-1), /claude quota refusals cleared at 2026-12-10T00:47:00\.000Z/);
      assert.equal(await refusalMain(["clear", "claude"], env, { now }), 2);
      assert.equal(await refusalMain(["clear", "nope", "--reason", "x"], env, { now }), 2);
      assert.deepEqual(Object.keys(await readQuotaRefusals(path, now())), ["antigravity-claude-gpt"]);
    } finally { console.log = log; console.error = error; }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a later reading with headroom in a window begun after the refusal supersedes it", () => {
  const refusal = { observedAt: iso(OBSERVED), resetsAt: RESET, source: "agent refusal" };
  // The #431 case: a later reading of the same weekly window (begun before the refusal) stays capped.
  const now = OBSERVED + HOUR;
  const same = computePacing([poolRow(now, { quotaRefusal: refusal })], { now }).services[0];
  assert.equal(same.action, "capped (quota refusal)");
  // A fresh weekly window that began after the refusal, with headroom, supersedes it.
  const fresh = OBSERVED + 2 * 24 * HOUR;
  const row = poolRow(fresh, { quotaRefusal: refusal,
    windows: [{ window: "weekly", usedPercent: 5, resetsAt: iso(fresh + 6 * 24 * HOUR), kind: "long" }] });
  const report = computePacing([row], { now: fresh });
  const service = report.services[0];
  assert.equal(service.capped, false);
  assert.equal(service.eligible, true);
  assert.equal(service.quotaRefusal, undefined);
  assert.equal(service.quotaRefusalSuperseded.by, row.observedAt);
  assert.equal(report.recommendations.FRONTIER.service, "antigravity-claude-gpt");
  assert.deepEqual(alarmConditions(report)["antigravity-claude-gpt"], []);
  // The same new window without headroom (over pace) does not supersede.
  const full = poolRow(fresh, { quotaRefusal: refusal,
    windows: [{ window: "weekly", usedPercent: 90, resetsAt: iso(fresh + 6 * 24 * HOUR), kind: "long" }] });
  assert.equal(computePacing([full], { now: fresh }).services[0].action, "capped (quota refusal)");
  // A stale reading never supersedes.
  const stale = { ...row, observedAt: iso(fresh - 2 * HOUR) };
  assert.equal(computePacing([stale], { now: fresh }).services[0].action, "capped (quota refusal)");
});

test("the desk cache re-reads refusals on every call, not after its TTL", async () => {
  let clock = OBSERVED + HOUR, reads = 0;
  let refusals = {};
  const cache = cachedProviderPacing(async () => { reads++; return [poolRow(OBSERVED + HOUR)]; }, () => clock, 120_000,
    { readRefusals: async () => refusals });
  assert.equal((await cache())().services[0].eligible, true);
  refusals = { "antigravity-claude-gpt": { observedAt: iso(OBSERVED), resetsAt: RESET, source: "agent refusal" } };
  clock += 1000;
  assert.equal((await cache())().services[0].action, "capped (quota refusal)", "recorded refusal applies within the TTL");
  refusals = {};
  clock += 1000;
  assert.equal((await cache())().services[0].eligible, true, "a clear applies within the TTL");
  assert.equal(reads, 1, "usage readers were not re-run");
  // A failing refusal read keeps the sampled rows as read.
  const failing = cachedProviderPacing(async () => [poolRow(OBSERVED + HOUR)], () => clock, 120_000,
    { readRefusals: async () => { throw new Error("unreadable"); } });
  assert.equal((await failing())().services[0].eligible, true);
});

test("a refusal without observedAt still caps, until a clear exists", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "refusals.json");
    const now = Date.parse("2026-12-10T00:00:00Z");
    await writeFile(path, JSON.stringify({ version: 1, refusals: [{ service: "codex", resetsAt: "2026-12-12T00:00:00Z" }] }) + "\n");
    assert.deepEqual(Object.keys(await readQuotaRefusals(path, now)), ["codex"], "no clear: still capped");
    await clearQuotaRefusal(path, { service: "claude", reason: "other service" }, now);
    assert.deepEqual(Object.keys(await readQuotaRefusals(path, now)), ["codex"], "a clear of another service does not apply");
    await clearQuotaRefusal(path, { service: "codex", reason: "VP ruling" }, now + 1000);
    assert.deepEqual(await readQuotaRefusals(path, now + 2000), {}, "a clear ends a refusal without observedAt");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an unparseable observedAt reads as unknown: still capped, clearable, never superseded", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "refusals.json");
    const now = Date.parse("2026-12-10T00:00:00Z");
    await writeFile(path, JSON.stringify({ version: 1, refusals: [
      { service: "codex", observedAt: "2026-13-45T99:99Z", resetsAt: "2026-12-12T00:00:00Z" },
      { service: "claude", observedAt: "yesterday", resetsAt: "2026-12-12T00:00:00Z" },
    ], clears: [{ service: "claude", clearedAt: "2026-13-45T99:99Z", reason: "bad time is ignored" }] }) + "\n");
    const active = await readQuotaRefusals(path, now);
    assert.deepEqual(Object.keys(active).sort(), ["claude", "codex"], "both still cap; a clear with a bad time does not apply");
    assert.equal(active.codex.observedAt, null);
    // Supersede: a fresh eligible reading in a new window does not lift an unknown-time refusal.
    const row = poolRow(now, { service: "codex", quotaRefusal: active.codex,
      windows: [{ window: "weekly", usedPercent: 5, resetsAt: iso(now + 6 * 24 * HOUR), kind: "long" }] });
    assert.equal(computePacing([row], { now }).services[0].action, "capped (quota refusal)");
    // A valid clear ends it.
    await clearQuotaRefusal(path, { service: "codex", reason: "VP ruling" }, now);
    assert.deepEqual(Object.keys(await readQuotaRefusals(path, now + 1000)), ["claude"]);
    await assert.rejects(recordQuotaRefusal(path, { service: "codex", observedAt: "2026-13-45T99:99Z", resetsAt: RESET }, now), /observedAt/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
