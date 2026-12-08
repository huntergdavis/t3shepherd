import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { connect as connectTls, createServer as tlsServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { fileIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { codexResponsesPath, fixtureUpstreamHost } from "../lib/gomodel-egress-relay.mjs";
import { codexAuthHost, startCodexAuthConnect, startCodexAuthRelay } from "../scripts/gomodel-codex-native-auth.mjs";
import { nativeCodexPurpose } from "../scripts/gomodel-codex-native-relay.mjs";
import { until } from "../scripts/gomodel-pi-native-t3.mjs";

const exec = promisify(execFile);
const hash = value => createHash("sha256").update(value).digest("hex");
const save = (path, content) => writeFile(path, content, { mode: 0o600 });
const json = async path => JSON.parse(await readFile(path));
const exists = path => lstat(path).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
const cli = fileURLToPath(new URL("../scripts/gomodel-codex-native-enrollment.mjs", import.meta.url));
const hook = new URL("./fixtures/gomodel-codex-native-enrollment-hook.mjs", import.meta.url).href;
const canNamespace = process.platform === "linux" &&
  spawnSync("/usr/bin/unshare", ["--map-root-user", "--net", "--pid", "--fork", "/usr/bin/bwrap",
    "--unshare-user", "--disable-userns", "--unshare-pid", "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "/usr/bin/true"],
  { stdio: "ignore" }).status === 0;

async function certificate(root, host) {
  const cert = join(root, "synthetic.crt"), key = join(root, "synthetic.key");
  await exec("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=" + host, "-addext", "subjectAltName=DNS:" + host,
    "-keyout", key, "-out", cert]);
  return { certPath: cert, cert: await readFile(cert), key: await readFile(key) };
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function close(server) {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
}

async function provision(root, scenario, authorization, account) {
  const base = join(root, "lane"), cwd = join(base, "project"), userdata = join(base, "userdata");
  const home = join(base, "codex-home"), directHome = join(base, "codex-direct");
  for (const path of [base, cwd, userdata, home, directHome]) await mkdir(path, { mode: 0o700 });
  const bin = await realpath(process.execPath), binPin = await stageFileDigest(bin);
  const lane = { base, cwd, environmentId: "fixture-env", threadId: "thread", project: "t3shepherd", role: "fixture" };
  const settings = join(userdata, "settings.json");
  const baseline = JSON.stringify({ providerInstances: { codex: { driver: "codex", enabled: true,
    config: { setupMode: "existing", binaryPath: bin, homePath: directHome },
  } } }, null, 2);
  const direct = { instanceId: "codex", model: "gpt-5" }, profile = 'model_provider = "openai"\n';
  const auth = join(home, "auth.json");
  await save(auth, JSON.stringify({ tokens: { access_token: authorization, account_id: account } }));
  await save(settings, baseline);
  await save(join(directHome, "config.toml"), profile);
  await save(join(userdata, "environment-id"), lane.environmentId);
  await save(join(cwd, "fixture.json"), JSON.stringify({ scenario }));
  for (const name of ["auth", "serve", "app-server"]) await save(join(cwd, name), 'void import("./native-fixture.mjs");\n');
  await copyFile(new URL("./fixtures/gomodel-codex-native-process.mjs", import.meta.url), join(cwd, "native-fixture.mjs"));
  await copyFile(new URL("./fixtures/bound-websocket.mjs", import.meta.url), join(cwd, "bound-websocket.mjs"));
  const state = new DatabaseSync(join(userdata, "statev2.sqlite"));
  state.exec(`CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, provider_instance_id TEXT,
      active_provider_thread_id TEXT, payload_json TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER,
      status TEXT, provider_instance_id TEXT, provider_thread_id TEXT, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, thread_id TEXT,
      provider_instance_id TEXT, driver TEXT);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('provider-thread', 'thread', 'codex', 'codex');`);
  state.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(lane.project, cwd);
  state.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, 'codex', 'provider-thread', ?, NULL, NULL)")
    .run(lane.threadId, lane.project, JSON.stringify({ modelSelection: direct }));
  state.close();
  const registry = new DatabaseSync(join(base, "roles.sqlite"));
  registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  registry.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, NULL)").run(lane.environmentId, lane.project, lane.role, lane.threadId);
  registry.close();
  const plan = {
    version: 1, purpose: nativeCodexPurpose, credentialRoute: "native-login-pass-through",
    host: hostname(), uid: process.getuid(), baseIdentity: fileIdentity(await stat(base, { bigint: true })),
    codexHomeIdentity: fileIdentity(await stat(home, { bigint: true })), lane,
    relayOrigin: "http://127.0.0.1:41541", direct, baselineSha256: hash(baseline), directProfileSha256: hash(profile),
    window: { epoch: "fixture-epoch", notBefore: new Date(Date.now() - 1000).toISOString(),
      deadline: new Date(Date.now() + 60_000).toISOString() },
    artifacts: { t3: bin, codex: bin }, pins: { t3: binPin, codex: binPin },
    mcpArgs: ['mcp_servers.sheep-recall={command="/bin/false"}', 'mcp_servers.t3shepard-team={command="/bin/false"}'],
  };
  const pin = hash(JSON.stringify(plan));
  await save(join(base, "plan.json"), JSON.stringify(plan));
  await save(join(base, "approval.json"), JSON.stringify({ decision: "approved", purpose: nativeCodexPurpose, planSha256: pin }));
  return { base, home, auth, pin, baseline, settings, direct, work: join(base, "codex-operator") };
}

async function nativePid(base) {
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const args = (await readFile("/proc/" + entry + "/cmdline", "utf8").catch(() => "")).split("\0");
    if (args[1] === "serve" && args[args.indexOf("--base-dir") + 1] === base) return Number(entry);
  }
}

