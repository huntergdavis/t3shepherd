import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { test } from "node:test";
import { bindWorker, interruptRun, joinLegacyTranscript, managedChild, nativeRpc, transcriptIdentity } from "../scripts/gomodel-claude-site-binding.mjs";
import { rpcClient } from "../scripts/gomodel-pi-native-t3.mjs";

for (const t3Shutdown of [false, true]) {
  const server = t3Shutdown ? "T3" : "gateway";
  test(server + " refuses externally signalled child that has already closed", async () => {
    const { child, stop } = managedChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      process.cwd(), {}, { t3Shutdown });
    await once(child, "spawn");
    const closed = once(child, "close");
    assert.equal(child.kill("SIGTERM"), true);
    assert.deepEqual(await closed, [null, "SIGTERM"]);
    await assert.rejects(stop(), /claude_site_refused/);
  });

  test(server + " requires a requested shutdown and closure", async () => {
    const { child, stop } = managedChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      process.cwd(), {}, { t3Shutdown });
    await once(child, "spawn");
    const closed = once(child, "close");
    await stop();
    assert.deepEqual(await closed, [null, "SIGTERM"]);
  });
}

for (const terminal of ["completed", "failed", "interrupted"]) {
  test("stop reconciles the exact run across interruption races: " + terminal, async () => {
    for (const race of ["before", "after", "rejected"]) {
      const calls = [];
      let run = { id: "approved-control", status: "running" };
      const finish = () => { run = { ...run, status: terminal, completedAt: "now" }; };
      if (race === "before") finish();
      const native = { async rpc(method, input) {
        assert.equal(input.threadId, "approved-thread");
        if (method === "orchestration.getThreadProjection") return { runs: [run] };
        assert.equal(method, "orchestration.dispatchCommand");
        assert.equal(input.type, "run.interrupt");
        calls.push(input.runId);
        finish();
        if (race === "rejected") throw new Error("synthetic already terminal");
      } };
      const result = interruptRun(native, "approved-thread", "approved-control");
      await result;
      assert.deepEqual(calls, race === "before" ? [] : ["approved-control"]);
    }
  });
}

test("routed Claude accepts prompts above the former UTF-16 limit", async () => {
  const plan = { lane: { project: "fixture", role: "writer", thread: "stage", model: "claude-sonnet-4-6",
    scope: "/projects/fixture/roles/writer" } };
  const site = { gatewayPort: 32819, directThread: "direct", outsideModel: "claude-opus-4-6",
    prompts: ["x".repeat(4097), "synthetic"] };
  // The probe stops at settings readback. It never starts any listener.
  const config = { site, tmp: "/dev/null", settings: "/dev/null/nonexistent-settings" };
  await assert.rejects(bindWorker({ plan, config }), { code: "ENOTDIR" });
  await assert.rejects(bindWorker({ plan, config: { ...config, site: { ...site, prompts: ["", "synthetic"] } } }),
    /claude_site_refused/);
});

test("already closed RPC sockets refuse before attempting either cleanup send", async () => {
  const socket = Object.assign(new EventTarget(), { readyState: WebSocket.CLOSED,
    send() { assert.fail("send on closed socket"); } });
  await assert.rejects(rpcClient(socket)("orchestration.getThreadProjection", {}, null), /Native T3 RPC disconnected/);
  await assert.rejects(nativeRpc(socket)("orchestration.getThreadProjection", {}), /claude_site_refused/);
});

test("legacy transcript join uses the projected snapshot UUID and the actual text item index", async t => {
  const profile = await mkdtemp(join(tmpdir(), "claude-legacy-join-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  await mkdir(join(profile, "projects"));
  const snapshot = (uuid, requestId) => JSON.stringify({
    type: "assistant", uuid, requestId, sessionId: "synthetic-session", message: { id: "synthetic-message" },
  });
  await writeFile(join(profile, "projects", "synthetic.jsonl"),
    [snapshot("previous", "other"), snapshot("previous", "request"),
      snapshot("projected", "request"), snapshot("projected", "request")].join("\n"));
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE orchestration_v2_projection_turn_items
      (turn_item_id TEXT, thread_id TEXT, run_id TEXT, provider_turn_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_turns
      (thread_id TEXT, provider_turn_id TEXT, run_attempt_id TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('item', 'thread', 'run', 'turn', '{"nativeItemRef":{"nativeId":"synthetic-message:text:3"}}');
    INSERT INTO orchestration_v2_projection_provider_turns VALUES
      ('thread', 'turn', 'attempt', '{"nativeTurnRef":{"nativeId":"projected"}}');
  `);
  const scope = { threadId: "thread", runId: "run", attemptId: "attempt", itemId: "item",
    providerTurnId: "turn", messageId: "synthetic-message", requestId: "request" };
  assert.deepEqual(await joinLegacyTranscript(db, profile, scope), ["synthetic-session", "projected"]);
  await assert.rejects(joinLegacyTranscript(db, profile, { ...scope, attemptId: "other" }), /claude_site_refused/);
  await assert.rejects(joinLegacyTranscript(db, profile, { ...scope, requestId: "other" }), /claude_site_refused/);
  const fields = [];
  const mark = field => fields.push(field);
  await assert.rejects(transcriptIdentity(profile, scope.messageId, "other", true, "projected", mark), /claude_site_refused/);
  await assert.rejects(transcriptIdentity(profile, scope.messageId, scope.requestId, true, "missing", mark), /claude_site_refused/);
  assert.deepEqual(fields, ["transcript request id", "transcript projected snapshot"]);
});
