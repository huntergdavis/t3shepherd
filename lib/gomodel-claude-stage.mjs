import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openAcknowledgementDirectory, readAcknowledgement } from "./gomodel-codex-operator.mjs";

export const claudeRelease = Object.freeze({
  t3Archive: "2e0bd3d5528544d988bacb176ccd6571477e0b94dd2286ddb2dc88b5a8dd96ec",
  t3: "8c2326d938f3bb9d13853a2e66a385f78eb556c27e1224d77a994e678efd9095",
  claude: "b6b3647d981130dc44fc670846ae97b6cde531ffb667cf9c4d17cfcafb38cb37",
  gatewayArchive: "038606b704e1d58a9cdd46e73eae03b9eeafb21742282c5c673addf75d1d2a5c",
  gateway: "2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c",
});
const sha = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const nativeId = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:%-]{0,511}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const digest = value => createHash("sha256").update(value).digest("hex");
const requiredDenials = ["missing-bearer", "outside-model", "outside-model-beta"];
const executableRoles = ["t3", "claude", "gateway"];

function requireStage(condition) {
  if (!condition) throw new Error("claude_stage_refused");
}

const anchor = directory => `/proc/self/fd/${directory.fd}`;
const inode = info => `${info.dev}:${info.ino}`;
const utc = value => {
  const time = Date.parse(value);
  requireStage(Number.isSafeInteger(time) && new Date(time).toISOString() === value);
  return time;
};

