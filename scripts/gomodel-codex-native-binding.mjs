import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { startGoModelAttributionShim } from "../lib/gomodel-attribution-shim.mjs";
import { codexCanary as canary } from "../lib/gomodel-codex-canary.mjs";
import { createT3AttributionResolver } from "../lib/t3-attribution-resolver.mjs";
import { planProviderConfig } from "./gomodel-provider-config.mjs";
import { startNativePiT3, until } from "./gomodel-pi-native-t3.mjs";

const requireBinding = condition => {
  if (!condition) throw new Error("codex_native_binding_refused");
};
const privateFile = { mode: 0o600 };

const digest = value => createHash("sha256").update(value).digest("hex");

// Offline composition with the existing claimed relay. The relay owns OAuth,
// admission and accounting. T3 owns the app-server and native projection.
export async function bindNativeCodex({ launch, ready, t3, codex, directSettings, directHome,
  runPath, mcpArgs, signal, relay }) {
  const { scope } = launch;
  requireBinding(Object.keys(networkInterfaces()).join() === "lo" && ready.result === "ready");
  await launch.checkBinding();
  const { environment: base, projectPath: cwd, project, role, thread, providerInstance, prompt } = scope;
  const custody = dirname(base);
  requireBinding(runPath === join(custody, "run-" + launch.launchEpoch) && directHome === join(custody, "direct-home"));
  const stateDbPath = join(base, "userdata", "statev2.sqlite");
  const settings = join(base, "userdata", "settings.json");
  const selection = { instanceId: providerInstance, model: canary.model };
  const profile = join(runPath, "codex-home");
  const config = join(profile, "config.toml");
  const directConfig = join(directHome, "config.toml");
  const directBytes = await readFile(directConfig);
  requireBinding(isDeepStrictEqual(scope.nativeBinding, {
    t3, codex, directSettingsSha256: digest(directSettings), directProfileSha256: digest(directBytes), mcpArgs,
  }));
  const shimToken = randomBytes(32).toString("hex");
  const ingress = (await readFile(join(runPath, "ingress.key"), "utf8")).trim();
  const env = { PATH: "/usr/bin:/bin", HOME: base, TMPDIR: base, LANG: "C.UTF-8",
    T3CODE_DISABLE_TELEMETRY: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const launchServer = extra => startNativePiT3({ bin: t3, base, cwd, env: { ...env, ...extra } });
  let server, shim, shimOrigin, routedApp;
  const verifyApp = async (home, key, parent = server.pid) => until(async () => {
    for (const pid of (await readdir("/proc")).filter(entry => /^\d+$/.test(entry))) {
      const args = await readFile("/proc/" + pid + "/cmdline", "utf8").catch(() => "");
      const argv = args.split("\0");
      if (argv[0] !== codex || argv[1] !== "app-server") continue;
      const procEnv = (await readFile("/proc/" + pid + "/environ", "utf8").catch(() => "")).split("\0");
      if (!procEnv.includes("CODEX_HOME=" + home)) continue;
      const stat = await readFile("/proc/" + pid + "/stat", "utf8").catch(() => "");
      const tail = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(tail[1]) !== parent) continue;
      requireBinding(mcpArgs.every(arg => argv.includes(arg)) &&
        procEnv.find(value => value.startsWith("T3SHEPHERD_CODEX_CANARY_KEY=")) ===
          (key ? "T3SHEPHERD_CODEX_CANARY_KEY=" + key : undefined) &&
        !procEnv.some(value => /^(CHATGPT_API_KEY|OPENAI_API_KEY|CODEX_API_KEY)=/.test(value)));
      return { pid, start: tail[19] };
    }
  }, "bound stock Codex app-server", 20000);
  const stopped = ({ pid, start }) => until(async () => {
    const stat = await readFile("/proc/" + pid + "/stat", "utf8").catch(() => "");
    const tail = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return tail[19] !== start || tail[0] === "Z";
  }, "stock Codex app-server exit", 5000);
  const projectCommand = (rpc, id) => rpc("projects.mutate", {
    type: "project.create", commandId: randomUUID(), projectId: id, title: id, workspaceRoot: cwd,
  });
  const threadCommand = (rpc, id) => rpc("orchestration.launchThread", {
    commandId: randomUUID(), projectId: project, threadId: id, title: "Codex qualification",
    generateTitle: false, modelSelection: selection, runtimeMode: "approval-required",
    interactionMode: "default", workspaceStrategy: { type: "root" },
  });
  const projectRun = async rpc => (await rpc("orchestration.getThreadProjection", { threadId: thread })).runs.at(-1);
  try {
    // Prepare the native environment without a routed credential. The shim is
    // configured only from native identity and the operator's disposable binding.
    server = await launchServer();
    await projectCommand(server.rpc, project);
    await threadCommand(server.rpc, thread);
    const environmentId = server.environmentId;
    await server.stop();
    await launch.checkBinding();
    const registryDbPath = join(base, "codex-role.sqlite");
    const registry = new DatabaseSync(registryDbPath);
    try {
      registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
      registry.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, NULL)").run(environmentId, project, role, thread);
    } finally { registry.close(); }
    const hints = { projectId: project, threadId: thread, providerInstanceId: providerInstance };
    const attribution = { stateDbPath, registryDbPath, environmentId, hints };
    const resolve = createT3AttributionResolver({ ...attribution, ttlMs: 0 });
    shim = await startGoModelAttributionShim({ gomodelUrl: "http://127.0.0.1:" + ready.port, attribution,
      nativeCodex: { shimToken, gatewayToken: ingress, async resolveProjection(requestSignal) {
        const lifetime = AbortSignal.any([signal, requestSignal, AbortSignal.timeout(3500)]);
        while (!lifetime.aborted) {
          const value = resolve({ ...hints, provider: "codex" });
          if (value.project === project && value.role === role && !value.ambiguous) return value;
          await delay(35, undefined, { signal: lifetime });
        }
        return undefined;
      } } });
    shimOrigin = shim.url;
    const original = await readFile(config, "utf8");
    const needle = 'base_url = "http://127.0.0.1:' + ready.port + '/v1"';
    requireBinding(original.split(needle).length === 2);
    await writeFile(config, original.replace(needle, 'base_url = "' + shim.url + '/shared/prov/codex/v1"'), privateFile);

    server = await launchServer({ T3SHEPHERD_CODEX_CANARY_KEY: shimToken });
    requireBinding(server.environmentId === environmentId);
    signal.throwIfAborted();
    await server.rpc("orchestration.dispatchCommand", {
      type: "message.dispatch", commandId: randomUUID(), threadId: thread, messageId: randomUUID(),
      text: prompt, attachments: [], createdBy: "user", creationSource: "server", freshContext: true,
      dispatchMode: { type: "start_immediately" },
    });
    routedApp = await verifyApp(profile, shimToken);
    const run = await until(async () => {
      signal.throwIfAborted();
      const candidate = await projectRun(server.rpc);
      return candidate?.completedAt && candidate;
    }, "native Codex completion", 50000);
    requireBinding(run.status === "completed" &&
      run.modelSelection?.instanceId === selection.instanceId && run.modelSelection?.model === selection.model);
    await server.stop();
    await stopped(routedApp);
    const receipt = await relay;
    requireBinding(receipt.result === "pass" && receipt.slotClosed && receipt.ingressRevoked);

    const stagedSettings = await readFile(settings);
    requireBinding(digest(stagedSettings) === scope.settingsSha256);
    const directConfigEntry = JSON.parse(directSettings).providerInstances[providerInstance].config;
    const args = mcpArgs.flatMap(arg => ["-c", arg]);
    requireBinding(directConfigEntry.homePath === directHome && directConfigEntry.binaryPath === codex &&
      directConfigEntry.launchArgs === "--stdio " + mcpArgs.map(arg => "-c '" + arg + "'").join(" "));
    const launchPlan = planProviderConfig({ providerInstances: { codex: { driver: "codex",
      launch: { argv: args, env: { CODEX_HOME: directHome } },
    } } }, "codex", { shimUrl: shim.url });

    async function observeProbe(flags) {
      const selected = launchPlan.select(flags).launch;
      const bypassed = selected.env.CODEX_HOME === directHome &&
        isDeepStrictEqual(selected.argv, args);
      const home = bypassed ? directHome : profile;
      const child = spawn(codex, ["app-server", ...selected.argv], {
        cwd, env: { ...env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "ignore"],
      });
      const exit = once(child, "close");
      child.stdin.on("error", () => {});
      const lines = createInterface({ input: child.stdout });
      try {
        child.stdin.write(JSON.stringify({ id: 1, method: "initialize",
          params: { clientInfo: { name: "codex-bypass-proof", version: "1.0.0" } } }) + "\n");
        const [line] = await once(lines, "line", { signal: AbortSignal.timeout(12000) });
        const reply = JSON.parse(line);
        requireBinding(reply.id === 1 && reply.result);
        const identity = await verifyApp(home, undefined, process.pid);
        requireBinding(Number(identity.pid) === child.pid);
        const argv = (await readFile("/proc/" + child.pid + "/cmdline", "utf8")).split("\0").filter(Boolean);
        requireBinding(isDeepStrictEqual(argv, [codex, "app-server", ...selected.argv]));
        return home === directHome && isDeepStrictEqual(argv.slice(2), args);
      } finally {
        lines.close();
        child.stdin.end();
        if (!await Promise.race([exit, delay(5000, null, { ref: false })])) {
          child.kill("SIGKILL");
          await exit;
          throw new Error("Codex bypass probe did not exit");
        }
        requireBinding(isDeepStrictEqual(await exit, [0, null]));
      }
    }

    // Start both observations with the approved staged settings still on disk.
    // The negative probe sees the staged argv/profile, even with no relay key.
    requireBinding(!await observeProbe({}));
    requireBinding(await observeProbe({ T3SHEPHERD_BYPASS_GOMODEL: "1" }));
    requireBinding((await readFile(settings)).equals(stagedSettings));
    await writeFile(settings, directSettings, privateFile);
    server = await launchServer();
    requireBinding(server.environmentId === environmentId);
    await threadCommand(server.rpc, "direct-restore");
    await server.stop();
    requireBinding((await readFile(settings)).equals(directSettings) && (await readFile(directConfig)).equals(directBytes));
    return { runId: run.id, shimOrigin };
  } finally {
    try {
      await server?.stop();
      // Restore the approved bytes even if the forward path was refused.
      if (!(await readFile(settings)).equals(directSettings)) await writeFile(settings, directSettings, privateFile);
      requireBinding((await readFile(settings)).equals(directSettings) && (await readFile(directConfig)).equals(directBytes));
    }
    finally {
      await shim?.close();
      if (routedApp) await stopped(routedApp);
    }
  }
}
