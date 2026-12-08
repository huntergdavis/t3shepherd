import { randomBytes, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { constants } from "node:fs";
import { createConnection } from "node:net";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { startGoModelAttributionShim } from "../lib/gomodel-attribution-shim.mjs";
import { piDirectMarker, piObserverDecision } from "../lib/gomodel-pi-diagnostics.mjs";
import { isPiSessionId } from "../lib/gomodel-egress-relay.mjs";
import { verifyStoppedPiSettings } from "../lib/gomodel-pi-stage.mjs";
import { planPilotPiLaunch } from "./gomodel-provider-config.mjs";
import { startNativePiT3, until } from "./gomodel-pi-native-t3.mjs";

const refuse = () => new Error("pi_native_site_refused");
const requireSite = check => { if (!check) throw refuse(); };
const read = async path => JSON.parse(await readFile(path, "utf8"));
const save = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600, flag: "wx" });
const secret = () => randomBytes(32).toString("hex");
const exact = isDeepStrictEqual;
const active = row => row.status === "running" && !row.completedAt;
async function readStableJson(path, { maxBytes = 1024n * 1024n, privateFile = false } = {}) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    requireSite(before.isFile() && before.size <= maxBytes &&
      (!privateFile || (before.mode & 0o777n) === 0o600n && before.nlink === 1n && before.uid === BigInt(process.getuid())));
    const bytes = Buffer.alloc(Number(before.size));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const after = await lstat(path, { bigint: true });
    requireSite(bytesRead === bytes.length && before.dev === after.dev && before.ino === after.ino &&
      before.size === after.size && before.ctimeNs === after.ctimeNs);
    return JSON.parse(bytes);
  } finally { await file.close(); }
}

const closedProcess = pid => stat("/proc/" + pid).then(() => false, error => error.code === "ENOENT");

async function portsClosed(origin) {
  const { hostname, port } = new URL(origin);
  const socket = createConnection({ host: hostname, port: Number(port) });
  try {
    await once(socket, "connect");
    throw refuse();
  } catch (error) {
    if (error.code !== "ECONNREFUSED") throw error;
  } finally { socket.destroy(); }
}

const routeSessionName = "route-session.json";
const pendingSessionName = /^route-session\.json\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function removePiSessionFiles(profile) {
  const directory = await lstat(profile).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!directory) return;
  requireSite(directory.isDirectory());
  const entries = await readdir(profile, { withFileTypes: true });
  await Promise.all(entries.filter(entry => !entry.isDirectory() &&
    (entry.name === routeSessionName || (entry.name.length === routeSessionName.length + 37 &&
      pendingSessionName.test(entry.name)))).map(entry => rm(join(profile, entry.name), { force: true })));
}

export function scopedPiSession(privateBinding, request) {
  requireSite(exact(privateBinding?.request, request) && isPiSessionId(privateBinding?.sessionId));
  return privateBinding.sessionId;
}

export async function readPiTurnReceipt(file, mark) {
  try {
    const receipt = await read(file);
    mark("read");
    return receipt;
  } catch (error) {
    mark(error.code === "ENOENT" ? "missing" : error instanceof SyntaxError ? "invalid-json" : "read-failed");
    throw error;
  }
}

export function observePiUsageRows(rows, milestones) {
  milestones.usageRowObserved = rows.length > 0;
  requireSite(rows.length <= 1);
  return milestones.usageRowObserved;
}

export function readPiGatewayWire(gateway, routed) {
  // EOF can arrive after routed traffic is frozen for the wrong-lane control.
  Object.assign(routed, gateway.progress?.());
  return gateway.wire();
}

