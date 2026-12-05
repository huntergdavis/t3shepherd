import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { readPiDirectAuth } from "../../scripts/gomodel-pi-direct-auth.mjs";

test("stock Pi resolves models.json before env, and the launcher refuses that profile before loading the bound credential", async t => {
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
  const pkg = process.env.PI_FIXTURE_PACKAGE;
  assert.ok(pkg, "Run with pinned stock Pi in PI_FIXTURE_PACKAGE");
  const { ModelRuntime } = await import(pathToFileURL(join(pkg, "dist/core/model-runtime.js")));
  const { ModelRegistry } = await import(pathToFileURL(join(pkg, "dist/core/model-registry.js")));
  const run = await mkdtemp(join(tmpdir(), "pi-auth-precedence-"));
  t.after(() => rm(run, { recursive: true, force: true }));
  const profile = join(run, "stock", "profile-direct");
  await mkdir(profile, { recursive: true });
  const provider = "opencode-go";
  const modelId = "deepseek-v4.1-flash";
  const bound = "fixture-approved-env";
  const override = "fixture-models-override";
  const planSha256 = "a".repeat(64);
  const selection = { instanceId: "pilot-pi", model: provider + "/" + modelId };
  const handle = "b".repeat(32);
  const plan = { directAuth: { handle, selection }, configuration: join(run, "configuration.json"), baseline: join(run, "baseline.json") };
  const modelsPath = join(profile, "models.json");
  const authPath = join(profile, "auth.json");
  const credential = join(run, "direct-credential-" + handle);
  const save = (path, contents) => writeFile(path, JSON.stringify(contents), { mode: 0o600 });
  await save(plan.configuration, { directSelection: selection });
  await save(plan.baseline, {});
  await save(credential, { planSha256, credential: bound });
  await save(authPath, {});
  process.env.OPENCODE_API_KEY = bound;
  t.after(() => { delete process.env.OPENCODE_API_KEY; });

  async function resolve() {
    const runtime = await ModelRuntime.create({ authPath, modelsPath, modelsStorePath: join(profile, "models-cache.json"),
      allowModelNetwork: false, refreshOnCreate: false });
    const registry = new ModelRegistry(runtime);
    const model = registry.find(provider, modelId);
    assert.ok(model);
    const auth = await registry.getApiKeyAndHeaders(model);
    assert.equal(auth.ok, true);
    return auth.apiKey;
  }

  await save(modelsPath, { providers: { [provider]: { apiKey: "!printf " + override } } });
  assert.equal(await resolve() === override, true);
  await assert.rejects(readPiDirectAuth(run, plan, planSha256), /pi_direct_auth_refused/);
  // An invalid credential record must still go unread for the overriding profile.
  await writeFile(credential, "invalid JSON");
  await assert.rejects(readPiDirectAuth(run, plan, planSha256), /pi_direct_auth_refused/);
  await save(credential, { planSha256, credential: bound });
  const eligible = { providers: { [provider]: { modelOverrides: { [modelId]: { maxTokens: 4096 } } } } };
  await save(modelsPath, eligible);
  assert.equal(await resolve() === bound, true);
  assert.equal(await readPiDirectAuth(run, plan, planSha256) === bound, true);
});
