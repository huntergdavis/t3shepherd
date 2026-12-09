import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { acknowledgementMaxBytes, openAcknowledgementDirectory, readPrivateJson } from "../lib/gomodel-codex-operator.mjs";
import { stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { GOMODEL_BINARY_SHA256 } from "../lib/gomodel-release.mjs";
import { piOpencodeModel, piOpencodeOrigin, piOpencodePath } from "../lib/gomodel-egress-relay.mjs";
import { fileIdentity, stageWindow } from "../lib/gomodel-stage-supervision.mjs";
import { assertPiDirectModels, validPiDirectAuth } from "./gomodel-pi-direct-auth.mjs";
import { piReleaseDigest, validatePiCustody } from "./gomodel-pi-stage-mounts.mjs";

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const fixture = join(checkout, "test/fixtures");
const settingsMaxBytes = 1024 * 1024;
const modelsMaxBytes = 1024 * 1024;
const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const save = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600, flag: "wx" });
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const slug = value => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const model = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:@+-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:@+-]*)+$/.test(value);
const pinned = {
  t3: "8c2326d938f3bb9d13853a2e66a385f78eb556c27e1224d77a994e678efd9095",
  pi: "e79626f2dd6f94aa45d30f3fa63cd84319a6eefcd150b353cfaf274366926774",
  gateway: GOMODEL_BINARY_SHA256,
};

function requireInput(condition) {
  if (!condition) throw new Error("pi_provision_refused");
}

async function releaseFor(expected) {
  requireInput(expected && /^[0-9]+$/.test(expected.pushCi));
  const git = async (...args) => (await exec("/usr/bin/git", ["--no-optional-locks", "-C", checkout,
    "-c", "core.fsmonitor=false", ...args], { env, timeout: 10_000 })).stdout.trimEnd();
  const [root, revision, tree] = (await git("rev-parse", "--show-toplevel", "HEAD", "HEAD^{tree}")).split("\n");
  requireInput(root === checkout && expected.revision === revision && expected.tree === tree &&
    !await git("status", "--porcelain=v1", "--untracked-files=all"));
  return { revision, tree, pushCi: expected.pushCi };
}

async function seedEnvironment({ stock, t3, node, seed, seedProject }) {
  const source = new URL("./gomodel-pi-native-t3.mjs", import.meta.url).href;
  const code = `
    import { startNativePiT3 } from ${JSON.stringify(source)};
    const [bin, base, cwd] = process.argv.slice(1);
    const server = await startNativePiT3({ bin, base, cwd, env: {
      PATH: "/usr/bin:/bin", HOME: base, TMPDIR: base, LANG: "C.UTF-8",
      T3CODE_DISABLE_TELEMETRY: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    }, useDeadlines: false, sessionTtl: null });
    await server.stop();
    process.stdout.write(server.environmentId);
  `;
  const { stdout } = await exec("/usr/bin/bwrap", [
    "--unshare-all", "--die-with-parent", "--ro-bind", "/usr", "/usr",
    "--ro-bind", checkout, checkout, "--ro-bind", stock, stock,
    "--bind", seed, seed, "--bind", seedProject, seedProject,
    ...(!node.startsWith("/usr/") ? ["--ro-bind", node, node] : []),
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--chdir", seedProject,
    node, "--input-type=module", "-e", code, t3, seed, seedProject,
  ], { env });
  requireInput(identifier(stdout));
  return stdout;
}

