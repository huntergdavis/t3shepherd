import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { startGoModelAttributionShim } from "../../lib/gomodel-attribution-shim.mjs";
import { planPilotPiLaunch } from "../../scripts/gomodel-provider-config.mjs";

const candidatePath = "/attr/p/example/r/writer/prov/pi/v1";
const advertisedIds = ["shepherd/worker", "opencode-go/fixture-model"];
const savedModel = { instanceId: "pilot-pi", model: "fixture-direct/saved-model" };
const directIds = ["fixture-direct/baseline-model", savedModel.model];
const stagedIds = [...directIds, "fixture-direct/staged-marker"].sort();
const commands = ["get_state", "get_available_models"];
const launchArgs = ["--no-extensions", "--no-tools"];
const shimToken = "fixture-shim-bearer";
const settings = { defaultProvider: "fixture-direct", defaultModel: "baseline-model" };
const settingsJson = JSON.stringify(settings);

function inventory(instance, env, cwd, offline, selectionSucceeds, directModelSelection) {
  const launchEnv = { ...env, ...Object.fromEntries((instance.environment ?? []).map(({ name, value }) => [name, value])) };
  assert.equal(instance.config.launchArgs, launchArgs.join(" "));
  const args = ["--mode", "rpc", "--no-session", ...launchArgs];
  if (offline) args.push("--offline");

  const sequence = commands.map(type => ({ message: { type, id: type }, success: true }));
  if (selectionSucceeds !== undefined) {
    sequence.push(
      {
        message: { id: "set_model", type: "set_model", provider: "gomodel", modelId: advertisedIds[0] },
        success: selectionSucceeds,
      },
      { message: { id: "after_selection", type: "get_state" }, success: true },
    );
  }
  if (directModelSelection) {
    const [provider, modelId] = directModelSelection.model.split("/");
    sequence.push(
      { message: { id: "set_direct", type: "set_model", provider, modelId }, success: true },
      { message: { id: "after_direct", type: "get_state" }, success: true },
    );
  }

  return new Promise((resolve, reject) => {
    const replies = new Map();
    const child = execFile(process.execPath, [instance.config.binaryPath, ...args], {
      cwd, env: launchEnv, timeout: 15000,
    }, error => {
      if (error) return reject(error);
      resolve(replies);
    });
    function sendNext() {
      const next = sequence[replies.size];
      if (next) child.stdin.write(JSON.stringify(next.message) + "\n");
      else child.stdin.end();
    }
    createInterface({ input: child.stdout }).on("line", line => {
      try {
        const row = JSON.parse(line);
        const next = sequence[replies.size];
        if (row.type === "response" && next && row.id === next.message.id) {
          assert.equal(row.success, next.success, row.id);
          replies.set(row.id, row.data);
          sendNext();
        }
      } catch (error) {
        child.kill();
        reject(error);
      }
    });
    child.stdin.on("error", reject);
    sendNext();
  });
}

