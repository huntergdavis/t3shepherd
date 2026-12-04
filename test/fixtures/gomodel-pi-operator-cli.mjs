import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { piReleaseDigest } from "../../scripts/gomodel-pi-stage-mounts.mjs";
import { startNativePiT3, until } from "../../scripts/gomodel-pi-native-t3.mjs";
import { fixtureUpstreamHost, piOpencodeModel, piOpencodeOrigin, piOpencodePath } from "../../lib/gomodel-egress-relay.mjs";
import { piFixtureBaseline } from "./gomodel-pi-cold-start.mjs";

const checkout = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./", import.meta.url));
const scratch = await mkdtemp(join(process.env.TMPDIR, "pi-native-"));
const root = join(scratch, "approval");
const run = join(root, "run-synthetic");
const stock = join(run, "stock");
const work = join(run, "work");
const cwd = join(work, "project");
const seed = join(stock, "t3-seed");
const upstream = await realpath(process.env.PI_OPERATOR_STOCK);
const credential = "synthetic-pi-operator-tls-only";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const hash = async path => sha(await readFile(path));
const write = (path, data) => writeFile(path, data, { mode: 0o600, flag: "wx" });
const json = (path, data) => write(path, JSON.stringify(data));
let server;
try {
  for (const path of [root, run, stock, work, cwd, seed, join(stock, "profile-staged"), join(stock, "profile-direct")]) {
    await mkdir(path, { mode: 0o700 });
  }
  await cp(join(upstream, "t3"), join(stock, "t3"), { recursive: true });
  await cp(join(upstream, "node_modules"), join(stock, "node_modules"), { recursive: true, dereference: true });
  await cp(join(upstream, "gomodel"), join(stock, "gomodel"));
  const packageRoot = join(stock, "node_modules/@earendil-works/pi-coding-agent");
  const pkg = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  const pi = await realpath(join(packageRoot, pkg.bin.pi));
  const artifacts = { t3: join(stock, "t3/t3"), node: await realpath(process.execPath), pi, gateway: join(stock, "gomodel") };
  const pins = Object.fromEntries(await Promise.all(Object.entries(artifacts).map(async ([role, path]) => [role, await hash(path)])));
  assert.equal(pins.t3, "8c2326d938f3bb9d13853a2e66a385f78eb556c27e1224d77a994e678efd9095");
  assert.equal(pins.pi, "e79626f2dd6f94aa45d30f3fa63cd84319a6eefcd150b353cfaf274366926774");
  assert.equal(pins.gateway, "2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c");
  const te = await startNativePiT3({ bin: artifacts.t3, base: seed, cwd, discoveryTimeout: 120_000,
    env: { PATH: "/usr/bin:/bin", HOME: seed, TMPDIR: seed, LANG: "C.UTF-8", T3CODE_DISABLE_TELEMETRY: "1" } });
  await te.stop();
  const stageExtension = (await readFile(join(fixture, "gomodel-pi-cold-start-extension.mjs"), "utf8"))
    .replace("process.env.PI_FIXTURE_PACKAGE", JSON.stringify(packageRoot))
    .replace("process.env.PI_FIXTURE_PENDING_BASE", '"http://127.0.0.1:1/pending/v1"');
  const stagedSource = join(stock, "staged-extension.mjs");
  await write(stagedSource, stageExtension);
  const observer = (await readFile(join(fixture, "gomodel-pi-replay-observer.mjs"), "utf8"))
    .replace('"./gomodel-pi-cold-start-extension.mjs"', JSON.stringify(stagedSource));
  await write(join(stock, "observer.mjs"), observer);
  await json(join(stock, "profile-staged/settings.json"), { extensions: [stagedSource, join(stock, "observer.mjs")] });
  await json(join(stock, "profile-direct/settings.json"), { defaultProvider: "fixture-direct", defaultModel: "saved-direct",
    extensions: [join(fixture, "gomodel-pi-native-direct.mjs"), join(stock, "observer.mjs")] });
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
      res.end(frame({}, "stop") + frame({}, null, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }) + "data: [DONE]\n\n");
    })().catch(error => { failures.push(error); res.destroy(); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseline = join(run, "baseline.json"), configuration = join(run, "configuration.json");
  await json(baseline, piFixtureBaseline(pi));
  await json(configuration, { gatewayPort: 21120, prompt: "Reply once.", directPrompt: "Direct smoke.",
    directSelection: { instanceId: "pilot-pi", model: "fixture-direct/saved-direct" } });
  await write(join(run, "credential-synthetic"), credential);
  const adapter = join(root, "site-binding.mjs");
  await cp(join(checkout, "scripts/gomodel-pi-site-binding.mjs"), adapter);
  const [revision, tree] = execFileSync("/usr/bin/git", ["rev-parse", "HEAD", "HEAD^{tree}"],
    { cwd: checkout, encoding: "utf8" }).trim().split("\n");
  const plan = { version: 1, approvalId: "synthetic", epoch: "synthetic", operator: userInfo().username,
    host: hostname(), uid: process.getuid(), release: { revision, tree, pushCi: "47316175469" },
    lane: { environment: te.environmentId, project: "example", role: "writer", thread: "writer-thread", cwd,
      instance: "pilot-pi", provider: "pi", model: "shepherd/worker", mappedModel: piOpencodeModel, mappedProvider: "opencode-go" },
    transport: { origin: piOpencodeOrigin, endpoint: piOpencodePath, credential: "synthetic" },
    artifacts, pins, stockSha256: await piReleaseDigest(stock), configuration, baseline,
    configurationSha256: await hash(configuration), baselineSha256: await hash(baseline), adapterSha256: await hash(adapter),
    budget: { turns: 1, bypass: 1, restore: 1, uploadBytes: 131072, outputTokens: 256, totalTokens: 262144 },
    denials: ["missing-bearer", "wrong-model", "wrong-endpoint", "wrong-lane"],
    window: { notBefore: new Date(Date.now() - 1000).toISOString(), deadline: new Date(Date.now() + 360000).toISOString() },
  };
  await json(join(run, "launch.json"), plan);
  const inode = async path => { const { dev, ino } = await stat(path); return dev + ":" + ino; };
  await json(join(root, "approval-synthetic.json"), { decision: "approved", purpose: "pi-stage", id: "synthetic",
    epoch: "synthetic", planSha256: sha(JSON.stringify(plan)), custody: await inode(root), run: await inode(run) });
  async function request() {
    const child = spawn(process.execPath, ["--import", join(fixture, "gomodel-pi-operator-cli-hook.mjs"),
      join(checkout, "scripts/gomodel-pi-stage.mjs"), "--approved-stage", root, "synthetic", "synthetic", "47316175469"], {
      cwd: checkout, env: { ...process.env, PI_OPERATOR_TLS_PORT: String(server.address().port), PI_OPERATOR_TLS_CERT: certificate },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const closed = once(child, "close");
    const output = Buffer.concat(await Array.fromAsync(child.stdout)).toString();
    const [code] = await closed;
    return { code, receipt: JSON.parse(output) };
  }
  const qualified = await request();
  console.log(JSON.stringify({ revision, tree, adapterSha256: plan.adapterSha256, scratch, qualified, calls }));
  assert.deepEqual(failures, []);
  assert.equal(qualified.code, 0);
  assert.equal(qualified.receipt.result, "qualified");
  assert.equal(qualified.receipt.cleanup, true);
  const repeat = await request();
  console.log(JSON.stringify({ repeat, calls }));
  assert.equal(repeat.code, 1);
  assert.equal(repeat.receipt.result, "refused");
  assert.deepEqual(calls, [{ method: "POST", path: piOpencodePath }]);
} finally {
  server?.closeAllConnections();
  server?.close();
  if (process.env.PI_OPERATOR_KEEP !== "1") await rm(scratch, { recursive: true, force: true });
}
