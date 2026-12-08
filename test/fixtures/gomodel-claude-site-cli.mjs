import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { claudeRelease, claudeStageLayout } from "../../lib/gomodel-claude-stage.mjs";
import { startFixtureT3 } from "./t3-pi-fixture-server.mjs";

const exec = promisify(execFile);
const home = process.env.CLAUDE_SITE_FIXTURE_HOME;
const stock = process.env.CLAUDE_SITE_FIXTURE_STOCK;
const evidence = process.env.CLAUDE_SITE_FIXTURE_EVIDENCE;
const epoch = "synthetic-epoch";
const approvalId = "synthetic-approval";
const root = join(home, "workspace/t3shepherd-scratch/vp200-launches");
const layout = claudeStageLayout(root, epoch);
const model = "claude-sonnet-4-6", instance = "claudeAgent", project = "t3shepherd";
const stageThread = "stock-ipc-stage", directThread = "stock-ipc-direct";
const providerCredential = "synthetic-claude-provider-only";
const directHoldPort = 37641;
const artifacts = { t3: join(stock, "t3/t3"), gateway: join(stock, "gomodel"), claude: join(stock, "claude"),
  t3Archive: join(stock, "t3.tar.gz"), gatewayArchive: join(stock, "gateway.tar.gz") };
const sha = value => createHash("sha256").update(value).digest("hex");
const save = (path, contents) => writeFile(path, Buffer.isBuffer(contents) ? contents : JSON.stringify(contents), { mode: 0o600 });
const identity = async path => { const { dev, ino } = await stat(path); return dev + ":" + ino; };

async function seed() {
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
  const { base, project: cwd, tmp, run, settings } = layout;
  for (const path of [run, cwd, tmp, join(base, "userdata"), join(base, "profile")])
    await mkdir(path, { recursive: true, mode: 0o700 });
  await save(settings, { providerInstances: { [instance]: {
    driver: "claudeAgent", displayName: "Offline stock", enabled: true, usageAccess: "denied",
    config: { enabled: true, binaryPath: artifacts.claude },
    environment: Object.entries({ CLAUDE_CONFIG_DIR: join(base, "profile"),
      ANTHROPIC_BASE_URL: "http://127.0.0.1:" + directHoldPort,
      ANTHROPIC_AUTH_TOKEN: "synthetic-direct-only" }).map(([name, value]) => ({ name, value, sensitive: false })),
  } } });
  const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: base, TMPDIR: tmp,
    XDG_RUNTIME_DIR: tmp, T3CODE_DISABLE_TELEMETRY: "1" };
  const t3 = await startFixtureT3({ bin: artifacts.t3, base, cwd, env });
  try {
    const modelSelection = { instanceId: instance, model };
    await t3.rpc("projects.mutate", { type: "project.create", commandId: randomUUID(), projectId: project,
      title: "Synthetic Claude stage", workspaceRoot: cwd, defaultModelSelection: modelSelection });
    for (const threadId of [stageThread, directThread]) await t3.rpc("orchestration.launchThread", {
      commandId: randomUUID(), projectId: project, threadId, title: threadId, generateTitle: false, modelSelection,
      runtimeMode: "approval-required", interactionMode: "default", workspaceStrategy: { type: "root" },
    });
  } finally { await t3.stop(); }
  await save(join(home, "environment.json"), t3.environmentId);
}

