import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderIdentities, createEnvironmentProviderIdentities } from "../provider-identity.mjs";

test("environment projection, misses and in-flight refreshes remain separate", async () => {
  const late = Promise.withResolvers();
  const calls = [];
  const byEnvironment = createEnvironmentProviderIdentities({ request: async (cookie) => {
    calls.push(cookie);
    if (cookie === 'A-late') return late.promise;
    return { providerInstances: { shared: { driver: 'pi', displayName: cookie } } };
  } });
  await byEnvironment('A').read('A', ['shared', 'missing']);
  const old = byEnvironment('A').refresh('A-late', ['shared']);
  const fresh = await byEnvironment('B').read('B', ['shared', 'missing']);
  assert.equal(fresh.entries.shared.displayName, 'B');
  assert.deepEqual(calls, ['A', 'A-late', 'B']);
  late.resolve({ providerInstances: { shared: { driver: 'pi', displayName: 'A-late' } } });
  await old;
  assert.equal((await byEnvironment('B').read('B', ['shared'])).entries.shared.displayName, 'B');
  const refreshed = await byEnvironment('B').refresh('B-new', ['shared']);
  assert.equal(refreshed.entries.shared.displayName, 'B-new');
  assert.equal((await byEnvironment('A').read('A', ['shared'])).entries.shared.displayName, 'A-late');
  assert.throws(() => byEnvironment(''));
});

const settings = () => ({
  providerInstances: {
    "pilot-pi": {
      driver: "pi",
      displayName: "Pilot Pi",
      enabled: true,
      config: { binaryPath: "/home/hunter/.local/bin/pi" },
      environment: [{ name: "T3CODE_PI_PROBE_TIMEOUT_MS", value: "60000", sensitive: false }],
    },
    "pilot-codex-recall": {
      driver: "codex",
      displayName: "Codex with Sheep Recall",
      enabled: true,
      config: { binaryPath: "/home/hunter/.local/share/t3shepard/bin/codex" },
    },
    "pilot-opencode": { driver: "opencode", displayName: "Pilot OpenCode", enabled: false },
  },
  secretProviders: { vault: { kind: "command", config: { command: "pass show t3" } } },
  otherSetting: { anything: true },
});

