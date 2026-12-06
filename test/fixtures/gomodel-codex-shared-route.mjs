// Synthetic stock app-server qualification. Run in a fresh loopback-only PID/network namespace.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createServer as createHttpServer } from "node:http";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { startGoModelAttributionShim } from "../../lib/gomodel-attribution-shim.mjs";
import { withCodexCanaryLaunch } from "../../lib/gomodel-codex-canary-launch.mjs";
import { canaryRequest, codexCanary as canary } from "../../lib/gomodel-codex-canary.mjs";
import { createFixtureCodexRelaySlot } from "../../lib/gomodel-codex-relay-slot.mjs";
import { stageFileDigest } from "../../lib/gomodel-approved-stage.mjs";
import { bindNativeCodex } from "../../scripts/gomodel-codex-native-binding.mjs";
import { until } from "../../scripts/gomodel-pi-native-t3.mjs";
import { runCodexCanary } from "../../scripts/gomodel-codex-canary.mjs";
import { codexFixtureBearer, codexFixtureUsage as usage } from "../../scripts/gomodel-codex-qualification-fixture.mjs";
import { planProviderConfig } from "../../scripts/gomodel-provider-config.mjs";
import { readFixtureJson } from "../../scripts/gomodel-qualification-runtime.mjs";
import { prepareCanaryLaunch, sha256, writePrivateJson } from "./gomodel-codex-canary-launch.mjs";

const [t3, codex, binary, mode, nativeArchive] = process.argv.slice(2);
assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
assert.ok([undefined, "--native", "--entry", "--entry-no-native-delta", "--entry-binary-mismatch"].includes(mode));
const noNativeDelta = mode === "--entry-no-native-delta";
const binaryMismatch = mode === "--entry-binary-mismatch";
const entry = mode === "--entry" || noNativeDelta || binaryMismatch;
const native = mode === "--native" || entry;
const t3Sha = native
  ? "8c2326d938f3bb9d13853a2e66a385f78eb556c27e1224d77a994e678efd9095"
  : "436c3180b01ef27e99caf32bc5e209f8638eb50d1ccc7b37595e0938a22ef19d";
const codexSha = "b76a027d6b210f9a8da7aaf321dd235c700f0ef7a794d4a5314b9af6c134f0f0";
assert.equal(await stageFileDigest(t3, { executable: true }), t3Sha);
assert.equal(await stageFileDigest(codex, { executable: true }), codexSha);
const fixtureHome = await mkdtemp(join(process.env.TMPDIR, "codex-shared-"));
const root = entry ? join(fixtureHome, "workspace/t3shepherd-scratch/vp204-codex-launches") : fixtureHome;
if (entry) await mkdir(root, { recursive: true, mode: 0o700 });
process.umask(0o077);
const controller = new AbortController();
const startup = Promise.withResolvers(), firstDelta = Promise.withResolvers(), completed = Promise.withResolvers();
const relayHits = [], sharedHits = [];
const events = channel("http.server.request.start");
const mcp = ["sheep-recall", "t3shepard-team"].map(name => 'mcp_servers.' + name + '={command="/usr/bin/false",enabled=false}');
const directHome = join(root, "direct-home");
let directProfile = 'model = "gpt-6.2-sol"\nweb_search = "disabled"\n';
const direct = { providerInstances: { codex: { driver: "codex", launch: {
  argv: mcp.flatMap(value => ["-c", value]), env: { CODEX_HOME: directHome },
} }, claudeAgent: { enabled: false } } };
const options = { mode: 0o600 };
const settings = join(root, "saved-settings.json");
const activeApps = new Set();
let nativeSite, launchScope;
let upstream, shim, service, relayPort, shimPort, hits = 0, upstreamError, nativeUsage;

function frame(type, fields) {
  return "event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n";
}

