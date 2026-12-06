import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { until } from "../../scripts/gomodel-pi-native-t3.mjs";
import { fixtureUpstreamHost, piOpencodeModel, piOpencodePath } from "../../lib/gomodel-egress-relay.mjs";
import { piFixtureBaseline } from "./gomodel-pi-cold-start.mjs";

const checkout = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./", import.meta.url));
const scratch = await mkdtemp(join(process.env.TMPDIR, "pi-native-"));
const root = join(scratch, "approval");
const run = join(root, "run-synthetic");
const work = join(run, "work");
const upstream = await realpath(process.env.PI_OPERATOR_STOCK);
const credential = "synthetic-pi-operator-tls-only";
const directCredential = "synthetic-pi-direct-only";
const directAuthHandle = "d".repeat(32);
const directSelection = { instanceId: "pilot-pi", model: "opencode-go/" + piOpencodeModel };
import { stageFileDigest } from "../../lib/gomodel-approved-stage.mjs";
const write = (path, data) => writeFile(path, data, { mode: 0o600, flag: "wx" });
const json = (path, data) => write(path, JSON.stringify(data));
let server;
try {
  await mkdir(root, { mode: 0o700 });
  const profile = join(scratch, "saved-direct");
  await mkdir(profile, { mode: 0o700 });
  await json(join(profile, "settings.json"), { defaultProvider: "opencode-go", defaultModel: piOpencodeModel });
  const directSettings = join(scratch, "settings.direct.json");
  const baseline = piFixtureBaseline("/saved/disposable/pi");
  delete baseline.projectSettingsOverrides;
  delete baseline.providerInstances["pilot-pi"].config.launchArgs;
  await json(directSettings, baseline);
  const adapter = join(root, "site-binding.mjs");
  await cp(join(checkout, "scripts/gomodel-pi-site-binding.mjs"), adapter);
  const [revision, tree] = execFileSync("/usr/bin/git", ["rev-parse", "HEAD", "HEAD^{tree}"],
    { cwd: checkout, encoding: "utf8" }).trim().split("\n");
  const spec = join(scratch, "spec.json");
  const input = {
    release: { revision, tree, pushCi: "47316175469" }, approvalId: "synthetic", epoch: "synthetic",
    stock: upstream, nodeSha256: await stageFileDigest(await realpath(process.execPath)),
    directSettings, directProfile: profile, directSelection, directAuthHandle,
    project: "example", role: "writer", thread: "writer-thread", model: "shepherd/worker", credential: "synthetic",
    gatewayPort: 21120, prompt: "Reply once.".padEnd(4096, "x"), directPrompt: "Direct smoke.",
    window: { notBefore: new Date(Date.now() - 1000).toISOString(), deadline: new Date(Date.now() + 480000).toISOString() },
  };
  await json(spec, input);
  assert.ok((await readFile(spec)).length > 4096);
  function provision(custody = root, inputFile = spec) {
    return execFileSync(process.execPath, [join(checkout, "scripts/gomodel-pi-provision.mjs"), custody, inputFile],
      { cwd: checkout, encoding: "utf8" });
  }
  const prepared = JSON.parse(provision());
  assert.equal(prepared.result, "prepared");
  const plan = JSON.parse(await readFile(join(run, "launch.json"), "utf8"));
  assert.deepEqual(plan.release, input.release);
  assert.deepEqual(plan.directAuth, { handle: directAuthHandle, selection: directSelection });
  assert.equal(JSON.parse(await readFile(plan.configuration, "utf8")).prompt, input.prompt);
  assert.equal(await readFile(directSettings, "utf8"), JSON.stringify(baseline));
  assert.equal(Object.hasOwn(JSON.parse(await readFile(plan.baseline, "utf8")).providerInstances["pilot-pi"].config,
    "launchArgs"), false);
  await assert.rejects(readFile(join(root, "approval-synthetic.json")), { code: "ENOENT" });
  assert.throws(provision, error => error.status === 1 && JSON.parse(error.stdout).result === "refused");
  assert.deepEqual(JSON.parse(await readFile(join(run, "launch.json"), "utf8")), plan);
  const certificate = join(scratch, "cert");
  const key = join(scratch, "key");
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=Synthetic", "-addext", "subjectAltName=DNS:" + fixtureUpstreamHost,
    "-keyout", key, "-out", certificate], { stdio: "ignore" });

  const calls = [];
  const failures = [];
  server = createServer({ key: await readFile(key), cert: await readFile(certificate) }, (req, res) => {
    void (async () => {
      calls.push({ method: req.method, path: req.url });
      assert.equal(req.headers.authorization, "Bearer " + credential);
      assert.equal(req.headers["x-gomodel-user-path"], undefined);
      assert.equal(req.headers["x-gomodel-labels"], undefined);
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      assert.equal(body.model, piOpencodeModel);
      assert.equal(body.stream, true);
      assert.deepEqual(body.stream_options, { include_usage: true });
      assert.equal(body.max_tokens, 4096);
      assert.equal(body.max_tokens, plan.budget.outputTokens);
      assert.equal(Object.hasOwn(body, "tools"), false);
      assert.equal(Object.hasOwn(body, "tool_choice"), false);
      assert.equal(Object.hasOwn(body, "max_completion_tokens"), false);
      assert.equal(Object.hasOwn(body, "thinking"), false);
      assert.equal(Object.hasOwn(body, "reasoning_effort"), false);
      assert.equal(Object.hasOwn(body, "store"), false);
      assert.equal(body.messages.some(message => message.role === "developer"), false);
      const id = "chatcmpl-pi-operator-synthetic";
      const frame = (delta, finish_reason, usage) => "data: " + JSON.stringify({
        id, created: 1, object: "chat.completion.chunk", model: piOpencodeModel,
        choices: usage ? [] : [{ index: 0, delta, finish_reason }], ...(usage && { usage }),
      }) + "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame({ role: "assistant", content: "Synthetic approval-bound answer" }, null));
      const first = await until(async () => {
        const current = await readFile(join(work, "staged-profile/first-delta.json"), "utf8").catch(() => null);
        return current && JSON.parse(current);
      }, "stock Pi text before provider tail", 12000);
      assert.equal(first.completionId, id);
      res.end(frame({}, "stop") + frame({}, null, { prompt_tokens: 7, completion_tokens: 513, total_tokens: 520 }) + "data: [DONE]\n\n");
    })().catch(error => { failures.push(error); res.destroy(); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await write(join(run, "credential-synthetic"), credential);
  await json(join(run, "direct-credential-" + directAuthHandle), { planSha256: prepared.planSha256, credential: directCredential });
  const approvalPath = join(root, "approval-synthetic.json");
  const approval = { decision: "approved", purpose: "pi-stage", id: prepared.id,
    epoch: prepared.epoch, planSha256: prepared.planSha256, custody: prepared.custody, run: prepared.run };
  async function request() {
    const child = spawn(process.execPath, ["--import", join(fixture, "gomodel-pi-operator-cli-hook.mjs"),
      join(checkout, "scripts/gomodel-pi-stage.mjs"), "--approved-stage", root, "synthetic", "synthetic", "47316175469"], {
      cwd: checkout, env: { ...process.env, PI_OPERATOR_TLS_PORT: String(server.address().port), PI_OPERATOR_TLS_CERT: certificate,
        PI_OPERATOR_GATE_TRACE: join(scratch, "gate-trace.jsonl") },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const closed = once(child, "close");
    const output = Buffer.concat(await Array.fromAsync(child.stdout)).toString();
    const [code] = await closed;
    return { code, receipt: JSON.parse(output) };
  }
  const legacyPlan = { ...plan, budget: { ...plan.budget, outputTokens: 512 } };
  const legacyDigest = createHash("sha256").update(JSON.stringify(legacyPlan)).digest("hex");
  await json(approvalPath, { ...approval, planSha256: legacyDigest });
  const legacy = await request();
  assert.deepEqual(legacy, { code: 1, receipt: { event: "pi-stage", result: "refused" } });
  assert.deepEqual(calls, []);
  assert.equal((await readdir(root)).some(name => name.startsWith("spent-")), false);
  console.log(JSON.stringify({ legacyApproval: legacy.receipt.result, calls, spendMarkers: [] }));
  await writeFile(approvalPath, JSON.stringify(approval));
  const qualified = await request();
  console.log(JSON.stringify({ revision, tree, adapterSha256: plan.adapterSha256, scratch, qualified, calls }));
  assert.deepEqual(failures, []);
  assert.equal(qualified.code, 0);
  assert.equal(qualified.receipt.result, "qualified");
  assert.equal(qualified.receipt.cleanup, true);
  for (const phase of ["bypass", "restore"]) {
    const stopped = JSON.parse(await readFile(join(work, phase, "userdata/settings.json"), "utf8"));
    assert.equal(Object.hasOwn(stopped, "projectSettingsOverrides"), false);
  }
  assert.equal(JSON.stringify(qualified.receipt).includes(directCredential), false);
  assert.equal((await readdir(work)).some(name => name.startsWith("pa-")), false);
  for (const path of [plan.baseline, plan.configuration, join(run, "launch.json"),
    join(work, "routed/userdata/settings.json"), join(work, "bypass/userdata/settings.json"),
    join(work, "restore/userdata/settings.json"), join(work, "direct-profile/settings.json")]) {
    assert.equal((await readFile(path, "utf8")).includes(directCredential), false);
  }
  assert.deepEqual(qualified.receipt.qualification.usage, [7, 513, 520]);
  assert.match(qualified.receipt.qualification.stoppedSettingsSha256.bypass, /^[a-f0-9]{64}$/);
  assert.equal(qualified.receipt.qualification.stoppedSettingsSha256.restore, qualified.receipt.qualification.stoppedSettingsSha256.bypass);
  const repeat = await request();
  console.log(JSON.stringify({ repeat, calls }));
  assert.equal(repeat.code, 1);
  assert.equal(repeat.receipt.result, "refused");
  assert.deepEqual(calls, [{ method: "POST", path: piOpencodePath }]);

  const oversizedRoot = join(scratch, "oversized");
  await mkdir(oversizedRoot, { mode: 0o700 });
  await cp(adapter, join(oversizedRoot, "site-binding.mjs"));
  const oversizedSpec = join(scratch, "oversized.json");
  const now = Date.now();
  await json(oversizedSpec, { ...input, model: "opencode-go/" + "a".repeat(2250),
    window: { notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 480000).toISOString() } });
  const refused = { event: "pi-provision", result: "refused" };
  assert.throws(() => provision(oversizedRoot, oversizedSpec),
    error => error.status === 1 && error.stdout.trim() === JSON.stringify(refused));
  // The original bug left a launch plan and digest that the launcher could never read.
  assert.deepEqual(await readdir(oversizedRoot), ["site-binding.mjs"]);
  console.log(JSON.stringify({ oversized: refused, partialRun: false, spendMarkers: [] }));
} finally {
  server?.closeAllConnections();
  server?.close();
  if (process.env.PI_OPERATOR_KEEP !== "1") await rm(scratch, { recursive: true, force: true });
}
