#!/usr/bin/node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, readFile, lstat, mkdir, realpath, rm, writeFile, open } from "node:fs/promises";
import { hostname } from "node:os";
import { constants } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { acknowledgementMaxBytes, readAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { processIdentity } from "../lib/gomodel-stage-supervision.mjs";
import { readStageExecutable, stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { verifyStoppedPiSettings } from "../lib/gomodel-pi-stage.mjs";
import { buildUserPath } from "../lib/gomodel-contract.mjs";
import { createPiStageEgress, isPiSessionId, piOpencodeOrigin, piOpencodePath, piOpencodeModel } from "../lib/gomodel-egress-relay.mjs";
import { startNativePiGateway } from "./gomodel-pi-native-gateway.mjs";
import { NativePiT3StartupError, startNativePiT3, until } from "./gomodel-pi-native-t3.mjs";
import { planPilotPiLaunch } from "./gomodel-provider-config.mjs";
import { serveDurableIntake, submitDurableIntake } from "./gomodel-pi-durable-intake.mjs";
import { createPilotPiLaneBinding } from "./gomodel-pi-lane-binding.mjs";
import { openPiGatewayBridge } from "./gomodel-pi-site-binding.mjs";
import { publishPilotPiJson, samePilotPiRequest } from "../lib/gomodel-pi-lane-protocol.mjs";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const model = "shepherd/worker";
const destination = { origin: piOpencodeOrigin, endpoint: piOpencodePath, model: piOpencodeModel };
const id = /^[a-z0-9][a-z0-9-]{0,63}$/;
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const save = (path, data) => writeFile(path, JSON.stringify(data), { flag: "wx", mode: 0o600 });
const refuse = message => { throw new Error(message); };
const requireScope = (condition, message) => { if (!condition) refuse(message); };

async function privateDirectory(path) {
  requireScope(isAbsolute(path) && path === await realpath(path) && path !== "/", "canonical custody directory");
  const st = await lstat(path);
  requireScope(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o777) === 0o700, "private custody directory");
  return `${st.dev}:${st.ino}`;
}

export async function getPlan(root) {
  await privateDirectory(root);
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
  if (plan.durableEnrollment === true) {
    requireScope(lane.project === "t3shepherd" && lane.role === "vp-pi-persistent" &&
      !["notBefore", "deadline", "prompt", "ordinaryWork"].some(key => Object.hasOwn(plan, key)),
    "durable enrollment scope");
  } else {
    requireScope(plan.durableEnrollment === undefined && Number.isFinite(from) && Number.isFinite(to) &&
      from < to && to - from <= 3600_000 && typeof plan.prompt === "string" &&
      plan.prompt.length > 0 && plan.prompt.length <= 512, "bounded launch window");
  }
  requireScope(Number.isSafeInteger(budget.uploadBytes) && budget.uploadBytes > 0 && budget.uploadBytes <= 1024 * 1024 &&
    Number.isSafeInteger(budget.outputTokens) && budget.outputTokens > 0 && budget.outputTokens <= 256 &&
    Number.isSafeInteger(budget.totalTokens) && budget.totalTokens <= 65_536 && budget.totalTokens >= budget.outputTokens &&
    Number.isSafeInteger(plan.gatewayPort) && plan.gatewayPort > 1023 && plan.gatewayPort < 65536, "window or budget");
  if (plan.ordinaryWork !== undefined) {
    const { maxAttempts, totalTokens } = plan.ordinaryWork ?? {};
    requireScope(Object.keys(plan.ordinaryWork ?? {}).length === 2 &&
      Number.isSafeInteger(maxAttempts) && maxAttempts >= 2 && maxAttempts <= 16 &&
      Number.isSafeInteger(totalTokens) && totalTokens > budget.outputTokens &&
      totalTokens <= maxAttempts * budget.totalTokens, "ordinary work budget");
  }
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

// A turn consumes its attempt before network I/O. Only a joined accounting
// receipt releases the reservation and allows the next turn to start.
export function createPiTurnAccounting(plan) {
  const limits = plan.durableEnrollment === true ?
    { maxAttempts: Number.MAX_SAFE_INTEGER, totalTokens: Number.MAX_SAFE_INTEGER } :
    plan.ordinaryWork ?? { maxAttempts: 1, totalTokens: plan.budget.totalTokens };
  let attempts = 0, tokens = 0, reserved = 0;
  const priorRows = new Map();
  const completions = new Set();
  return {
    available: () => reserved === 0 && attempts < limits.maxAttempts && tokens + 2 <= limits.totalTokens,
    get attempts() { return attempts; },
    get tokens() { return tokens; },
    reserve(upload, output) {
      const amount = upload + output;
      requireScope(reserved === 0 && attempts < limits.maxAttempts &&
        Number.isSafeInteger(upload) && upload > 0 && upload <= plan.budget.uploadBytes &&
        Number.isSafeInteger(output) && output > 0 && output <= plan.budget.outputTokens &&
        amount <= plan.budget.totalTokens && amount <= limits.totalTokens - tokens, "request budget");
      attempts++;
      reserved = amount;
    },
    join(rows, wire) {
      requireScope(reserved > 0 && rows.length === priorRows.size + 1, "accounting row count");
      const seen = new Map(rows.map(row => [row.gatewayRequestId, row]));
      requireScope(seen.size === rows.length && [...priorRows].every(([id, old]) =>
        isDeepStrictEqual(seen.get(id), old)), "accounting rows changed");
      const [row] = rows.filter(item => !priorRows.has(item.gatewayRequestId));
      const receipt = verifyPiOperatorAccounting([row], wire, plan, 1);
      requireScope(!completions.has(row.completionId) && receipt.tokens[2] <= reserved, "accounting reservation mismatch");
      priorRows.set(row.gatewayRequestId, structuredClone(row));
      completions.add(row.completionId);
      tokens += receipt.tokens[2];
      reserved = 0;
      return receipt;
    },
  };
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

// /proc inspection errors other than definite disappearance are not exit proof.
async function ownedChildExited(child) {
  if (!child) return true;
  try {
    const stat = await readFile(`/proc/${child.pid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return /^\d+$/.test(start ?? "") && start !== child.start;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return true;
    throw error;
  }
}

async function restoreOwnedSettings(settings, plan, settingsAtLaunch) {
  const file = await open(settings, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    requireScope(st.isFile() && st.uid === process.getuid() && st.nlink === 1 &&
      (st.mode & 0o077) === 0 && st.size <= 128 * 1024, "unsafe stopped settings");
    verifyStoppedPiSettings(settingsAtLaunch, JSON.parse(await file.readFile()));
    const current = await lstat(settings);
    requireScope(current.dev === st.dev && current.ino === st.ino, "settings identity changed");
    let offset = 0;
    while (offset < plan.baselineBytes.length) {
      const { bytesWritten } = await file.write(plan.baselineBytes, offset, plan.baselineBytes.length - offset, offset);
      requireScope(bytesWritten > 0, "short settings restore");
      offset += bytesWritten;
    }
    await file.truncate(offset);
    await file.sync();
  } finally {
    await file.close();
  }
  requireScope(await stageFileDigest(settings) === plan.baselineSha256, "restore digest");
}

async function readClaim(root) {
  const custody = await privateDirectory(root);
  const work = join(root, "run");
  const run = await privateDirectory(work);
  const claim = await readAcknowledgement(join(work, "claimed.json"));
  requireScope(claim?.version === 1 && claim.host === hostname() && claim.uid === process.getuid() &&
    claim.custody === custody && claim.run === run && sha256.test(claim.planSha256 ?? "") &&
    sha256.test(claim.baselineSha256 ?? ""), "owned operator claim");
  return { work, claim };
}

async function requestRollback(root) {
  const { work, claim } = await readClaim(root);
  await publishPilotPiJson(join(work, "rollback.json"), { planSha256: claim.planSha256 });
  const terminal = await until(async () => await readAcknowledgement(join(work, "restored.json")) ??
    await readAcknowledgement(join(work, "restore-refused.json")), "scoped restoration", 90_000);
  requireScope(terminal.planSha256 === claim.planSha256, "rollback receipt claim");
  if (terminal.result === "restore-refused") {
    process.stdout.write(JSON.stringify(terminal) + "\n");
    refuse("rollback fenced; restore refused");
  }
  requireScope(terminal.baselineSha256 === claim.baselineSha256, "restore receipt");
  process.stdout.write(JSON.stringify(terminal) + "\n");
}

function checkOrdinaryText(text) {
  requireScope(typeof text === "string" && text.trim().length > 0 && Buffer.byteLength(text) <= 2048, "ordinary work text");
}

async function submitTurn(root, input) {
  const { work, claim } = await readClaim(root);
  const ready = await readAcknowledgement(join(work, "ordinary-ready.json"));
  const { text } = await readAcknowledgement(input) ?? {};
  checkOrdinaryText(text);
  const durable = claim.durableEnrollment === true;
  requireScope(ready?.planSha256 === claim.planSha256 && Number.isSafeInteger(ready.turn) &&
    (durable ? ready.turn >= 1 && ready.deadline === undefined :
      ready.turn >= 2 && ready.turn <= 16 && Date.now() < ready.deadline) &&
    !await readAcknowledgement(join(work, "rollback.json")) &&
    !await readAcknowledgement(join(work, "restored.json")) &&
    !await readAcknowledgement(join(work, "restore-refused.json")), "ordinary work unavailable");
  const request = { planSha256: claim.planSha256, turn: ready.turn, text };
  requireScope(Buffer.byteLength(JSON.stringify(request)) <= acknowledgementMaxBytes, "ordinary work request size");
  if (durable) {
    const supervisor = claim.supervisor;
    const live = await processIdentity(supervisor?.pid).catch(() => undefined);
    requireScope(live && live.start === supervisor.start && live.namespace === supervisor.namespace,
      "durable supervisor unavailable");
    await submitDurableIntake(work, request);
  } else {
    // Keep the exclusive reservation so a bounded turn cannot be submitted again.
    const submission = join(work, `turn-${ready.turn}`);
    await mkdir(submission, { mode: 0o700 });
    await publishPilotPiJson(join(submission, "request.json"), request);
  }
  process.stdout.write(JSON.stringify({ result: "queued", turn: ready.turn,
    receipt: join(work, ready.turn === 1 ? "accounting.json" : `accounting-${ready.turn}.json`) }) + "\n");
}

export async function apply(root, plan, signal, openEgress, {
  startGateway = startNativePiGateway, startT3 = startNativePiT3, launchEnv = process.env,
} = {}) {
  const work = join(root, "run");
  const base = join(work, "t3");
  const data = join(base, "userdata");
  const profile = join(work, "profile");
  const childFile = join(work, "child.json");
  const settings = join(data, "settings.json");
  const stateDbPath = join(data, "statev2.sqlite");
  const registryDbPath = join(work, "registry.sqlite");
  const directHome = join(root, "direct-profile");
  const { lane, budget, artifacts } = plan;
  const durable = plan.durableEnrollment === true;
  const readyFile = join(work, "ordinary-ready.json");
  const directEnv = { PI_CODING_AGENT_DIR: directHome };
  const bypass = launchEnv.T3SHEPHERD_BYPASS_GOMODEL === "1";
  const directLaunch = bypass ? planPilotPiLaunch(plan.baseline, {
    stagedAgentDir: profile, shimToken: randomBytes(32).toString("hex"),
    directModelSelection: plan.direct, directEnv,
  }).prepareBypass(plan.baseline, { T3SHEPHERD_BYPASS_GOMODEL: "1" }) : undefined;
  const settingsAtLaunch = directLaunch?.settings ?? plan.candidate;
  const custody = await privateDirectory(root);
  await mkdir(work, { mode: 0o700 });
  await save(join(work, "claimed.json"), { version: 1, host: hostname(), uid: process.getuid(),
    planSha256: plan.planSha256, baselineSha256: plan.baselineSha256, custody, run: await privateDirectory(work),
    ...(durable && { durableEnrollment: true, supervisor: await processIdentity(process.pid) }) });
  const gatewayPlan = { ...plan, lane: { ...lane, mappedProvider: "opencode-go", mappedModel: piOpencodeModel } };
  let bridge, gateway, native, binding, child, session, materialized = false, launched = false;
  let turnOpen = false, turnRpc, closeIntake, readyTurn, pendingTurn;
  const accounting = createPiTurnAccounting(plan);
  const rollback = new AbortController();
  const lifetime = AbortSignal.any([signal, rollback.signal,
    ...(durable ? [] : [AbortSignal.timeout(Math.max(0, plan.to - Date.now()))])]);
  const pollRollback = async () => {
    while (!lifetime.aborted) {
      await delay(100);
      const request = await readAcknowledgement(join(work, "rollback.json"));
      if (request) {
        requireScope(request.planSha256 === plan.planSha256, "rollback decision mismatch");
        rollback.abort();
      } else if (durable && launched) {
        requireScope(native.processState() === "exit-not-observed" && (!gateway || gateway.processState() === "exit-not-observed"),
          "durable lane process unavailable");
      }
    }
  };
  const control = pollRollback().catch(error => rollback.abort(error));
  let nativeStartup = "not-spawned";
  let phase = "prepare";
  let gatewayUnclean = false;

  async function launchNative(selection) {
    if (directLaunch) await writeFile(settings, plan.baselineBytes, { flag: "wx", mode: 0o600 });
    else await save(settings, settingsAtLaunch);
    materialized = true;
    phase = "native launch";
    nativeStartup = "unverified";
    native = await startT3({ bin: artifacts.t3, base, cwd: lane.cwd, env: {
      PATH: dirname(artifacts.node) + ":/usr/bin:/bin", HOME: work, TMPDIR: work, XDG_RUNTIME_DIR: work,
      T3CODE_DISABLE_TELEMETRY: "1",
      ...(directLaunch ? directLaunch.env : { T3SHEPHERD_PI_CHILD_CONFIG: childFile }),
    } });
    native.identity = await processIdentity(native.pid);
    requireScope(native.environmentId === lane.environment && await readStageExecutable(native.pid) === plan.pins.t3, "native isolate");
    await native.rpc("projects.mutate", { type: "project.create", commandId: randomUUID(), projectId: lane.project,
      title: lane.project, workspaceRoot: lane.cwd });
    await native.rpc("orchestration.launchThread", { commandId: randomUUID(), projectId: lane.project, threadId: lane.thread,
      title: "Pilot Pi scoped route", generateTitle: false, modelSelection: selection, runtimeMode: "approval-required",
      interactionMode: "default", workspaceStrategy: { type: "root" } });
    launched = true;
    verifyStoppedPiSettings(settingsAtLaunch, JSON.parse(await readFile(settings)));
    lifetime.throwIfAborted();
  }

  try {
    await mkdir(data, { recursive: true, mode: 0o700 });
    await writeFile(join(data, "environment-id"), lane.environment, { mode: 0o600, flag: "wx" });
    if (directLaunch) {
      await launchNative(directLaunch.modelSelection);
      phase = "retained direct lane";
      await publishPilotPiJson(join(work, "bypassed.json"), {
        planSha256: plan.planSha256, directModel: directLaunch.modelSelection.model,
      });
      await control;
      if (rollback.signal.reason instanceof Error && rollback.signal.reason.name !== "AbortError") throw rollback.signal.reason;
      return;
    }
    await mkdir(profile, { mode: 0o700 });
    const open = await openEgress();
    bridge = await openPiGatewayBridge({ plan: gatewayPlan, signal: lifetime, async forward(body, abort) {
      requireScope(turnOpen && session && !lifetime.aborted, "scoped turn egress");
      const payload = JSON.parse(body);
      const caps = ["max_tokens", "max_completion_tokens"].filter(key => Object.hasOwn(payload, key));
      const limit = payload[caps[0]];
      requireScope(caps.length === 1, "request output cap");
      accounting.reserve(Buffer.byteLength(body), limit);
      return open("POST", "/v1/chat/completions", payload, abort, undefined, session);
    } });
    phase = "gateway";
    gateway = await startGateway({ plan: gatewayPlan, bridge, work, gatewayPort: plan.gatewayPort });
    const registry = new DatabaseSync(registryDbPath);
    try {
      registry.exec("CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT)");
      registry.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, NULL)").run(lane.environment, lane.project, lane.role, lane.thread);
    } finally { registry.close(); }
    await save(join(profile, "scope.json"), { environmentId: lane.environment, threadId: lane.thread, stateDbPath,
      routePath: `/attr/p/${lane.project}/r/${lane.role}/prov/pi/v1`, piAiCompat: artifacts.compat,
      accountingSession: true, outputTokens: budget.outputTokens });
    await save(join(profile, "settings.json"), { extensions: [artifacts.extension] });
    const readProjection = () => turnRpc("orchestration.getThreadProjection", { threadId: lane.thread }, undefined, lifetime);
    binding = createPilotPiLaneBinding({ lane: { projectId: lane.project, role: lane.role, threadId: lane.thread,
      cwd: lane.cwd, environmentId: lane.environment }, projection: { environmentId: lane.environment, registryDbPath, stateDbPath },
      gateway: { origin: gateway.origin, token: gateway.key, allowedModels: [model] }, snapshot: plan.baseline,
      directModelSelection: plan.direct, stagedAgentDir: profile, directEnv,
      async verifyChild(request, expected) {
        if (lifetime.aborted || request.cli !== artifacts.pi) return false;
        const current = await readProjection();
        const run = current.runs.find(item => item.id === request.runId);
        if (run?.status !== "running" || run.completedAt || !isDeepStrictEqual(run.modelSelection, expected)) return false;
        const proof = await descends(request.pid, native.identity);
        if (!proof || await readStageExecutable(request.pid) !== plan.pins.node ||
            await stageFileDigest(artifacts.pi) !== plan.pins.pi) return false;
        const replacing = child && !isDeepStrictEqual(proof, child);
        if (replacing && (!durable || !await ownedChildExited(child))) return false;
        const observed = await readAcknowledgement(join(profile, "route-session.json"));
        if (!samePilotPiRequest(observed.request, request) || !isPiSessionId(observed.sessionId) ||
            (session && !replacing && session !== observed.sessionId)) return false;
        session = observed.sessionId;
        child = proof;
        return true;
      } });
    const routedLaunch = binding.prepareLaunch(plan.baseline);
    await save(childFile, { cli: artifacts.pi, thread: lane.thread, childEnv: routedLaunch.childEnv });
    await launchNative(routedLaunch.modelSelection);
    async function runTurn(text, turn, rpc = native.rpc) {
      turnRpc = rpc;
      phase = turn === 1 ? "launch accounting" : "ordinary work accounting";
      lifetime.throwIfAborted();
      const beforeRequests = bridge.requests();
      await rm(join(profile, "waiting.json"), { force: true });
      lifetime.throwIfAborted();
      turnOpen = true;
      await rpc("orchestration.dispatchCommand", { type: "message.dispatch", commandId: randomUUID(),
        threadId: lane.thread, messageId: randomUUID(), text, attachments: [], createdBy: "user",
        creationSource: "server", freshContext: turn === 1, dispatchMode: { type: "start_immediately" } }, undefined, lifetime);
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
      turnOpen = false;
      const rows = await until(() => {
        lifetime.throwIfAborted();
        const available = gateway.rows();
        return available.length >= turn && available;
      }, "Pi usage flush");
      requireScope(accounting.attempts === turn && bridge.requests() - beforeRequests === 1, "single gateway forward");
      const receipt = accounting.join(rows, gateway.wire());
      await binding.finishTurn();
      await publishPilotPiJson(join(work, turn === 1 ? "accounting.json" : `accounting-${turn}.json`), {
        planSha256: plan.planSha256, lane, usageDb: join(work, "gateway/usage.sqlite"),
        runSha256: digest(ready.runId), attempts: accounting.attempts, retries: 0, cumulativeTokens: accounting.tokens, ...receipt,
      });
    }

    if (durable) {
      closeIntake = await serveDurableIntake(work, async (submission, connected) => {
        const { planSha256, turn, text } = submission ?? {};
        checkOrdinaryText(text);
        if (await readAcknowledgement(join(work, "rollback.json")) ||
            lifetime.aborted || !connected() || !Number.isSafeInteger(turn) || turn !== readyTurn || pendingTurn ||
            planSha256 !== plan.planSha256) return false;
        // The live supervisor takes one in-memory reservation. A crash leaves
        // no durable request text or acknowledged file for another run.
        pendingTurn = { planSha256, turn, text };
        return true;
      });
    } else {
      await runTurn(plan.prompt, 1);
      process.stdout.write(JSON.stringify({ result: "accounted", planSha256: plan.planSha256 }) + "\n");
    }
    if (durable || plan.ordinaryWork) {
      for (let turn = durable ? 1 : 2; accounting.available() && !lifetime.aborted; turn++) {
        phase = "ordinary work intake";
        readyTurn = turn;
        await publishPilotPiJson(readyFile, { planSha256: plan.planSha256, turn, ...(!durable && { deadline: plan.to }) });
        let request;
        while (!request && !lifetime.aborted) {
          request = durable ? pendingTurn : await readAcknowledgement(join(work, `turn-${turn}`, "request.json"));
          if (!request) await delay(100);
        }
        readyTurn = undefined;
        pendingTurn = undefined;
        await rm(readyFile, { force: true });
        if (lifetime.aborted) break;
        requireScope(request.planSha256 === plan.planSha256 && request.turn === turn, "ordinary work claim");
        checkOrdinaryText(request.text);
        if (turn > 1) {
          await until(() => {
            lifetime.throwIfAborted();
            return bridge.rearm();
          }, "settled Pi gateway bridge");
          gateway.rearm();
        }
        if (durable) await native.withRollbackRpc(rpc => runTurn(request.text, turn, rpc));
        else await runTurn(request.text, turn);
      }
    }
    phase = "retained scoped lane";
    await control;
    if (rollback.signal.reason instanceof Error && rollback.signal.reason.name !== "AbortError") throw rollback.signal.reason;
  } catch (error) {
    if (!native && nativeStartup === "unverified" && error instanceof NativePiT3StartupError) {
      nativeStartup = error.shutdown;
    }
    throw new Error(phase, { cause: error });
  } finally {
    rollback.abort();
    await control;
    const fenced = await Promise.allSettled([binding?.close(), bridge?.close(), closeIntake?.()]);
    const reset = launched && fenced.every(result => result.status === "fulfilled") ? await Promise.allSettled([(async () => {
      requireScope(isDeepStrictEqual(await processIdentity(native.pid), native.identity) &&
        await readStageExecutable(native.pid) === plan.pins.t3, "owned rollback T3");
      return native.withRollbackRpc(async rpc => {
        const dispatch = (type, fields) => rpc("orchestration.dispatchCommand",
          { type, commandId: randomUUID(), threadId: lane.thread, ...fields }, 5000);
        const read = () => rpc("orchestration.getThreadProjection", { threadId: lane.thread }, 5000);
        const active = (await read()).runs.find(run => !run.completedAt &&
          ["queued", "starting", "running", "waiting"].includes(run.status));
        if (active) {
          await dispatch("run.interrupt", { runId: active.id });
          await until(async () => (await read()).runs.find(run => run.id === active.id && run.completedAt),
            "scoped interrupt", 5000);
        }
        await dispatch("thread.model-selection.set", { modelSelection: plan.direct });
      });
    })()]) : [];
    const [gatewayExit, nativeExit] = await Promise.allSettled([gateway?.stopForRollback(), native?.stop()]);
    try {
      if (durable) await rm(readyFile, { force: true });
      await rm(childFile, { force: true });
      requireScope([...fenced, gatewayExit, nativeExit].every(result => result.status === "fulfilled") &&
        (!gateway || typeof gatewayExit.value?.clean === "boolean") &&
        (native ? native.identity && await ownedChildExited(native.identity) :
          ["not-spawned", "stopped"].includes(nativeStartup)) && await ownedChildExited(child), "scoped process exit");
      gatewayUnclean = gatewayExit.value?.clean === false;
      if (materialized) {
        requireScope(await stageFileDigest(join(directHome, "settings.json")) === plan.directProfileSha256 &&
          await stageFileDigest(join(root, "settings.direct.json")) === plan.baselineSha256 &&
          await stageFileDigest(artifacts.pi) === plan.pins.pi &&
          await stageFileDigest(artifacts.t3) === plan.pins.t3, "saved direct artifact drift");
        await Promise.all([artifacts.t3, artifacts.pi].map(async path => {
          try { await access(path, constants.X_OK); }
          catch { refuse("saved direct entry point is not executable"); }
        }));
        const restored = directLaunch ?? await binding.bypass(plan.baseline, { T3SHEPHERD_BYPASS_GOMODEL: "1" });
        requireScope(isDeepStrictEqual(restored.settings, plan.baseline) && isDeepStrictEqual(restored.modelSelection, plan.direct),
          "saved direct selection");
        requireScope(reset.every(result => result.status === "fulfilled"), "direct thread selection reset");
        if (launched) {
          const state = new DatabaseSync(stateDbPath, { readOnly: true });
          try {
            const saved = state.prepare("SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(lane.thread);
            requireScope(saved && isDeepStrictEqual(JSON.parse(saved.payload_json).modelSelection, plan.direct), "direct thread selection readback");
          } finally { state.close(); }
        }
        await restoreOwnedSettings(settings, plan, settingsAtLaunch);
      }
      await publishPilotPiJson(join(work, "restored.json"), { planSha256: plan.planSha256, baselineSha256: plan.baselineSha256,
        directModel: plan.direct.model, ...(gatewayUnclean && { gatewayExit: "verified-unclean" }) });
    } catch (error) {
      await publishPilotPiJson(join(work, "restore-refused.json"), { planSha256: plan.planSha256,
        result: "restore-refused" });
      throw error;
    }
  }
  if (gatewayUnclean) refuse("dedicated gateway exited uncleanly");
}

async function main([mode, root, ...extra]) {
  if (mode === "turn" && extra.length === 1) return submitTurn(root, extra[0]);
  requireScope(extra.length === 0 && ["plan", "apply", "rollback"].includes(mode),
    "usage: plan|apply|rollback ROOT; turn ROOT REQUEST_JSON");
  if (mode === "rollback") return requestRollback(root);
  const plan = await getPlan(root);
  if (mode === "plan") {
    process.stdout.write(JSON.stringify({ lane: plan.lane, planSha256: plan.planSha256, baselineSha256: plan.baselineSha256,
      candidateSha256: plan.candidateSha256, budget: plan.budget,
      ...(plan.durableEnrollment ? { durableEnrollment: true } : { window: [plan.notBefore, plan.deadline] }),
      ordinaryWork: plan.ordinaryWork,
      usageDb: join(root, "run/gateway/usage.sqlite") }) + "\n");
    return;
  }
  const approval = await readAcknowledgement(join(root, "approval.json"));
  requireScope(approval?.purpose === (plan.durableEnrollment ? "pi-durable-enrollment" : "pi-persistent-operator") &&
    approval.decision === "approved" && approval.planSha256 === plan.planSha256 &&
    typeof approval.ownerDecision === "string" && approval.ownerDecision.length > 0 &&
    (plan.durableEnrollment || (Date.now() >= plan.from && Date.now() < plan.to)), "exact operator decision required");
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