export async function stoppedDirect(phase, {
  traffic, savedEnv, directTemplate, launchPlan, staged, directSelection, start, work, config, launch, turn,
  signal, projection, lane, plan, baseline, reportSubstage, reportDirectMarker,
}) {
  // Checkpoints are best-effort and never gate the proof on an IPC reply.
  const checkpoint = value => {
    const report = async () => reportSubstage(phase + ":" + value);
    void report().catch(() => {});
  };
  checkpoint("profile-settings");
  const before = traffic();
  const profile = savedEnv.PI_CODING_AGENT_DIR;
  if (phase === "bypass") await cp(directTemplate, profile, { recursive: true, force: false, errorOnExist: true });
  const bypass = phase === "bypass";
  const prepared = bypass ? launchPlan.prepareBypass(staged, { ...savedEnv, T3SHEPHERD_BYPASS_GOMODEL: "1" }) :
    { settings: launchPlan.restore(staged), env: savedEnv, modelSelection: directSelection };
  checkpoint("native-discovery-session");
  const direct = await start(join(work, phase), prepared.settings, prepared.env);
  checkpoint("project-thread-dispatch");
  const evidence = join(profile, "direct-launch.json");
  const probe = "Pilot Pi rollback probe " + randomUUID() + "\n" + config.directPrompt;
  await rm(evidence, { force: true });
  await rm(join(profile, "scope.json"), { force: true });
  const userdata = join(work, phase, "userdata");
  await save(join(profile, "scope.json"), { environmentId: direct.environmentId,
    stateDbPath: join(userdata, "statev2.sqlite"), probe, threadId: lane.thread });
  await launch(direct, prepared.modelSelection);
  const diagnostics = {};
  const report = () => {
    const snapshot = piDirectMarker({ ...diagnostics, serverProcess: direct.processState() });
    const send = async () => reportDirectMarker(phase, snapshot);
    void send().catch(() => {});
  };
  const recordProjection = runs => {
    diagnostics.projection = runs.length === 0 ? "no-run" :
      runs.length !== 1 ? "other" : runs[0]?.completedAt ? "terminal" :
        runs[0] && active(runs[0]) ? "running" : "other";
  };
  await turn(direct, probe);
  diagnostics.dispatch = "acknowledged";
  checkpoint("marker-wait");
  report();
  // Background sampling neither gates marker proof nor extends its wait.
  let polling = true, samplePending = false, nextSample = 0, sampledProjection = false, sampledLater = false;
  const advisory = new AbortController();
  const laterSampleAt = performance.now() + 25_000;
  const registration = join(userdata, "rollback-registered.json");
  const observer = join(profile, phase + "-observer.json");
  function sample() {
    const now = performance.now();
    if (!sampledLater && now >= laterSampleAt) {
      sampledLater = true;
      void projection(direct, advisory.signal).then(({ runs }) => {
        if (!polling || !Array.isArray(runs)) return;
        diagnostics.laterRunCount = runs.length === 0 ? "none" : runs.length === 1 ? "one" : "multiple";
        diagnostics.laterRunStatus = runs.length === 1 ? runs[0]?.status : undefined;
        report();
      }).catch(() => {});
    }
    if (samplePending || now < nextSample) return;
    samplePending = true;
    nextSample = now + 500;
    if (!sampledProjection) {
      sampledProjection = true;
      void projection(direct, advisory.signal).then(({ runs }) => {
        if (!polling) return;
        recordProjection(runs);
        report();
      }).catch(() => {});
    }
    const readAdvisory = file => readStableJson(file, { maxBytes: 64n, privateFile: true });
    const observerRead = readAdvisory(observer).then(decision => {
      if (!polling) return;
      diagnostics.observer = decision;
      diagnostics.publication = decision === "published" ? "published" :
        decision === "publish-failed" ? "failed" : undefined;
      report();
    });
    const registrationRead = diagnostics.observerRegistration === "registered" ? undefined :
      readAdvisory(registration).then(value => {
        if (polling && value === "registered") {
          diagnostics.observerRegistration = value;
          report();
        }
      });
    void Promise.allSettled([observerRead, registrationRead]).then(() => { samplePending = false; });
  }

  let observed;
  try {
    observed = await until(() => {
      signal.throwIfAborted();
      sample();
      return read(evidence).catch(error => {
        if (error.code !== "ENOENT") {
          diagnostics.marker = "read-failed";
          throw error;
        }
        if (diagnostics.marker !== "absent") {
          diagnostics.marker = "absent";
          report();
        }
      });
    }, "saved direct profile launch", null, signal);
    diagnostics.marker = "observed";
    report();
  } catch (error) {
    if (diagnostics.marker !== "read-failed") diagnostics.marker = signal.aborted ? "aborted" : "timeout";
    report();
    throw error;
  } finally {
    polling = false;
    advisory.abort();
  }

  checkpoint("marker-validation");
  const { runs } = await projection(direct);
  recordProjection(runs);
  const verified = runs.length === 1 && runs[0].id === observed.runId &&
    exact(runs[0].modelSelection, directSelection) &&
    observed.environmentId === direct.environmentId && observed.probe === probe &&
    observed.profile === profile && observed.cli === plan.artifacts.pi && observed.bypass === bypass &&
    observed.ingressAbsent === true && (!plan.directAuth || observed.directAuthPresent === true) && observed.threadId === lane.thread && observed.model === directSelection.model &&
    Number.isSafeInteger(observed.pid) && observed.pid > 0 && observed.pid !== direct.pid;
  diagnostics.proof = verified ? "verified" : "refused";
  report();
  requireSite(verified);
  checkpoint("process-stop");
  await direct.stop();
  requireSite(await closedProcess(direct.pid) && await closedProcess(observed.pid));
  checkpoint("stopped-settings");
  const stoppedSettings = await readStableJson(direct.file);
  verifyStoppedPiSettings(baseline, stoppedSettings);
  checkpoint("traffic-fence");
  requireSite(exact(traffic(), before));
  return { launchVerified: true, stopped: true, shimAdded: 0, gatewayPacketsAdded: 0, ingressAbsent: true, stoppedSettings };
}