function closeListener(server) {
  if (!server) return;
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

function capture({ request }) {
  const port = request.socket.localPort;
  if (port === shimPort || (native && request.url.startsWith("/shared/prov/codex/"))) {
    sharedHits.push({ url: request.url, method: request.method });
  }
  if (port === relayPort) {
    relayHits.push({ scope: request.headers["x-gomodel-user-path"], labels: request.headers["x-gomodel-labels"] });
  }
}

function assertListenerClosed(port) {
  const socket = createConnection({ host: "127.0.0.1", port });
  return new Promise((resolve, reject) => {
    socket.setTimeout(1000, () => { socket.destroy(); reject(new Error("Listener close unconfirmed")); });
    socket.once("connect", () => { socket.destroy(); reject(new Error("Listener remains open")); });
    socket.once("error", error => error.code === "ECONNREFUSED" ? resolve() : reject(error));
  });
}

function app(launch, attach = () => {}) {
  const args = ["app-server", ...launch.argv];
  const env = { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root, ...launch.env };
  const child = spawn(codex, args, { cwd: root, env, stdio: ["pipe", "pipe", "ignore"] });
  activeApps.add(child);
  child.stdin.on("error", () => {});
  const pending = new Map();
  let sequence = 0;
  const closed = once(child, "close").then(result => {
    activeApps.delete(child);
    for (const request of pending.values()) request.reject(new Error("App-server exited"));
    return result;
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!Object.hasOwn(msg, "method")) {
      const request = pending.get(msg.id);
      if (msg.error) request?.reject(new Error("App-server RPC refused"));
      else request?.resolve(msg.result);
    } else attach(msg);
  });
  const send = value => child.stdin.write(JSON.stringify(value) + "\n");
  return { child, args, env, send,
    async rpc(method, params) {
      const id = ++sequence;
      const request = Promise.withResolvers();
      pending.set(id, request);
      const timer = setTimeout(() => request.reject(new Error("App-server RPC timed out: " + method)), 12000);
      try { send({ id, method, params }); return await request.promise; }
      finally { clearTimeout(timer); pending.delete(id); }
    },
    async stop() {
      child.stdin.end();
      const code = await Promise.race([closed, delay(5000, null, { ref: false })]);
      if (!code) { child.kill("SIGKILL"); await closed; throw new Error("App-server did not exit cleanly"); }
      assert.deepEqual(code, [0, null]);
    },
  };
}

async function initialize(server, relayKey, mockOAuth) {
  await server.rpc("initialize", { clientInfo: { name: "shared-route-fixture", version: "1.0.0" }, capabilities: null });
  server.send({ method: "initialized" });
  const proc = "/proc/" + server.child.pid;
  const argv = (await readFile(join(proc, "cmdline"), "utf8")).split("\0").filter(Boolean);
  assert.deepEqual(argv, [codex, ...server.args]);
  const env = (await readFile(join(proc, "environ"), "utf8")).split("\0");
  assert.ok(env.includes("CODEX_HOME=" + server.env.CODEX_HOME));
  const scopedKey = env.find(value => value.startsWith("T3SHEPHERD_CODEX_KEY="));
  assert.ok(relayKey ? scopedKey === "T3SHEPHERD_CODEX_KEY=" + relayKey : scopedKey === undefined);
  assert.equal(Boolean(mockOAuth && env.some(value => value.includes(mockOAuth))), false);
  assert.equal(env.some(value => /^(CHATGPT_API_KEY|OPENAI_API_KEY)=/.test(value)), false);
  assert.deepEqual(mcp.filter(value => argv.includes(value)), mcp);
}

