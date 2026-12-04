import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { interruptRun, managedChild } from "../scripts/gomodel-claude-site-binding.mjs";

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
  test("interrupt attestation requires the exact active run and terminal interruption: " + terminal, async () => {
    for (const race of ["before", "after"]) {
      if (terminal === "interrupted" && race === "before") continue;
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
      } };
      const result = interruptRun(native, "approved-thread", "approved-control");
      if (terminal === "interrupted") await result;
      else await assert.rejects(result, /claude_site_refused/);
      assert.deepEqual(calls, race === "before" ? [] : ["approved-control"]);
    }
  });
}
