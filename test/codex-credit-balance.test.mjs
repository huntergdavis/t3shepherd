import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedCodexCreditBalance, readCodexCreditBalance } from "../lib/codex-credit-balance.mjs";

async function scratch(t) {
  const path = await mkdtemp(join(tmpdir(), "codex-credits-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function mockPeer(t, credits, type = "chatgpt", error = false) {
  const path = await scratch(t);
  const binary = join(path, "codex");
  await writeFile(binary, "#!/usr/bin/env node\n" + `
const assert = require("node:assert/strict");
const { createInterface } = require("node:readline");
assert.equal(process.argv[2],"app-server");
assert.equal(process.env.CODEX_HOME,${JSON.stringify(path)});
assert.equal(process.env.OPENAI_API_KEY,undefined);
let initialized = false;
createInterface({input:process.stdin}).on("line", line => {
  const {id,method,params}=JSON.parse(line);
  if (method==="initialized") { initialized=true; return; }
  let result;
  if (method==="initialize") result={};
  else if (method==="account/read") {
    assert.equal(initialized,true);
    assert.equal(params.refreshToken,false);
    result={account:{type:${JSON.stringify(type)},email:"do-not-project"}};
  } else if (method==="account/rateLimits/read") {
    assert.equal(params,null);
    result={accountId:"do-not-project",rateLimitResetCredits:{availableCount:7},rateLimits:{credits:${JSON.stringify(credits)}}};
  }
  console.log(JSON.stringify(${error} && method==="account/rateLimits/read" ?
    {id,error:{message:"private provider error"}} : {id,result}));
});`);
  await chmod(binary, 0o700);
  return { path, binary };
}

test("reads the decimal Codex account balance with zero and reset counts kept distinct", async t => {
  const peer = await mockPeer(t, { balance: "0.00", unlimited: false, hasCredits: false });
  assert.deepEqual(await readCodexCreditBalance(peer.binary, peer.path), { state: "balance", balance: "0.00" });
});

test("the protocol keeps unlimited, absent and unsuitable accounts distinct", async t => {
  for (const [credits, type, state] of [
    [{ balance: null, unlimited: true }, "chatgpt", "unlimited"],
    [null, "chatgpt", "absent"],
    [{ balance: "99" }, "apiKey", "unavailable-account"],
  ]) {
    const peer = await mockPeer(t, credits, type);
    assert.deepEqual(await readCodexCreditBalance(peer.binary, peer.path), { state });
  }
});

test("API errors are sanitized and a hung app-server is bounded", async t => {
  const peer = await mockPeer(t, null, "chatgpt", true);
  const safe = { message: "Could not read Codex credit balance." };
  await assert.rejects(readCodexCreditBalance(peer.binary, peer.path), safe);
  const hung = join(peer.path, "hung");
  await writeFile(hung, "#!/bin/sh\nsleep 60\n", { mode: 0o700 });
  await assert.rejects(readCodexCreditBalance(hung, peer.path, { timeoutMs: 50 }), safe);
});

test("cache scopes one read to the paired provider and marks a failed refresh stale without a value", async t => {
  const data = await scratch(t);
  const userdata = join(data, "userdata");
  await mkdir(userdata);
  await writeFile(join(userdata, "environment-id"), "fixture");
  await writeFile(join(data, "auth.json"), "synthetic");
  const settings = join(userdata, "settings.json");
  await writeFile(settings, JSON.stringify({ providerInstances: {
    "pilot-codex-recall": { driver: "codex", config: { binaryPath: "/disposable/codex" } },
  } }));
  let now = 0, reads = 0;
  const balance = cachedCodexCreditBalance({
    env: { DESK_CODEX_CREDITS_T3_DATA: data, DESK_CODEX_CREDITS_HOME: data },
    now: () => now,
    read: async (binary, home) => {
      assert.equal(binary, "/disposable/codex");
      assert.equal(home, data);
      if (++reads !== 1) throw new Error("private provider error");
      return { state: "balance", balance: "10.05" };
    },
  });
  const [first, second] = await Promise.all([balance("fixture"), balance("fixture")]);
  assert.equal(reads, 1);
  assert.deepEqual(first, second);
  assert.equal(first.balance, "10.05");
  now = 60_000;
  const stale = await balance("fixture");
  assert.equal(stale.state, "stale");
  assert.equal(stale.observedAt, first.observedAt);
  assert.equal(stale.balance, undefined);
  assert.deepEqual(await balance("foreign"), { state: "scope-unverified" });
  assert.equal(reads, 2);
  await writeFile(settings, "{}");
  assert.deepEqual(await balance("fixture"), { state: "scope-unverified" });
});

test("with the pilot instance retired, the built-in Codex account is read only when T3's effective config matches", async t => {
  const data = await scratch(t);
  const userdata = join(data, "userdata");
  await mkdir(userdata);
  await writeFile(join(userdata, "environment-id"), "fixture");
  await writeFile(join(data, "auth.json"), "synthetic");
  const settings = join(userdata, "settings.json");
  const pilot = { driver: "codex", config: { binaryPath: "/disposable/pilot-codex" } };
  const write = value => writeFile(settings, JSON.stringify(value));
  const binaries = [];
  const BUILTIN = { DESK_CODEX_CREDITS_BINARY: "/disposable/builtin-codex" };
  const reader = env => cachedCodexCreditBalance({
    env: { DESK_CODEX_CREDITS_T3_DATA: data, DESK_CODEX_CREDITS_HOME: data, ...env },
    read: async binary => { binaries.push(binary); return { state: "balance", balance: "7" }; },
  });
  // What T3 reports for an unmanaged host whose raw settings are `raw`.
  const defaults = (raw = {}) => ({ environment: { environmentId: "fixture" },
    settings: { providerInstances: raw.providerInstances ?? {} },
    providers: [{ instanceId: "codex", driver: "codex", enabled: true }, { instanceId: "claudeAgent", driver: "claudeAgent" }] });
  const unverified = { state: "scope-unverified" };

  // An enabled, qualified pilot instance still wins and needs no effective read.
  await write({ providerInstances: { "pilot-codex-recall": pilot } });
  assert.equal((await reader(BUILTIN)("fixture", undefined, () => assert.fail("pilot path reads raw settings only"))).balance, "7");
  // An enabled but unqualified pilot instance is never bypassed by the fallback.
  await write({ providerInstances: { "pilot-codex-recall": { ...pilot, environment: [{ name: "CODEX_HOME", value: "/elsewhere" }] } } });
  assert.deepEqual(await reader(BUILTIN)("fixture", undefined, async () => defaults()), unverified);

  // Retired (disabled) or absent: the built-in provider, with an absolute operator-named binary
  // and a matching effective configuration.
  for (const raw of [{ providerInstances: { "pilot-codex-recall": { ...pilot, enabled: false } } }, {}]) {
    await write(raw);
    assert.equal((await reader(BUILTIN)("fixture", undefined, async () => defaults(raw))).balance, "7");
    assert.deepEqual(await reader({})("fixture", undefined, async () => defaults(raw)), unverified);
    assert.deepEqual(await reader({ DESK_CODEX_CREDITS_BINARY: "codex" })("fixture", undefined, async () => defaults(raw)), unverified);
    // Fail closed when the effective configuration cannot be read at all.
    assert.deepEqual(await reader(BUILTIN)("fixture"), unverified);
    assert.deepEqual(await reader(BUILTIN)("fixture", undefined, async () => { throw new Error("T3 unavailable"); }), unverified);
    assert.deepEqual(await reader(BUILTIN)("fixture", undefined, async () => null), unverified);
  }

  // Managed policy regression. Raw settings stay empty: an administrator's policy is laid over the
  // effective settings only. A locked CODEX_HOME pin materialises an effective `codex` instance
  // and reports a policy summary; either sign alone refuses, since the pinned profile is not the
  // desk's configured one.
  await write({});
  const pinned = { driver: "codex", environment: [{ name: "CODEX_HOME", value: "/policy/profile-b", sensitive: false }] };
  const policy = { organization: "Example Corp", lockedSettings: ["providerInstances.codex.environment"] };
  const managedCases = [
    { ...defaults(), settings: { providerInstances: { codex: pinned } }, managedPolicy: policy },
    { ...defaults(), settings: { providerInstances: { codex: pinned } } },
    { ...defaults(), managedPolicy: policy },
    { ...defaults(), managedPolicy: { organization: "Example Corp", lockedSettings: [] } },
  ];
  for (const effective of managedCases)
    assert.deepEqual(await reader(BUILTIN)("fixture", undefined, async () => effective), unverified);

  // Other effective mismatches also refuse: a different environment, an effective pilot instance
  // still enabled, the built-in provider missing, disabled, duplicated or of another driver, and
  // malformed shapes.
  const mismatches = [
    { ...defaults(), environment: { environmentId: "foreign" } },
    { ...defaults(), settings: { providerInstances: { "pilot-codex-recall": pilot } } },
    { ...defaults(), providers: [] },
    { ...defaults(), providers: [{ instanceId: "codex", driver: "codex", enabled: false }] },
    // `enabled` must be an affirmative boolean true: absent and malformed values refuse.
    { ...defaults(), providers: [{ instanceId: "codex", driver: "codex" }] },
    { ...defaults(), providers: [{ instanceId: "codex", driver: "codex", enabled: null }] },
    { ...defaults(), providers: [{ instanceId: "codex", driver: "codex", enabled: "true" }] },
    { ...defaults(), providers: [{ instanceId: "codex", driver: "codex", enabled: 1 }] },
    { ...defaults(), providers: [{ instanceId: "codex", driver: "codex", enabled: {} }] },
    { ...defaults(), providers: [null, { instanceId: "codex", driver: "codex", enabled: true }, { instanceId: "codex", driver: "codex", enabled: true }] },
    { ...defaults(), providers: [{ instanceId: "codex", driver: "opencode" }] },
    { ...defaults(), providers: [{ instanceId: "codex", driver: "codex", enabled: true }, { instanceId: "codex", driver: "codex", enabled: true }] },
    { ...defaults(), providers: undefined },
    { ...defaults(), settings: {} },
    { ...defaults(), settings: { providerInstances: [] } },
    {},
  ];
  for (const effective of mismatches)
    assert.deepEqual(await reader(BUILTIN)("fixture", undefined, async () => effective), unverified);

  // A raw settings override of the built-in provider is not qualified, whatever T3 reports.
  await write({ providerInstances: { codex: { driver: "codex", config: { binaryPath: "/other/codex" } } } });
  assert.deepEqual(await reader(BUILTIN)("fixture", undefined, async () => defaults()), unverified);
  await write({ providers: { codex: { binaryPath: "/other/codex" } } });
  assert.deepEqual(await reader(BUILTIN)("fixture", undefined, async () => defaults()), unverified);
  assert.deepEqual(binaries, ["/disposable/pilot-codex", "/disposable/builtin-codex", "/disposable/builtin-codex"]);
});

test("a policy applied while a built-in balance is cached withdraws it", async t => {
  const data = await scratch(t);
  const userdata = join(data, "userdata");
  await mkdir(userdata);
  await writeFile(join(userdata, "environment-id"), "fixture");
  await writeFile(join(data, "auth.json"), "synthetic");
  await writeFile(join(userdata, "settings.json"), "{}");
  let managed = false, reads = 0;
  const effective = async () => ({ environment: { environmentId: "fixture" }, settings: { providerInstances: {} },
    providers: [{ instanceId: "codex", driver: "codex", enabled: true }], ...(managed ? { managedPolicy: { organization: "Example Corp", lockedSettings: [] } } : {}) });
  const balance = cachedCodexCreditBalance({
    env: { DESK_CODEX_CREDITS_T3_DATA: data, DESK_CODEX_CREDITS_HOME: data, DESK_CODEX_CREDITS_BINARY: "/disposable/builtin-codex" },
    now: () => 0, read: async () => { reads++; return { state: "balance", balance: "9" }; },
  });
  assert.equal((await balance("fixture", undefined, effective)).balance, "9");
  managed = true;
  assert.deepEqual(await balance("fixture", undefined, effective), { state: "scope-unverified" });
  assert.equal(reads, 1, "the cached value is not served once the policy appears");
});

test("profile switches and in-place sign-in changes cannot use previous balances", async t => {
  const data = await scratch(t);
  const userdata = join(data, "userdata"), a = join(data, "a"), b = join(data, "b");
  for (const dir of [userdata, a, b]) await mkdir(dir);
  for (const dir of [a, b]) await writeFile(join(dir, "auth.json"), "synthetic");
  const home = join(data, "profile");
  await symlink(a, home);
  await writeFile(join(userdata, "environment-id"), "fixture");
  await writeFile(join(userdata, "settings.json"), JSON.stringify({ providerInstances: {
    "pilot-codex-recall": { driver: "codex", config: { binaryPath: "/disposable/codex" } },
  } }));
  let reads = 0, hold, started;
  const reading = new Promise(resolve => { started = resolve; });
  const paused = new Promise(resolve => { hold = resolve; });
  let time = 0;
  const balance = cachedCodexCreditBalance({
    env: { DESK_CODEX_CREDITS_T3_DATA: data, DESK_CODEX_CREDITS_HOME: home },
    now: () => time,
    read: async (_binary, profile) => {
      assert.ok(profile === a || profile === b, "probe must use a canonical profile path");
      if (++reads === 4) { started(); await paused; }
      return { state: "balance", balance: String(reads) };
    },
  });
  assert.equal((await balance("fixture")).balance, "1");
  await unlink(home);
  await symlink(b, home);
  assert.equal((await balance("fixture")).balance, "2");
  await writeFile(join(b, "next-auth"), "synthetic replacement");
  await rename(join(b, "next-auth"), join(b, "auth.json"));
  assert.equal((await balance("fixture")).balance, "3");
  time = 60_001;
  const pending = balance("fixture");
  await reading;
  const coalesced = balance("fixture");
  await unlink(join(b, "auth.json"));
  hold();
  for (const result of await Promise.all([pending, coalesced]))
    assert.deepEqual(result, { state: "scope-unverified" });
});
