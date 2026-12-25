import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cachedAntigravityQuota, readAntigravityUsage } from "../lib/antigravity-quota.mjs";

async function fixture(t, resetTimes = ["2026-11-30T00:00:00Z", "2026-11-30T05:00:00Z"], fractions = [0, 0.75]) {
  const home = await mkdtemp(join(tmpdir(), "antigravity-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "desk");
  await mkdir(cwd);
  const binary = join(home, "agy");
  await writeFile(binary, `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
if (process.env.GEMINI_API_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS) process.exit(1);
const args = process.argv.slice(2);
const variant = readFileSync(join(process.env.HOME, 'variant'), 'utf8');
appendFileSync(join(process.env.HOME, 'calls'), JSON.stringify(args) + '\\n');
if (args.length === 1 && args[0] === '--version') {
  console.log(variant === 'unknown' ? '2.0.0' :
    /^\\d+\\.\\d+\\.\\d+$/.test(variant) ? variant : '1.5.18');
  process.exit();
}
const name = args[1]?.slice(1);
if (!['usage', 'credits'].includes(name) || JSON.stringify(args) !==
    JSON.stringify(['--print', '/' + name, '--output-format', 'json', '--print-timeout', '45s'])) process.exit(1);
writeFileSync(join(process.env.HOME, name + ".pid"), String(process.pid));
function report() {
const data = name === 'usage' ? { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: ${JSON.stringify(fractions[0])}, reset_time: ${JSON.stringify(resetTimes[0])} },
    { id: 'gemini-5h', window: '5h', remaining_fraction: ${JSON.stringify(fractions[1])}, reset_time: ${JSON.stringify(resetTimes[1])} },
    { id: 'other-5h', window: '5h', remaining_fraction: 1 },
  ] },
  { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.9 }] },
] } : { remaining_credits: variant === 'held' ? 0 : 71, upgrade_uri: 'synthetic sensitive field' };
console.log(JSON.stringify({ status: 'SUCCESS', num_turns: variant.endsWith('bad-credits') && name === 'credits' ? 1 : 0,
  command: { name, data } }));
}
if (variant.startsWith('held') || (variant === 'timeout' && name === 'credits')) {
  const timer = setInterval(() => {
    if (!existsSync(join(process.env.HOME, name + '.release'))) return;
    clearInterval(timer);
    report();
  }, 10);
} else report();
`, { mode: 0o700 });
  const variant = value => writeFile(join(home, "variant"), value);
  await variant("ok");
  return { cwd, env: { HOME: home, GEMINI_API_KEY: "synthetic", GOOGLE_APPLICATION_CREDENTIALS: "synthetic",
    DESK_ANTIGRAVITY_CLI: binary, DESK_ANTIGRAVITY_ENVIRONMENT_ID: "bound" },
    variant, release: name => writeFile(join(home, name + ".release"), ""),
    pid: name => readFile(join(home, name + ".pid"), "utf8").then(Number).catch(error => {
      if (error.code !== "ENOENT") throw error;
    }),
    calls: () => readFile(join(home, "calls"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    }) };
}

async function until(check, label) {
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(20);
  }
  assert.fail("Timed out waiting for " + label);
}

function settled(read) {
  return until(async () => {
    const snapshot = await read("bound");
    return snapshot.state !== "checking" && !snapshot.refreshing && snapshot;
  }, "settled native observation");
}

function processExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return true;
  }
}

for (const version of ["1.5.19", "1.5.20", "1.5.21", "1.5.25", "1.6.0", "1.6.2", "1.10.3"]) {
  test(`Antigravity ${version} reports both Gemini windows and credits`, async t => {
    const f = await fixture(t);
    await f.variant(version);
    const read = cachedAntigravityQuota(f);
    const result = await settled(read);
    assert.equal(result.state, "checked");
    assert.deepEqual(result.quota.windows.map(window => window.window), ["weekly", "5h"]);
    assert.equal(result.aiCredits.balance, 71);
  });
}

for (const version of ["1.5.17", "1.5.018", "1.5.99999999999999999999", "1.4.99", "1.6.02", "2.0.0"]) {
  test(`Antigravity rejects unqualified version ${version} without running slash commands`, async t => {
    const f = await fixture(t);
    await f.variant(version);
    const read = cachedAntigravityQuota(f);
    assert.deepEqual(await settled(read), { state: "unsupported-version" });
    assert.equal((await f.calls()).trim().split("\n").length, 1);
  });
}