async function provisionProfiles({ stock, direct, directSelection, stagedModel, project, role, packageRoot }) {
  const stageSource = join(stock, "staged-extension.mjs");
  const observer = join(stock, "observer.mjs");
  const rollbackObserver = join(stock, "rollback-observer.mjs");
  const source = await readFile(join(fixture, "gomodel-pi-cold-start-extension.mjs"), "utf8");
  const extension = source.replace('["shepherd/worker", "opencode-go/fixture-model"]', JSON.stringify([stagedModel]))
    .replace('"/attr/p/example/r/writer/prov/pi/v1"', JSON.stringify(`/attr/p/${project}/r/${role}/prov/pi/v1`))
    .replace("process.env.PI_FIXTURE_PACKAGE", JSON.stringify(packageRoot))
    .replace("process.env.PI_FIXTURE_PENDING_BASE", '"http://127.0.0.1:1/pending/v1"')
    // The loopback URL would otherwise select Pi's generic OpenAI defaults.
    // Keep the stock OpenCode Go wire schema.
    .replace("performance.now() + 12_000", "Infinity")
    .replace("...options, maxTokens: Math.min(options.maxTokens ?? model.maxTokens, model.maxTokens),", `...options,
      async onPayload(payload, selectedModel) {
        if (!Number.isFinite(options.maxTokens)) {
          delete payload.max_tokens;
          delete payload.max_completion_tokens;
        }
        return options.onPayload?.(payload, selectedModel);
      },`)
    .replace("contextWindow: 8192,", "contextWindow: Infinity,")
    .replace("maxTokens: 256,", `maxTokens: Infinity, compat: {
        supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true,
        maxTokensField: "max_tokens",
      },`);
  await writeFile(stageSource, extension, { mode: 0o600, flag: "wx" });
  const observerSource = (await readFile(join(fixture, "gomodel-pi-replay-observer.mjs"), "utf8"))
    .replace('"./gomodel-pi-cold-start-extension.mjs"', JSON.stringify(stageSource));
  await writeFile(observer, observerSource, { mode: 0o600, flag: "wx" });

  await save(join(stock, "profile-staged/settings.json"), { extensions: [stageSource, observer] });
  const rollbackSource = (await readFile(join(fixture, "gomodel-pi-rollback-observer.mjs"), "utf8"))
    .replace('"./gomodel-pi-cold-start-extension.mjs"', JSON.stringify(stageSource));
  await writeFile(rollbackObserver, rollbackSource, { mode: 0o600, flag: "wx" });
  const directProfile = join(stock, "profile-direct");
  const directSettings = await readPrivateJson(join(direct, "settings.json"), settingsMaxBytes);
  // A caller supplies a curated disposable profile, never a live agent home.
  // Extension paths must be explicitly reviewed and visible inside the worker.
  requireInput(directSettings && !Array.isArray(directSettings) && typeof directSettings === "object" &&
    (directSettings.extensions === undefined || (Array.isArray(directSettings.extensions) &&
      directSettings.extensions.every(path => typeof path === "string" && path.startsWith(checkout + "/")))));
  const entries = await readdir(direct);
  requireInput(entries.every(name => ["settings.json", "models.json"].includes(name)));
  if (entries.includes("models.json")) {
    const models = await readPrivateJson(join(direct, "models.json"), modelsMaxBytes);
    assertPiDirectModels(models, directSelection.model.slice("opencode-go/".length));
    await save(join(directProfile, "models.json"), models);
  }
  await save(join(directProfile, "settings.json"), {
    ...directSettings, extensions: [rollbackObserver, ...(directSettings.extensions ?? [])],
  });
}