async function fileDigest(path, { executable = false, proc = false } = {}) {
  requireStage(isAbsolute(path) && (proc || await realpath(path) === path));
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (proc ? 0 : constants.O_NOFOLLOW));
  try {
    const before = await file.stat({ bigint: true });
    requireStage(before.isFile() && (!executable || (before.mode & 0o111n) !== 0n));
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await file.stat({ bigint: true });
    requireStage(before.size === after.size && before.ctimeNs === after.ctimeNs);
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

export async function readClaudeStageExecutable(pid) {
  requireStage(count(pid) && pid > 1);
  const processDir = await open(`/proc/${pid}`, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    requireStage((await processDir.stat()).uid === process.getuid());
    return await fileDigest(join(anchor(processDir), "exe"), { executable: true, proc: true });
  } finally {
    await processDir.close();
  }
}

async function privateDir(path) {
  requireStage(path === await realpath(path));
  return openAcknowledgementDirectory(path);
}

async function spend(directory, name) {
  const file = await open(join(anchor(directory), name), "wx", 0o600);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
  await directory.sync();
}

function validatePlan(plan, { approvalId, operator, host, uid, release, pins }) {
  requireStage(plan?.version === 1 && plan.approvalId === approvalId && id(plan.epoch) &&
    plan.host === host && plan.operator === operator && plan.uid === uid &&
    plan.canaryReceipt === "7403528037" && sha(plan.configurationSha256) &&
    sha(plan.baselineSha256) && sha(plan.adapterSha256) &&
    isDeepStrictEqual(plan.release, release) && isDeepStrictEqual(plan.pins, pins));
  const lane = plan.lane;
  requireStage(lane && ["environment", "project", "role", "thread", "instance", "model", "tenant"]
    .every(key => id(lane[key])) && isAbsolute(lane.cwd) &&
    lane.scope === `/projects/${lane.project}/roles/${lane.role}`);
  requireStage(id(plan.custody?.shim) && id(plan.custody?.inference) && id(plan.custody?.provider) &&
    new Set(Object.values(plan.custody)).size === 3 && Object.keys(plan.custody).length === 3);
  requireStage(plan.budget?.messages === 2 && count(plan.budget.maxOutputPerTurn) &&
    plan.budget.maxOutputPerTurn > 0 && plan.budget.maxOutputPerTurn <= 4096 &&
    count(plan.budget.maxTokens) && plan.budget.maxTokens > 0 &&
    count(plan.ttlMs) && plan.ttlMs > 0 && plan.ttlMs <= 3_600_000 &&
    isDeepStrictEqual(plan.denials, requiredDenials));
}

function turnEvidence(turn, ordinal, plan, permits) {
  const { wire, native } = turn ?? {};
  requireStage(wire && native && nativeId(turn.runId) && nativeId(turn.attemptId) && nativeId(turn.itemId) &&
    id(turn.sessionId) && nativeId(turn.providerTurnId) && id(wire.ingressId) &&
    id(wire.upstreamId) && id(wire.gatewayId) && id(wire.requestId) && id(wire.messageId) &&
    sha(wire.prefixSha256) && wire.status === 200 && wire.sse === true &&
    wire.deltaBeforeCompletion === true && wire.stopEvents === 1 && wire.cleanEof === true &&
    wire.path === permits[ordinal - 1]?.path &&
    wire.gatewayPath === "/p/anthropic" + wire.path && wire.upstreamPath === wire.path &&
    turn.runId === permits[ordinal - 1]?.runId &&
    turn.attemptId === permits[ordinal - 1]?.attemptId &&
    wire.maxOutput === permits[ordinal - 1]?.maxOutput && count(wire.startedAt) &&
    count(wire.finishedAt) && wire.finishedAt >= wire.startedAt &&
    count(wire.baseInput) && count(wire.output) && wire.output <= wire.maxOutput &&
    (wire.create5m === null || count(wire.create5m)) && (wire.create1h === null || count(wire.create1h)) &&
    (wire.create5m === null || wire.create1h === null || wire.create5m + wire.create1h === wire.create) &&
    (wire.create === null || count(wire.create)) && (wire.read === null || count(wire.read)) &&
    (ordinal === 1 ? wire.create > 0 : wire.read > 0) && native.matches === 1 &&
    id(native.rowId) && native.messageId === wire.messageId && native.gatewayId === wire.gatewayId &&
    native.endpoint === "/p/anthropic/v1/messages" && native.provider === "anthropic" &&
    native.scope === plan.lane.scope && native.model === plan.lane.model &&
    native.baseInput === wire.baseInput && native.output === wire.output &&
    native.total === wire.baseInput + wire.output &&
    native.create === (wire.create > 0 ? wire.create : null) &&
    native.read === (wire.read > 0 ? wire.read : null));
  const totalInput = wire.baseInput + (wire.create ?? 0) + (wire.read ?? 0);
  return {
    ids: [turn.runId, turn.attemptId, turn.itemId, turn.sessionId, turn.providerTurnId,
      wire.ingressId, wire.gatewayId, wire.upstreamId, wire.requestId, wire.messageId, native.rowId].map(digest),
    prefixSha256: wire.prefixSha256, path: wire.path, startedAt: wire.startedAt, finishedAt: wire.finishedAt,
    baseInput: wire.baseInput, output: wire.output, create: wire.create, read: wire.read,
    create5m: wire.create5m, create1h: wire.create1h, nativeTotal: native.total,
    readShare: wire.create !== null && wire.read !== null && totalInput > 0 ? wire.read / totalInput : null,
  };
}

export async function runClaudeStage({
  root, runPath, approvalId, operator, host, uid, release, adapterPath,
  pins = claudeRelease, now = Date.now, signal, processDigest = readClaudeStageExecutable,
  loadAdapter = async bytes => (await import("data:text/javascript;base64," + bytes.toString("base64"))).default,
}) {
  requireStage(id(approvalId) && runPath === join(root, `run-${approvalId}`));
  const custody = await privateDir(root);
  let run;
  try {
    run = await privateDir(runPath);
    const approval = await readAcknowledgement(join(anchor(custody), `approval-${approvalId}.json`));
    const plan = await readAcknowledgement(join(anchor(run), "launch.json"));
    validatePlan(plan, { approvalId, operator, host, uid, release, pins });
    const planSha256 = digest(JSON.stringify(plan));
    requireStage(approval?.decision === "approved" && approval.purpose === "claude-stage" &&
      approval.id === approvalId && approval.planSha256 === planSha256 &&
      approval.custody === inode(await custody.stat()) && approval.run === inode(await run.stat()));
    const notBefore = utc(plan.window?.notBefore);
    const deadline = utc(plan.window?.deadline);
    requireStage(deadline > notBefore && deadline - notBefore <= 3_600_000);
    function checkWindow() {
      const at = now();
      requireStage(at >= notBefore && at < deadline && !signal?.aborted);
      return at;
    }
    checkWindow();
    requireStage(plan.lane.cwd === await realpath(plan.lane.cwd));
    for (const role of Object.keys(pins)) {
      requireStage(await fileDigest(plan.artifacts?.[role], { executable: executableRoles.includes(role) }) === pins[role]);
    }
    requireStage(await fileDigest(plan.configuration) === plan.configurationSha256);
    requireStage(await fileDigest(plan.baseline) === plan.baselineSha256);
    requireStage(isAbsolute(adapterPath) && adapterPath === await realpath(adapterPath));
    const adapterFile = await open(adapterPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    let bytes;
    try {
      const info = await adapterFile.stat();
      requireStage(info.isFile() && info.size <= 128 * 1024);
      bytes = await adapterFile.readFile();
    } finally {
      await adapterFile.close();
    }
    requireStage(digest(bytes) === plan.adapterSha256);
    requireStage(inode(await run.stat()) === inode(await lstat(runPath)) &&
      inode(await custody.stat()) === inode(await lstat(root)));
    const at = checkWindow();
    // Shared custody markers fence different run directories and approval IDs.
    await spend(custody, `spent-approval-${approvalId}`);
    await spend(custody, `spent-epoch-${plan.epoch}`);
    checkWindow();
    return await exercise({
      adapter: () => loadAdapter(bytes), plan, planSha256, pins, processDigest, checkWindow,
      signal: AbortSignal.any([AbortSignal.timeout(deadline - at), ...(signal ? [signal] : [])]),
    });
  } finally {
    await Promise.all([run?.close(), custody.close()]);
  }
}

async function exercise({ adapter, plan, planSha256, pins, processDigest, checkWindow, signal }) {
  const receipt = {
    event: "claude-stage", planSha256, result: "incomplete", phase: "adapter",
    releases: pins, admissions: 0, processReadback: null, turns: [], denials: [], teardown: null, restore: null,
  };
  let runtime, admitting = false, pending = false, refused = false, reservedTokens = 0;
  const permits = [];
  const matchesProcess = async (role, pid) => {
    const observed = await processDigest(pid);
    requireStage(observed === pins[role]);
    return observed;
  };
  const admit = async request => {
    try {
      requireStage(admitting && !pending && !refused && permits.length < plan.budget.messages);
      pending = true;
      checkWindow();
      signal.throwIfAborted();
      requireStage(isDeepStrictEqual(request.lane, plan.lane) && request.epoch === plan.epoch &&
        request.configurationSha256 === plan.configurationSha256 && request.method === "POST" &&
        ["/v1/messages", "/v1/messages?beta=true"].includes(request.path) &&
        request.stream === true && nativeId(request.runId) && nativeId(request.attemptId) &&
        !permits.some(previous => previous.runId === request.runId || previous.attemptId === request.attemptId) &&
        count(request.maxOutput) && request.maxOutput > 0 && request.maxOutput <= plan.budget.maxOutputPerTurn &&
        count(request.tokenReservation) && request.tokenReservation >= request.maxOutput &&
        reservedTokens + request.tokenReservation <= plan.budget.maxTokens);
      const readback = Object.fromEntries(await Promise.all(executableRoles.map(async role =>
        [role, await matchesProcess(role, request.pids?.[role])])));
      checkWindow();
      signal.throwIfAborted();
      requireStage(admitting && !refused);
      permits.push({ path: request.path, runId: request.runId, attemptId: request.attemptId,
        maxOutput: request.maxOutput, tokenReservation: request.tokenReservation });
      reservedTokens += request.tokenReservation;
      receipt.admissions = permits.length;
      receipt.processReadback = readback;
      return true;
    } catch {
      refused = true;
      return false;
    } finally {
      pending = false;
    }
  };
  let stagePassed = false;
  try {
    runtime = await adapter();
    requireStage(["stage", "stop", "restore"].every(key => typeof runtime?.[key] === "function"));
    receipt.phase = "stage";
    checkWindow();
    admitting = true;
    const observed = await runtime.stage(structuredClone(plan), { admit, signal });
    admitting = false;
    checkWindow();
    requireStage(!pending && !refused && permits.length === 2 && observed?.upstreamAttempts === 2 &&
      observed.nativeRows === 2 && observed.turns?.length === 2 && observed.denials?.length === requiredDenials.length);
    receipt.turns = observed.turns.map((turn, index) => turnEvidence(turn, index + 1, plan, permits));
    const [first, second] = receipt.turns;
    requireStage(first.prefixSha256 === second.prefixSha256 && first.finishedAt <= second.startedAt &&
      second.startedAt - first.startedAt < plan.ttlMs && first.startedAt >= utc(plan.window.notBefore) &&
      second.finishedAt < utc(plan.window.deadline) &&
      first.ids.every((value, index) => index === 3 || value !== second.ids[index]));
    for (const [index, turn] of receipt.turns.entries()) {
      requireStage(turn.baseInput + turn.output + (turn.create ?? 0) + (turn.read ?? 0) <= permits[index].tokenReservation);
    }
    receipt.denials = requiredDenials.map((target, index) => {
      const denial = observed.denials[index];
      requireStage(denial?.target === target && denial.upstreamAdded === 0 && denial.rowsAdded === 0 &&
        (index === 0 ? denial.status === 401 : denial.status === 400 && denial.code === "model_access_denied"));
      return { target, status: denial.status, upstreamAdded: 0, rowsAdded: 0 };
    });
    stagePassed = true;
  } catch {
    // Adapter failures can contain credentials or raw provider evidence.
  } finally {
    admitting = false;
    const clean = AbortSignal.timeout(20_000);
    if (typeof runtime?.stop === "function") {
      try {
        const stopped = await runtime.stop({ signal: clean });
        requireStage(stopped?.nativeStopped === true && stopped.listenerClosed === true &&
          stopped.processGroupExited === true && stopped.connections === 0 && stopped.accessRevoked === true);
        receipt.teardown = { nativeStopped: true, listenerClosed: true, processGroupExited: true,
          connections: 0, accessRevoked: true };
      } catch {
        // Preserve the stage failure and continue to restore.
      }
    }
    if (typeof runtime?.restore === "function") {
      try {
        let directReadback;
        const restored = await runtime.restore(structuredClone(plan), {
          signal: AbortSignal.timeout(20_000),
          readClaude: async pid => {
            directReadback = await matchesProcess("claude", pid);
          },
        });
        requireStage(restored?.baselineSha256 === plan.baselineSha256 &&
          restored.environment === plan.lane.environment && restored.otherProvidersUnchanged === true &&
          restored.directLaunch === true && restored.directProcessExited === true && restored.relayAdded === 0 &&
          restored.shimAdded === 0 && restored.gatewayAdded === 0);
        requireStage(directReadback === pins.claude);
        receipt.restore = { baselineReadBack: true, sameEnvironment: true, otherProvidersUnchanged: true,
          directLaunch: true, directProcessExited: true, claudeSha256: pins.claude,
          relayAdded: 0, shimAdded: 0, gatewayAdded: 0 };
      } catch {
        // The receipt keeps restore evidence unavailable.
      }
    }
  }
  if (stagePassed && receipt.teardown && receipt.restore) {
    receipt.result = "qualified";
    receipt.phase = "complete";
  } else if (stagePassed) {
    receipt.phase = receipt.teardown ? "restore" : "teardown";
  }
  return receipt;
}

// This runs on the supervisor side of inherited IPC. Only the worker supplies
// the body and protocol fields. The binding comes from the native observer.
export function createClaudeMessagesGate({ plan, admit, observeAttempt, open, signal }) {
  let active = false;
  let stopped = false;
  let attempts = 0;
  const lifetime = new AbortController();
  const requestLifetime = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
  async function forward(operation, input, clientSignal) {
    try {
      requireStage(!stopped && !active && attempts < plan.budget.messages && operation === "claude-messages");
      active = true;
      const requestSignal = AbortSignal.any([requestLifetime, clientSignal]);
      requestSignal.throwIfAborted();
      const { path, version, beta, body } = structuredClone(input);
      requireStage(["/v1/messages", "/v1/messages?beta=true"].includes(path) &&
        body?.model === plan.lane.model && body.stream === true &&
        count(body.max_tokens) && body.max_tokens > 0 && body.max_tokens <= plan.budget.maxOutputPerTurn);
      const observed = await observeAttempt({ body, signal: requestSignal });
      requestSignal.throwIfAborted();
      requireStage(await admit({
        ...observed, method: "POST", path, stream: true, maxOutput: body.max_tokens,
      }));
      requestSignal.throwIfAborted();
      attempts++;
      const upstream = await open("POST", path, { version, beta, body }, requestSignal);
      return {
        type: upstream.type,
        requestId: upstream.requestId,
        body: (async function* () {
          let completed = false;
          try {
            yield* upstream.body;
            completed = true;
          } finally {
            if (!completed) stop();
            active = false;
          }
        })(),
      };
    } catch {
      stop();
      throw new Error("claude_messages_refused");
    }
  }
  function stop() {
    stopped = true;
    lifetime.abort();
  }
  return { forward, stop, attempts: () => attempts };
}

// Resolve from the selected T3 server projection and the registry, never
// from fields supplied in a Messages request.
export function currentClaudeStageAttempt({ lane, snapshot, environmentId, resolve }) {
  if (environmentId !== lane.environment) return null;
  const runs = snapshot.runs.filter(run => run.status === "running" && !run.completedAt);
  if (runs.length !== 1) return null;
  const [run] = runs;
  if (!nativeId(run.id) || run.modelSelection?.instanceId !== lane.instance || run.modelSelection?.model !== lane.model) {
    return null;
  }
  const attempts = snapshot.attempts.filter(attempt => attempt.runId === run.id && !attempt.completedAt);
  if (attempts.length !== 1 || !nativeId(attempts[0].id)) return null;
  const hints = {
    cwd: lane.cwd, projectId: lane.project, provider: "claudeAgent",
    providerInstanceId: lane.instance, environmentId,
  };
  const match = result => result.project === lane.project && result.role === lane.role && result.ambiguous === false;
  if (!match(resolve(hints)) || !match(resolve({ ...hints, runId: run.id, threadId: lane.thread }))) return null;
  return { runId: run.id, attemptId: attempts[0].id };
}