function frames(messageId, ordinal) {
  const cache = ordinal === 1 ? { cache_creation_input_tokens: 48, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 48, ephemeral_1h_input_tokens: 0 } } : { cache_read_input_tokens: 48 };
  return [
    { type: "message_start", message: { id: messageId, type: "message", model, role: "assistant",
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 1, ...cache } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Synthetic fixture reply " + ordinal } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ].map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
}

async function fixture() {
  const { settings, baseline, registry, run, configuration } = layout;
  const saved = await readFile(settings);
  await chmod(settings, 0o600);
  await save(baseline, saved);
  const environment = JSON.parse(await readFile(join(home, "environment.json")));
  const db = new DatabaseSync(registry);
  db.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
  db.prepare("INSERT INTO bindings VALUES (?, ?, 'vp-canary', ?, NULL)").run(environment, project, stageThread);
  db.close();
  await chmod(registry, 0o600);
  const settingsIdentity = await identity(settings);
  const config = { ...layout, settingsIdentity, registryIdentity: await identity(registry),
    registrySha256: sha(await readFile(registry)), site: { gatewayPort: 18080, directHoldPort: directHoldPort,
      directThread, outsideModel: "claude-opus-4-6", inputTokenReserve: 2 * 1024 * 1024 + 1024,
      prompts: ["Respond with the first synthetic fixture reply.", "Respond with the second synthetic fixture reply."] } };
  await save(configuration, config);
  const adapterPath = join(root, "site-binding.mjs");
  await copyFile(new URL("../../scripts/gomodel-claude-site-binding.mjs", import.meta.url), adapterPath);
  await chmod(adapterPath, 0o600);
  await writeFile(join(run, "credential-provider"), providerCredential + "\n", { mode: 0o600, flag: "wx" });
  const [revision, tree] = execFileSync("git", ["rev-parse", "HEAD", "HEAD^{tree}"], { encoding: "utf8" }).trim().split("\n");
  const plan = { version: 1, approvalId, epoch, operator: "hunter", host: "cell", uid: process.getuid(),
    canaryReceipt: "7403528037", release: { revision, tree, pushCi: "47295451987" }, pins: claudeRelease, artifacts,
    configuration, configurationSha256: sha(JSON.stringify(config)), baseline, baselineSha256: sha(saved),
    adapterSha256: sha(await readFile(adapterPath)), lane: { environment, project, role: "vp-canary",
      thread: stageThread, instance, model, tenant: "synthetic", cwd: layout.project, scope: "/projects/t3shepherd/roles/vp-canary" },
    upstream: { provider: "anthropic", authMode: "api-key" }, custody: { shim: "shim", inference: "inference", provider: "provider" },
    budget: { messages: 2, maxOutputPerTurn: 4096, maxTokens: 2 * (config.site.inputTokenReserve + 4096) }, ttlMs: 300_000,
    window: { notBefore: new Date(Date.now() - 1000).toISOString(), deadline: new Date(Date.now() + 300_000).toISOString() },
    denials: ["missing-bearer", "outside-model", "outside-model-beta"] };
  await save(join(run, "launch.json"), plan);
  await save(join(root, "approval-" + approvalId + ".json"), { decision: "approved", purpose: "claude-stage",
    id: approvalId, epoch, planSha256: sha(JSON.stringify(plan)), custody: await identity(root), run: await identity(run) });

  const key = join(home, "fixture.key"), cert = join(home, "fixture.cert");
  await exec("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=Synthetic", "-addext", "subjectAltName=DNS:fixture-upstream.invalid",
    "-keyout", key, "-out", cert]);
  let hits = 0;
  const failures = [];
  const upstream = createServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    void (async () => {
      assert.equal(req.headers["x-api-key"], providerCredential);
      assert.ok(req.url === "/v1/messages?beta=true" || req.url === "/v1/messages");
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      assert.equal(body.model, model);
      assert.equal(body.stream, true);
      assert.ok(Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0);
      const ordinal = ++hits;
      assert.ok(ordinal <= 2);
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_site_" + ordinal });
      res.end(frames("msg_site_" + ordinal, ordinal).join(""));
    })().catch(error => { failures.push(error.message); res.destroy(); });
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  let receipt;
  try {
    const env = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, LANG: "C.UTF-8",
      CLAUDE_SITE_FIXTURE_HOME: home, CLAUDE_SITE_FIXTURE_CERT: cert,
      CLAUDE_SITE_FIXTURE_PORT: String(upstream.address().port) };
    const hook = fileURLToPath(new URL("./gomodel-claude-site-cli-hook.mjs", import.meta.url));
    const command = ["--import", hook, "scripts/gomodel-claude-stage.mjs", "--approved-stage",
      approvalId, epoch, plan.release.pushCi];
    const result = await exec(process.execPath, command, { env, timeout: 400_000 }).catch(error => error);
    receipt = JSON.parse(result.stdout);
    await save(join(evidence, "worker-receipt.json"), receipt);
    await copyFile(join(home, "supervisor-failures.jsonl"), join(evidence, "supervisor-failures.jsonl"))
      .catch(error => { if (error.code !== "ENOENT") throw error; });
    await copyFile(join(layout.tmp, "claude-site-failures.jsonl"), join(evidence, "site-failures.jsonl"))
      .catch(error => { if (error.code !== "ENOENT") throw error; });
    let runs;
    const state = new DatabaseSync(join(layout.base, "userdata/statev2.sqlite"), { readOnly: true });
    try {
      runs = state.prepare(`
        SELECT thread_id AS thread, ordinal, status, completed_at IS NOT NULL AS terminal
        FROM orchestration_v2_projection_runs WHERE thread_id IN (?, ?) ORDER BY thread_id, ordinal
      `).all(stageThread, directThread);
      await save(join(evidence, "native-runs.json"), runs);
    } finally { state.close(); }
    await save(join(evidence, "observations.json"), { hits, failures, head: revision, tree, adapterSha256: plan.adapterSha256 });
    assert.equal(await identity(settings), settingsIdentity);
    const finalSettings = await readFile(settings);
    assert.deepEqual(finalSettings, saved);
    await save(join(evidence, "stopped-readback.json"), {
      settingsIdentity, bytes: finalSettings.length, sha256: sha(finalSettings),
    });
    assert.equal(receipt.result, "qualified");
    assert.equal(result.code, undefined);
    assert.equal(hits, 2);
    assert.deepEqual(failures, []);
    assert.equal(receipt.restore.directProcessExited, true);
    for (const [thread, statuses] of [[stageThread, ["completed", "completed", "interrupted"]],
      [directThread, ["interrupted"]]]) {
      assert.deepEqual(runs.filter(run => run.thread === thread).map(run => [run.ordinal, run.status, run.terminal]),
        statuses.map((status, index) => [index + 1, status, 1]));
    }
    const again = await exec(process.execPath, command, { env, timeout: 90_000 }).catch(error => error);
    assert.equal(again.code, 1);
    assert.equal(JSON.parse(again.stdout).result, "refused");
  } finally {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
}

if (process.argv[2] === "seed") await seed();
else await fixture();
