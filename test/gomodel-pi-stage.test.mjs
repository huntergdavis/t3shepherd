import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPiStage, verifyStoppedPiSettings } from "../lib/gomodel-pi-stage.mjs";

const sha = data => createHash("sha256").update(data).digest("hex");

async function fixture(t, edit = () => {}, upstream = () => ({ attempted: false }), routedProgress, exerciseOverride, closeOverride) {
  const root = await mkdtemp(join(tmpdir(), "pi-approved-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const epoch = "epoch";
  const approvalId = "approval";
  const runPath = join(root, "run-" + epoch);
  await mkdir(runPath, { mode: 0o700 });
  const save = (path, content, mode = 0o600) => writeFile(path, content, { mode });
  const artifacts = {};
  const pins = {};
  for (const role of ["t3", "node", "pi", "gateway"]) {
    artifacts[role] = join(root, role);
    await save(artifacts[role], role, 0o700);
    pins[role] = sha(role);
  }
  const adapterPath = join(root, "site-binding.mjs");
  const configuration = join(runPath, "configuration.json");
  const baseline = join(runPath, "baseline.json");
  for (const file of [adapterPath, configuration, baseline]) await save(file, "{}");
  const release = { revision: "revision", tree: "tree", pushCi: "123" };
  const now = Date.now();
  const plan = {
    version: 1, approvalId, epoch, host: "test", operator: "test", uid: process.getuid(), release: {...release},
    artifacts, pins: {...pins}, configuration, baseline,
    configurationSha256: sha("{}"), baselineSha256: sha("{}"), adapterSha256: sha("{}"),
    lane: { project: "example", role: "writer", cwd: root, environment: "env", thread: "thread",
      instance: "pilot-pi", provider: "pi", model: "shepherd/worker", mappedModel: "mapped", mappedProvider: "openai" },
    budget: { turns: 1, bypass: 1, restore: 1, uploadBytes: 128, outputTokens: 16, totalTokens: 128 },
    window: { notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 30_000).toISOString() },
    denials: ["missing-bearer", "wrong-model", "wrong-endpoint", "wrong-lane"],
  };
  await edit(plan);
  const inode = async path => { const { dev, ino } = await stat(path); return dev + ":" + ino; };
  await save(join(runPath, "launch.json"), JSON.stringify(plan));
  await save(join(root, "approval-" + approvalId + ".json"), JSON.stringify({
    decision: "approved", purpose: "pi-stage", id: approvalId, epoch, planSha256: sha(JSON.stringify(plan)),
    custody: await inode(root), run: await inode(runPath),
  }));
  let starts = 0, stops = 0, permits = 0, observations = 0;
  const run = () => runPiStage({
    root, runPath, approvalId, epoch, release, pins, adapterPath, operator: plan.operator, host: plan.host, uid: plan.uid,
    loadAdapter: async () => async ({ admit, reportSubstage, reportDirectMarker }) => {
      starts++;
      return {
        async exercise() {
          if (exerciseOverride) return exerciseOverride(reportSubstage, reportDirectMarker);
          reportSubstage(routedProgress ? "routed completion" : "denial probes");
          reportSubstage("/private/credential");
          const observe = () => { observations++; };
          const request = value => Buffer.from(JSON.stringify(value));
          const { signal } = new AbortController();
          for (const body of [
            request({ model: plan.lane.model, stream: true, max_tokens: 17 }),
            request({ model: plan.lane.model, stream: true }),
            request({ model: plan.lane.model, stream: true, max_tokens: 8, max_completion_tokens: 8 }),
            request({ model: plan.lane.model, stream: true, max_tokens: 8, MAX_TOKENS: 17 }),
            request({ model: "outside", stream: true, max_tokens: 16 }),
            request({ model: plan.lane.model, stream: true, max_tokens: 16, extra: "x".repeat(128) }),
          ]) if (await admit(body, observe, signal)) permits++;
          throw new Error("synthetic exercise failure");
        },
        upstream,
        progress: routedProgress && (() => routedProgress({ admit, plan, stops })),
        async close() { stops++; closeOverride?.(reportSubstage, reportDirectMarker); return true; },
      };
    },
  });
  return { run, spent: () => readFile(join(root, "spent-approval-" + approvalId)), counts: () => [starts, stops, permits, observations] };
}

test("competing Pi consumers spend once and failed exercise closes its adapter", async t => {
  const stage = await fixture(t);
  const results = await Promise.allSettled([stage.run(), stage.run()]);
  assert.equal(results.filter(row => row.status === "rejected").length, 1);
  const { value } = results.find(row => row.status === "fulfilled");
  assert.equal(value.result, "incomplete");
  assert.equal(value.cleanup, true);
  assert.deepEqual(value.diagnostic, {
    substage: "denial probes",
    upstream: { status: "not-reached", media: {
      fields: "not-reached", base: "not-reached", syntax: "not-reached",
    }, failure: "not-reached" },
  });
  assert.deepEqual(stage.counts(), [1, 1, 0, 0]);
  await assert.rejects(stage.run(), { code: "EEXIST" });
  await stage.spent();
});

test("incomplete Pi receipts whitelist upstream fields and omit error details", async t => {
  const stage = await fixture(t, undefined, () => ({
    attempted: true, status: 401, fields: "single", base: "other", syntax: "valid", failure: "status",
    subtype: "private media subtype",
    json: { shape: "object", keys: { error: true, detail: "private detail", "private header": true },
      body: "private body" },
    response: "private provider text", path: "/private/credential",
    error: { type: "authentication_error", code: "private response code", param: null, message: "private message" },
  }));
  const receipt = await stage.run();
  assert.deepEqual(receipt.diagnostic, { substage: "denial probes", upstream: {
    status: 401, media: { fields: "single", base: "other", syntax: "valid", subtype: "unavailable" }, failure: "status",
    json: { shape: "object", keys: { error: true } },
    error: { type: "authentication_error", code: "unknown", param: "unknown" },
  } });
  assert.doesNotMatch(JSON.stringify(receipt), /private|synthetic exercise failure/);
  assert.equal(receipt.cleanup, true);
  await assert.rejects(stage.run(), { code: "EEXIST" });
});

for (const [phase, checkpoint] of [["bypass", "marker-wait"], ["restore", "stopped-settings"]]) {
  test(`incomplete ${phase} receipt retains its sanitized checkpoint before cleanup`, async t => {
    const stage = await fixture(t, undefined, undefined, undefined, report => {
      report("bypass:traffic-fence");
      report(phase + ":" + checkpoint);
      report(phase + ":/private/path");
      throw new Error("private model and settings");
    }, report => report("restore:traffic-fence"));
    const receipt = await stage.run();
    assert.equal(receipt.result, "incomplete");
    assert.equal(receipt.cleanup, true);
    assert.equal(receipt.diagnostic.substage, phase);
    assert.equal(receipt.diagnostic.directCheckpoint, checkpoint);
    assert.doesNotMatch(JSON.stringify(receipt), /private/);
    assert.deepEqual(stage.counts(), [1, 1, 0, 0]);
    await assert.rejects(stage.run(), { code: "EEXIST" });
  });
}

for (const [phase, checkpoint, input, expected] of [
  ["bypass", "marker-wait", { marker: "timeout", observer: "run-unavailable",
    projection: "terminal", serverProcess: "exit-not-observed" },
  { marker: "timeout", observer: "run-unavailable", projection: "terminal", serverProcess: "exit-not-observed",
    publication: "unavailable", proof: "unavailable" }],
  ["restore", "marker-validation", { marker: "observed", publication: "published",
    observer: "published", proof: "refused", projection: "private-id", serverProcess: "private-pid" },
  { marker: "observed", publication: "published", observer: "published", proof: "refused",
    projection: "unavailable", serverProcess: "unavailable" }],
]) {
  test(`incomplete ${phase} receipt freezes marker observations before cleanup`, async t => {
    const stage = await fixture(t, undefined, undefined, undefined, (report, marker) => {
      report(phase + ":" + checkpoint);
      marker(phase, { ...input, dispatch: "acknowledged", path: "/private/path" });
      marker(phase === "bypass" ? "restore" : "bypass", { marker: "read-failed" });
      throw new Error("private failure");
    }, (_report, marker) => marker(phase, { marker: "aborted", serverProcess: "exited" }));
    const receipt = await stage.run();
    assert.equal(receipt.result, "incomplete");
    assert.equal(receipt.cleanup, true);
    assert.equal(receipt.diagnostic.directCheckpoint, checkpoint);
    assert.deepEqual(receipt.diagnostic.directMarker, { ...expected, dispatch: "acknowledged" });
    assert.doesNotMatch(JSON.stringify(receipt), /private/);
    assert.deepEqual(stage.counts(), [1, 1, 0, 0]);
  });
}

test("routed progress distinguishes zero traffic from unavailable observations before cleanup", async t => {
  const stage = await fixture(t, undefined, undefined, async () => ({
    site: { readyPublished: true, shimRequests: 0, bridgeRequests: -1, gatewayIngressEvents: 999,
      nativeTerminal: "not-observed", gatewayStatus: 600, extra: "private response",
      gatewayObservation: "missing-usage", completionReceipt: "missing", firstDeltaReceipt: "private error",
      gatewayStream: { visible: false, reasoning: true, tool: false, emptyDelta: false, usage: false, finish: "private finish" },
      observerDecision: "no-text-delta" },
    relay: { granted: false, forwardReceived: false, attempted: false, streamOpened: false, bodyObserved: false, completed: false },
  }));
  const receipt = await stage.run();
  assert.deepEqual(receipt.diagnostic.routedProgress, {
    site: { readyPublished: true, shimRequests: 0, gatewayIngressEvents: 255, gatewayStatus: null,
      gatewayCleanEof: null, gatewayObservation: "missing-usage",
      gatewayStream: { visible: false, reasoning: true, tool: false, emptyDelta: false, usage: false, finish: null },
      observerDecision: "no-text-delta", bridgeRequests: null, nativeTerminal: "not-observed",
      completionRead: null, firstDeltaRead: null, completionReceipt: "missing", firstDeltaReceipt: null,
      receiptJoin: null, usageRowObserved: null },
    relay: { granted: false, forwardReceived: false, attempted: false, egressEntered: null,
      transportStarted: null, tlsConnected: null, streamOpened: false, bodyObserved: false, completed: false, stream: null, request: null },
  });
  assert.doesNotMatch(JSON.stringify(receipt), /private|synthetic exercise failure/);
  assert.equal(receipt.cleanup, true);
  await assert.rejects(stage.run(), { code: "EEXIST" });
});

test("routed failure seals admission before the snapshot and cleans up afterward", async t => {
  let snapshot;
  const stage = await fixture(t, undefined, undefined, async ({ admit, plan, stops }) => {
    const body = Buffer.from(JSON.stringify({ model: plan.lane.model, stream: true, max_tokens: 8 }));
    let nativeChecks = 0;
    const accepted = await admit(body, () => { nativeChecks++; }, new AbortController().signal);
    snapshot = { stops, nativeChecks, accepted };
    return { site: { shimRequests: 0, gatewayStream: { usage: true, usageCounts: { prompt_tokens: 999 } } },
      relay: { stream: { usage: true, finish: "length", usageCounts: {
        prompt_tokens: 1_048_577, completion_tokens: 16, total_tokens: 54,
        completion_tokens_details: { reasoning_tokens: 0, source: "private details" },
        id: "private identifier",
      } } } };
  });
  const receipt = await stage.run();
  assert.deepEqual(snapshot, { stops: 0, nativeChecks: 0, accepted: false });
  assert.equal(receipt.diagnostic.routedProgress.site.shimRequests, 0);
  assert.equal(receipt.diagnostic.routedProgress.site.gatewayStream.usageCounts, undefined);
  assert.deepEqual(receipt.diagnostic.routedProgress.relay.stream.usageCounts, {
    completion_tokens: 16, completion_tokens_details: { reasoning_tokens: 0 },
  });
  assert.doesNotMatch(JSON.stringify(receipt), /private|total_tokens|prompt_tokens/);
  assert.equal(receipt.result, "incomplete");
  assert.equal(receipt.cleanup, true);
  assert.deepEqual(stage.counts(), [1, 1, 0, 0]);
});

for (const [label, edit] of [
  ["release mismatch", plan => { plan.release.tree = "wrong"; }],
  ["artifact digest mismatch", plan => writeFile(plan.artifacts.pi, "wrong")],
  ["expired decision", plan => { plan.window = { notBefore: new Date(0).toISOString(), deadline: new Date(1).toISOString() }; }],
]) {
  test("Pi refuses " + label + " before spending or starting", async t => {
    const stage = await fixture(t, edit);
    await assert.rejects(stage.run());
    await assert.rejects(stage.spent(), { code: "ENOENT" });
    assert.deepEqual(stage.counts(), [0, 0, 0, 0]);
  });
}

const approvedReadback = {
  projectSettingsOverrides: { example: { defaultModelSelection: { instanceId: "pilot-pi", model: "saved/direct" } } },
  providerInstances: {
    "pilot-pi": { driver: "pi", displayName: "Pilot Pi", enabled: true, usageAccess: "denied",
      environment: [{ name: "PI_CODING_AGENT_DIR", value: "/synthetic/direct", sensitive: false }],
      config: { binaryPath: "/stock/pi", launchArgs: "--offline" } },
    other: { driver: "pi", displayName: "Other", enabled: false, usageAccess: "denied" },
  },
};

test("stopped readback accepts exact stock defaults and reports the observed digest", () => {
  const stopped = { ...structuredClone(approvedReadback), projectSettingsFolded: true, idleCompaction: "onReturn" };
  const observedDigest = sha(JSON.stringify(stopped));
  assert.notEqual(observedDigest, sha(JSON.stringify(approvedReadback)));
  assert.equal(verifyStoppedPiSettings(approvedReadback, stopped), observedDigest);
  assert.equal(verifyStoppedPiSettings(approvedReadback, approvedReadback), sha(JSON.stringify(approvedReadback)));
});

for (const [label, mutate] of [
  ["disabled Pilot Pi despite its unchanged config", settings => { settings.providerInstances["pilot-pi"].enabled = false; }],
  ["altered saved environment", settings => { settings.providerInstances["pilot-pi"].environment[0].value = "/synthetic/staged"; }],
  ["altered launch flags", settings => { settings.providerInstances["pilot-pi"].config.launchArgs = "--other"; }],
  ["altered other provider", settings => { settings.providerInstances.other.enabled = true; }],
  ["altered project default", settings => { settings.projectSettingsOverrides.example.defaultModelSelection.model = "other"; }],
  ["unapproved server default", settings => { settings.defaultModelSelection = { instanceId: "pilot-pi", model: "other" }; }],
  ["unexpected stock default value", settings => { settings.idleCompaction = "off"; }],
]) {
  test("stopped readback rejects " + label, () => {
    const stopped = structuredClone(approvedReadback);
    mutate(stopped);
    assert.throws(() => verifyStoppedPiSettings(approvedReadback, stopped), /pi_stage_refused/);
  });
}

test("an explicit approved default value cannot disappear from stopped settings", () => {
  assert.throws(() => verifyStoppedPiSettings({ ...approvedReadback, projectSettingsFolded: true }, approvedReadback),
    /pi_stage_refused/);
});

test("wire refusal publishes late EOF reason after wrong-lane control", async t => {
  const { readPiGatewayWire } = await import("../scripts/gomodel-pi-native-site.mjs");
  const routed = { nativeTerminal: "completed", completionRead: true, firstDeltaRead: true,
    receiptJoin: "matched", usageRowObserved: true, shimRequests: 1,
    gatewayStatus: 200, gatewayObservation: "reading" };
  let progressCalls = 0;
  const stage = await fixture(t, undefined, undefined, () => {
    progressCalls++;
    return { site: routed };
  }, reportSubstage => {
    reportSubstage("routed completion");
    reportSubstage("wrong-lane control");
    readPiGatewayWire({
      progress: () => ({ gatewayStatus: 200, gatewayCleanEof: false, gatewayObservation: "missing-done" }),
      wire() { throw new Error("pi_native_gateway_refused"); },
    }, routed);
  });
  const receipt = await stage.run();
  assert.equal(receipt.cleanup, true);
  assert.equal(receipt.diagnostic.substage, "wrong-lane control");
  assert.equal(routed.gatewayObservation, "missing-done");
  assert.deepEqual({ progressCalls, publicReason: receipt.diagnostic.routedProgress?.site.gatewayObservation },
    { progressCalls: 1, publicReason: "missing-done" });
});
test("successful exercise must not attach a restore checkpoint to admission-check failure", async t => {
  const stage = await fixture(t, undefined, undefined, undefined, report => {
    report("restore:traffic-fence");
    return {};
  });
  const receipt = await stage.run();
  assert.deepEqual(
    [receipt.result, receipt.diagnostic.substage, receipt.diagnostic.directCheckpoint],
    ["incomplete", "admission-check", undefined],
  );
});
