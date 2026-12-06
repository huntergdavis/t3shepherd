import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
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

async function exercise({ scope, launchEpoch, runPath, directHome, profilePort }) {
  const { t3, codex, mcpArgs } = scope.nativeBinding;
  const directSettings = await readFile(join(scope.environment, "settings.direct.json"));
  const directConfig = await readFile(join(directHome, "config.toml"), "utf8");
  // The only approved direct proof is the local sink; the saved profile
  // itself must select it and is checked again by the native binding.
  if (!directConfig.split("\n").includes('base_url = "http://127.0.0.1:' + scope.directProbePort + '/v1"') ||
      digest(directSettings) !== scope.nativeBinding.directSettingsSha256 ||
      digest(directConfig) !== scope.nativeBinding.directProfileSha256) throw refuse();
  let bridge, sink, routed = 0, held = 0;
  const direct = Promise.withResolvers();
  try {
    bridge = await listen(createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/responses" || ++routed !== 1) return res.writeHead(403).end();
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      void (async () => {
        const body = await readFixtureJson(req, 128 * 1024);
        const stream = await peer.stream("shared-responses", {
          body, authorization: req.headers.authorization, userPath: req.headers["x-gomodel-user-path"],
          labels: req.headers["x-gomodel-labels"],
        }, AbortSignal.any([controller.signal, lifetime.signal]));
        res.writeHead(200, { "content-type": stream.type });
        await pipeline(stream.body, res);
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
    t3, codex, directSettings, directHome, runPath, mcpArgs, signal: lifetime.signal, relay,
    async directRequest() {
      const timeout = AbortSignal.timeout(8000);
      if (!await Promise.race([direct.promise, once(timeout, "abort").then(() => false)])) throw refuse();
    } });
    return { qualified: routed === 1 && held === 1, nativeRunSha256: digest(result.runId) };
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
