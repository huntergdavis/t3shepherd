import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cachedAntigravityQuota } from "../lib/antigravity-quota.mjs";

async function fixture(t, resetTimes = ["2026-11-30T00:00:00Z", null]) {
  const home = await mkdtemp(join(tmpdir(), "antigravity-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "desk");
  await mkdir(cwd);
  const binary = join(home, "agy");
  await writeFile(binary, `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
if (process.env.GEMINI_API_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS) process.exit(1);
const args = process.argv.slice(2);
const variant = readFileSync(join(process.env.HOME, 'variant'), 'utf8');
appendFileSync(join(process.env.HOME, 'calls'), JSON.stringify(args) + '\\n');
if (args.length === 1 && args[0] === '--version') {
  console.log(variant === 'unknown' ? '2.0.0' : '1.5.18');
  process.exit();
}
const name = args[1]?.slice(1);
if (!['usage', 'credits'].includes(name) || JSON.stringify(args) !==
    JSON.stringify(['--print', '/' + name, '--output-format', 'json', '--print-timeout', '4s'])) process.exit(1);
const data = name === 'usage' ? { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0, reset_time: ${JSON.stringify(resetTimes[0])} },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.75, reset_time: ${JSON.stringify(resetTimes[1])} },
    { id: 'other-5h', window: '5h', remaining_fraction: 1 },
  ] },
  { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.9 }] },
] } : { remaining_credits: 71, upgrade_uri: 'synthetic sensitive field' };
console.log(JSON.stringify({ status: 'SUCCESS', num_turns: variant === 'bad-credits' && name === 'credits' ? 1 : 0,
  command: { name, data } }));
`, { mode: 0o700 });
  const variant = value => writeFile(join(home, "variant"), value);
  await variant("ok");
  return { cwd, env: { HOME: home, GEMINI_API_KEY: "synthetic", GOOGLE_APPLICATION_CREDENTIALS: "synthetic",
    DESK_ANTIGRAVITY_CLI: binary, DESK_ANTIGRAVITY_ENVIRONMENT_ID: "bound" },
    variant, calls: () => readFile(join(home, "calls"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    }) };
}

test("Antigravity native commands scope, coalesce and bound usage and AI-credit results", async t => {
  const f = await fixture(t);
  let clock = 0;
  const read = cachedAntigravityQuota({ ...f, now: () => clock });
  assert.deepEqual(await read("foreign"), { state: "scope-unverified" });
  assert.equal(await f.calls(), "");
  const values = await Promise.all([read("bound"), read("bound")]);
  assert.deepEqual(values[0], values[1]);
  assert.deepEqual(values[0], { state: "checked",
    quota: { state: "reported", checkedAt: new Date(0).toISOString(), windows: [
      { window: "weekly", remainingFraction: 0, resetsAt: "2026-11-30T00:00:00.000Z" },
      { window: "5h", remainingFraction: 0.75, resetsAt: null },
    ] },
    aiCredits: { state: "reported", balance: 71, checkedAt: new Date(0).toISOString() },
  });
  assert.deepEqual(await read("bound"), values[0]);
  assert.equal((await f.calls()).trim().split("\n").length, 3);
  clock = 30_000;
  await f.variant("bad-credits");
  const partial = await read("bound");
  assert.equal(partial.quota.checkedAt, new Date(clock).toISOString());
  assert.deepEqual(partial.aiCredits, { state: "unavailable" });
  clock += 30_000;
  await f.variant("unknown");
  assert.deepEqual(await read("bound"), { state: "unsupported-version" });
  assert.equal((await f.calls()).trim().split("\n").length, 7, "unqualified version runs no slash command");
});

test("Antigravity drops impossible resets without losing either quota window or credits", async t => {
  const f = await fixture(t, ["2026-02-30T00:00:00Z", "2026-11-30T24:00:00Z"]);
  const usage = await cachedAntigravityQuota(f)("bound");
  assert.deepEqual(usage.quota.windows, [
    { window: "weekly", remainingFraction: 0, resetsAt: null },
    { window: "5h", remainingFraction: 0.75, resetsAt: null },
  ]);
  assert.equal(usage.aiCredits.balance, 71);
});

test("Antigravity preserves valid leap-day resets with fractional seconds and UTC offsets", async t => {
  const f = await fixture(t, ["2028-02-29T00:15:00.123456789+02:30", "2028-02-29T23:59:59.250-05:00"]);
  const usage = await cachedAntigravityQuota(f)("bound");
  assert.deepEqual(usage.quota.windows.map(window => window.resetsAt), [
    "2028-02-28T21:45:00.123Z", "2028-03-01T04:59:59.250Z",
  ]);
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
  assert.equal((await response.json()).usage.aiCredits.balance, 71);
  let authorizations = 0;
  afterAuth = () => { if (++authorizations === 2) environment = "foreign"; };
  const switched = await get("owner");
  assert.equal(switched.status, 503);
  assert.doesNotMatch(await switched.text(), /"balance"/);
});
