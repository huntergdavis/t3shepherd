// #420 alarm debounce: a condition caused by a failed read is reported only
// after a second failed read at least five minutes later; real limits alarm at
// once. Fake clock, fake readings, fake delivery; no provider is called.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { debounceReadFailures, readAlarmStateFull, readFailureConditions, runProviderAlarm } from "../lib/provider-alarm.mjs";

const T0 = Date.parse("2026-12-26T03:28:00Z");
const MIN = 60_000;
const ok = (service, extra = {}) => ({ service, label: service, action: "ok", state: "reported", observedAt: new Date(T0).toISOString(),
  windows: [{ name: "weekly", u: 0.2 }], ...extra });
const failed = (service) => ({ service, label: service, action: "unavailable", state: "unavailable" });
const fallback = (service) => ok(service, { action: "stale reading", stale: true, sourceKind: "rollout-fallback" });

async function harness(t) {
  const dir = await mkdtemp(join(tmpdir(), "alarm-debounce-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  const env = { PROVIDER_PACING_ALARM_STATE: statePath, PROVIDER_PACING_ALARM_THREAD: "vp-thread-fixture", PROVIDER_PACING_T3_CLI: "/fixture/t3" };
  const sent = [];
  let clock = T0;
  const run = (services, at) => {
    clock = at;
    return runProviderAlarm({ env, now: () => clock, readPacing: async () => ({ services }),
      readJournal: async () => ({ ok: true, text: "" }), send: async ({ message }) => { sent.push(message); return true; } });
  };
  return { statePath, sent, run };
}

test("#420: a first failed read is recorded silently; a second one at least 5 minutes later alarms", async t => {
  const h = await harness(t);
  await h.run([ok("claude"), ok("codex")], T0);
  assert.equal(h.sent.length, 0, "nothing to report at first");
  const first = await h.run([failed("claude"), ok("codex")], T0 + 10 * MIN);
  assert.deepEqual(first.changes, [], "first failure: not alarmed");
  assert.deepEqual(first.held, [{ service: "claude", conditions: ["unavailable"], since: new Date(T0 + 10 * MIN).toISOString() }]);
  const saved = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.deepEqual(saved.pending, { claude: { since: new Date(T0 + 10 * MIN).toISOString(), conditions: ["unavailable"] } }, "first failure recorded");
  const early = await h.run([failed("claude"), ok("codex")], T0 + 14 * MIN);
  assert.deepEqual(early.changes, [], "a second failure under 5 minutes later is still held");
  const second = await h.run([failed("claude"), ok("codex")], T0 + 15 * MIN);
  assert.deepEqual(second.changes, [{ service: "claude", before: [], after: ["unavailable"] }], "second failure >= 5 min later alarms");
  assert.equal(h.sent.length, 1);
  assert.deepEqual(JSON.parse(await readFile(h.statePath, "utf8")).pending, {}, "reported: no longer pending");
  // The reported outage stays reported without repeats, and its recovery is reported.
  assert.deepEqual((await h.run([failed("claude"), ok("codex")], T0 + 25 * MIN)).changes, []);
  const recovered = await h.run([ok("claude"), ok("codex")], T0 + 35 * MIN);
  assert.deepEqual(recovered.changes, [{ service: "claude", before: ["unavailable"], after: [] }], "ok after a reported outage");
  assert.equal(h.sent.length, 2);
});

test("#420: a good read between failures resets the debounce, and an unreported blip never sends 'ok'", async t => {
  const h = await harness(t);
  await h.run([ok("codex")], T0);
  await h.run([fallback("codex")], T0 + 10 * MIN);
  const good = await h.run([ok("codex")], T0 + 20 * MIN);
  assert.deepEqual(good.changes, [], "no 'ok' for an unreported failure");
  assert.deepEqual(JSON.parse(await readFile(h.statePath, "utf8")).pending, {}, "a good read clears the first failure");
  const again = await h.run([fallback("codex")], T0 + 30 * MIN);
  assert.deepEqual(again.changes, [], "after the reset, the next failure is a first failure again");
  assert.equal(h.sent.length, 0);
});

test("#420: real limits alarm at once, also while a read failure is held", async t => {
  const h = await harness(t);
  await h.run([ok("opencode-go"), ok("claude")], T0);
  const capped = await h.run([ok("opencode-go", { capped: true, windows: [{ name: "monthly", u: 1 }] }), failed("claude")], T0 + 10 * MIN);
  assert.deepEqual(capped.changes, [{ service: "opencode-go", before: [], after: ["capped", "critical:monthly", "high:monthly"] }],
    "capped and over-85% windows alarm at once; the Claude failure is held");
  const high = await h.run([ok("opencode-go", { capped: true, windows: [{ name: "monthly", u: 1 }] }),
    fallback("claude"), ok("codex", { windows: [{ name: "weekly", u: 0.9 }] })], T0 + 11 * MIN);
  assert.deepEqual(high.changes, [{ service: "codex", before: [], after: ["high:weekly"] }]);
  // A provider's own old data (a stale live reading) is real, not a failed read: at once.
  const realStale = await h.run([ok("opencode-go", { capped: true, windows: [{ name: "monthly", u: 1 }] }),
    ok("claude"), ok("codex", { windows: [{ name: "weekly", u: 0.9 }], stale: true, sourceKind: "live" })], T0 + 12 * MIN);
  assert.deepEqual(realStale.changes, [{ service: "codex", before: ["high:weekly"], after: ["high:weekly", "stale"] }]);
  // A failed-read condition alongside a real one: the real one goes through, the failure is held.
  const mixed = debounceReadFailures({}, { codex: ["high:weekly", "stale"] }, {}, { services: [fallback("codex")] }, T0);
  assert.deepEqual(mixed.effective, { codex: ["high:weekly"] });
  assert.deepEqual(mixed.held.map((entry) => entry.conditions), [["stale"]]);
});

test("#420: debounce is per provider; one provider's failures do not move another's", async t => {
  const h = await harness(t);
  await h.run([ok("claude"), ok("codex"), ok("openrouter-free")], T0);
  await h.run([failed("claude"), ok("codex"), ok("openrouter-free")], T0 + 10 * MIN);
  // Codex fails for the first time when Claude's failure is confirmed: only Claude is reported.
  const both = await h.run([failed("claude"), fallback("codex"), ok("openrouter-free")], T0 + 20 * MIN);
  assert.deepEqual(both.changes, [{ service: "claude", before: [], after: ["unavailable"] }]);
  assert.deepEqual(both.held.map((entry) => entry.service), ["codex"]);
  // OpenRouter's single blip in between never affects Codex's own timer.
  const blip = await h.run([failed("claude"), fallback("codex"), failed("openrouter-free")], T0 + 24 * MIN);
  assert.deepEqual(blip.changes, [], "Codex 4 min after its first failure, OpenRouter on its first: both held");
  const codex = await h.run([failed("claude"), fallback("codex"), ok("openrouter-free")], T0 + 25 * MIN);
  assert.deepEqual(codex.changes, [{ service: "codex", before: [], after: ["stale"] }], "Codex alarms on its own 5-minute clock");
  assert.deepEqual(codex.held, [], "OpenRouter's blip cleared by its good read");
});

test("#420: an unreadable gateway log is a failed read too", async t => {
  const h = await harness(t);
  const env = { PROVIDER_PACING_ALARM_STATE: h.statePath, PROVIDER_PACING_ALARM_THREAD: "vp-thread-fixture", PROVIDER_PACING_T3_CLI: "/fixture/t3" };
  const run = (at) => runProviderAlarm({ env, now: () => at, readPacing: async () => ({ services: [ok("claude")] }),
    readJournal: async () => ({ ok: false }), send: async ({ message }) => { h.sent.push(message); return true; } });
  assert.deepEqual((await run(T0)).changes, []);
  assert.deepEqual((await run(T0 + 10 * MIN)).changes, [{ service: "gateway-log", before: [], after: ["unreadable"] }]);
});

test("#420: classification of failed reads vs real data", () => {
  assert.deepEqual(readFailureConditions("claude", ["unavailable"], failed("claude")), ["unavailable"]);
  assert.deepEqual(readFailureConditions("codex", ["stale"], fallback("codex")), ["stale"], "aged rollout fallback after a failed live read");
  assert.deepEqual(readFailureConditions("codex", ["stale"], ok("codex", { stale: true, sourceKind: "live" })), [], "provider's own old data");
  assert.deepEqual(readFailureConditions("claude", ["stale"], ok("claude", { stale: true })), []);
  assert.deepEqual(readFailureConditions("x", ["capped", "high:weekly", "critical:weekly", "limit-refusal", "quota-refusal"], ok("x")), []);
});

test("#420: an old version-1 state file loads, keeps its delivered conditions and gains a pending map", async t => {
  const h = await harness(t);
  // The live file's shape on 2026-12-26 (version 1, no pending).
  await writeFile(h.statePath, JSON.stringify({ version: 1, savedAt: "2026-12-26T04:03:17.222Z", conditions: {
    claude: ["unavailable"], codex: ["stale"], "opencode-go": [], "openrouter-free": ["unavailable"] } }) + "\n");
  assert.deepEqual(await readAlarmStateFull(h.statePath), { conditions: { claude: ["unavailable"], codex: ["stale"], "opencode-go": [],
    "openrouter-free": ["unavailable"] }, pending: {}, reported: {} });
  // Those outages were reported under version 1, so their recovery is reported normally.
  const recovered = await h.run([ok("claude"), ok("codex"), ok("opencode-go"), ok("openrouter-free")], T0);
  assert.deepEqual(recovered.changes.map((change) => [change.service, change.after]), [["claude", []], ["codex", []], ["openrouter-free", []]]);
  const saved = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.pending, {});
  // Malformed pending entries are ignored, not fatal.
  await writeFile(h.statePath, JSON.stringify({ version: 2, conditions: {}, pending: { claude: "x", codex: { since: 5 } } }));
  assert.deepEqual((await readAlarmStateFull(h.statePath)).pending, {});
});

test("#420 review B1: a recorded first failure older than 30 minutes, or dated in the future, is not trusted", async t => {
  const h = await harness(t);
  for (const since of ["2026-12-20T03:28:00.000Z", new Date(T0 + 60 * MIN).toISOString(), "not a date"]) {
    await writeFile(h.statePath, JSON.stringify({ version: 2, conditions: { claude: [] },
      pending: { claude: { since, conditions: ["unavailable"] } } }));
    const fresh = await h.run([failed("claude")], T0);
    assert.deepEqual(fresh.changes, [], `pending since ${since}: the fresh failure is a first failure`);
    assert.deepEqual(fresh.held, [{ service: "claude", conditions: ["unavailable"], since: new Date(T0).toISOString() }], "replaced by now");
    assert.deepEqual(JSON.parse(await readFile(h.statePath, "utf8")).pending.claude.since, new Date(T0).toISOString());
  }
  assert.deepEqual((await h.run([failed("claude")], T0 + 5 * MIN)).changes, [{ service: "claude", before: [], after: ["unavailable"] }],
    "then confirmed 5 minutes later");
  // Inside the 30-minute window a second failure of a different kind (fallback stale, then unavailable) still confirms.
  const k = await harness(t);
  await k.run([ok("codex")], T0);
  await k.run([fallback("codex")], T0 + 10 * MIN);
  assert.deepEqual((await k.run([failed("codex")], T0 + 20 * MIN)).changes, [{ service: "codex", before: [], after: ["unavailable"] }]);
  // Beyond it, the old first failure is replaced and the new one waits again.
  const late = await harness(t);
  await late.run([ok("codex")], T0);
  await late.run([fallback("codex")], T0 + 10 * MIN);
  const after = await late.run([failed("codex")], T0 + 41 * MIN);
  assert.deepEqual(after.changes, []);
  assert.equal(after.held[0].since, new Date(T0 + 41 * MIN).toISOString());
});

test("#420 review B2: a prior real stale reading does not count as a reported outage; the first failure is still held", async t => {
  const h = await harness(t);
  const liveStale = ok("codex", { action: "stale reading", stale: true, sourceKind: "live" });
  assert.deepEqual((await h.run([liveStale], T0)).changes, [{ service: "codex", before: [], after: ["stale"] }], "real stale at once");
  const first = await h.run([failed("codex")], T0 + 10 * MIN);
  assert.deepEqual(first.changes, [], "first failed read after real stale: held, and no false 'stale -> ok'");
  assert.deepEqual(first.held.map((entry) => entry.conditions), [["unavailable"]]);
  const second = await h.run([failed("codex")], T0 + 20 * MIN);
  assert.deepEqual(second.changes, [{ service: "codex", before: ["stale"], after: ["unavailable"] }], "reported 5+ minutes later");
  assert.deepEqual(JSON.parse(await readFile(h.statePath, "utf8")).reported, { codex: ["unavailable"] });
  // Now a reported failed-read outage: a further change of failure kind is reported at once.
  assert.deepEqual((await h.run([fallback("codex")], T0 + 21 * MIN)).changes, [{ service: "codex", before: ["unavailable"], after: ["stale"] }]);
  // A real stale reading followed by the aged fallback (also "stale"): no change, nothing held.
  const r = await harness(t);
  await r.run([liveStale], T0);
  const same = await r.run([fallback("codex")], T0 + 10 * MIN);
  assert.deepEqual([same.changes, same.held], [[], []]);
});
