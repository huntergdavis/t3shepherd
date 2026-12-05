import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { validatePiCustody } from "../scripts/gomodel-pi-stage-mounts.mjs";

const exec = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const inode = async path => { const { dev, ino } = await stat(path); return dev + ":" + ino; };
const save = (path, bytes, mode = 0o600) => writeFile(path, bytes, { mode });

test("Pi CLI refuses an otherwise valid approval under its checkout before either spend", async t => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "pi-custody-cli-")));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const checkout = join(sandbox, "checkout");
  await mkdir(checkout);
  for (const directory of ["lib", "scripts"]) {
    await cp(new URL("../" + directory, import.meta.url), join(checkout, directory), { recursive: true });
  }
  await save(join(checkout, ".gitignore"), "/custody/\n");
  const git = (...args) => exec("/usr/bin/git", args, { cwd: checkout });
  await git("init", "-q");
  await git("add", "-f", "lib", "scripts", ".gitignore");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Synthetic checkout");
  const [revision, tree] = (await git("rev-parse", "HEAD", "HEAD^{tree}")).stdout.trim().split("\n");

  async function run(root, endpoint = "/inference/go/v1/chat/completions") {
    const runPath = join(root, "run-epoch");
    for (const path of [root, runPath, join(root, "isolate-epoch"), join(root, "tmp-epoch")]) {
      await mkdir(path, { mode: 0o700 });
    }
    const artifacts = {}, pins = {};
    for (const role of ["t3", "node", "pi", "gateway"]) {
      artifacts[role] = join(root, role);
      await save(artifacts[role], role, 0o700);
      pins[role] = hash(role);
    }
    const configuration = join(runPath, "configuration.json");
    const baseline = join(runPath, "baseline.json");
    for (const path of [configuration, baseline, join(root, "site-binding.mjs")]) await save(path, "{}");
    await save(join(runPath, "credential-synthetic"), "synthetic-no-provider-credential");
    const now = Date.now();
    const plan = {
      version: 1, approvalId: "approval", epoch: "epoch", operator: userInfo().username,
      host: hostname(), uid: process.getuid(), release: { revision, tree, pushCi: "123" },
      directAuth: { handle: "a".repeat(32), selection: { instanceId: "pilot-pi", model: "opencode-go/direct" } },
      transport: { origin: "https://opencode.ai", endpoint, credential: "synthetic" },
      lane: { environment: "synthetic", project: "test", role: "writer", thread: "thread", cwd: root,
        instance: "pilot-pi", provider: "pi", model: "shepherd/worker", mappedProvider: "opencode-go",
        mappedModel: "deepseek-v4.1-flash" },
      artifacts, pins, configuration, baseline, adapterSha256: hash("{}"),
      configurationSha256: hash("{}"), baselineSha256: hash("{}"),
      budget: { turns: 1, bypass: 1, restore: 1, uploadBytes: 128, outputTokens: 16, totalTokens: 128 },
      window: { notBefore: new Date(now - 1000).toISOString(), deadline: new Date(now + 30000).toISOString() },
      denials: ["missing-bearer", "wrong-model", "wrong-endpoint", "wrong-lane"],
    };
    const bytes = JSON.stringify(plan);
    await save(join(runPath, "launch.json"), bytes);
    await save(join(root, "approval-approval.json"), JSON.stringify({ decision: "approved",
      purpose: "pi-stage", id: "approval", epoch: "epoch", planSha256: hash(bytes),
      custody: await inode(root), run: await inode(runPath) }));
    const error = await exec(process.execPath, [join(checkout, "scripts/gomodel-pi-stage.mjs"),
      "--approved-stage", root, "approval", "epoch", "123"],
    { cwd: checkout, env: { PATH: "/usr/bin:/bin" }, timeout: 15000 }).then(() => assert.fail("Expected refusal"), cause => cause);
    assert.equal(error.code, 1);
    return JSON.parse(error.stdout);
  }

  const inside = join(checkout, "custody");
  assert.deepEqual(await run(inside), { event: "pi-stage", result: "refused" });
  const oldTarget = join(sandbox, "old-target");
  assert.deepEqual(await run(oldTarget, "/zen/go/v1/chat/completions"), { event: "pi-stage", result: "refused" });
  const external = join(sandbox, "checkout-sibling");
  // The missing direct credential is refused after otherwise valid custody and approval checks.
  assert.equal((await run(external)).result, "incomplete");
  for (const marker of ["spent-approval-approval", "spent-epoch-epoch"]) {
    await assert.rejects(readFile(join(inside, marker)), { code: "ENOENT" });
    await assert.rejects(readFile(join(oldTarget, marker)), { code: "ENOENT" });
    await readFile(join(external, marker));
  }
  const alias = join(sandbox, "checkout-alias");
  await symlink(checkout, alias);
  await assert.rejects(validatePiCustody(inside, alias), /pi_stage_mount_refused/);
  await assert.rejects(validatePiCustody("/usr", checkout), /pi_stage_mount_refused/);
  await assert.rejects(validatePiCustody(sandbox, checkout), /pi_stage_mount_refused/);
  await validatePiCustody(external, alias);
});
