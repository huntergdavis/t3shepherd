import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, constants, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { bindNativeCodex } from "./gomodel-codex-native-binding.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { readFixtureJson } from "./gomodel-qualification-runtime.mjs";

const refuse = () => new Error("codex_shared_worker_refused");
const digest = value => createHash("sha256").update(value).digest("hex");
const lifetime = new AbortController();
process.once("disconnect", () => lifetime.abort());
async function listen(server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}
async function close(server) {
  if (!server?.listening) return;
  const done = once(server, "close");
  server.close();
  server.closeAllConnections();
  await done;
}

async function firstNativeDelta(scope, signal) {
  const db = new DatabaseSync(join(scope.environment, "userdata", "statev2.sqlite"), { readOnly: true });
  try {
    const read = db.prepare("SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items " +
      "WHERE thread_id = ? AND type = 'assistant_message' AND status = 'running' " +
      "AND length(json_extract(payload_json, '$.text')) > 0");
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const rows = read.all(scope.thread);
      if (rows.length > 1) throw refuse();
      if (rows[0]?.run_id) return rows[0].run_id;
      await delay(25, undefined, { signal });
    }
    throw refuse();
  } finally { db.close(); }
}

async function* streamWithNativeDelta(body, scope, signal, observeRun) {
  const decoder = new TextDecoder();
  let pending = "", delta = false, completed = false;
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(pending))) {
      const end = boundary.index + boundary[0].length;
      if (end > 1024 * 1024) throw refuse();
      const frame = pending.slice(0, end);
      pending = pending.slice(end);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (data === "[DONE]" && !completed) throw refuse();
      const event = data && data !== "[DONE]" ? JSON.parse(data) : null;
      if (event?.type === "response.completed") {
        if (!delta || completed) throw refuse();
        completed = true;
      }
      yield frame;
      if (!delta && event?.type === "response.output_text.delta" && typeof event.delta === "string" && event.delta) {
        // Do not deliver any later frame until stock T3 projects a running
        // assistant item, even when the transport coalesces several frames.
        observeRun(await firstNativeDelta(scope, signal));
        delta = true;
      }
    }
    if (pending.length > 1024 * 1024) throw refuse();
  }
  if (pending.trim() || !completed) throw refuse();
}

async function exercise({ scope, launchEpoch, runPath, directHome, ingress, profilePort }) {
  // The outer run directory is only a mount parent inside this namespace.
  if ((await readdir(runPath)).join() !== "codex-home") throw refuse();
  const canWriteParent = await access(runPath, constants.W_OK).then(() => true, error => {
    if (error.code !== "EROFS" && error.code !== "EACCES") throw error;
    return false;
  });
  if (canWriteParent) throw refuse();
  await Promise.all([join(runPath, "codex-home"), scope.environment, directHome]
    .map(path => access(path, constants.W_OK)));
  const { t3, codex, mcpArgs } = scope.nativeBinding;
  const directSettings = await readFile(join(scope.environment, "settings.direct.json"));
  const directConfig = await readFile(join(directHome, "config.toml"), "utf8");
  // The only approved direct proof is the local sink; the saved profile
  // itself must select it and is checked again by the native binding.
  if (!directConfig.split("\n").includes('base_url = "http://127.0.0.1:' + scope.directProbePort + '/v1"') ||
      digest(directSettings) !== scope.nativeBinding.directSettingsSha256 ||
      digest(directConfig) !== scope.nativeBinding.directProfileSha256) throw refuse();
  let bridge, sink, firstRun, routed = 0, held = 0;
  const direct = Promise.withResolvers();
  try {
    bridge = await listen(createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/responses" || ++routed !== 1) return res.writeHead(403).end();
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      void (async () => {
        const body = await readFixtureJson(req, 128 * 1024);
        const signal = AbortSignal.any([controller.signal, lifetime.signal]);
        const stream = await peer.stream("shared-responses", {
          body, authorization: req.headers.authorization, userPath: req.headers["x-gomodel-user-path"],
          labels: req.headers["x-gomodel-labels"],
        }, signal);
        res.writeHead(200, { "content-type": stream.type });
        await pipeline(streamWithNativeDelta(stream.body, scope, signal, run => { firstRun = run; }), res);
      })().catch(() => res.destroy());
    }));
    sink = await listen(createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/responses") return res.writeHead(403).end();
      held++;
      req.resume();
      direct.resolve(true);
    }), scope.directProbePort);
    // Fetch final relay attestation only after the one routed request starts.
    const relay = { then(resolve, reject) {
      return peer.call("relay-result", null, 60000, lifetime.signal).then(resolve, reject);
    } };
    const result = await bindNativeCodex({ launch: { scope, launchEpoch, async checkBinding() {
      if (digest(await readFile(join(scope.environment, "userdata", "settings.json"))) !== scope.settingsSha256) throw refuse();
    } }, ready: { result: "ready", port: bridge.address().port, profilePort },
    t3, codex, directSettings, directHome, runPath, mcpArgs, ingressKey: ingress, signal: lifetime.signal, relay,
    async directRequest() {
      const timeout = AbortSignal.timeout(8000);
      if (!await Promise.race([direct.promise, once(timeout, "abort").then(() => false)])) throw refuse();
    } });
    return { qualified: routed === 1 && held === 1 && firstRun === result.runId, nativeRunSha256: digest(result.runId) };
  } finally {
    await Promise.all([close(bridge), close(sink)]);
  }
}

let exercised = false;
const peer = createQualificationPeer(process, async (op, input) => {
  if (op !== "exercise" || exercised) throw refuse();
  exercised = true;
  try { return await exercise(input); }
  finally { setImmediate(() => process.disconnect()); }
}, false);
process.send({ type: "codex-shared-ready" });
