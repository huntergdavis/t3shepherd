import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { codexCanary as canary } from "../../lib/gomodel-codex-canary.mjs";
import { GOMODEL_BINARY_SHA256 } from "../../lib/gomodel-release.mjs";

export const sha256 = value => createHash("sha256").update(value).digest("hex");
export const writePrivateJson = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });

export async function prepareCanaryLaunch(root, { binary, authFile, deadline, destination } = {}) {
  const approvalId = randomUUID(), launchEpoch = randomUUID();
  const runPath = join(root, `run-${launchEpoch}`);
  const environment = join(root, `isolate-${launchEpoch}`);
  const projectPath = join(environment, "project");
  const checkout = join(root, "release");
  for (const path of [checkout, runPath, environment, projectPath, join(environment, "userdata")]) {
    await mkdir(path, { mode: 0o700 });
  }
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", checkout, ...args], {
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
  }).trim();
  git("init", "-q", "-b", "main", "--object-format=sha1");
  await writeFile(join(checkout, "fixture.txt"), "Synthetic release\n");
  git("add", "fixture.txt");
  git("-c", "user.name=Release Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const [revision, tree] = git("rev-parse", "HEAD", "HEAD^{tree}").split("\n");

  async function fixtureBinary(name) {
    const path = join(root, name), contents = `synthetic ${name} bytes\n`;
    await writeFile(path, contents, { mode: 0o500 });
    return { path, sha256: sha256(contents) };
  }
  const t3 = await fixtureBinary("t3");
  const codex = await fixtureBinary("codex");
  const goModel = binary ? {
    path: binary, sha256: GOMODEL_BINARY_SHA256,
  } : await fixtureBinary("gomodel");
  const settingsPath = join(environment, "userdata", "settings.json");
  const settings = { providerInstances: { codex: {
    driver: "codex", enabled: true,
    config: { setupMode: "existing", binaryPath: codex.path, homePath: join(runPath, "codex-home"),
      launchArgs: "--stdio" },
  } } };
  await writePrivateJson(settingsPath, settings);
  const identity = async path => {
    const { dev, ino } = await stat(path, { bigint: true });
    return `${dev}:${ino}`;
  };
  const operator = "fixture-vp", host = "fixture-host";
  const target = {
    launchEpoch, custodyIdentity: await identity(root), run: { path: runPath, identity: await identity(runPath) },
    release: { revision, tree, pushCi: "12345", acceptedWiring: "fixture wiring", t3, codex, goModel },
    window: { notBefore: new Date(Date.now() - 1000).toISOString(),
      deadline: new Date(deadline ?? Date.now() + 120_000).toISOString() },
    scope: {
      host, operator, uid: process.getuid(), environment, project: "t3shepherd", role: "vp-canary", projectPath,
      providerInstance: "codex", thread: randomUUID(), appServer: randomUUID(), profile: "fixture-profile",
      protectedReference: authFile ?? join(root, "fixture-auth.json"), stopRestore: operator,
      settingsSha256: sha256(JSON.stringify(settings)), model: canary.selectedModel, userPath: canary.userPath,
      prompt: canary.prompt, method: "POST", destination: destination ?? {
        name: canary.provider, model: canary.model, origin: "https://fixture-upstream.invalid:1",
        path: "/backend-api/codex/responses", trustSha256: sha256("synthetic trust"),
      },
    },
    policy: { maxAttempts: 1, codexRequestRetries: 0, codexStreamRetries: 0, goModelRetries: 0,
      directRollbackProof: false },
  };
  const approval = { version: 1, id: approvalId, purpose: "codex-relay-canary", decision: "approved",
    ownerDecision: "fixture approval", target };
  const planPath = join(runPath, "launch.json"), approvalPath = join(root, `approval-${approvalId}.json`);
  const save = async () => {
    await writePrivateJson(planPath, target);
    await writePrivateJson(approvalPath, approval);
  };
  await save();
  const inputs = { root, approvalId, runPath, checkout, operator, host,
    destination: structuredClone(target.scope.destination), goModelSha: goModel.sha256 };
  return { inputs, target, runPath, approval, approvalPath, planPath, settings, settingsPath, save };
}
