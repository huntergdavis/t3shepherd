import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { runPiReplay } from "./gomodel-pi-cold-start.mjs";
import { verifyPiReplayPackets } from "./gomodel-pi-replay-packets.mjs";
import { until } from "./t3-pi-fixture-server.mjs";

export default async function bindPiReplay(stage) {
  const cleanup = [];
  let closed;
  const port = Number(process.env.PI_FIXTURE_GATEWAY_PORT);
  const scratch = process.env.TMPDIR;
  const capture = join(scratch, "gateway-capture.txt");
  let phase = "capture";
  const mark = async next => {
    phase = next;
    await appendFile(join(scratch, "fixture-phases.jsonl"), JSON.stringify({ phase, at: new Date().toISOString() }) + "\n",
      { mode: 0o600 });
  };
  let abortNote;
  const onAbort = () => {
    const reason = Date.now() >= Date.parse(stage.plan.window.deadline) ? "approval deadline" : "launcher abort";
    abortNote = mark(reason + " during " + phase).catch(() => {});
  };
  stage.signal.addEventListener("abort", onAbort, { once: true });
  let stopping;
  const stopCapture = () => stopping ??= (async () => {
    await writeFile(join(scratch, "stop-capture"), "stop\n", { flag: "wx", mode: 0o600 });
    await until(async () => (await readFile(capture, "utf8")).includes("packets dropped by kernel"), "packet capture exit", 5000);
  })();
  async function exercise() {
    assert.deepEqual(JSON.parse(await readFile(stage.plan.configuration, "utf8")), {
      profile: "stock-pi-loopback", gatewayPort: port,
    });
    await until(async () => (await readFile(capture, "utf8")).includes("listening on lo"), "packet capture", 5000);
    await mark("stock replay");
    const { replay, stageDenials, admittedAttempt } = await runPiReplay({
      after: fn => cleanup.push(fn), diagnostic() {},
    }, { ...stage, mark });
    await mark("packet readback");
    await stopCapture();
    const packet = await verifyPiReplayPackets(scratch, replay);
    const row = replay.usage;
    const phases = replay.directPhases.map((phase, index) => ({
      launchVerified: true, stopped: true, shimAdded: phase.shimDelta, ingressAbsent: !phase.launchOnlyIngressPresent,
      gatewayPacketsAdded: index === 0 ? packet.bypassPackets : packet.restorePackets,
      stoppedSettings: phase.stoppedSettings,
    }));
    await writeFile(join(scratch, "pi-stage-stock-evidence.json"), JSON.stringify({ replay, packet, stageDenials, admittedAttempt }), { mode: 0o600 });
    return {
      request: { ...replay.readiness, attemptId: admittedAttempt },
      wire: { alias: replay.selectedAlias, status: replay.stream.shimResponse.status,
        textBeforeCompletion: replay.stream.piDelta <= replay.stream.finalFrames,
        cleanEof: replay.stream.gatewayResponse.complete && replay.stream.shimResponse.finished,
        doneFrames: replay.stream.gatewayDoneFrames, catalogCalls: packet.beforeReadinessPackets,
        upstreamAttempts: 1, completionId: replay.completion.completionId, tokens: replay.completion.tokens },
      row: { matches: 1, scope: row.user_path, provider: row.provider_name, model: row.model, endpoint: row.endpoint,
        gatewayRequestId: row.request_id, completionId: row.provider_id,
        tokens: [row.input_tokens, row.output_tokens, row.total_tokens] },
      denials: stageDenials, bypass: phases[0], restore: phases[1],
    };
  }
  return {
    async exercise() {
      try { return await exercise(); }
      catch (error) {
        await mark("failure during " + phase).catch(() => {});
        await writeFile(join(scratch, "stage-error.log"), [error, ...(error.errors ?? [])].map(item => String(item.stack)).join("\n"), { mode: 0o600 });
        throw error;
      }
    },
    close() {
      return closed ??= (async () => {
        stage.signal.removeEventListener("abort", onAbort);
        await abortNote;
        const errors = [];
        for (const stop of cleanup.reverse()) {
          try { await stop(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, "Pi fixture cleanup failed");
        return true;
      })();
    },
  };
}