let directSink, directHits = 0;
const directSeen = Promise.withResolvers();
try {
  if (native) {
    if (!entry) directSink = createHttpServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/responses") return res.writeHead(404).end();
      directHits++;
      directSeen.resolve(true);
      // Hold the local request for process readback; there is no inference.
      req.resume();
    }).listen(0, "127.0.0.1");
    if (directSink) await once(directSink, "listening");
    directProfile += 'model_provider = "offline_direct"\n[model_providers.offline_direct]\n' +
      'name = "Offline direct probe"\nbase_url = "http://127.0.0.1:' + (directSink?.address().port ?? 40317) + '/v1"\n' +
      'wire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n';
  }
  await mkdir(directHome);
  await writeFile(join(directHome, "config.toml"), directProfile, options);
  const baseline = JSON.stringify(direct);
  await writeFile(settings, baseline, options);
  const key = join(root, "mock-tls.key"), certificate = join(root, "mock-tls.crt");
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=fixture-upstream.invalid", "-addext", "subjectAltName=DNS:fixture-upstream.invalid",
    "-keyout", key, "-out", certificate], { stdio: "ignore" });
  const cert = await readFile(certificate), account = "shared-fixture-account", token = codexFixtureBearer(account);
  const authFile = join(root, "mock-auth.json");
  await writePrivateJson(authFile, { tokens: { access_token: token } });
  upstream = createServer({ cert, key: await readFile(key) }, (req, res) => {
    void (async () => {
      hits++;
      assert.equal(req.url, "/backend-api/codex/responses");
      assert.ok(req.headers.authorization === "Bearer " + token && req.headers["chatgpt-account-id"] === account);
      assert.deepEqual(await readFixtureJson(req), canaryRequest());
      const response = { id: "resp_shared", object: "response", status: "in_progress", model: canary.model, output: [] };
      const item = { id: "msg_shared", type: "message", role: "assistant", status: "in_progress", content: [] };
      const fragment = text => ({ type: "output_text", text, annotations: [] });
      const delta = text => frame("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: text });
      res.writeHead(200, { "Content-Type": "text/event-stream" }).write(frame("response.created", { response }) +
        // Valid SSE text delta at the outer transport, but no active item for
        // stock Codex to project when that delta reaches the native consumer.
        (noNativeDelta ? delta("CAN") : "") +
        frame("response.output_item.added", { output_index: 0, item }) +
        frame("response.content_part.added", { item_id: item.id, output_index: 0, content_index: 0, part: fragment("") }) +
        (noNativeDelta ? "" : delta("CAN")));
      if (native && !noNativeDelta) {
        const db = new DatabaseSync(join(launchScope.environment, "userdata", "statev2.sqlite"), { readOnly: true });
        try {
          const read = db.prepare("SELECT run_id FROM orchestration_v2_projection_turn_items " +
            "WHERE thread_id = ? AND type = 'assistant_message' AND status = 'running' AND json_extract(payload_json, '$.text') = 'CAN'");
          firstDelta.resolve((await until(() => read.get(launchScope.thread), "native first delta", 7000)).run_id);
        } finally { db.close(); }
      } else if (!native) assert.ok(await Promise.race([firstDelta.promise, delay(7000, null, { ref: false })]));
      const output = [{ ...item, status: "completed", content: [fragment("CANARY")] }];
      res.end((noNativeDelta ? "" : delta("ARY")) + frame("response.output_item.done", { output_index: 0, item: output[0] }) +
        frame("response.completed", { response: { ...response, output, status: "completed", usage: {
          ...usage, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
        } } }));
    })().catch(error => { upstreamError = error; res.destroy(); });
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = upstream.address().port;
  const f = await prepareCanaryLaunch(root, { binary, authFile, deadline: native ? Date.now() + 300_000 : undefined,
    destination: { name: canary.provider, model: canary.model, origin: "https://fixture-upstream.invalid:" + port,
      path: "/backend-api/codex/responses", trustSha256: sha256(cert) } });
  f.target.release.t3 = { path: t3, sha256: t3Sha };
  f.target.release.codex = { path: codex, sha256: codexSha };
  f.settings.providerInstances.codex.config.binaryPath = codex;
  if (native) {
    f.settings.providerInstances.codex.config.launchArgs = "--stdio " + mcp.map(arg => "-c '" + arg + "'").join(" ");
    // Pin the stock defaults before approval so the first turn does not
    // materialize them after the exact settings digest was approved.
    f.settings.projectSettingsFolded = true;
    f.settings.idleCompaction = "onReturn";
  }
  const directSettings = Buffer.from(JSON.stringify({ ...f.settings, providerInstances: {
    ...f.settings.providerInstances, codex: { ...f.settings.providerInstances.codex,
      config: { ...f.settings.providerInstances.codex.config, homePath: directHome } },
  } }));
  await writePrivateJson(f.settingsPath, f.settings);
  f.target.scope.settingsSha256 = sha256(await readFile(f.settingsPath));
  if (native) f.target.scope.nativeBinding = {
    t3, codex, directSettingsSha256: sha256(directSettings), directProfileSha256: sha256(directProfile), mcpArgs: mcp,
  };
  await f.save();
  if (entry) {
    const checkout = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
    const [revision, tree] = execFileSync("/usr/bin/git", ["rev-parse", "HEAD", "HEAD^{tree}"],
      { cwd: checkout, encoding: "utf8" }).trim().split("\n");
    let archive = nativeArchive;
    if (binaryMismatch) {
      const staging = join(fixtureHome, "mismatched-release");
      await mkdir(join(staging, "t3"), { recursive: true });
      await writeFile(join(staging, "t3", "t3"), "mismatched synthetic T3 bytes", { mode: 0o700 });
      await writeFile(join(staging, "codex"), "mismatched synthetic Codex bytes", { mode: 0o700 });
      archive = join(fixtureHome, "mismatched-release.tar");
      execFileSync("/usr/bin/tar", ["-cf", archive, "-C", staging, "t3", "codex"]);
    }
    const archiveSha = await stageFileDigest(archive);
    f.target.release.nativeArchive = { path: archive, sha256: archiveSha };
    Object.assign(f.target.release, { revision, tree });
    Object.assign(f.target.scope, { operator: "hunter", host: "cell", stopRestore: "hunter", directProbePort: 40317,
      protectedReference: authFile });
    f.approval.purpose = "codex-shared-stage";
    f.target.policy.directRollbackProof = true;
    const baseline = join(f.target.scope.environment, "settings.direct.json");
    await writeFile(baseline, directSettings, options);
    launchScope = f.target.scope;
    async function invoke() {
      const child = spawn(process.execPath, ["--import", fileURLToPath(new URL("./gomodel-codex-shared-cli-hook.mjs", import.meta.url)),
        join(checkout, "scripts/gomodel-codex-canary.mjs"), "--accepted-shared-stage", f.approval.id, f.runPath],
      { cwd: checkout, env: { PATH: "/usr/bin:/bin", CODEX_SHARED_FIXTURE: JSON.stringify({
        home: fixtureHome, destination: f.target.scope.destination, port, cert: certificate,
      }) }, stdio: ["ignore", "pipe", "pipe"] });
      const exited = once(child, "close");
      const collect = async stream => Buffer.concat(await Array.fromAsync(stream)).toString().trim();
      const [output, errors, [code]] = await Promise.all([collect(child.stdout), collect(child.stderr), exited]);
      return { code, receipt: JSON.parse(output || errors.split("\n").at(-1)) };
    }
    for (const field of noNativeDelta || binaryMismatch ? [] : ["purpose", "scope", "rollback", "rollback-bytes", "archive-pin"]) {
      if (field === "purpose") f.approval.purpose = "codex-relay-canary";
      if (field === "scope") f.target.scope.role = "other";
      if (field === "rollback") f.target.policy.directRollbackProof = false;
      if (field === "rollback-bytes") await writeFile(baseline, "unapproved fixture baseline", options);
      if (field === "archive-pin") f.target.release.nativeArchive.sha256 = "0".repeat(64);
      await f.save();
      assert.deepEqual(await invoke(), { code: 1, receipt: { event: "codex-canary", result: "launch_refused" } });
      await assert.rejects(readFile(join(f.runPath, ".claimed")), { code: "ENOENT" });
      f.target.release.nativeArchive.sha256 = archiveSha;
      f.approval.purpose = "codex-shared-stage";
      f.target.scope.role = "vp-canary";
      f.target.policy.directRollbackProof = true;
      if (field === "rollback-bytes") await writeFile(baseline, directSettings, options);
    }
    await f.save();
    const result = await invoke();
    assert.ifError(upstreamError);
    if (binaryMismatch) {
      assert.deepEqual(result, { code: 1, receipt: { event: "codex-shared-stage", result: "incomplete" } });
      assert.equal(hits, 0);
      await readFile(join(f.runPath, ".claimed"));
      await assert.rejects(lstat(join(f.runPath, "gateway")), { code: "ENOENT" });
      await assert.rejects(readFile(join(f.runPath, "ingress.key")), { code: "ENOENT" });
      console.log(JSON.stringify({ exactEntry: true, nativeBinaryMismatchRefused: true, hits }));
    } else if (noNativeDelta) {
      assert.deepEqual(result, { code: 1, receipt: { event: "codex-shared-stage", result: "incomplete" } });
      assert.equal(hits, 1);
      assert.ok((await readFile(f.settingsPath)).equals(directSettings));
      await assert.rejects(readFile(join(f.runPath, "ingress.key")), { code: "ENOENT" });
      await closeListener(upstream);
      upstream = undefined;
      console.log(JSON.stringify({ exactEntry: true, noNativeDeltaRefused: true, restored: true, hits }));
      process.exitCode = 0;
    } else {
      assert.equal(result.code, 0, JSON.stringify(result));
      assert.equal(result.receipt.event, "codex-shared-stage");
      assert.deepEqual(result.receipt.responseUsage, usage);
      assert.deepEqual(result.receipt.nativeUsage, { requests: 1, ...usage });
      assert.equal(result.receipt.nativeAttribution, canary.userPath);
      assert.equal(result.receipt.nativeRunSha256, sha256(await firstDelta.promise));
      assert.ok(result.receipt.bypass && result.receipt.restored && result.receipt.nativeCleanup);
      assert.equal(result.receipt.addedRoutedTraffic, 0);
      assert.equal(hits, 1);
      assert.ok((await readFile(f.settingsPath)).equals(directSettings));
      console.log(JSON.stringify({ exactEntry: true, wrongPurposeScopeRollbackArchiveRefused: true, receipt: result.receipt }));
    }
  } else {
  service = withCodexCanaryLaunch(f.inputs, async launch => {
    launchScope = launch.scope;
    const relay = runCodexCanary({
      launch, signal: controller.signal, onReady: startup.resolve, requireNativeScope: native,
      openSlot: args => createFixtureCodexRelaySlot({ ...args, port, ca: cert, idleMs: 9500,
        monitor: { authFile, statusDir: args.acknowledgementDir, protectedSource: true } }),
    });
    if (!native) return relay;
    try {
      const ready = await Promise.race([relay, startup.promise]);
      assert.equal(ready.result, "ready", JSON.stringify(ready));
      relayPort = ready.port;
      const scopedKey = (await readFile(join(f.runPath, "ingress.key"), "utf8")).trim();
      const refused = await fetch("http://127.0.0.1:" + relayPort + canary.route, {
        method: "POST", headers: { Authorization: "Bearer " + scopedKey, "Content-Type": "application/json" },
        body: JSON.stringify(canaryRequest()), signal: AbortSignal.timeout(3000),
      });
      assert.equal(refused.status, 403);
      await refused.body?.cancel();
      nativeSite = bindNativeCodex({ launch, ready, t3, codex, directSettings, directHome, runPath: f.runPath,
        mcpArgs: mcp, signal: controller.signal, relay, async directRequest() {
          assert.equal(await Promise.race([directSeen.promise, delay(8000, false, { ref: false })]), true);
        } });
      const [receipt, observed] = await Promise.all([relay, nativeSite]);
      assert.equal(await firstDelta.promise, observed.runId);
      shimPort = Number(new URL(observed.shimOrigin).port);
      await assertListenerClosed(shimPort);
      return receipt;
    } catch (error) {
      controller.abort();
      const [relayOutcome] = await Promise.allSettled([relay, nativeSite]);
      console.error(JSON.stringify({ relay: relayOutcome.value?.result, admitted: relayOutcome.value?.admitted,
        relayHits, sharedHits, upstreamHits: hits, upstreamFailed: Boolean(upstreamError) }));
      throw error;
    }
  });
  events.subscribe(capture);
  if (native) {
    const receipt = await service;
    assert.equal(receipt.result, "pass", JSON.stringify(receipt));
    assert.deepEqual(receipt.responseUsage, usage);
    assert.deepEqual(receipt.nativeUsage, { requests: 1, ...usage });
    assert.ok(receipt.cleanEof && receipt.workerExit === "clean" && receipt.slotClosed && receipt.ingressRevoked);
    assert.deepEqual(sharedHits, [{ url: "/shared/prov/codex/v1/responses", method: "POST" }]);
    assert.deepEqual(relayHits, [{ scope: undefined, labels: undefined },
      { scope: canary.userPath, labels: "project:t3shepherd,role:vp-canary,provider:codex" }]);
    assert.equal(hits, 1);
    assert.equal(directHits, 1);
    const directPort = directSink.address().port;
    await closeListener(directSink);
    directSink = undefined;
    const upstreamPort = upstream.address().port;
    await closeListener(upstream);
    upstream = undefined;
    await Promise.all([relayPort, upstreamPort, directPort].map(assertListenerClosed));
    console.log(JSON.stringify({ nativeT3: true, attribution: relayHits[1].scope, incremental: true, usage,
      unattributedRefused: true, mcp: true, bypass: true, restored: true, addedRelayTraffic: 0, cleanup: true }));
  } else {
    const ready = await Promise.race([service, startup.promise]);
    assert.equal(ready.result, "ready");
    relayPort = ready.port;
    // A standalone app-server has no trusted T3 projection. The shared shim must use its documented fallback.
    shim = await startGoModelAttributionShim({ gomodelUrl: "http://127.0.0.1:" + relayPort });
    shimPort = Number(new URL(shim.url).port);
    const plan = planProviderConfig(direct, "codex", { shimUrl: shim.url });
    const staged = plan.apply(direct);
    await writePrivateJson(settings, staged);
    const ingress = (await readFile(join(f.runPath, "ingress.key"), "utf8")).trim();
    const server = app({ ...staged.providerInstances.codex.launch,
      env: { CODEX_HOME: join(f.runPath, "codex-home"), T3SHEPHERD_CODEX_KEY: ingress } }, msg => {
      if (msg.method === "item/agentMessage/delta" && msg.params.delta === "CAN") firstDelta.resolve(msg.params.turnId);
      if (msg.method === "thread/tokenUsage/updated") nativeUsage = msg.params;
      if (msg.method === "turn/completed") completed.resolve(msg.params.turn);
    });
    try {
      await initialize(server, ingress, token);
      const { thread } = await server.rpc("thread/start", { cwd: root, model: canary.model, approvalPolicy: "never", sandbox: "read-only" });
      const { turn } = await server.rpc("turn/start", { threadId: thread.id, input: [{ type: "text", text: canary.prompt }] });
      const terminal = await Promise.race([completed.promise, delay(15000, null, { ref: false })]);
      assert.ifError(upstreamError);
      assert.ok(terminal?.id === turn.id && terminal.status === "completed");
      assert.equal(await firstDelta.promise, turn.id);
      assert.equal(nativeUsage?.turnId, turn.id);
      const { inputTokens, outputTokens, totalTokens } = nativeUsage.tokenUsage.last;
      assert.deepEqual({ input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens }, usage);
      const profile = server.env.CODEX_HOME;
      const stagedAuth = await readFile(join(profile, "auth.json"), "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      assert.equal(stagedAuth.includes(token), false);
    } finally { await server.stop(); }
    const receipt = await service;
    assert.equal(receipt.result, "pass");
    assert.deepEqual(receipt.responseUsage, usage);
    assert.deepEqual(receipt.nativeUsage, { requests: 1, ...usage });
    assert.equal(receipt.cleanEof, true);
    assert.deepEqual(sharedHits, [{ url: "/shared/prov/codex/v1/responses", method: "POST" }]);
    assert.deepEqual(relayHits, [{ scope: "/unattributed/roles/codex", labels: "role:codex,provider:codex" }]);
    assert.equal(hits, 1);

    for (const snapshot of [plan.select({ T3SHEPHERD_BYPASS_GOMODEL: "1" }), plan.restore(staged).providerInstances.codex]) {
      await writePrivateJson(settings, { ...direct, providerInstances: { ...direct.providerInstances, codex: snapshot } });
      const directServer = app(snapshot.launch);
      try { await initialize(directServer); }
      finally { await directServer.stop(); }
      assert.equal(await readFile(settings, "utf8"), baseline);
      assert.equal(await readFile(join(directHome, "config.toml"), "utf8"), directProfile);
      assert.deepEqual([sharedHits.length, relayHits.length, hits], [1, 1, 1]);
    }
    assert.equal(activeApps.size, 0);
    await shim.close();
    const upstreamPort = upstream.address().port;
    await closeListener(upstream);
    upstream = undefined;
    await Promise.all([shimPort, relayPort, upstreamPort].map(assertListenerClosed));
    console.log(JSON.stringify({ sharedRoute: true, attribution: relayHits[0].scope, incremental: true, usage,
      mcp: true, relayOnlyMockOAuth: true, bypass: true, restored: true, addedRequests: 0,
      workerExit: receipt.workerExit, slotClosed: receipt.slotClosed, ingressRevoked: receipt.ingressRevoked }));
  }
  }
} finally {
  controller.abort();
  for (const child of activeApps) child.kill("SIGKILL");
  await Promise.allSettled([shim?.close(), service, closeListener(upstream), closeListener(directSink)]);
  events.unsubscribe(capture);
  await rm(fixtureHome, { recursive: true, force: true });
}
