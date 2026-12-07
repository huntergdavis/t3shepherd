import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { readStageExecutable, stageFileDigest } from "../lib/gomodel-approved-stage.mjs";
import { openAcknowledgementDirectory } from "../lib/gomodel-codex-operator.mjs";
import { normalizeSlug } from "../lib/gomodel-contract.mjs";
import { processIdentity, stageWindow } from "../lib/gomodel-stage-supervision.mjs";
import { bindPrivateCodex } from "./gomodel-codex-private-binding.mjs";
import { NativePiT3StartupError, nativeProcessGroupExited, startNativePiT3, until } from "./gomodel-pi-native-t3.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const privateWrite = { flag: "wx", mode: 0o600 };
const active = run => !run.completedAt && ["queued", "starting", "running", "waiting"].includes(run.status);
function requireScope(ok, phase) {
  if (!ok) throw new Error("Private Codex operator refused: " + phase);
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

function readUsage(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(`SELECT request_id, provider_id, endpoint, provider_name, model, user_path,
      input_tokens, output_tokens, total_tokens FROM usage LIMIT 2`).all();
  } finally { db.close(); }
}

async function verifyAppServer(native, { home, mcpArgs }, binary, pin, ingress) {
  for (const pid of (await readdir("/proc")).filter(entry => /^\d+$/u.test(entry)).map(Number)) {
    const identity = await processIdentity(pid).catch(() => undefined);
    if (identity?.parent !== native.pid) continue;
    const args = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
    if (args[0] !== binary || args[1] !== "app-server") continue;
    const env = (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
    return mcpArgs.every(arg => args.some((value, index) => value === arg && args[index - 1] === "-c")) &&
      env.includes("CODEX_HOME=" + home) && Object.entries(ingress).every(([key, value]) => env.includes(key + "=" + value)) &&
      !env.some(row => /^(OPENAI_API_KEY|CODEX_API_KEY|CHATGPT_API_KEY)=/u.test(row)) &&
      await readStageExecutable(pid) === pin && isDeepStrictEqual(await processIdentity(pid), identity);
  }
  return false;
}

async function checkStoppedBase(base) {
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
  verifyGroupExited = nativeProcessGroupExited,
} = {}) {
  const plan = structuredClone(input);
  const { lane, artifacts, pins, direct, budget, window, mcpArgs } = plan;
  requireScope(digest(JSON.stringify(plan)) === planSha256 && plan.version === 1 &&
    lane.cwd === join(lane.base, "project") && lane.project === "t3shepherd" &&
    lane.role === normalizeSlug(lane.role) && typeof plan.relayOrigin === "string" &&
    typeof plan.prompt === "string" && Buffer.byteLength(plan.prompt) > 0 && Buffer.byteLength(plan.prompt) <= 512 &&
    [budget.uploadBytes, budget.outputTokens, budget.totalTokens].every(n => Number.isSafeInteger(n) && n > 0) &&
    budget.uploadBytes <= 1024 * 1024 && budget.outputTokens <= 512 &&
    budget.outputTokens <= budget.totalTokens && budget.totalTokens <= 65536 &&
    typeof acquireRelay === "function",
  "plan and relay contract");
  const lifetime = stageWindow(window, Date.now, signal).lifetime();
  const { base } = lane;
  for (const dir of [base, lane.cwd, join(base, "userdata"), join(base, "codex-direct")]) {
    requireScope(dir === await realpath(dir), "canonical custody");
    const handle = await openAcknowledgementDirectory(dir);
    await handle.close();
  }
  const checkPins = async () => {
    for (const key of ["t3", "codex"]) {
      requireScope(await stageFileDigest(artifacts[key], { executable: true }) === pins[key], "artifact " + key);
    }
  };
  await checkPins();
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
  const publish = (name, record) => writeFile(join(work, name + ".json"),
    JSON.stringify({ planSha256, ...record }) + "\n", privateWrite);
  await publish("claim", {});
  const usageDb = join(base, "relay-usage.sqlite");
  let acquisitionAttempted = false;
  let lease, native, binding, staged, routedConfig, startup = "not-spawned", identity, queued, admittedRun, joined;
  const scope = "/projects/" + lane.project + "/roles/" + lane.role;
  const project = signal => native.rpc("orchestration.getThreadProjection", { threadId: lane.threadId }, 5000, signal);
  const dispatch = (rpc, type, fields) => rpc("orchestration.dispatchCommand", {
    type, commandId: randomUUID(), threadId: lane.threadId, ...fields,
  }, 5000);
  try {
    requireScope(readUsage(usageDb).length === 0, "fresh relay usage");
    lifetime.throwIfAborted();
    acquisitionAttempted = true;
    lease = await acquireRelay(lifetime);
    requireScope(lease?.origin === plan.relayOrigin && typeof lease.confirmApply === "function" &&
      typeof lease.readReceipt === "function" && typeof lease.close === "function", "acquired relay contract");
    binding = await bindPrivateCodex({ lane, directSettings: baseline, directProfile: profile,
      directSelection: direct, mcpArgs, signal: lifetime,
      relay: { origin: lease.origin, token: lease.token, epoch: window.epoch, maxRequests: 1,
        notBefore: window.notBefore, deadline: window.deadline },
      async confirmApply(activeSignal) {
        const receipt = await lease.confirmApply(activeSignal);
        if (receipt?.planSha256 === planSha256 && receipt.maxRequests === 1 &&
            isDeepStrictEqual(receipt.budget, budget)) return receipt;
      },
      async observeRun(activeSignal) {
        if (queued && identity) {
          const runs = (await project(activeSignal)).runs.filter(active);
          if (runs.length === 1 && !queued.has(runs[0].id)) return { ...runs[0], threadId: lane.threadId };
        }
      },
      async verifyAppServer(proof, activeSignal) {
        if (!isDeepStrictEqual(await processIdentity(native.pid), identity) ||
            await readStageExecutable(native.pid) !== pins.t3 ||
            !await verifyChild(native, proof, artifacts.codex, pins.codex, binding.appEnv)) return false;
        if (activeSignal.aborted) return false;
        admittedRun = proof.run.id;
        return true;
      },
    });
    await mkdir(binding.home, { mode: 0o700 });
    routedConfig = join(binding.home, "config.toml");
    await writeFile(routedConfig, binding.routedProfile, privateWrite);
    staged = binding.stagedSettings;
    await replaceSettings(settings, baseline, staged);
    lifetime.throwIfAborted();
    startup = "unverified";
    try {
      native = await startNative({ bin: artifacts.t3, base, cwd: lane.cwd, detached: true,
        env: { PATH: "/usr/bin:/bin", HOME: base, TMPDIR: work, LANG: "C.UTF-8",
          T3CODE_DISABLE_TELEMETRY: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...binding.appEnv } });
    } catch (error) {
      if (error instanceof NativePiT3StartupError) startup = error.shutdown;
      throw error;
    }
    identity = await processIdentity(native.pid);
    requireScope(native.environmentId === lane.environmentId && await readStageExecutable(native.pid) === pins.t3 &&
      (await privateBytes(settings)).equals(staged), "native launch identity");
    const before = await project(lifetime);
    requireScope(!before.runs.some(active), "private lane idle");
    queued = new Set(before.runs.map(run => run.id));
    await dispatch(native.rpc, "thread.model-selection.set", { modelSelection: binding.selection });
    lifetime.throwIfAborted();
    await dispatch(native.rpc, "message.dispatch", { messageId: randomUUID(), text: plan.prompt, attachments: [],
      createdBy: "user", creationSource: "server", freshContext: true, dispatchMode: { type: "start_immediately" } });
    joined = await until(async () => {
      lifetime.throwIfAborted();
      const view = await project(lifetime);
      const runs = view.runs.filter(run => !queued.has(run.id));
      requireScope(runs.length <= 1, "one fresh run");
      const [run] = runs;
      if (!run?.completedAt) return;
      const attempts = view.attempts.filter(row => row.runId === run.id);
      requireScope(run.id === admittedRun && run.status === "completed" &&
        isDeepStrictEqual(run.modelSelection, binding.selection) &&
        attempts.length === 1 && attempts[0].completedAt, "one native attempt");
      const wire = await lease.readReceipt(lifetime);
      const rows = readUsage(usageDb);
      if (!wire || !rows.length) return;
      const [row] = rows;
      const tokens = [row.input_tokens, row.output_tokens, row.total_tokens];
      requireScope(rows.length === 1 && wire.epoch === window.epoch && wire.attempts === 1 && wire.retries === 0 &&
        wire.cleanEof === true && wire.firstDelta === true &&
        wire.requestId === row.request_id && wire.responseId === row.provider_id &&
        typeof wire.requestId === "string" && wire.requestId && typeof wire.responseId === "string" && wire.responseId &&
        row.endpoint === "/v1/responses" && row.user_path === scope && row.provider_name === "codex" &&
        row.model === binding.selection.model && isDeepStrictEqual(wire.tokens, tokens) &&
        tokens.every(n => Number.isSafeInteger(n) && n >= 0) && tokens[0] + tokens[1] === tokens[2] &&
        tokens[1] <= budget.outputTokens && tokens[2] <= budget.totalTokens, "joined relay accounting");
      return { runSha256: digest(run.id), requestSha256: digest(row.request_id), tokens, attempts: 1, retries: 0 };
    }, "private Codex accounting", 50_000);
    await publish("accounting", joined);
  } finally {
    try {
      const stopOwned = async () => {
        try {
          // An unsuccessful handoff may still have applied producer state.
          if (lease || acquisitionAttempted || closeUnacquiredRelay !== undefined) {
            const revoked = lease ? await lease.close() : await closeUnacquiredRelay?.();
            requireScope(revoked === true, "relay revocation");
          }
          if (native) {
            requireScope(native.environmentId === lane.environmentId &&
              isDeepStrictEqual(await processIdentity(native.pid), identity), "owned native stop");
            await native.withRollbackRpc(async rpc => {
              const view = () => rpc("orchestration.getThreadProjection", { threadId: lane.threadId }, 5000);
              const runs = (await view()).runs.filter(active);
              requireScope(runs.length <= 1 && runs.every(run => queued && !queued.has(run.id)), "owned interrupt");
              if (runs.length) {
                await dispatch(rpc, "run.interrupt", { runId: runs[0].id });
                await until(async () => !(await view()).runs.some(active), "owned run interrupt", 5000);
              }
              await dispatch(rpc, "thread.model-selection.set", { modelSelection: direct });
            });
          }
        } finally { await native?.stop(); }
        requireScope(native ? native.processState() === "exited" &&
          await until(() => verifyGroupExited(native.pid), "owned process group exit", 5000) :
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
        await checkPins();
        requireScope((await privateBytes(directConfig)).equals(restored.profile) &&
          isDeepStrictEqual(savedSelection(), restored.modelSelection), "saved direct readback");
        await replaceSettings(settings, staged, restored.settings);
      } else {
        try { await binding?.close(); } finally { await stopOwned(); }
      }
      await publish("restored", { baselineSha256: plan.baselineSha256 });
    } catch (error) {
      await publish("restore-refused", { result: "restore-refused" });
      throw error;
    }
  }
  return joined;
}
