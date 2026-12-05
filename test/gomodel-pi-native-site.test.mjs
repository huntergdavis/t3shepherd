import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import observePi from "./fixtures/gomodel-pi-replay-observer.mjs";
import { publish } from "./fixtures/gomodel-pi-cold-start-extension.mjs";
import { piRoutedProgress } from "../lib/gomodel-pi-diagnostics.mjs";
import { watchPiGatewayResponse } from "../scripts/gomodel-pi-native-gateway.mjs";
import { observePiUsageRows, readPiGatewayWire, readPiTurnReceipt, removePiSessionFiles, scopedPiSession } from "../scripts/gomodel-pi-native-site.mjs";

test("Pi usage polling records duplicate rows before refusing qualification", () => {
  const milestones = { usageRowObserved: false };
  assert.throws(() => observePiUsageRows([{}, {}], milestones), { message: "pi_native_site_refused" });
  assert.equal(milestones.usageRowObserved, true);
});

test("Pi usage polling keeps waiting when no rows are observed", () => {
  const milestones = { usageRowObserved: false };
  assert.equal(observePiUsageRows([], milestones), false);
  assert.equal(milestones.usageRowObserved, false);
  assert.equal(observePiUsageRows([{}], milestones), true);
  assert.equal(milestones.usageRowObserved, true);
});

test("Pi preserves a late gateway EOF refusal after native receipts and usage are observed", () => {
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200, complete: true, headers: { "content-type": "text/event-stream" },
  });
  const observation = watchPiGatewayResponse(response);
  const refusal = new Error("pi_native_gateway_refused");
  const gateway = {
    progress: () => ({ gatewayStatus: observation.status, gatewayCleanEof: observation.cleanEof,
      gatewayObservation: observation.state }),
    wire() { throw refusal; },
  };
  const routed = {
    nativeTerminal: "completed", completionRead: true, firstDeltaRead: true,
    completionReceipt: "read", firstDeltaReceipt: "read", receiptJoin: "matched",
    shimRequests: 1, bridgeRequests: 1, gatewayIngressEvents: 3,
    ...gateway.progress(),
  };
  assert.equal(observePiUsageRows([{}], routed), true);
  const before = piRoutedProgress(routed).site;
  assert.equal(before.gatewayObservation, "reading");
  response.emit("end");
  assert.throws(() => readPiGatewayWire(gateway, routed), error => error === refusal);
  assert.deepEqual(piRoutedProgress(routed).site, {
    ...before, gatewayCleanEof: false, gatewayObservation: "missing-done",
  });
});

test("native session binding accepts only the current waiting receipt", () => {
  const request = { requestId: "request", runId: "run", threadId: "thread", environmentId: "environment", pid: 42 };
  const sessionId = "019524cc-6c31-7000-8000-0123456789ab";
  assert.equal(scopedPiSession({ request: { ...request }, sessionId }, request), sessionId);
  for (const field of Object.keys(request)) {
    assert.throws(() => scopedPiSession({ request: { ...request, [field]: "other" }, sessionId }, request),
      { message: "pi_native_site_refused" });
  }
  for (const malformed of [undefined, "", sessionId + "\n", "x".repeat(1000)]) {
    assert.throws(() => scopedPiSession({ request, sessionId: malformed }, request),
      { message: "pi_native_site_refused" });
  }
  assert.throws(() => scopedPiSession(undefined, request), { message: "pi_native_site_refused" });
});

test("failed publication removes its private pending file", async t => {
  const profile = await mkdtemp(join(tmpdir(), "pi-session-publish-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const name = "route-session.json";
  const destination = join(profile, name);
  await mkdir(destination);

  const sessionId = "019524cc-6c31-7000-8000-0123456789ab";
  await assert.rejects(publish(destination, { sessionId }), { code: "EISDIR" });
  assert.deepEqual(await readdir(profile), [name]);

  const error = new Error("synthetic write preparation failed");
  await assert.rejects(publish(destination, { toJSON() { throw error; } }), error);
  assert.deepEqual(await readdir(profile), [name]);
});

test("native teardown sweeps only its session handoff files", async t => {
  const profile = await mkdtemp(join(tmpdir(), "pi-session-cleanup-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const name = "route-session.json";
  const pending = name + ".639b2ed3-b138-421c-849c-d246f71bd93f";
  const directory = name + ".103c4645-5cb0-446b-8c66-e5effd66adb2";
  const unrelated = [name + ".backup", pending + "\n", "settings.json"];
  for (const file of [name, pending, ...unrelated]) await writeFile(join(profile, file), "synthetic");
  await mkdir(join(profile, directory));
  await writeFile(join(profile, directory, "keep"), "synthetic");

  await removePiSessionFiles(profile);
  await removePiSessionFiles(profile);
  assert.deepEqual((await readdir(profile)).sort(), [...unrelated, directory].sort());
  assert.deepEqual(await readdir(join(profile, directory)), ["keep"]);

  const alias = join(profile, "alias");
  await symlink(profile, alias);
  await assert.rejects(removePiSessionFiles(alias), { message: "pi_native_site_refused" });
});

test("a terminal projection can precede receipt publication without implying invalid JSON", async t => {
  const profile = await mkdtemp(join(tmpdir(), "pi-turn-receipt-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const completion = join(profile, "completion.json");
  const states = [];
  const mark = state => states.push(state);
  await assert.rejects(readPiTurnReceipt(completion, mark), { code: "ENOENT" });
  await writeFile(completion, "private malformed JSON");
  await assert.rejects(readPiTurnReceipt(completion, mark), SyntaxError);
  await writeFile(completion, JSON.stringify({ request: "synthetic" }));
  assert.deepEqual(await readPiTurnReceipt(completion, mark), { request: "synthetic" });
  assert.deepEqual(states, ["missing", "invalid-json", "read"]);
});

test("native observer reports refusal without writing a completion", async t => {
  const profile = await mkdtemp(join(tmpdir(), "pi-observer-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  t.after(async () => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    await rm(profile, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = profile;
  const handlers = {};
  observePi({ on(name, handler) { handlers[name] = handler; } });
  const decision = () => readFile(join(profile, "terminal-observer.json"), "utf8").then(JSON.parse);
  const message = { role: "assistant", provider: "gomodel", content: [{ type: "thinking", thinking: "private reasoning" }] };
  await assert.rejects(decision(), { code: "ENOENT" });
  await handlers.message_end({ message: { ...message, stopReason: "length" } });
  assert.equal(await decision(), "non-stop");
  await assert.rejects(handlers.message_end({ message: { ...message, stopReason: "stop" } }), /recorded text/);
  assert.equal(await decision(), "no-text-delta");
  assert.deepEqual(await readdir(profile), ["terminal-observer.json"]);
});

test("ending marker observation releases an unanswered native RPC timer", async () => {
  const nativeT3 = new URL("../scripts/gomodel-pi-native-t3.mjs", import.meta.url);
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { rpcClient } from ${JSON.stringify(nativeT3.href)};
    const socket = new EventTarget();
    let sent = 0;
    socket.send = () => { sent++; };
    const advisory = new AbortController();
    const pending = rpcClient(socket)("orchestration.getThreadProjection", {}, undefined, advisory.signal);
    assert.equal(sent, 1);
    advisory.abort();
    await assert.rejects(pending, { name: "AbortError" });
  `], { timeout: 10_000 });
});
