#!/usr/bin/node
import { createHash, randomUUID } from "node:crypto";
import { readFile, lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { processIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { readStageExecutable, stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { verifyStoppedPiSettings } from "../lib/gomodel-pi-stage.mjs";
import { buildUserPath } from "../lib/gomodel-contract.mjs";
import { createPiStageEgress, isPiSessionId, piOpencodeOrigin, piOpencodePath, piOpencodeModel } from "../lib/gomodel-egress-relay.mjs";
import { startNativePiGateway } from "./gomodel-pi-native-gateway.mjs";
import { startNativePiT3, until } from "./gomodel-pi-native-t3.mjs";
import { createPilotPiLaneBinding } from "./gomodel-pi-lane-binding.mjs";
import { openPiGatewayBridge } from "./gomodel-pi-site-binding.mjs";
import { publishPilotPiJson, samePilotPiRequest } from "../lib/gomodel-pi-lane-protocol.mjs";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const model = "shepherd/worker";
const destination = { origin: piOpencodeOrigin, endpoint: piOpencodePath, model: piOpencodeModel };
const id = /^[a-z0-9][a-z0-9-]{0,63}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const save = (path, data) => writeFile(path, JSON.stringify(data), { flag: "wx", mode: 0o600 });
const refuse = message => { throw new Error(message); };
const requireScope = (condition, message) => { if (!condition) refuse(message); };

export async function getPlan(root) {
  requireScope(isAbsolute(root) && root === await realpath(root) && root !== "/", "canonical custody root");
  const st = await lstat(root);
  requireScope(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o777) === 0o700, "private custody root");
  const file = join(root, "plan.json");
  const before = await stageFileDigest(file);
  const plan = await readAcknowledgement(file);
  requireScope(before === await stageFileDigest(file), "plan changed");
  const { lane, budget, artifacts, pins, direct } = plan;
  requireScope(plan.version === 1 && plan.host === hostname() && plan.uid === process.getuid() &&
    id.test(lane.project ?? "") && id.test(lane.role ?? "") && !["shared", "unassigned"].includes(lane.role) &&
    lane.project !== "unattributed" && uuid.test(lane.environment ?? "") && uuid.test(lane.thread ?? "") &&
    lane.cwd === join(root, "project") && lane.model === model && direct?.instanceId === "pilot-pi" &&
    typeof direct.model === "string" && direct.model.includes("/") && !direct.model.startsWith("gomodel/"), "lane scope");
  const project = await lstat(lane.cwd);
  requireScope(project.isDirectory() && project.uid === process.getuid() && (project.mode & 0o777) === 0o700 &&
    await realpath(lane.cwd) === lane.cwd, "private isolated project");
  const from = Date.parse(plan.notBefore), to = Date.parse(plan.deadline);
  requireScope(Number.isFinite(from) && Number.isFinite(to) && from < to && to - from <= 3600_000 &&
    typeof plan.prompt === "string" && plan.prompt.length > 0 && plan.prompt.length <= 512 &&
    Number.isSafeInteger(budget.uploadBytes) && budget.uploadBytes > 0 && budget.uploadBytes <= 1024 * 1024 &&
    Number.isSafeInteger(budget.outputTokens) && budget.outputTokens > 0 && budget.outputTokens <= 256 &&
    Number.isSafeInteger(budget.totalTokens) && budget.totalTokens <= 65_536 && budget.totalTokens >= budget.outputTokens &&
    Number.isSafeInteger(plan.gatewayPort) && plan.gatewayPort > 1023 && plan.gatewayPort < 65536, "window or budget");
  const localArtifacts = { ...artifacts, node: await realpath(process.execPath),
    wrapper: join(here, "gomodel-pi-operator-child.mjs"), extension: join(here, "gomodel-pi-lane-extension.mjs"),
    supervisor: fileURLToPath(import.meta.url) };
  for (const key of ["t3", "pi", "gateway", "compat", "node", "wrapper", "extension", "supervisor"]) {
    requireScope(await stageFileDigest(localArtifacts[key], { executable: ["t3", "gateway", "node", "wrapper"].includes(key) }) === pins[key], "artifact " + key);
  }
  const baselineFile = join(root, "settings.direct.json");
  const baselineBytes = await readFile(baselineFile);
  requireScope(digest(baselineBytes) === plan.baselineSha256 && await stageFileDigest(baselineFile) === plan.baselineSha256, "baseline changed");
  const baseline = JSON.parse(baselineBytes);
  const pi = baseline.providerInstances?.["pilot-pi"];
  requireScope(pi?.driver === "pi" && pi.enabled === true && pi.config?.binaryPath === artifacts.pi &&
    !pi.config.launchArgs && !pi.environment?.some(row => row.sensitive ||
      !["T3CODE_PI_PROBE_TIMEOUT_MS"].includes(row.name)) &&
    Object.keys(baseline.providerInstances).length === 1, "curated Pilot Pi baseline");
  const candidate = structuredClone(baseline);
  candidate.providerInstances["pilot-pi"].config.binaryPath = localArtifacts.wrapper;
  candidate.providerInstances["pilot-pi"].config.launchArgs = "--no-tools";
  const candidateSha256 = digest(JSON.stringify(candidate));
  requireScope(candidateSha256 === plan.candidateSha256, "candidate digest");
  const profileFile = join(root, "direct-profile", "settings.json");
  requireScope(await stageFileDigest(profileFile) === plan.directProfileSha256, "direct profile digest");
  return { ...plan, planSha256: before, artifacts: localArtifacts, baseline, baselineBytes, candidate, from, to };
}

export function verifyPiOperatorAccounting(rows, wire, plan, attempts) {
  const [row] = rows;
  const [input, output, total] = wire.tokens ?? [];
  requireScope(attempts === 1 && wire.status === 200 && wire.cleanEof === true && wire.doneFrames === 1 &&
    wire.upstreamAttempts === 1 && rows.length === 1 && typeof row.gatewayRequestId === "string" &&
    !!row.gatewayRequestId && !!wire.completionId && row.completionId === wire.completionId &&
    row.scope === buildUserPath(plan.lane) && row.provider === "opencode-go" && row.model === piOpencodeModel &&
    row.endpoint === "/v1/chat/completions" && isDeepStrictEqual(row.tokens, wire.tokens) &&
    wire.tokens.length === 3 && wire.tokens.every(n => Number.isSafeInteger(n) && n >= 0) &&
    input + output === total && output <= plan.budget.outputTokens && total <= plan.budget.totalTokens, "accounting mismatch");
  return { completionSha256: digest(wire.completionId), requestSha256: digest(row.gatewayRequestId), tokens: wire.tokens };
}

async function descends(pid, expected) {
  const own = await processIdentity(pid);
  let parent = own;
  while (parent.parent > 1 && parent.parent < Number.MAX_SAFE_INTEGER) {
    parent = await processIdentity(parent.parent);
    if (parent.pid === expected.pid) return parent.start === expected.start && isDeepStrictEqual(await processIdentity(pid), own) && own;
  }
  return null;
}

export async function apply(root, plan, signal, openEgress) {
  const work = join(root, "run");
  await mkdir(work, { mode: 0o700 });
  const base = join(work, "t3");
  const data = join(base, "userdata");
  const profile = join(work, "profile");
  const childFile = join(work, "child.json");
  const settings = join(data, "settings.json");
  const stateDbPath = join(data, "statev2.sqlite");
  const registryDbPath = join(work, "registry.sqlite");
  const directHome = join(root, "direct-profile");
  const { lane, budget, artifacts } = plan;
  const selection = { instanceId: "pilot-pi", model: "gomodel/" + model };
  const gatewayPlan = { ...plan, lane: { ...lane, mappedProvider: "opencode-go", mappedModel: piOpencodeModel } };
  let bridge, gateway, native, binding, child, attempt = 0, session, materialized = false, launched = false;
  const rollback = new AbortController();
  const lifetime = AbortSignal.any([signal, rollback.signal, AbortSignal.timeout(Math.max(0, plan.to - Date.now()))]);
  const pollRollback = async () => {
    while (!lifetime.aborted) {
      await delay(100);
      const request = await readAcknowledgement(join(work, "rollback.json"));
      if (request) {
        requireScope(request.planSha256 === plan.planSha256, "rollback decision mismatch");
        rollback.abort();
      }
    }
  };
  const control = pollRollback().catch(error => rollback.abort(error));
  let phase = "prepare";
  try {
    await mkdir(data, { recursive: true, mode: 0o700 });
    await mkdir(profile, { mode: 0o700 });
    await writeFile(join(data, "environment-id"), lane.environment, { mode: 0o600, flag: "wx" });
    const open = await openEgress();
    bridge = await openPiGatewayBridge({ plan: gatewayPlan, signal: lifetime, async forward(body, abort) {
      requireScope(attempt === 0 && session && !lifetime.aborted, "one-turn egress");
      const payload = JSON.parse(body);
      const caps = ["max_tokens", "max_completion_tokens"].filter(key => Object.hasOwn(payload, key));
      const limit = payload[caps[0]];
      requireScope(caps.length === 1 && Number.isSafeInteger(limit) && limit > 0 && limit <= budget.outputTokens &&
        Buffer.byteLength(body) + limit <= budget.totalTokens, "request budget");
      attempt++;
      return open("POST", "/v1/chat/completions", payload, abort, undefined, session);
    } });
    phase = "gateway";
    gateway = await startNativePiGateway({ plan: gatewayPlan, bridge, work, gatewayPort: plan.gatewayPort });
    const registry = new DatabaseSync(registryDbPath);
    try {
      registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
      registry.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, NULL)").run(lane.environment, lane.project, lane.role, lane.thread);
    } finally { registry.close(); }
    await save(join(profile, "scope.json"), { environmentId: lane.environment, threadId: lane.thread, stateDbPath,
      routePath: `/attr/p/${lane.project}/r/${lane.role}/prov/pi/v1`, piAiCompat: artifacts.compat,
      accountingSession: true, outputTokens: budget.outputTokens });
    await save(join(profile, "settings.json"), { extensions: [artifacts.extension] });
    const readProjection = () => native.rpc("orchestration.getThreadProjection", { threadId: lane.thread }, undefined, lifetime);
    binding = createPilotPiLaneBinding({ lane: { projectId: lane.project, role: lane.role, threadId: lane.thread,
      cwd: lane.cwd, environmentId: lane.environment }, projection: { environmentId: lane.environment, registryDbPath, stateDbPath },
      gateway: { origin: gateway.origin, token: gateway.key, allowedModels: [model] }, snapshot: plan.baseline,
      directModelSelection: plan.direct, stagedAgentDir: profile, directEnv: { PI_CODING_AGENT_DIR: directHome },
      async verifyChild(request, expected) {
        if (lifetime.aborted || request.cli !== artifacts.pi) return false;
        const current = await readProjection();
        const run = current.runs.find(item => item.id === request.runId);
        if (run?.status !== "running" || run.completedAt || !isDeepStrictEqual(run.modelSelection, expected)) return false;
        const proof = await descends(request.pid, native.identity);
        if (!proof || (child && !isDeepStrictEqual(proof, child)) || await readStageExecutable(request.pid) !== plan.pins.node ||
            await stageFileDigest(artifacts.pi) !== plan.pins.pi) return false;
        const observed = await readAcknowledgement(join(profile, "route-session.json"));
        if (!samePilotPiRequest(observed.request, request) || !isPiSessionId(observed.sessionId) ||
            (session && session !== observed.sessionId)) return false;
        session = observed.sessionId;
        child = proof;
        return true;
      } });
    await save(childFile, { cli: artifacts.pi, thread: lane.thread, childEnv: binding.prepareLaunch(plan.baseline).childEnv });
    await save(settings, plan.candidate);
    materialized = true;
    phase = "native launch";
    native = await startNativePiT3({ bin: artifacts.t3, base, cwd: lane.cwd, env: {
      PATH: dirname(artifacts.node) + ":/usr/bin:/bin", HOME: work, TMPDIR: work, XDG_RUNTIME_DIR: work,
      T3CODE_DISABLE_TELEMETRY: "1", T3SHEPHERD_PI_CHILD_CONFIG: childFile,
    } });
    native.identity = await processIdentity(native.pid);
    requireScope(native.environmentId === lane.environment && await readStageExecutable(native.pid) === plan.pins.t3, "native isolate");
    await native.rpc("projects.mutate", { type: "project.create", commandId: randomUUID(), projectId: lane.project,
      title: lane.project, workspaceRoot: lane.cwd });
    await native.rpc("orchestration.launchThread", { commandId: randomUUID(), projectId: lane.project, threadId: lane.thread,
      title: "Pilot Pi scoped route", generateTitle: false, modelSelection: selection, runtimeMode: "approval-required",
      interactionMode: "default", workspaceStrategy: { type: "root" } });
    launched = true;
    verifyStoppedPiSettings(plan.candidate, JSON.parse(await readFile(settings)));
    lifetime.throwIfAborted();
    phase = "one-turn accounting";
    await native.rpc("orchestration.dispatchCommand", { type: "message.dispatch", commandId: randomUUID(),
      threadId: lane.thread, messageId: randomUUID(), text: plan.prompt, attachments: [], createdBy: "user",
      creationSource: "server", freshContext: true, dispatchMode: { type: "start_immediately" } });
    const ready = await until(async () => {
      lifetime.throwIfAborted();
      try { return await binding.publishReadiness(); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }, "Pilot Pi readiness");
    await until(async () => {
      lifetime.throwIfAborted();
      const run = (await readProjection()).runs.find(item => item.id === ready.runId && item.completedAt);
      if (run) requireScope(run.status === "completed", "native completion");
      return run;
    }, "Pilot Pi terminal run");
    const rows = await until(() => { const available = gateway.rows(); return available.length && available; }, "Pi usage flush");
    requireScope(bridge.requests() === 1, "single gateway forward");
    const receipt = verifyPiOperatorAccounting(rows, gateway.wire(), plan, attempt);
    await binding.finishTurn();
    await publishPilotPiJson(join(work, "accounting.json"), { planSha256: plan.planSha256, lane, usageDb: join(work, "gateway/usage.sqlite"),
      runSha256: digest(ready.runId), attempts: attempt, retries: 0, ...receipt });
    process.stdout.write(JSON.stringify({ result: "accounted", planSha256: plan.planSha256 }) + "\n");
    phase = "retained scoped lane";
    await control;
    if (rollback.signal.reason instanceof Error && rollback.signal.reason.name !== "AbortError") throw rollback.signal.reason;
  } catch (error) {
    throw new Error(phase, { cause: error });
  } finally {
    rollback.abort();
    await control;
    const fenced = await Promise.allSettled([binding?.close(), bridge?.close()]);
    const reset = launched ? await Promise.allSettled([(async () => {
      const dispatch = (type, fields) => native.rpc("orchestration.dispatchCommand",
        { type, commandId: randomUUID(), threadId: lane.thread, ...fields }, 5000);
      const read = () => native.rpc("orchestration.getThreadProjection", { threadId: lane.thread }, 5000);
      const active = (await read()).runs.find(run => !run.completedAt &&
        ["queued", "starting", "running", "waiting"].includes(run.status));
      if (active) {
        await dispatch("run.interrupt", { runId: active.id });
        await until(async () => (await read()).runs.find(run => run.id === active.id && run.completedAt),
          "scoped interrupt", 5000);
      }
      await dispatch("thread.model-selection.set", { modelSelection: plan.direct });
    })()]) : [];
    const stopped = await Promise.allSettled([gateway?.stop(), native?.stop()]);
    await rm(childFile, { force: true });
    const remaining = child && await processIdentity(child.pid).catch(() => null);
    requireScope([...fenced, ...stopped].every(result => result.status === "fulfilled") &&
      (!remaining || remaining.start !== child.start), "scoped process exit");
    if (materialized) {
      verifyStoppedPiSettings(plan.candidate, JSON.parse(await readFile(settings)));
      requireScope(await stageFileDigest(join(directHome, "settings.json")) === plan.directProfileSha256, "saved direct profile drift");
      const restored = await binding.bypass(plan.baseline, { T3SHEPHERD_BYPASS_GOMODEL: "1" });
      requireScope(isDeepStrictEqual(restored.settings, plan.baseline) && isDeepStrictEqual(restored.modelSelection, plan.direct),
        "saved direct selection");
      await writeFile(settings, plan.baselineBytes, { mode: 0o600 });
      requireScope(await stageFileDigest(settings) === plan.baselineSha256, "restore digest");
      requireScope(reset.every(result => result.status === "fulfilled"), "direct thread selection reset");
      if (launched) {
        const state = new DatabaseSync(stateDbPath, { readOnly: true });
        try {
          const saved = state.prepare("SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(lane.thread);
          requireScope(saved && isDeepStrictEqual(JSON.parse(saved.payload_json).modelSelection, plan.direct), "direct thread selection readback");
        } finally { state.close(); }
      }
      await publishPilotPiJson(join(work, "restored.json"), { planSha256: plan.planSha256, baselineSha256: plan.baselineSha256, directModel: plan.direct.model });
    }
  }
}

async function main([mode, root, ...extra]) {
  requireScope(extra.length === 0 && ["plan", "apply", "rollback"].includes(mode), "usage: plan|apply|rollback ROOT");
  const plan = await getPlan(root);
  if (mode === "plan") {
    process.stdout.write(JSON.stringify({ lane: plan.lane, planSha256: plan.planSha256, baselineSha256: plan.baselineSha256,
      candidateSha256: plan.candidateSha256, window: [plan.notBefore, plan.deadline], budget: plan.budget,
      usageDb: join(root, "run/gateway/usage.sqlite") }) + "\n");
    return;
  }
  if (mode === "rollback") {
    await publishPilotPiJson(join(root, "run/rollback.json"), { planSha256: plan.planSha256 });
    const receipt = await until(() => readAcknowledgement(join(root, "run/restored.json")).catch(error => {
      if (error.code !== "ENOENT") throw error;
    }), "scoped restoration", 90_000);
    requireScope(receipt.planSha256 === plan.planSha256 && receipt.baselineSha256 === plan.baselineSha256, "restore receipt");
    process.stdout.write(JSON.stringify(receipt) + "\n");
    return;
  }
  const approval = await readAcknowledgement(join(root, "approval.json"));
  requireScope(approval.purpose === "pi-persistent-operator" && approval.decision === "approved" &&
    approval.planSha256 === plan.planSha256 && typeof approval.ownerDecision === "string" && approval.ownerDecision.length > 0 &&
    Date.now() >= plan.from && Date.now() < plan.to, "exact operator decision required");
  const shutdown = new AbortController();
  for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => shutdown.abort());
  await apply(root, plan, shutdown.signal, async () => {
    const { credential } = await readAcknowledgement(join(root, "upstream.private.json"));
    return createPiStageEgress(credential, destination, plan.budget.uploadBytes);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(JSON.stringify({ result: "refused", phase: error.message }) + "\n");
    process.exitCode = 1;
  }
}