test("Antigravity starts both commands in parallel and serves cached data during single-flight refresh", async t => {
  const f = await fixture(t, ["2026-11-30T00:00:00Z", "2026-11-30T05:00:00Z"]);
  const controller = new AbortController();
  t.after(() => controller.abort());
  let clock = 0, usageStamped = false;
  const read = cachedAntigravityQuota({ ...f, signal: controller.signal, now: () => {
    if (clock === 100) usageStamped = true;
    return clock;
  } });
  assert.deepEqual(await read("foreign"), { state: "scope-unverified" });
  assert.equal(await f.calls(), "");
  await f.variant("held");
  const first = await Promise.all([read("bound"), read("bound")]);
  assert.deepEqual(first, [{ state: "checking" }, { state: "checking" }]);
  await until(async () => await f.pid("usage") && await f.pid("credits"), "both commands before either is released");
  assert.deepEqual(await read("bound"), { state: "checking" });
  clock = 100;
  await f.release("usage");
  await until(() => usageStamped, "quota observation timestamp while credits are still held");
  clock = 200;
  await f.release("credits");
  const result = await settled(read);
  assert.deepEqual(result, { state: "checked",
    quota: { state: "reported", checkedAt: new Date(100).toISOString(), windows: [
      { window: "weekly", remainingFraction: 0, resetsAt: "2026-11-30T00:00:00.000Z" },
      { window: "5h", remainingFraction: 0.75, resetsAt: "2026-11-30T05:00:00.000Z" },
    ] },
    aiCredits: { state: "reported", balance: 0, checkedAt: new Date(200).toISOString() },
  });
  clock = 60_199;
  assert.deepEqual(await read("bound"), result);
  assert.equal((await f.calls()).trim().split("\n").length, 3);
  clock++;
  await f.variant("bad-credits");
  for (const snapshot of await Promise.all([read("bound"), read("bound")]))
    assert.deepEqual(snapshot, { ...result, refreshing: true });
  assert.deepEqual(await read("foreign"), { state: "scope-unverified" });
  const partial = await settled(read);
  assert.equal(partial.quota.checkedAt, new Date(clock).toISOString());
  assert.deepEqual(partial.aiCredits, { state: "unavailable" });
  assert.equal((await f.calls()).trim().split("\n").length, 6);
  clock += 60_000;
  await f.variant("unknown");
  assert.deepEqual(await read("bound"), { ...partial, refreshing: true });
  assert.deepEqual(await settled(read), { state: "unsupported-version" });
  assert.equal((await f.calls()).trim().split("\n").length, 7, "unqualified version runs no slash command");
});

test("Antigravity reader lifetime cancellation kills both commands and prevents another read", async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const read = cachedAntigravityQuota({ ...f, signal: controller.signal });
  await f.variant("held");
  assert.deepEqual(await read("bound"), { state: "checking" });
  const usage = await until(() => f.pid("usage"), "usage child");
  const credits = await until(() => f.pid("credits"), "credits child");
  controller.abort();
  await until(() => processExited(usage) && processExited(credits), "aborted children to exit");
  assert.deepEqual(await read("bound"), { state: "unavailable" });
  assert.equal((await f.calls()).trim().split("\n").length, 3);
});

test("Antigravity credit watchdog kills a hung command and retains its independent quota sample", async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const read = cachedAntigravityQuota({ ...f, signal: controller.signal });
  await f.variant("timeout");
  assert.deepEqual(await read("bound"), { state: "checking" });
  const credits = await until(() => f.pid("credits"), "hung credits child");
  const result = await settled(read);
  assert.ok(processExited(credits));
  assert.equal(result.quota.state, "reported");
  assert.deepEqual(result.aiCredits, { state: "unavailable" });
  assert.equal((await f.calls()).trim().split("\n").length, 3, "no retry during the TTL");
});