function newIdentities(t, respond = () => settings()) {
  const requests = [];
  const identities = createProviderIdentities({
    request: async (cookie) => {
      requests.push(cookie);
      const next = respond(requests.length);
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { identities, requests };
}

test("the projection keeps only id, driver and displayName for referenced instances", async (t) => {
  const { identities } = newIdentities(t);
  const { entries } = await identities.read("cookie=1", ["pilot-pi", "pilot-codex-recall"]);
  assert.deepEqual(entries, {
    "pilot-pi": { id: "pilot-pi", driver: "pi", displayName: "Pilot Pi" },
    "pilot-codex-recall": {
      id: "pilot-codex-recall",
      driver: "codex",
      displayName: "Codex with Sheep Recall",
    },
  });
  const shipped = JSON.stringify(entries);
  for (const leak of ["binaryPath", "T3CODE_PI", "secretProviders", "otherSetting", "pilot-opencode"])
    assert.ok(!shipped.includes(leak), "projection must not carry " + leak);
});

test("a cached projection serves the shell's instances without another settings read", async (t) => {
  const { identities, requests } = newIdentities(t);
  await identities.read("cookie=1", ["pilot-pi"]);
  const second = await identities.read("cookie=1", ["pilot-pi", "pilot-codex-recall"]);
  assert.equal(requests.length, 1, "one settings read serves both calls");
  assert.equal(second.entries["pilot-codex-recall"].driver, "codex");
});

test("an instance the shell names but the cache lacks forces exactly one re-projection", async (t) => {
  let extra = false;
  const { identities, requests } = newIdentities(t, () => {
    const base = settings();
    if (extra) base.providerInstances["claudeAgent"] = { driver: "claude", displayName: "Claude" };
    return base;
  });
  await identities.read("cookie=1", ["pilot-pi"]);
  extra = true;
  const { entries } = await identities.read("cookie=1", ["pilot-pi", "claudeAgent"]);
  assert.equal(requests.length, 2);
  assert.equal(entries.claudeAgent.driver, "claude");
});

test("a failed refresh keeps the previous names and reports the error", async (t) => {
  const { identities } = newIdentities(t, (count) => {
    if (count === 1) return settings();
    return new Error("T3 settings are unavailable.");
  });
  const first = await identities.read("cookie=1", ["pilot-pi"]);
  const failed = await identities.refresh("cookie=1", ["pilot-pi"]);
  assert.equal(failed.entries["pilot-pi"].displayName, "Pilot Pi", "previous names survive");
  assert.equal(failed.error, "T3 settings are unavailable.");
  assert.equal(failed.checkedAt, first.checkedAt, "the checked time stays the last successful read");
});

test("an explicit refresh asks T3 again even when the cache covers the instances", async (t) => {
  let display = "Pilot Pi";
  const { identities, requests } = newIdentities(t, () => {
    const base = settings();
    base.providerInstances["pilot-pi"].displayName = display;
    return base;
  });
  await identities.read("cookie=1", ["pilot-pi"]);
  display = "Pilot Pi (renamed)";
  const refreshed = await identities.refresh("cookie=1", ["pilot-pi"]);
  assert.equal(requests.length, 2);
  assert.equal(refreshed.entries["pilot-pi"].displayName, "Pilot Pi (renamed)");
});

test("an instance missing from the cache is reported as absent, not guessed", async (t) => {
  const { identities } = newIdentities(t);
  const { entries } = await identities.read("cookie=1", ["ghost-instance"]);
  assert.deepEqual(entries, {});
});

test("an instance settings never lists is attempted once across repeated bootstraps", async (t) => {
  const { identities, requests } = newIdentities(t);
  for (let boot = 0; boot < 4; boot++)
    await identities.read("cookie=1", ["pilot-pi", "deleted-instance"]);
  assert.equal(requests.length, 1, "one settings read for four bootstraps");
  const last = await identities.read("cookie=1", ["pilot-pi", "deleted-instance"]);
  assert.equal(last.entries["pilot-pi"].displayName, "Pilot Pi");
  assert.equal(last.entries["deleted-instance"], undefined, "still absent, still not guessed");
});

test("a fixed instance is picked up by an explicit refresh after an absent attempt", async (t) => {
  let known = false;
  const { identities, requests } = newIdentities(t, () => {
    const base = settings();
    if (known) base.providerInstances["deleted-instance"] = { driver: "pi", displayName: "Restored" };
    return base;
  });
  await identities.read("cookie=1", ["deleted-instance"]);
  await identities.read("cookie=1", ["deleted-instance"]);
  assert.equal(requests.length, 1, "the absent attempt is not retried implicitly");
  known = true;
  const refreshed = await identities.refresh("cookie=1", ["deleted-instance"]);
  assert.equal(requests.length, 2);
  assert.equal(refreshed.entries["deleted-instance"].displayName, "Restored");
});

test("a failed read does not mark a new id as attempted, and the next bootstrap retries it", async (t) => {
  let fail = false;
  let known = false;
  const { identities, requests } = newIdentities(t, () => {
    if (fail) return new Error("T3 settings are unavailable.");
    const base = settings();
    if (known) base.providerInstances["claudeAgent"] = { driver: "claude", displayName: "Claude" };
    return base;
  });
  await identities.read("cookie=1", ["pilot-pi"]);
  fail = true;
  const failed = await identities.refresh("cookie=1", ["claudeAgent"]);
  assert.equal(failed.error, "T3 settings are unavailable.");
  assert.ok(
    !identities.current().attempted.has("claudeAgent"),
    "a failed read must not record the id as attempted",
  );
  // The next bootstrap must try again rather than serve cache for an unresolvable id.
  fail = false;
  known = true;
  const resolved = await identities.read("cookie=1", ["pilot-pi", "claudeAgent"]);
  assert.equal(requests.length, 3, "the unknown id was retried after the failure");
  assert.equal(resolved.entries.claudeAgent.displayName, "Claude");
});