async function scanPrivateFiles(root, exempt, values) {
  for (const name of await readdir(root, { recursive: true })) {
    const path = join(root, name);
    if (path === exempt || !(await lstat(path)).isFile()) continue;
    const bytes = await readFile(path);
    assert.ok(values.every(value => !bytes.includes(value)), "synthetic credential material outside native auth storage");
  }
}

for (const [scenario, description] of [
  ["serial", "join serial turns and restore"],
  ["foreign", "refuse a foreign turn"],
  ["held", "stop a hung owned stream before interrupt and restore"],
  ["unauthorized", "preserve a sanitized 401 and fence the replay"],
  ["upstream-rejected", "retain the bounded upstream status behind a local refusal"],
  ["uncapped", "stream a large native request and record usage above the retired ceilings"],
  ["long-stream", "account a paced multi-chunk response across scoped T3 session expiry"],
  ["stream-eof", "name missing stream completion before teardown"],
  ["slow-upload", "admit an active upload across the old five-second cutoff"],
  ["cancel-upload", "cancel an in-flight upload pull and restore before upstream opening"],
  ["slow-headers", "wait for delayed startup, run admission, and provider headers"],
]) {
  const foreign = scenario === "foreign", held = scenario === "held", slow = scenario === "slow-upload";
  const uncapped = scenario === "uncapped" || slow, cancelUpload = scenario === "cancel-upload";
  const slowHeaders = scenario === "slow-headers";
  const longStream = scenario === "long-stream", missingCompletion = scenario === "stream-eof";
  const firstText = uncapped ? "Synthetic manual input ".repeat(760) : "Synthetic turn 1";
  const usageExpected = uncapped || longStream ? [67_000, 1_024, 68_024] : undefined;
  const upstreamStatus = { unauthorized: 401, "upstream-rejected": 422 }[scenario];
  test("public native-login Codex CLI and ticket RPC " + description,
    { skip: !canNamespace, timeout: longStream ? 240_000 : 125_000 }, async t => {
      const root = await mkdtemp(join(tmpdir(), "codex-native-login-"));
      let stopChild, upstream;
      t.after(async () => {
        try { await stopChild?.(); }
        finally {
          try { if (upstream?.listening) await close(upstream); }
          finally { await rm(root, { recursive: true, force: true }); }
        }
      });
      const bearer = randomBytes(32).toString("base64url"), account = "fixture-" + randomBytes(16).toString("hex");
      const tls = await certificate(root, fixtureUpstreamHost);
      const calls = [];
      let transportClosed = false, fixtureHeadersSent = false, sentDeltas = 0;
      upstream = httpsServer(tls, async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const payload = Buffer.concat(chunks);
        const body = JSON.parse(payload);
        const number = calls.length + 1;
        const exact = req.method === "POST" && req.url === codexResponsesPath && req.socket.servername === fixtureUpstreamHost &&
          req.headers.authorization === "Bearer " + bearer && req.headers["chatgpt-account-id"] === account &&
          body.model === "gpt-6.2-sol" && body.input === (number === 1 ? firstText : "Synthetic turn " + number) && body.store === false &&
          body.stream === true && (uncapped ? body.max_output_tokens === 1536 && body.instructions?.length === 2 * 1024 * 1024 &&
            payload.length > 2 * 1024 * 1024 && !payload.includes('"model":"wrong-model"') :
            !Object.hasOwn(body, "max_output_tokens"));
        calls.push(exact);
        if (exact && upstreamStatus) {
          res.once("close", () => { transportClosed = true; });
          res.writeHead(upstreamStatus, {
            "content-type": "application/json",
            "www-authenticate": 'Bearer error="invalid_token"',
            "set-cookie": "upstream-fixture=" + bearer,
            "x-fixture-private": account,
          }).write(JSON.stringify({ blocked: bearer }));
          return;
        }
        if (exact && held) {
          res.once("close", () => { transportClosed = true; });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('data: {"type":"response.output_text.delta","delta":"synthetic"}\n\n');
          return;
        }
        const [input_tokens, output_tokens, total_tokens] = usageExpected ?? [7 + number, 3, 10 + number];
        const response = { status: "completed", id: "response-" + number, usage: { input_tokens, output_tokens, total_tokens } };
        const delta = "data: " + JSON.stringify({ type: "response.output_text.delta",
          delta: uncapped ? "d".repeat(48 * 1024) : "synthetic" }) + "\n\n";
        const terminal = "data: " + JSON.stringify({ type: "response.completed", response }) + "\n\n";
        if (exact && slowHeaders) {
          const late = setTimeout(() => {
            fixtureHeadersSent = true;
            res.writeHead(200, { "content-type": "text/event-stream" }).end(delta + terminal);
          }, 6500);
          res.once("close", () => { clearTimeout(late); transportClosed = true; });
          return;
        }
        res.writeHead(exact ? 200 : 403, { "content-type": "text/event-stream" });
        if (exact && longStream) {
          const started = performance.now();
          res.write(delta);
          // Advance only the fixture's auth clock while this turn is active.
          await save(join(f.base, "fixture-session-millis"), "300001");
          const pulse = setInterval(() => {
            if (performance.now() - started >= 53_000) {
              clearInterval(pulse);
              res.end(terminal);
            } else {
              sentDeltas++;
              res.write(delta);
            }
          }, 250);
          res.once("close", () => clearInterval(pulse));
        } else if (exact && missingCompletion) {
          res.once("close", () => { transportClosed = true; });
          res.end(delta);
        } else res.end(delta.repeat(uncapped ? 24 : 1) + terminal);
      });
      const port = await listen(upstream);
      const f = await provision(root, scenario, bearer, account);
      const pidFile = join(root, "native-host.pid");
      const child = spawn(process.execPath, ["--import", hook, cli, "start", f.base, f.pin], {
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TMPDIR: tmpdir(),
          CODEX_FIXTURE_TLS_PORT: String(port), CODEX_FIXTURE_TLS_CA: tls.certPath,
          ...((held || cancelUpload) && { CODEX_FIXTURE_NATIVE_PID_FILE: pidFile }),
          ...((slow || cancelUpload) && { CODEX_FIXTURE_UPLOAD_PULL_DELAY: slow ? "2000" : "20000" }),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", bytes => { stdout += bytes; });
      child.stderr.on("data", bytes => { stderr += bytes; });
      const exited = once(child, "close");
      void exited.catch(() => {});
      stopChild = async () => {
        child.kill("SIGTERM");
        const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
        try { await exited.catch(() => {}); } finally { clearTimeout(timeout); }
      };
      const events = async () => (await readFile(join(f.base, "native-events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
      const waitForEvent = (predicate, description) => until(async () => {
        t.signal.throwIfAborted();
        const event = (await events()).find(predicate);
        if (event) return event;
        assert.ok(child.exitCode === null && child.signalCode === null, "Enrollment exited before " + description);
      }, description, Infinity);
      const failure = join(f.work, "failure.json");
      const ready = n => until(async () => {
        t.signal.throwIfAborted();
        if (longStream && n > 1 && await exists(failure)) {
          const receipt = await json(failure);
          assert.fail(`Paced response failed after ${sentDeltas} chunks: ${receipt.stage}/${receipt.failureClass}`);
        }
        assert.ok(child.exitCode === null && child.signalCode === null, "Enrollment exited before readiness " + n);
        try { return (await json(join(f.work, "ordinary-ready.json"))).turn === n; }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }, "manual readiness " + n, Infinity);
      await ready(1).catch(error => { throw new Error(error.message + "\n" + stderr); });
      assert.match(stderr, /Codex enrollment waiting for environment discovery/u);
      const pid = await nativePid(f.base);
      assert.ok(pid);
      if (held || cancelUpload) await save(pidFile, String(pid));
      assert.equal((await events()).some(event => event.event === "dispatch"), false);
      for (let n = 1; n <= (scenario === "serial" ? 2 : 1); n++) {
        const input = join(root, "turn-" + n + ".json");
        await save(input, JSON.stringify({ text: n === 1 ? firstText : "Synthetic turn " + n }));
        const queued = await exec(process.execPath, [cli, "turn", f.base, f.pin, String(n), input]);
        assert.equal(JSON.parse(queued.stdout).turn, n);
        if (foreign) await waitForEvent(event => event.event === "app-response" && event.status === 403, "foreign app-server refusal");
        else if (held) await waitForEvent(event => event.event === "app-response" && event.held, "owned app-server received a delta");
        else if (cancelUpload) await waitForEvent(event => event.event === "upload-pull-delayed", "upload pull is pending");
        else if (missingCompletion) await waitForEvent(event => event.event === "app-response" && event.streamReset,
          "client observed an incomplete stream");
        else if (upstreamStatus) {
          const outcome = await waitForEvent(event => event.event === "app-response", "app-server received a Responses refusal");
          const rejection = { status: upstreamStatus === 401 ? 401 : 403, empty: true, copiedHeaders: false };
          const retries = upstreamStatus === 401 ? [rejection, rejection] : [{ ...rejection, status: 409 }];
          assert.deepEqual(outcome, { event: "app-response", ...rejection, retries });
        } else await ready(n + 1);
      }
      if (held) {
        assert.deepEqual(calls, [true]);
        // The fixture client has stopped pulling and the upstream never ends.
        // Cross the previous pull and idle timeouts before the explicit stop.
        await delay(17_000, undefined, { signal: t.signal });
        assert.equal(transportClosed, false);
        assert.equal(await exists(join(f.work, "accounting.json")), false);
      }
      if (!upstreamStatus && !missingCompletion) assert.ok(child.kill("SIGTERM"));
      const [code, signal] = await exited;
      assert.deepEqual([code, signal], [foreign || upstreamStatus || missingCompletion ? 1 : 0, null], stderr);
      assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
      const trace = await events();
      assert.deepEqual(trace.find(item => item.event === "stopping"),
        { event: "stopping", authFenced: true, responsesFenced: true, receipt: false, baselineRestored: false });
      assert.deepEqual(trace.filter(event => event.event === "interrupt"),
        held || cancelUpload ? [{ event: "interrupt", run: "fixture-run-1" }] : []);
      assert.equal(trace.filter(event => event.event === "rpc").length, longStream ? 5 : scenario === "serial" ? 4 : 3);
      const usage = new DatabaseSync(join(f.base, "relay-usage.sqlite"), { readOnly: true });
      const rows = usage.prepare("SELECT * FROM usage ORDER BY rowid").all();
      usage.close();
      if (foreign || upstreamStatus || missingCompletion) {
        assert.equal((await stat(failure)).mode & 0o777, 0o600);
        assert.deepEqual(await json(failure), {
          planSha256: f.pin, turn: 1, stage: foreign ? "run-admission" : missingCompletion ? "response-stream" : "upstream-response",
          failureClass: upstreamStatus ? "http-status" : "refused",
          ...(foreign && { admissionCheck: "run-message" }),
          ...(upstreamStatus && { httpStatus: upstreamStatus }),
          ...(missingCompletion && { streamCheck: "sse-completion-missing" }),
        });
      } else assert.equal(await exists(failure), false);
      if (foreign) {
        assert.deepEqual(calls, []);
        assert.deepEqual(rows, []);
        assert.equal(await exists(join(f.work, "accounting.json")), false);
        assert.equal(await exists(join(f.work, "restored.json")), false);
        assert.equal((await json(join(f.work, "restore-refused.json"))).planSha256, f.pin);
      } else if (scenario === "serial" || uncapped || longStream || slowHeaders) {
        const serial = scenario === "serial";
        assert.deepEqual(calls, serial ? [true, true] : [true]);
        if (longStream) {
          assert.ok(sentDeltas > 50);
          const expired = trace.findIndex(event => event.event === "session-expired");
          const rejoined = trace.findIndex(event => event.event === "session-rejoined");
          const completed = trace.findIndex(event => event.event === "app-response");
          assert.ok(expired >= 0 && expired < rejoined && rejoined < completed);
          assert.deepEqual(trace[expired], { event: "session-expired", kind: "scoped", run: "fixture-run-1" });
          assert.deepEqual(trace[rejoined], { event: "session-rejoined", kind: "scoped", run: "fixture-run-1" });
          assert.deepEqual(trace.filter(event => event.event === "session" && event.issuedAt > 0).map(event => event.scopes),
            Array.from({ length: 3 }, () => ["orchestration:operate", "orchestration:read"]));
          assert.deepEqual(trace.filter(event => event.event.startsWith("restore-command-")).map(event => event.event),
            ["restore-command-applied", "restore-command-replayed"]);
        }
        if (slowHeaders) {
          assert.equal(fixtureHeadersSent, true);
          assert.ok(trace.some(event => event.event === "delayed-admission-ready"));
        }
        if (slow) assert.equal(trace.filter(item => item.event === "upload-pull-forwarded").length, 3);
        assert.equal(JSON.parse(stdout).result, "restored");
        assert.equal(await readFile(f.settings, "utf8"), f.baseline);
        assert.equal(await exists(join(f.home, "config.toml")), false);
        const dispatch = trace.filter(event => event.event === "dispatch");
        assert.deepEqual(dispatch.map(event => event.fresh), serial ? [true, false] : [true]);
        assert.equal(rows.length, serial ? 2 : 1);
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i], receipt = await json(join(f.work, i ? "accounting-2.json" : "accounting.json"));
          assert.equal(receipt.userMessageSha256, hash(dispatch[i].messageId));
          assert.equal(receipt.requestSha256, hash(row.request_id));
          assert.equal(receipt.responseSha256, hash(row.provider_id));
          assert.deepEqual(receipt.tokens, [row.input_tokens, row.output_tokens, row.total_tokens]);
          if (usageExpected) assert.deepEqual(receipt.tokens, usageExpected);
          assert.equal(row.http_status, 200);
          assert.equal(row.user_path, "/projects/t3shepherd/roles/fixture");
        }
      } else {
        assert.deepEqual(calls, cancelUpload ? [] : [true]);
        assert.equal(transportClosed, !cancelUpload);
        assert.deepEqual(rows, []);
        for (const name of ["accounting.json", "accounting-2.json", "ordinary-ready.json", "restore-refused.json"]) {
          assert.equal(await exists(join(f.work, name)), false, name);
        }
        assert.equal((await json(join(f.work, "restored.json"))).baselineSha256, hash(f.baseline));
        assert.equal(await readFile(f.settings, "utf8"), f.baseline);
        assert.equal(await exists(join(f.home, "config.toml")), false);
        if (held) {
          assert.equal(JSON.parse(stdout).result, "restored");
          const [closedIndex, interruptIndex, exitIndex] = ["outer-transport-closed", "interrupt", "native-exited-before-restore"]
            .map(event => trace.findIndex(item => item.event === event));
          assert.ok(closedIndex >= 0 && closedIndex < interruptIndex && interruptIndex < exitIndex,
            "the actual outer request closed before the owned interrupt, and the native group exited before restore");
        }
        if (cancelUpload) {
          assert.equal(JSON.parse(stdout).result, "restored");
          assert.equal(trace.some(item => item.event === "upload-pull-forwarded"), false);
          assert.ok(trace.some(item => item.event === "native-exited-before-restore"));
        }
      }
      assert.ok([bearer, account].every(value => !stdout.includes(value) && !stderr.includes(value)));
      await scanPrivateFiles(f.base, f.auth, [bearer, account]);
    });
}

test("Codex auth CONNECT requires the pinned authority and matching TLS name", { timeout: 12_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-native-connect-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = tlsServer(await certificate(root, codexAuthHost), socket => socket.end("synthetic TLS reply"));
  const port = await listen(local);
  t.after(() => close(local));
  let dials = 0;
  const stop = await startCodexAuthRelay(root, signal => { dials++; return connect({ host: "127.0.0.1", port, signal }); });
  t.after(stop);
  const proxy = await startCodexAuthConnect(root);
  t.after(proxy.stop);
  async function tunnel(authority) {
    return new Promise((resolve, reject) => {
      const client = request(proxy.url, { method: "CONNECT", path: authority, headers: { host: authority },
        signal: AbortSignal.timeout(4000) });
      client.once("error", reject);
      client.once("connect", (response, socket) => resolve({ status: response.statusCode, socket }));
      client.end();
    });
  }
  const wrong = await tunnel("unexpected.invalid:443");
  wrong.socket.destroy();
  assert.equal(wrong.status, 403);
  const expected = await tunnel(codexAuthHost + ":443");
  assert.equal(expected.status, 200);
  const secure = connectTls({ socket: expected.socket, servername: codexAuthHost, ca: await readFile(join(root, "synthetic.crt")) });
  let text = "";
  for await (const chunk of secure) text += chunk;
  assert.equal(text, "synthetic TLS reply");
  const mismatch = await tunnel(codexAuthHost + ":443");
  const denied = connectTls({ socket: mismatch.socket, servername: "unexpected.invalid" });
  await assert.rejects(once(denied, "secureConnect"));
  assert.equal(dials, 1);
  assert.equal(await stop(), true);
});

test("native enrollment refuses loose auth file permissions before opening ingress", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-native-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await provision(root, "serial", "synthetic-fixture", "fixture-account");
  await chmod(f.auth, 0o644);
  await assert.rejects(exec(process.execPath, [cli, "start", f.base, f.pin]), { code: 1 });
  assert.equal(await exists(join(f.base, "codex-native-auth")), false);
  assert.equal(await exists(f.work), false);
  assert.equal(await readFile(f.settings, "utf8"), f.baseline);
});
