import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { readStageExecutable, stageExecutablePin } from "../lib/gomodel-approved-stage.mjs";
import { openAcknowledgementDirectory, writeAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { normalizeSlug } from "../lib/gomodel-contract.mjs";
import { directoryAnchor, processIdentity, stageWindow } from "../lib/gomodel-stage-supervision.mjs";
import { ownsClaudeSocket as ownsLoopbackSocket } from "./gomodel-claude-native-auth.mjs";
import { nativeCodexPurpose } from "./gomodel-codex-native-relay.mjs";
import { bindPrivateCodex } from "./gomodel-codex-private-binding.mjs";
import { serveDurableIntake } from "./gomodel-pi-durable-intake.mjs";
import { NativePiT3StartupError, nativeProcessGroupExited, startNativePiT3, until } from "./gomodel-pi-native-t3.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const privateWrite = { flag: "wx", mode: 0o600 };
const active = run => !run.completedAt && ["queued", "starting", "running", "waiting"].includes(run.status);
const qualificationWaitMs = 50_000;
function requireScope(ok, phase) {
  if (!ok) throw new Error("Private Codex operator refused: " + phase);
}

function validQualificationBudget(budget) {
  const { uploadBytes, outputTokens, totalTokens } = budget ?? {};
  return [uploadBytes, outputTokens, totalTokens].every(n => Number.isSafeInteger(n) && n > 0) &&
    uploadBytes <= 1024 * 1024 && outputTokens <= 512 && outputTokens <= totalTokens && totalTokens <= 65536;
}

export function isCodexTurnText(text) {
  return typeof text === "string" && /\S/u.test(text);
}

async function privateBytes(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    requireScope(info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
      (info.mode & 0o777) === 0o600 && info.size <= 128 * 1024, "private file");
    const bytes = await file.readFile();
    requireScope(bytes.length === info.size, "file size drift");
    return bytes;
  } finally { await file.close(); }
}

async function replaceSettings(path, expected, bytes) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, bytes, privateWrite);
    requireScope((await privateBytes(path)).equals(expected), "settings drift");
    await rename(temp, path);
    requireScope((await privateBytes(path)).equals(bytes), "settings readback");
  } finally { await rm(temp, { force: true }); }
}

function nativeLane(lane) {
  const db = new DatabaseSync(join(lane.base, "userdata/statev2.sqlite"), { readOnly: true });
  try {
    return db.prepare(`SELECT t.payload_json, p.workspace_root FROM orchestration_v2_projection_threads t
      JOIN projection_projects p ON t.project_id = p.project_id
      WHERE t.thread_id = ? AND t.project_id = ? AND t.archived_at IS NULL AND t.deleted_at IS NULL
      AND p.archived_at IS NULL AND p.deleted_at IS NULL`).get(lane.threadId, lane.project);
  } finally { db.close(); }
}