async function provision(root, spec) {
  requireInput(isAbsolute(root) && isAbsolute(spec.stock) && isAbsolute(spec.directProfile) &&
    isAbsolute(spec.directSettings) && identifier(spec.approvalId) && identifier(spec.epoch) &&
    identifier(spec.thread) && identifier(spec.credential) && slug(spec.project) && slug(spec.role) && model(spec.model) &&
    /^(shepherd|opencode-go)\//.test(spec.model) &&
    spec.directSelection?.instanceId === "pilot-pi" && model(spec.directSelection.model) &&
    !spec.directSelection.model.startsWith("gomodel/") &&
    Number.isInteger(spec.gatewayPort) && spec.gatewayPort >= 1024 && spec.gatewayPort <= 65535 &&
    [spec.prompt, spec.directPrompt].every(value => typeof value === "string" && value.length > 0));
  const directAuth = { handle: spec.directAuthHandle, selection: spec.directSelection };
  requireInput(validPiDirectAuth(directAuth, spec.credential));
  stageWindow(spec.window, Date.now).check();
  const release = await releaseFor(spec.release);
  await validatePiCustody(root, checkout);
  const custody = await openAcknowledgementDirectory(root);
  const run = join(root, "run-" + spec.epoch);
  let created = false;
  let runDir;
  try {
    const adapter = join(root, "site-binding.mjs");
    const adapterSha256 = await stageFileDigest(adapter);
    requireInput(adapterSha256 === await stageFileDigest(join(checkout, "scripts/gomodel-pi-site-binding.mjs")));
    const stock = join(run, "stock");
    const work = join(run, "work");
    const cwd = join(work, "project");
    const seed = join(stock, "t3-seed");
    const seedProject = join(run, "seed-project");
    await mkdir(run, { mode: 0o700 });
    created = true;
    runDir = await openAcknowledgementDirectory(run);
    for (const directory of [stock, work, cwd, seed, seedProject, join(stock, "profile-staged"), join(stock, "profile-direct")]) {
      await mkdir(directory, { mode: 0o700 });
    }
    for (const name of ["t3", "node_modules", "gomodel"]) {
      await cp(join(spec.stock, name), join(stock, name),
        { recursive: true, dereference: true, force: false, errorOnExist: true });
    }
    const packageRoot = join(stock, "node_modules/@earendil-works/pi-coding-agent");
    const pkg = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
    requireInput(pkg.name === "@earendil-works/pi-coding-agent" && pkg.version === "1.4.0" && typeof pkg.bin?.pi === "string");
    const pi = await realpath(join(packageRoot, pkg.bin.pi));
    requireInput(pi.startsWith(packageRoot + "/"));
    const artifacts = { t3: join(stock, "t3/t3"), node: await realpath(process.execPath), pi, gateway: join(stock, "gomodel") };
    const pins = {};
    for (const [role, path] of Object.entries(artifacts)) {
      pins[role] = await stageFileDigest(path, { executable: role !== "pi" });
      requireInput(role === "node" ? pins.node === spec.nodeSha256 : pins[role] === pinned[role]);
    }

    const baseline = join(run, "baseline.json");
    const configuration = join(run, "configuration.json");
    const direct = await readPrivateJson(spec.directSettings, settingsMaxBytes);
    const instance = direct?.providerInstances?.["pilot-pi"];
    requireInput(instance?.driver === "pi" && instance.config && typeof instance.config.binaryPath === "string" &&
      !instance.environment?.some(row => row.sensitive || ["PI_CODING_AGENT_DIR", "T3SHEPHERD_PI_SHIM_TOKEN",
        "T3SHEPHERD_BYPASS_GOMODEL", "OPENCODE_API_KEY", "NODE_OPTIONS",
        "T3SHEPHERD_PI_DIRECT_AUTH"].includes(row.name)));
    // The disposable worker mounts the pinned stock entrypoint at a new path.
    instance.config.binaryPath = pi;
    await save(baseline, direct);
    await save(configuration, { gatewayPort: spec.gatewayPort, prompt: spec.prompt, directPrompt: spec.directPrompt,
      directSelection: spec.directSelection });
    const budget = { turns: 1, bypass: 1, restore: 1 };
    await provisionProfiles({ stock, direct: spec.directProfile, directSelection: spec.directSelection, stagedModel: spec.model,
      project: spec.project, role: spec.role, packageRoot });
    const environment = await seedEnvironment({ stock, t3: artifacts.t3, node: artifacts.node, seed, seedProject });
    await rm(seedProject, { recursive: true });
    const plan = {
      version: 1, approvalId: spec.approvalId, epoch: spec.epoch, operator: userInfo().username,
      host: hostname(), uid: process.getuid(), release,
      lane: { environment, project: spec.project, role: spec.role, thread: spec.thread, cwd, instance: "pilot-pi",
        provider: "pi", model: spec.model, mappedModel: piOpencodeModel, mappedProvider: "opencode-go" },
      directAuth,
      transport: { origin: piOpencodeOrigin, endpoint: piOpencodePath, credential: spec.credential },
      artifacts, pins, stockSha256: await piReleaseDigest(stock), configuration, baseline,
      configurationSha256: await stageFileDigest(configuration), baselineSha256: await stageFileDigest(baseline),
      adapterSha256, budget, denials: ["missing-bearer", "wrong-model", "wrong-endpoint", "wrong-lane"], window: spec.window,
    };
    const rootIdentity = fileIdentity(await custody.stat());
    const runIdentity = fileIdentity(await runDir.stat());
    requireInput(rootIdentity === fileIdentity(await lstat(root)) && runIdentity === fileIdentity(await lstat(run)));
    stageWindow(plan.window, Date.now).check();
    const wire = JSON.stringify(plan);
    requireInput(Buffer.byteLength(wire) <= acknowledgementMaxBytes);
    await writeFile(join(run, "launch.json"), wire, { mode: 0o600, flag: "wx" });
    return { event: "pi-provision", result: "prepared", release, id: spec.approvalId, epoch: spec.epoch,
      planSha256: digest(wire), custody: rootIdentity, run: runIdentity };
  } catch (error) {
    if (created && runDir && fileIdentity(await runDir.stat()) === fileIdentity(await lstat(run))) {
      await rm(run, { recursive: true });
    }
    throw error;
  } finally {
    await Promise.all([custody.close(), runDir?.close()]);
  }
}

try {
  const [root, spec, ...extra] = process.argv.slice(2);
  requireInput(root && spec && !extra.length && isAbsolute(spec));
  console.log(JSON.stringify(await provision(root, await readPrivateJson(spec))));
} catch {
  console.log(JSON.stringify({ event: "pi-provision", result: "refused" }));
  process.exitCode = 1;
}