test("Antigravity drops impossible resets without losing either quota window or credits", async t => {
  const f = await fixture(t, ["2026-02-30T00:00:00Z", "2026-11-30T24:00:00Z"]);
  const usage = await settled(cachedAntigravityQuota(f));
  assert.deepEqual(usage.quota.windows, [
    { window: "weekly", remainingFraction: 0, resetsAt: null },
    { window: "5h", remainingFraction: 0.75, resetsAt: null },
  ]);
  assert.equal(usage.aiCredits.balance, 71);
});

test("Antigravity clamps a fraction just above 1 to fully remaining in the cached Desk reader (agy 1.6.4)", async t => {
  // agy 1.6.4 /usage: gemini-weekly 1.000739 and gemini-5h 1.004674, both with a reset_time.
  const f = await fixture(t, ["2026-11-30T00:00:00Z", "2026-11-30T05:00:00Z"], [1.000739, 1.004674]);
  const usage = await settled(cachedAntigravityQuota(f));
  assert.equal(usage.quota.state, "reported");
  assert.deepEqual(usage.quota.windows, [
    { window: "weekly", remainingFraction: 1, resetsAt: "2026-11-30T00:00:00.000Z" },
    { window: "5h", remainingFraction: 1, resetsAt: "2026-11-30T05:00:00.000Z" },
  ]);
  for (const [resets, fractions, expected] of [
    // After the clamp, a fully-remaining bucket with no reset is still no window.
    [[null, null], [1.0, 1.02], []],
    // Above 2, negative or not a number stays unreadable; a normal fraction is unchanged.
    [["2026-11-30T00:00:00Z", "2026-11-30T05:00:00Z"], [2.5, 0.41], [{ window: "5h", remainingFraction: 0.41, resetsAt: "2026-11-30T05:00:00.000Z" }]],
    [["2026-11-30T00:00:00Z", "2026-11-30T05:00:00Z"], [-0.1, "1.0"], []],
  ]) {
    const g = await fixture(t, resets, fractions);
    const quota = (await settled(cachedAntigravityQuota(g))).quota;
    assert.equal(quota.state, "reported", JSON.stringify(fractions));
    assert.deepEqual(quota.windows, expected, JSON.stringify(fractions));
  }
});

test("Antigravity preserves valid leap-day resets with fractional seconds and UTC offsets", async t => {
  const f = await fixture(t, ["2028-02-29T00:15:00.123456789+02:30", "2028-02-29T23:59:59.250-05:00"]);
  const usage = await settled(cachedAntigravityQuota(f));
  assert.deepEqual(usage.quota.windows.map(window => window.resetsAt), [
    "2028-02-28T21:45:00.123Z", "2028-03-01T04:59:59.250Z",
  ]);
});