function verifyRegisteredLane(lane) {
  const db = new DatabaseSync(join(lane.base, "roles.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT project, role FROM bindings
      WHERE environment_id = ? AND thread = ? AND (until IS NULL OR until > ?) LIMIT 2`)
      .all(lane.environmentId, lane.threadId, new Date().toISOString());
    requireScope(rows.length === 1 && rows[0].project === lane.project && rows[0].role === lane.role,
      "exact private role binding");
  } finally { db.close(); }
}

function readUsage(path, durable) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const count = durable ? ", http_status, (SELECT COUNT(*) FROM usage) AS requests" : "";
    return db.prepare(`SELECT request_id, provider_id, endpoint, provider_name, model, user_path,
      input_tokens, output_tokens, total_tokens${count} FROM usage ORDER BY rowid DESC LIMIT 2`).all();
  } finally { db.close(); }
}

async function verifyAppServer(native, { home, mcpArgs, socket }, binary, pin, ingress, check, cached) {
  check("app-server-process");
  for (const pid of (await readdir("/proc")).filter(entry => /^\d+$/u.test(entry)).map(Number)) {
    const identity = await processIdentity(pid).catch(() => undefined);
    if (identity?.parent !== native.pid) continue;
    const args = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
    if (args[0] !== binary || args[1] !== "app-server") continue;
    check("app-server-arguments");
    if (!mcpArgs.every(arg => args.some((value, index) => value === arg && args[index - 1] === "-c"))) return false;
    check("app-server-environment");
    const env = (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
    if (!env.includes("CODEX_HOME=" + home) || !Object.entries(ingress).every(([key, value]) => env.includes(key + "=" + value)) ||
        env.some(row => /^(OPENAI_API_KEY|CODEX_API_KEY|CHATGPT_API_KEY)=/u.test(row))) return false;
    check("app-server-executable");
    if (await readStageExecutable(pid, cached) !== pin) return false;
    check("app-server-socket");
    if (socket && !await ownsLoopbackSocket(pid, socket)) return false;
    check("app-server-identity");
    return isDeepStrictEqual(await processIdentity(pid), identity);
  }
  return false;
}

export async function checkStoppedBase(base) {
  for (const pid of (await readdir("/proc")).filter(entry => /^\d+$/u.test(entry))) {
    const args = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(error => {
      if (["ENOENT", "ESRCH", "EACCES"].includes(error.code)) return "";
      throw error;
    })).split("\0");
    requireScope(!args.includes("--base-dir=" + base) &&
      !args.some((arg, index) => arg === base && args[index - 1] === "--base-dir"), "base already running");
  }
}

// The custody caller transfers a dedicated relay lease through acquireRelay. It
// owns transport, the one-request reservation, budget enforcement, SSE
// evidence and revocation. No upstream credential enters this worker.
export async function runPrivateCodexOperator(input, {
  planSha256, acquireRelay, closeUnacquiredRelay,
  signal, startNative = startNativePiT3, verifyChild = verifyAppServer,
  verifyGroupExited = nativeProcessGroupExited, nativeLogin, checkIsolatedLane,
} = {}) {
  const durable = nativeLogin !== undefined;
  const plan = structuredClone(input);
  const { lane, artifacts, pins, direct, budget, window, mcpArgs } = plan;
  requireScope(digest(JSON.stringify(plan)) === planSha256 && plan.version === 1 &&
    lane.cwd === join(lane.base, "project") && lane.project === "t3shepherd" &&
    lane.role === normalizeSlug(lane.role) && typeof plan.relayOrigin === "string" &&
    (durable ? plan.purpose === nativeCodexPurpose && !Object.hasOwn(plan, "prompt") && typeof checkIsolatedLane === "function" :
      plan.purpose !== nativeCodexPurpose && typeof plan.prompt === "string" &&
      Buffer.byteLength(plan.prompt) > 0 && Buffer.byteLength(plan.prompt) <= 512) &&
    (durable || validQualificationBudget(budget)) &&
    typeof acquireRelay === "function",
  "plan and relay contract");
  const activation = stageWindow(window, Date.now, signal);
  const shutdown = new AbortController();
  const lifetime = durable ? AbortSignal.any([shutdown.signal, ...(signal ? [signal] : [])]) : activation.lifetime();
  activation.check();
  const { base } = lane;
  for (const dir of [base, lane.cwd, join(base, "userdata"), join(base, "codex-direct")]) {
    requireScope(dir === await realpath(dir), "canonical custody");
    const handle = await openAcknowledgementDirectory(dir);
    await handle.close();
  }
  const checkPins = async () => {
    const verified = {};
    for (const key of ["t3", "codex"]) {
      verified[key] = await stageExecutablePin(artifacts[key]);
      requireScope(verified[key].sha256 === pins[key], "artifact " + key);
    }
    return verified;
  };
  const executablePins = await checkPins();
  const settings = join(base, "userdata/settings.json");
  const directConfig = join(base, "codex-direct/config.toml");
  const baseline = await privateBytes(settings), profile = await privateBytes(directConfig);
  const savedSelection = () => {
    const row = nativeLane(lane);
    requireScope(row?.workspace_root === lane.cwd, "native project path");
    return JSON.parse(row.payload_json).modelSelection;
  };
  requireScope(digest(baseline) === plan.baselineSha256 && digest(profile) === plan.directProfileSha256 &&
    JSON.parse(baseline).providerInstances?.codex?.config?.binaryPath === artifacts.codex &&
    isDeepStrictEqual(savedSelection(), direct), "saved direct baseline");
  requireScope((await privateBytes(join(base, "userdata/environment-id"))).toString() === lane.environmentId,
    "private environment");
  verifyRegisteredLane(lane);
  await checkStoppedBase(base);
  const work = join(base, "codex-operator");
  await mkdir(work, { mode: 0o700 });
  const publish = async (name, record) => {
    const payload = { planSha256, ...record };
    if (!durable) return writeFile(join(work, name + ".json"), JSON.stringify(payload) + "\n", privateWrite);
    const directory = await openAcknowledgementDirectory(work);
    try { await writeAcknowledgement(directory, join(directoryAnchor(directory), name + ".json"), payload); }
    finally { await directory.close(); }
  };
  await publish("claim", {});
  const usageDb = join(base, "relay-usage.sqlite");
  let acquisitionAttempted = false;
  let lease, native, binding, staged, routedConfig, startup = "not-spawned", identity, queued, admittedRun, joined;
  let liveTurnRpc, closeIntake, turnMessageId, failureStage;
  const scope = "/projects/" + lane.project + "/roles/" + lane.role;
  const ownsRun = run => queued && !queued.has(run.id) &&
    (!durable || (turnMessageId !== undefined && run.userMessageId === turnMessageId));
  const rpcDeadline = durable ? null : 5000;
  const stopWait = durable ? Infinity : 5000;
  const project = (signal, rpc = native.rpc) =>
    rpc("orchestration.getThreadProjection", { threadId: lane.threadId }, rpcDeadline, signal);
  const dispatch = (rpc, type, fields, signal) => rpc("orchestration.dispatchCommand", {
    type, commandId: randomUUID(), threadId: lane.threadId, ...fields,
  }, rpcDeadline, signal);
  const verifyRpcOwner = durable ? async () => {
    requireScope(native.environmentId === lane.environmentId &&
      isDeepStrictEqual(await processIdentity(native.pid), identity) &&
      await readStageExecutable(native.pid, executablePins.t3) === pins.t3, "owned native RPC");
  } : undefined;
  try {
    requireScope(readUsage(usageDb).length === 0, "fresh relay usage");
    lifetime.throwIfAborted();
    acquisitionAttempted = true;
    lease = await acquireRelay(lifetime);
    requireScope(lease?.origin === plan.relayOrigin && typeof lease.confirmApply === "function" &&
      typeof lease.readReceipt === "function" && typeof lease.close === "function" &&
      (!durable || (typeof lease.startTurn === "function" && typeof lease.bindAdmission === "function")), "acquired relay contract");
    binding = await bindPrivateCodex({ lane, directSettings: baseline, directProfile: profile,
      directSelection: direct, mcpArgs, signal: lifetime,
      relay: { origin: lease.origin, token: lease.token, epoch: window.epoch, maxRequests: 1,
        ...(durable && { bindAdmission: lease.bindAdmission, proxyUrl: nativeLogin.proxyUrl }),
        notBefore: window.notBefore, deadline: window.deadline },
      async confirmApply(activeSignal) {
        const receipt = await lease.confirmApply(activeSignal);
        if (receipt?.planSha256 === planSha256 && receipt.maxRequests === 1 &&
            (durable || isDeepStrictEqual(receipt.budget, budget))) return receipt;
      },
      async observeRun(activeSignal, check) {
        check("turn-dispatch");
        if (queued && identity && (!durable || liveTurnRpc)) {
          check("run-projection");
          const runs = (await project(activeSignal, liveTurnRpc)).runs.filter(active);
          check("run-count");
          if (durable) requireScope(runs.length <= 1, "one active run");
          if (runs.length !== 1) return;
          check("run-message");
          const owned = ownsRun(runs[0]);
          if (durable) requireScope(owned, "owned run");
          if (owned) return { ...runs[0], threadId: lane.threadId };
        }
      },
      async verifyAppServer(proof, activeSignal, check) {
        check("t3-identity");
        if (!isDeepStrictEqual(await processIdentity(native.pid), identity) ||
            await readStageExecutable(native.pid, executablePins.t3) !== pins.t3) return false;
        check("app-server-process");
        if (!await verifyChild(native, proof, artifacts.codex, pins.codex, binding.appEnv, check, executablePins.codex)) return false;
        check("lane-scope");
        if (durable) checkIsolatedLane();
        check("admission-cancelled");
        if (activeSignal.aborted) return false;
        check("run-message");
        if (!ownsRun(proof.run)) return false;
        admittedRun = proof.run.id;
        return true;
      },
    });
    if (!durable) await mkdir(binding.home, { mode: 0o700 });
    routedConfig = join(binding.home, "config.toml");
    await writeFile(routedConfig, binding.routedProfile, privateWrite);
    staged = binding.stagedSettings;
    await replaceSettings(settings, baseline, staged);
    lifetime.throwIfAborted();
    startup = "unverified";
    try {
      native = await startNative({ bin: artifacts.t3, base, cwd: lane.cwd, detached: true,
        ...(durable && { useDeadlines: false, startupRpc: false, signal: lifetime, progress: nativeLogin.progress }),
        env: { PATH: "/usr/bin:/bin", HOME: base, TMPDIR: work, LANG: "C.UTF-8",
          T3CODE_DISABLE_TELEMETRY: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...binding.appEnv } });
    } catch (error) {
      if (error instanceof NativePiT3StartupError) startup = error.shutdown;
      throw error;
    }
    identity = await processIdentity(native.pid);
    requireScope(native.environmentId === lane.environmentId && await readStageExecutable(native.pid, executablePins.t3) === pins.t3 &&
      (await privateBytes(settings)).equals(staged), "native launch identity");
    const prepareTurn = async rpc => {
      const before = await project(lifetime, rpc);
      requireScope(!before.runs.some(active), "private lane idle");
      queued = new Set(before.runs.map(run => run.id));
      await dispatch(rpc, "thread.model-selection.set", { modelSelection: binding.selection }, durable ? lifetime : undefined);
    };
    if (durable) {
      nativeLogin.progress?.("scoped RPC");
      await native.withRollbackRpc(prepareTurn, lifetime, verifyRpcOwner);
    } else await prepareTurn(native.rpc);
    async function runTurn(text, number, rpc, turnSignal) {
      turnSignal.throwIfAborted();
      if (durable) {
        checkIsolatedLane();
        const view = await project(turnSignal, rpc);
        requireScope(!view.runs.some(active) && view.runs.every(run => queued.has(run.id)), "private lane idle before next turn");
        queued = new Set(view.runs.map(run => run.id));
        lease.startTurn(number, turnSignal);
      }
      admittedRun = undefined;
      liveTurnRpc = rpc;
      turnMessageId = randomUUID();
      try {
        await dispatch(rpc, "message.dispatch", { messageId: turnMessageId, text, attachments: [],
          createdBy: "user", creationSource: "server", freshContext: number === 1,
          dispatchMode: { type: "start_immediately" } }, turnSignal);
        joined = await until(async () => {
          turnSignal.throwIfAborted();
          const view = await project(turnSignal, rpc);
          const runs = view.runs.filter(run => !queued.has(run.id));
          requireScope(runs.length <= 1, "one fresh run");
          const [run] = runs;
          if (!run?.completedAt) return;
          const attempts = view.attempts.filter(row => row.runId === run.id);
          requireScope(ownsRun(run) && run.id === admittedRun && run.status === "completed" &&
            isDeepStrictEqual(run.modelSelection, binding.selection) &&
            attempts.length === 1 && attempts[0].completedAt, "one native attempt");
          const wire = await lease.readReceipt(turnSignal);
          const rows = readUsage(usageDb, durable);
          const [row] = rows;
          if (!wire || !row) return;
          const tokens = [row.input_tokens, row.output_tokens, row.total_tokens];
          requireScope((durable ? row.requests === number && row.http_status === 200 && wire.turn === number : rows.length === 1) &&
            wire.epoch === window.epoch && wire.attempts === 1 && wire.retries === 0 &&
            wire.cleanEof === true && wire.firstDelta === true &&
            wire.requestId === row.request_id && wire.responseId === row.provider_id &&
            typeof wire.requestId === "string" && wire.requestId && typeof wire.responseId === "string" && wire.responseId &&
            row.endpoint === "/v1/responses" && row.user_path === scope && row.provider_name === "codex" &&
            row.model === binding.selection.model && isDeepStrictEqual(wire.tokens, tokens) &&
            tokens.every(n => Number.isSafeInteger(n) && n >= 0) && tokens[0] + tokens[1] === tokens[2] &&
            (durable || (tokens[1] <= budget.outputTokens && tokens[2] <= budget.totalTokens)), "joined relay accounting");
          return { runSha256: digest(run.id), requestSha256: digest(row.request_id), tokens, attempts: 1, retries: 0,
            ...(durable && { turn: number, userMessageSha256: digest(turnMessageId),
              responseSha256: digest(row.provider_id), scope, epoch: window.epoch }),
          };
        }, "private Codex accounting", durable ? Infinity : qualificationWaitMs);
        await publish(number === 1 ? "accounting" : "accounting-" + number, joined);
        if (durable) {
          queued.add(admittedRun);
          turnMessageId = undefined;
        }
      } finally { liveTurnRpc = undefined; }
    }

    if (!durable) await runTurn(plan.prompt, 1, native.rpc, lifetime);
    else {
      let ready, reservation;
      closeIntake = await serveDurableIntake(work, (submission, connected) => {
        if (!ready || reservation || lifetime.aborted || native.processState() !== "exit-not-observed" || !connected() ||
            submission?.planSha256 !== planSha256 || submission.turn !== ready || !isCodexTurnText(submission.text)) return false;
        reservation = submission.text;
        return true;
      }, Infinity, { useDeadlines: false });
      const readyPath = join(work, "ordinary-ready.json");
      for (let number = 1; !lifetime.aborted; number++) {
        await lease.confirmApply(lifetime);
        ready = number;
        await publish("ordinary-ready", { turn: number });
        nativeLogin.progress?.("manual turn");
        while (!reservation && !lifetime.aborted) {
          requireScope(native.processState() === "exit-not-observed", "durable native process");
          await delay(100);
        }
        ready = undefined;
        await rm(readyPath, { force: true });
        if (lifetime.aborted) break;
        await native.withRollbackRpc(rpc => runTurn(reservation, number, rpc, lifetime), lifetime, verifyRpcOwner);
        reservation = undefined;
      }
    }
  } catch (error) {
    if (!durable || !signal?.aborted) {
      failureStage = "native-operator";
      throw error;
    }
  } finally {
    shutdown.abort();
    try {
      const stopOwned = async () => {
        try {
          try {
            // An unsuccessful handoff may still have applied producer state.
            if (lease || acquisitionAttempted || closeUnacquiredRelay !== undefined) {
              const revoked = lease ? await lease.close() : await closeUnacquiredRelay?.();
              requireScope(revoked === true, "relay revocation");
            }
          } finally {
            if (durable) {
              try { await rm(join(work, "ordinary-ready.json"), { force: true }); }
              finally { await closeIntake?.(); }
            }
          }
          if (native) {
            requireScope(native.environmentId === lane.environmentId &&
              isDeepStrictEqual(await processIdentity(native.pid), identity), "owned native stop");
            await native.withRollbackRpc(async rpc => {
              const view = () => project(undefined, rpc);
              const runs = (await view()).runs.filter(active);
              requireScope(runs.length <= 1 && runs.every(ownsRun), "owned interrupt");
              if (runs.length) {
                await dispatch(rpc, "run.interrupt", { runId: runs[0].id });
                await until(async () => !(await view()).runs.some(active), "owned run interrupt", stopWait);
              }
              await dispatch(rpc, "thread.model-selection.set", { modelSelection: direct });
            }, undefined, verifyRpcOwner);
          }
        } finally { await native?.stop(); }
        requireScope(native ? native.processState() === "exited" &&
          await until(() => verifyGroupExited(native.pid), "owned process group exit", stopWait) :
          ["not-spawned", "stopped"].includes(startup), "verified shutdown");
      };
      if (staged) {
        let stopped;
        const stop = () => stopped ??= stopOwned();
        let restored;
        try {
          restored = await binding.revert(async () => ({
            settings: await privateBytes(settings), profile: await privateBytes(routedConfig),
          }), stop);
        } finally { await stop(); }
        await checkStoppedBase(base);
        if (durable) await nativeLogin.verifyHostStopped();
        await checkPins();
        requireScope((await privateBytes(directConfig)).equals(restored.profile) &&
          isDeepStrictEqual(savedSelection(), restored.modelSelection), "saved direct readback");
        await replaceSettings(settings, staged, restored.settings);
        if (durable) await rm(routedConfig);
      } else {
        try { await binding?.close(); } finally { await stopOwned(); }
      }
      await publish("restored", { baselineSha256: plan.baselineSha256 });
    } catch (error) {
      failureStage = "restore";
      await publish("restore-refused", { result: "restore-refused" });
      throw error;
    } finally {
      if (durable && failureStage) {
        const failure = await nativeLogin.readFailure?.();
        await publish("failure", failure ?? { stage: failureStage, failureClass: "refused" });
      }
    }
  }
  return joined;
}