test("the Pi 1.4.0 RPC catalog ignores the proposed discovery block", { timeout: 90000 }, async t => {
  const { PI_FIXTURE_PACKAGE, TMPDIR } = process.env;
  assert.ok(isAbsolute(PI_FIXTURE_PACKAGE ?? "") && isAbsolute(TMPDIR ?? ""), "Set the fixture package and TMPDIR");
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"], "Run in the disposable loopback-only namespace");
  const pkg = JSON.parse(await readFile(join(PI_FIXTURE_PACKAGE, "package.json"), "utf8"));
  assert.equal(pkg.name, "@earendil-works/pi-coding-agent");
  assert.equal(pkg.version, "1.4.0");
  assert.equal(pkg.bin.pi, "dist/bundle/cli.js");
  const home = await mkdtemp(join(TMPDIR, "pi-discovery-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "empty-project");
  await mkdir(cwd);

  const requests = [];
  const catalog = { object: "list", data: advertisedIds.map(id => ({ id, object: "model" })) };
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(catalog));
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const baseUrl = origin + candidatePath;
  const directUrl = origin + "/direct/v1";
  const control = await fetch(baseUrl + "/models");
  assert.equal(control.status, 200);
  assert.deepEqual(await control.json(), catalog);

  const directModels = {
    "fixture-direct": {
      baseUrl: directUrl, api: "openai-completions", apiKey: "fixture-key",
      models: directIds.map(slug => ({ id: slug.split("/")[1] })),
    },
  };
  const stagedModels = {
    "fixture-direct": { ...directModels["fixture-direct"],
      models: [...directModels["fixture-direct"].models, { id: "staged-marker" }] },
  };
  const candidate = {
    baseUrl, api: "openai-completions", apiKey: "$T3SHEPHERD_PI_SHIM_TOKEN",
    discovery: { type: "openai-models-list" },
  };
  async function profile(name, providers, defaults = settings) {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "settings.json"), JSON.stringify(defaults));
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers }));
    return dir;
  }
  const homeDefaultModel = "home-default-model";
  await profile(".pi/agent", {
    "fixture-direct": { ...directModels["fixture-direct"], models: [{ id: homeDefaultModel }] },
  }, { ...settings, defaultModel: homeDefaultModel });
  const directDir = await profile("inherited-direct", directModels);
  const stagedDir = await profile("staged", { ...stagedModels, gomodel: candidate });
  const explicitDir = await profile("explicit-control", {
    ...stagedModels, gomodel: { ...candidate, models: advertisedIds.map(id => ({ id })) },
  });

  const baseline = {
    providerInstances: {
      "pilot-pi": {
        driver: "pi",
        config: { binaryPath: join(PI_FIXTURE_PACKAGE, pkg.bin.pi), launchArgs: launchArgs.join(" ") },
      },
    },
  };
  const env = {
    PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home,
    XDG_CACHE_HOME: join(home, "cache"), XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
  };
  const directEnv = { ...env, PI_CODING_AGENT_DIR: directDir };
  const options = { stagedAgentDir: stagedDir, shimToken, directModelSelection: savedModel, directEnv };
  const plan = planPilotPiLaunch(baseline, options);
  const staged = plan.apply(baseline);
  const stagedEnv = {
    ...env, T3SHEPHERD_BYPASS_GOMODEL: "1", PI_CODING_AGENT_DIR: stagedDir, T3SHEPHERD_PI_SHIM_TOKEN: shimToken,
  };
  const bypass = plan.prepareBypass(staged, stagedEnv);
  assert.equal(bypass.env.T3SHEPHERD_PI_SHIM_TOKEN, undefined);
  const defaultPlan = planPilotPiLaunch(baseline, {
    ...options, directEnv: env, directModelSelection: { instanceId: "pilot-pi", model: "default" },
  });
  const homeBypass = defaultPlan.prepareBypass(defaultPlan.apply(baseline), stagedEnv);
  assert.equal(homeBypass.env.T3SHEPHERD_PI_SHIM_TOKEN, undefined);
  const defaultReplies = await inventory(homeBypass.settings.providerInstances["pilot-pi"], homeBypass.env, cwd, true);
  assert.equal(defaultReplies.get("get_state").model.id, homeDefaultModel);
  t.diagnostic(`bypass with no saved override selected ${homeDefaultModel}`);
  const explicit = planPilotPiLaunch(baseline, { ...options, stagedAgentDir: explicitDir }).apply(baseline);
  const restored = plan.restore(staged);
  for (const [name, launch, offline, expected, selectionSucceeds] of [
    ["staged status probe", { settings: staged, env: directEnv }, true, stagedIds],
    ["staged without --offline", { settings: staged, env: directEnv }, false, stagedIds],
    ["bypass", bypass, true, directIds, false],
    ["restored", { settings: restored, env: directEnv }, true, directIds, false],
    ["explicit models control", { settings: explicit, env: directEnv }, true,
      [...stagedIds, ...advertisedIds.map(id => `gomodel/${id}`)].sort(), true],
  ]) {
    const instance = launch.settings.providerInstances["pilot-pi"];
    const replies = await inventory(instance, launch.env, cwd, offline, selectionSucceeds, launch.modelSelection);
    assert.equal(replies.size, commands.length + (selectionSucceeds === undefined ? 0 : 2) + (launch.modelSelection ? 2 : 0), name);
    const state = replies.get("get_state");
    assert.equal(state.model.provider, settings.defaultProvider, name);
    assert.equal(state.model.id, settings.defaultModel, name);
    assert.equal(state.model.baseUrl, directUrl, name);
    const models = replies.get("get_available_models").models.map(({ provider, id }) => `${provider}/${id}`).sort();
    assert.deepEqual(models, expected, name);
    if (selectionSucceeds !== undefined) {
      const { model } = replies.get("after_selection");
      assert.deepEqual([model.provider, model.id], selectionSucceeds
        ? ["gomodel", advertisedIds[0]] : [settings.defaultProvider, settings.defaultModel], name);
      t.diagnostic(`${name} ${selectionSucceeds ? "accepted" : "refused"} the explicit gateway selection`);
    }
    if (launch.modelSelection) {
      const { model } = replies.get("after_direct");
      assert.equal(`${model.provider}/${model.id}`, savedModel.model);
      t.diagnostic(`bypass selected ${model.provider}/${model.id}`);
    }
    t.diagnostic(`${name} returned ${models.join(", ")}`);
  }
  assert.equal(await readFile(join(directDir, "settings.json"), "utf8"), settingsJson);
  assert.equal(await readFile(join(stagedDir, "settings.json"), "utf8"), settingsJson);
  assert.deepEqual(JSON.parse(await readFile(join(directDir, "models.json"), "utf8")), { providers: directModels });
  assert.deepEqual(JSON.parse(await readFile(join(stagedDir, "models.json"), "utf8")), {
    providers: { ...stagedModels, gomodel: candidate },
  });
  assert.equal(await readFile(join(explicitDir, "settings.json"), "utf8"), settingsJson);

  const shim = await startGoModelAttributionShim({ gomodelUrl: origin });
  t.after(shim.close);
  const headers = { authorization: `Bearer ${shimToken}` };
  const models = await fetch(shim.url + candidatePath + "/models", { headers });
  const chat = await fetch(shim.url + candidatePath + "/chat/completions", { method: "POST", headers, body: "{}" });
  assert.equal(models.status, 400);
  assert.equal(chat.status, 400);
  assert.deepEqual(requests, [`GET ${candidatePath}/models`], "Only the explicit HTTP control reached the mock");
  t.diagnostic("Pi and the shim sent zero requests to the mock. The shim rejected both candidate paths with 400.");
});