test("Antigravity treats a null reset_time as no 5-hour window (VP #441 capture)", async t => {
  // Exact redacted agy 1.5.28 /usage envelope captured by the VP on #441
  // (2026-12-10T17:49:36Z). stdout 2,160 bytes, rc 0. Only the "usage" token
  // counter fields were redacted; the command.data shape and values below are
  // as reported. The 3p-5h bucket has remaining_fraction 1 with reset_time null
  // (agy text view renders this as "disabled"); that must not reject the whole
  // read or discard the other windows/pool.
  const capture = {
    conversation_id: "redacted",
    status: "SUCCESS",
    response: "redacted",
    duration_seconds: 1,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.0195, reset_time: "2026-12-14T17:35:52Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-12-10T22:49:27Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-16T16:36:00Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: null },
            ],
          },
        ],
      },
    },
  };
  const home = await mkdtemp(join(tmpdir(), "antigravity-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "desk");
  await mkdir(cwd);
  const binary = join(home, "agy");
  await writeFile(binary, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') { console.log('1.5.28'); process.exit(); }
console.log(JSON.stringify(${JSON.stringify(capture)}));
`, { mode: 0o700 });
  const result = await readAntigravityUsage({
    cwd,
    env: { HOME: home, DESK_ANTIGRAVITY_CLI: binary },
    now: () => Date.parse("2026-12-10T13:04:00Z"),
  });
  assert.equal(result.state, "checked");
  assert.deepEqual(result.gemini, {
    state: "reported",
    windows: [
      { window: "weekly", remainingFraction: 0.0195, resetsAt: "2026-12-14T17:35:52.000Z" },
      { window: "5h", remainingFraction: 1, resetsAt: "2026-12-10T22:49:27.000Z" },
    ],
  });
  // The 3p-5h bucket's null reset_time makes it "no 5-hour window" (unknown),
  // not a whole-read/group failure. The weekly window and the Gemini pool remain.
  assert.deepEqual(result.claudeGpt, {
    state: "reported",
    windows: [
      { window: "weekly", remainingFraction: 0, resetsAt: "2026-12-16T16:36:00.000Z" },
    ],
  });
});

test("Antigravity keeps an exhausted null-reset 5h bucket as reported unknown (#441)", async t => {
  // A 5h bucket exhausted (remaining_fraction 0) but with reset_time null must
  // still be reported (unknown reset), not dropped as a "no window" bucket.
  const home = await mkdtemp(join(tmpdir(), "antigravity-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "desk");
  await mkdir(cwd);
  const binary = join(home, "agy");
  const capture = {
    status: "SUCCESS", num_turns: 0,
    command: { name: "usage", data: { groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.2, reset_time: "2026-12-14T17:35:52Z" },
        { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: null },
      ]},
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-16T16:36:00Z" },
        { id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time: null },
      ]},
    ]}},
  };
  await writeFile(binary, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') { console.log('1.5.28'); process.exit(); }
console.log(JSON.stringify(${JSON.stringify(capture)}));
`, { mode: 0o700 });
  const result = await readAntigravityUsage({
    cwd, env: { HOME: home, DESK_ANTIGRAVITY_CLI: binary }, now: () => 1000,
  });
  assert.equal(result.state, "checked");
  assert.deepEqual(result.gemini, { state: "reported", windows: [
    { window: "weekly", remainingFraction: 0.2, resetsAt: "2026-12-14T17:35:52.000Z" },
    { window: "5h", remainingFraction: 0, resetsAt: null },
  ]});
  assert.deepEqual(result.claudeGpt, { state: "reported", windows: [
    { window: "weekly", remainingFraction: 0.5, resetsAt: "2026-12-16T16:36:00.000Z" },
    { window: "5h", remainingFraction: 0, resetsAt: null },
  ]});
});

test("Antigravity quota route checks owner and environment before and after a read", async t => {
  const f = await fixture(t);
  let environment = "bound", afterAuth;
  const t3 = createServer((req, res) => {
    let value = { environmentId: environment };
    if (req.url === "/api/auth/session") {
      const signedIn = req.headers.cookie === "fixture=owner" || req.headers.cookie === "fixture=viewer";
      value = { authenticated: signedIn, permissions: req.headers.cookie === "fixture=owner" ? ["access:write"] : [] };
      afterAuth?.();
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(value));
  }).listen(0, "127.0.0.1");
  await once(t3, "listening");
  t.after(() => { t3.closeAllConnections(); t3.close(); });
  const reserve = createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const desk = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("../", import.meta.url), stdio: "ignore",
    env: { ...f.env, PORT: String(port), DESK_DATA: f.cwd, T3_URL: "http://127.0.0.1:" + t3.address().port },
  });
  const exited = once(desk, "exit");
  t.after(async () => { desk.kill(); await exited; });
  const origin = "http://127.0.0.1:" + port;
  for (let n = 0; n < 100; n++) {
    try { await fetch(origin + "/desk/"); break; } catch { await delay(40); }
  }
  const get = role => fetch(origin + "/desk/api/antigravity-quota", { headers: { cookie: "fixture=" + role } });
  assert.equal((await get("anonymous")).status, 401);
  assert.equal((await get("viewer")).status, 403);
  afterAuth = () => { environment = "foreign"; };
  assert.equal((await get("owner")).status, 503);
  afterAuth = undefined;
  assert.equal((await (await get("owner")).json()).usage.state, "scope-unverified");
  assert.equal(await f.calls(), "");
  environment = "bound";
  const response = await get("owner");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual((await response.json()).usage, { state: "checking" });
  const checked = await until(async () => {
    const { usage } = await (await get("owner")).json();
    return usage.state === "checked" && usage;
  }, "checked HTTP response");
  assert.equal(checked.aiCredits.balance, 71);
  let authorizations = 0;
  afterAuth = () => { if (++authorizations === 2) environment = "foreign"; };
  const switched = await get("owner");
  assert.equal(switched.status, 503);
  assert.doesNotMatch(await switched.text(), /"balance"/);
});