// The approved stock bundle contains the seed and both profiles. The staged
// extension emits the same native waiting, delta and completion observations
// as the stock replay. Saved direct profile files are copied independently.
export async function bindNativePi({ plan, signal, admit, closeAdmission, openBridge, startGateway, openDirectAuth, reportSubstage = () => {}, reportDirectMarker = () => {} }) {
  const { lane } = plan;
  const work = dirname(lane.cwd);
  const stock = join(dirname(work), "stock");
  const config = await read(plan.configuration);
  const baseline = await read(plan.baseline);
  const directSelection = config.directSelection;
  const stagedSelection = { instanceId: lane.instance, model: "gomodel/" + lane.model };
  requireSite(baseline.providerInstances?.[lane.instance]?.driver === "pi" &&
    baseline.providerInstances[lane.instance].config?.binaryPath === plan.artifacts.pi);
  requireSite(/^[a-z0-9][a-z0-9-]*$/.test(lane.project) && /^[a-z0-9][a-z0-9-]*$/.test(lane.role) &&
    [config.prompt, config.directPrompt].every(text => typeof text === "string" && text.length > 0) &&
    Number.isInteger(config.gatewayPort) && config.gatewayPort >= 1024 && config.gatewayPort <= 65535);
  const stop = [];
  const ingress = secret();
  const stagedProfile = join(work, "staged-profile");
  const base = join(work, "routed");
  const stateDbPath = join(base, "userdata/statev2.sqlite");
  const registryDbPath = join(work, "registry.sqlite");
  let closing;
  const close = () => closing ??= (async () => {
    const failures = [];
    for (const dispose of stop.reverse()) {
      try { await dispose(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures);
    return true;
  })();
  const envFor = home => ({ PATH: dirname(plan.artifacts.node) + ":/usr/bin:/bin",
    HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: home, LANG: "C.UTF-8", T3CODE_DISABLE_TELEMETRY: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });

  async function start(directory, settings, env) {
    signal.throwIfAborted();
    const file = join(directory, "userdata/settings.json");
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await save(file, settings);
    const server = await startNativePiT3({ bin: plan.artifacts.t3, base: directory, cwd: lane.cwd, env, useDeadlines: false, sessionTtl: null, signal });
    stop.push(server.stop);
    return { ...server, file };
  }

  async function launch(server, selection, projectDefault) {
    // Native project creation can persist an explicit default in server settings.
    // The direct phases select the model on the thread and keep the saved defaults.
    await server.rpc("projects.mutate", { type: "project.create", commandId: randomUUID(), projectId: lane.project,
      title: lane.project, workspaceRoot: lane.cwd,
      ...(projectDefault && { defaultModelSelection: projectDefault }) }, null, signal);
    await server.rpc("orchestration.launchThread", { commandId: randomUUID(), projectId: lane.project,
      threadId: lane.thread, title: "Pilot Pi stage", generateTitle: false, modelSelection: selection,
      runtimeMode: "approval-required", interactionMode: "default", workspaceStrategy: { type: "root" } }, null, signal);
  }

  const projection = (server, active = signal) => server.rpc("orchestration.getThreadProjection", { threadId: lane.thread }, null, active);
  const turn = (server, text) => server.rpc("orchestration.dispatchCommand", {
    type: "message.dispatch", commandId: randomUUID(), threadId: lane.thread, messageId: randomUUID(), text,
    attachments: [], createdBy: "user", creationSource: "server", freshContext: true,
    dispatchMode: { type: "start_immediately" },
  }, null, signal);
  const completed = (server, id, status, observe = () => {}) => until(async () => {
    signal.throwIfAborted();
    const run = (await projection(server)).runs.find(row => row.id === id && row.completedAt);
    if (run) {
      observe(run.status);
      requireSite(run.status === status);
    }
    return run;
  }, "terminal Pilot Pi turn", null, signal);

  let phase = "prepare";
  let progress = () => undefined;
  async function mark(next) {
    phase = next;
    await reportSubstage(phase);
  }
  async function exercise() {
    await mark("prepare");
    const directTemplate = join(stock, "profile-direct");
    const stagedTemplate = join(stock, "profile-staged");
    const sessionFile = join(stagedProfile, routeSessionName);
    await cp(stagedTemplate, stagedProfile, { recursive: true, errorOnExist: true, force: false });
    // Disposers run in reverse order, so the native producer stops before this sweep.
    stop.push(() => removePiSessionFiles(stagedProfile));
    await cp(join(stock, "t3-seed"), base, { recursive: true, errorOnExist: true, force: false });
    const stagedEnv = envFor(work);
    const savedEnv = { ...stagedEnv, PI_CODING_AGENT_DIR: join(work, "direct-profile") };
    const launchPlan = planPilotPiLaunch(baseline, { stagedAgentDir: stagedProfile, shimToken: ingress,
      directModelSelection: directSelection, directEnv: savedEnv, disableStagedTools: true });
    const staged = launchPlan.apply(baseline);
    await mark("gateway");
    const bridge = await openBridge();
    stop.push(bridge.close);
    const gateway = await startGateway({ bridge, work, gatewayPort: config.gatewayPort, ingress, signal });
    stop.push(gateway.stop);
    await mark("T3 startup");
    const native = await start(base, staged, stagedEnv);
    requireSite(native.environmentId === lane.environment && (await projection(native).catch(() => ({ runs: [] }))).runs.length === 0);
    await launch(native, stagedSelection, directSelection);
    const registry = new DatabaseSync(registryDbPath);
    stop.push(() => registry.close());
    registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
    registry.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, NULL)").run(lane.environment, lane.project, lane.role, lane.thread);
    const route = { cwd: lane.cwd, stateDbPath, registryDbPath, environmentId: lane.environment,
      enabledModels: [lane.model], shimToken: ingress, gatewayToken: gateway.key };
    const startShim = admission => startGoModelAttributionShim({ gomodelUrl: gateway.origin, pi: { ...route, admit: admission } });
    await save(join(stagedProfile, "scope.json"), { environmentId: lane.environment, stateDbPath, lane, requireOpenCodeSession: true });
    await mark("routed dispatch");
    await turn(native, config.prompt);
    const waiting = previous => until(async () => {
      signal.throwIfAborted();
      const request = await read(join(stagedProfile, "waiting.json")).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      return request?.requestId !== previous && request;
    }, "Pilot Pi native readiness", null, signal);
    await mark("waiting receipt");
    const request = await waiting();
    requireSite(request.threadId === lane.thread && request.environmentId === lane.environment &&
      request.cli === plan.artifacts.pi);
    let attemptId;
    let shimTraffic = 0;
    const shim = await startShim(async (body, requestSignal) => admit(body, async () => {
      const current = await projection(native);
      const runs = current.runs.filter(active);
      const attempts = current.attempts.filter(row => row.runId === request.runId && !row.completedAt);
      requireSite(runs.length === 1 && runs[0].id === request.runId && exact(runs[0].modelSelection, stagedSelection) &&
        attempts.length === 1);
      attemptId = attempts[0].id;
      const live = await read(join(stagedProfile, "waiting.json"));
      const ready = await read(join(stagedProfile, "ready.json"));
      const sessionId = scopedPiSession(await readStableJson(sessionFile, { maxBytes: 4096n, privateFile: true }), request);
      return { lane, requestId: request.requestId, runId: request.runId, attemptId, sessionId, ready:
        exact(live, request) && exact(ready, { ...request, baseUrl: shim.piBaseUrl }), baseUrl: shim.piBaseUrl,
        processes: { t3: native.pid, node: request.pid, pi: request.cli, gateway: gateway.pid } };
    }, requestSignal));
    stop.push(shim.close);
    const { subscribe, unsubscribe } = await import("node:diagnostics_channel");
    const shimPort = Number(new URL(shim.url).port);
    const onShim = ({ request }) => { if (request.socket.localPort === shimPort) shimTraffic++; };
    subscribe("http.server.request.start", onShim);
    stop.push(() => unsubscribe("http.server.request.start", onShim));
    await mark("denial probes");
    const denials = [];
    const observe = () => [bridge.requests(), gateway.rows().length];
    for (const [target, path, key, model, expected] of [
      ["missing-bearer", "/chat/completions", undefined, lane.model, 401],
      ["wrong-model", "/chat/completions", ingress, "unapproved/model", 403],
      ["wrong-endpoint", "/responses", ingress, lane.model, 400],
    ]) {
      const before = observe();
      const response = await fetch(shim.piBaseUrl + path, { method: "POST",
        headers: { "content-type": "application/json", ...(key && { authorization: "Bearer " + key }) },
        body: JSON.stringify({ model, stream: true }), signal });
      await response.arrayBuffer();
      requireSite(response.status === expected && exact(observe(), before));
      denials.push({ target, status: response.status, upstreamAdded: 0, rowsAdded: 0 });
    }
    const beforeRouted = { shim: shimTraffic, gateway: gateway.traffic(), bridge: bridge.requests() };
    const milestones = {
      readyPublished: false, nativeTerminal: "not-observed",
      completionRead: false, firstDeltaRead: false, usageRowObserved: false,
    };
    progress = async () => ({
      ...milestones,
      observerDecision: piObserverDecision(await readStableJson(join(stagedProfile, "terminal-observer.json"),
        { maxBytes: 256n, privateFile: true }).catch(() => undefined)),
      shimRequests: shimTraffic - beforeRouted.shim,
      gatewayIngressEvents: gateway.traffic() - beforeRouted.gateway,
      bridgeRequests: bridge.requests() - beforeRouted.bridge,
      ...gateway.progress?.(),
    });
    await mark("routed completion");
    requireSite(gateway.traffic() === 0);
    await save(join(stagedProfile, "ready.json"), { ...request, baseUrl: shim.piBaseUrl });
    milestones.readyPublished = true;
    await completed(native, request.runId, "completed", status => {
      milestones.nativeTerminal = status === "completed" ? "completed" : "other-terminal";
    });
    const done = await readPiTurnReceipt(join(stagedProfile, "completion.json"),
      state => { milestones.completionReceipt = state; });
    milestones.completionRead = true;
    const first = await readPiTurnReceipt(join(stagedProfile, "first-delta.json"),
      state => { milestones.firstDeltaReceipt = state; });
    milestones.firstDeltaRead = true;
    milestones.receiptJoin = attemptId && exact(done?.request, request) && exact(first?.request, request) &&
      first.completionId === done.completionId && first.observedAt < done.observedAt ? "matched" : "refused";
    requireSite(milestones.receiptJoin === "matched");
    await closeAdmission();
    await until(() => observePiUsageRows(gateway.rows(), milestones), "GoModel flushed usage row", null, signal);

    const routed = await progress();
    progress = () => routed;
    await mark("wrong-lane control");
    registry.prepare("DELETE FROM bindings").run();
    const beforeWrong = [...observe(), shimTraffic, gateway.traffic()];
    await turn(native, config.prompt);
    const wrong = await waiting(request.requestId);
    let denied = false;
    try {
      const unexpected = await startShim();
      await unexpected.close();
    } catch (error) { denied = /requires one Pilot Pi lane/.test(error.message); }
    requireSite(denied && wrong.runId !== request.runId);
    await native.rpc("orchestration.dispatchCommand", { type: "run.interrupt", commandId: randomUUID(),
      threadId: lane.thread, runId: wrong.runId }, null, signal);
    await completed(native, wrong.runId, "interrupted");
    requireSite(exact([...observe(), shimTraffic, gateway.traffic()], beforeWrong));
    denials.push({ target: "wrong-lane", status: "readiness-refused", upstreamAdded: 0, rowsAdded: 0 });
    await native.stop();
    requireSite(await closedProcess(native.pid) && await closedProcess(request.pid) && await closedProcess(wrong.pid));
    const wire = readPiGatewayWire(gateway, routed);
    const traffic = () => [bridge.requests(), gateway.traffic(), shimTraffic];

    requireSite(plan.directAuth === undefined || typeof openDirectAuth === "function");
    const directOptions = { traffic, savedEnv, directTemplate, launchPlan, staged, directSelection,
      start, work, config, launch, turn, signal, projection, lane, plan, baseline, reportSubstage, reportDirectMarker };
    async function directPhase(phase) {
      await mark(phase);
      const auth = await openDirectAuth?.(phase);
      try {
        return await stoppedDirect(phase, { ...directOptions, savedEnv: { ...savedEnv, ...auth?.env } });
      } finally { await auth?.close(); }
    }
    const bypass = await directPhase("bypass");
    const restore = await directPhase("restore");
    await shim.close();
    await gateway.stop();
    await bridge.close();
    await Promise.all([portsClosed(shim.url), portsClosed(gateway.origin), portsClosed(bridge.origin)]);
    await mark("usage join");
    const row = gateway.rows();
    requireSite(row.length === 1 && wire.completionId === done.completionId && exact(wire.tokens, done.tokens));
    return { request: { ...request, attemptId }, wire, row: { ...row[0], matches: row.length }, denials, bypass, restore };
  }
  return { close, progress: () => progress(), async exercise() {
    try { return await exercise(); }
    catch (error) {
      const frames = String(error.stack).split("\n").slice(1).filter(line =>
        /gomodel-pi-native-(?:site|gateway|t3)\.mjs:\d+:\d+/.test(line));
      await save(join(work, "site-failure.json"), { phase, frames }).catch(() => {});
      throw error;
    }
  } };
}
