#!/usr/bin/env node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream } from "node:fs";
import { access, link, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { buildAttributionHeaders, TAGGING_HEADER, USER_PATH_HEADER } from "../lib/gomodel-contract.mjs";
import { createClaudeStageEgress } from "../lib/gomodel-egress-relay.mjs";
import { publishPilotPiJson } from "../lib/gomodel-pi-lane-protocol.mjs";
import { serveDurableIntake, submitDurableIntake } from "./gomodel-pi-durable-intake.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";
import { startQualification } from "./gomodel-qualification-runtime.mjs";
import { ownsClaudeSocket, startClaudeAuthConnect, startClaudeAuthRelay } from "./gomodel-claude-native-auth.mjs";
import { createT3AttributionResolver } from "../lib/t3-attribution-resolver.mjs";
import { bindPrivateClaude } from "./gomodel-claude-private-binding.mjs";
import { NativePiT3StartupError, startNativePiT3, until } from "./gomodel-pi-native-t3.mjs";
import {
  claudeProcess, closeListener, listener, loopback, messageHeaders, messagePath, observeSse,
  readBody, requestSignal, startGateway, tokenEquals, transcriptIdentity, usageRows,
} from "./gomodel-claude-site-binding.mjs";

const model = "claude-sonnet-4-6";
const selection = { instanceId: "claudeAgent", model };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const release = dirname(dirname(fileURLToPath(import.meta.url)));
const inside = (path, root) => path === root || path.startsWith(root + "/");
const nativeLoginRoute = "native-login-pass-through";
// Stock 2.1.326 sent up to 128,908 bytes in the offline Messages fixture.
// Allow a 2 KiB turn even with JSON escaping, plus room for envelope variation.
const nativeLoginBodyBytes = 144 * 1024;
const nativeLoginBudget = { inputReserve: 65536, maxOutput: 1024, maxTokens: 66560 };
// Restore rechecks both pinned executables in the host after the worker has
// independently checked them. This must fit inside the public stop deadline.
const hostRestoreTimeoutMs = 30_000;
const isNativeLogin = plan => plan.credentialRoute === nativeLoginRoute;
const privateHome = base => join(base, "claude-home");
const unfinished = run => !run.completedAt;
function requireScope(value, stage) {
  if (!value) throw new Error("Claude operator refused " + stage);
}

async function privateBytes(path, publishing = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    requireScope(info.isFile() && info.uid === process.getuid() && (info.nlink === 1 || (publishing && info.nlink === 2)) &&
      (info.mode & 0o777) === 0o600 && info.size <= 256 * 1024, "private file");
    if (info.nlink === 1) return await file.readFile();
  } finally { await file.close(); }
}

async function privateDirectory(path) {
  const info = await lstat(path);
  requireScope(await realpath(path) === path && info.isDirectory() && info.uid === process.getuid() &&
    (info.mode & 0o777) === 0o700, "private directory");
}

async function publishTerminalReceipt(path, bytes) {
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    // Linking publishes complete bytes and refuses an existing terminal name.
    await link(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function replaceSettings(path, expected, bytes) {
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    requireScope((await privateBytes(path)).equals(expected), "changed settings");
    await rename(temporary, path);
    requireScope((await privateBytes(path)).equals(bytes), "settings readback");
  } finally { await rm(temporary, { force: true }); }
}

async function verifyArtifacts(plan, names = ["t3", "claude", "gateway"]) {
  for (const name of names) {
    const path = plan.artifacts[name];
    requireScope(isAbsolute(path) && path === await realpath(path), "artifact " + name);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    requireScope(hash.digest("hex") === plan.pins[name], "artifact " + name);
    await access(path, constants.X_OK);
  }
}

const maxTurnTextBytes = 2048;
// A control byte can expand to six JSON bytes. Reserve room for a safe integer turn.
const maxTurnWireBytes = 6 * maxTurnTextBytes +
  Buffer.byteLength(JSON.stringify({ planSha256: "0".repeat(64), turn: Number.MAX_SAFE_INTEGER, text: "" }));
const validTurnText = text => typeof text === "string" && text.trim() && Buffer.byteLength(text) <= maxTurnTextBytes;

async function validatePlan(plan, durable) {
  const { lane, gatewayPort, maxOutput, inputReserve, maxTokens, expires, starts } = plan;
  const launchWindow = Date.parse(starts) <= Date.now() && Date.now() < Date.parse(expires) &&
    Date.parse(expires) - Date.parse(starts) <= 3_600_000;
  const unboundedEnrollment = !["starts", "expires", "maxTurns"].some(key => Object.hasOwn(plan, key));
  requireScope(isAbsolute(lane.base) && lane.cwd === join(lane.base, "project") &&
    lane.project === "t3shepherd" && /^[a-z0-9-]+$/.test(lane.role) &&
    !["shared", "unassigned"].includes(lane.role) &&
    [lane.threadId, lane.environmentId].every(value => typeof value === "string" && value.length > 0) &&
    Number.isSafeInteger(gatewayPort) && gatewayPort >= 1024 && gatewayPort <= 65535 &&
    [maxOutput, inputReserve, maxTokens].every(value => Number.isSafeInteger(value) && value > 0) &&
    maxOutput + inputReserve <= maxTokens && maxTokens <= (isNativeLogin(plan) ? nativeLoginBudget.maxTokens : 64_000) &&
    (durable ? plan.durableEnrollment === true && plan.prompt === undefined &&
      (unboundedEnrollment || (launchWindow && Number.isSafeInteger(plan.maxTurns) && plan.maxTurns >= 1 && plan.maxTurns <= 16)) :
      launchWindow && plan.durableEnrollment === undefined && typeof plan.prompt === "string" &&
      plan.prompt.length > 0 && plan.prompt.length <= 4096),
  "plan");
  for (const path of [lane.base, lane.cwd, join(lane.base, "userdata")]) await privateDirectory(path);
  requireScope(plan.credentialRoute === undefined || (isNativeLogin(plan) && durable &&
    lane.role === "vp-claude-persistent" && inputReserve === nativeLoginBudget.inputReserve &&
    maxOutput === nativeLoginBudget.maxOutput && maxTokens === nativeLoginBudget.maxTokens &&
    isDeepStrictEqual(plan.direct, selection)), "credential route");
  if (isNativeLogin(plan)) {
    await privateDirectory(privateHome(lane.base));
    await privateDirectory(join(privateHome(lane.base), ".claude"));
  }
  await verifyArtifacts(plan, isNativeLogin(plan) ? ["t3", "claude"] : undefined);
}

async function noPrivateClaude(cwd, observedPid) {
  if (observedPid) {
    const present = await lstat("/proc/" + observedPid).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    requireScope(!present, "Claude child exit");
  }
  for (const pid of (await readdir("/proc")).filter(name => /^\d+$/.test(name))) {
    const current = await readlink("/proc/" + pid + "/cwd").catch(error => {
      if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) throw error;
    });
    requireScope(current !== cwd, "private project process ownership");
  }
}

async function serviceHome(proc) {
  const environment = await readFile(proc + "/environ");
  const key = Buffer.from("T3CODE_HOME=");
  try {
    for (let offset = 0; offset < environment.length;) {
      const delimiter = environment.indexOf(0, offset);
      const end = delimiter === -1 ? environment.length : delimiter;
      if (end > offset + key.length && environment.subarray(offset, offset + key.length).equals(key)) {
        return environment.toString("utf8", offset + key.length, end);
      }
      offset = end + 1;
    }
  } finally {
    environment.fill(0);
  }
}

async function requireHostStopped({ lane, artifacts }, observe = () => {}) {
  const underState = path => path === lane.base || inside(path, lane.cwd) || inside(path, join(lane.base, "userdata"));
  observe("host process enumeration");
  for (const pid of (await readdir("/proc")).filter(name => /^\d+$/.test(name))) {
    const proc = "/proc/" + pid;
    try {
      observe("host lane process cwd");
      const cwd = await readlink(proc + "/cwd");
      requireScope(!underState(cwd), "host lane process");
      observe("host executable read");
      const executable = (await readlink(proc + "/exe")).replace(/ \(deleted\)$/, "");
      if (executable !== artifacts.t3 && !["t3", "t3code", "t3code-native"].includes(basename(executable))) continue;
      observe("host T3 command read");
      const argv = (await readFile(proc + "/cmdline", "utf8")).split("\0");
      const index = argv.findIndex(arg => arg === "--base-dir" || arg.startsWith("--base-dir="));
      observe("host T3 base lookup");
      const base = index >= 0
        ? (argv[index] === "--base-dir" ? argv[index + 1] : argv[index].slice("--base-dir=".length))
        : (argv.includes("serve") ? await serviceHome(proc) : undefined);
      observe("host T3 base match");
      requireScope(!base || resolve(cwd, base) !== lane.base, "host T3 process");
    } catch (error) {
      if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) throw error;
    }
  }
}

async function verifyT3Companions(plan) {
  const root = join(dirname(plan.artifacts.t3), "node_modules");
  const pin = plan.pins.t3Companions;
  const info = await lstat(root).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) {
    requireScope(pin === undefined, "missing T3 runtime companions");
    return;
  }
  requireScope(typeof pin === "string" && /^[0-9a-f]{64}$/.test(pin) &&
    info.isDirectory() && await realpath(root) === root, "T3 runtime companion root or pin");

  const files = [];
  async function walk(relative) {
    for (const name of await readdir(join(root, relative))) {
      requireScope(!/[\r\n\\]/.test(name), "T3 runtime companion filename");
      const path = join(relative, name);
      const stat = await lstat(join(root, path));
      if (stat.isDirectory()) await walk(path);
      else {
        requireScope(stat.isFile() && stat.nlink === 1, "T3 runtime companion file");
        files.push(path);
      }
    }
  }
  await walk("");
  requireScope(files.length > 0, "empty T3 runtime companion tree");
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const manifest = createHash("sha256");
  for (const file of files) manifest.update(digest(await readFile(join(root, file))) + "  ./" + file + "\n");
  requireScope(manifest.digest("hex") === pin, "T3 runtime companion digest");
  return root;
}

export async function workerMounts(plan, path) {
  const { lane } = plan;
  const runtime = ["/usr/bin", "/usr/lib", "/etc/passwd", "/etc/group"];
  const optional = ["/usr/lib64", "/usr/lib32", "/usr/share/nodejs"];
  const readonly = [...runtime, join(release, "scripts"), join(release, "lib"), path, join(lane.base, "roles.sqlite")];
  for (const artifact of [process.execPath, ...(isNativeLogin(plan) ? ["t3", "claude"] : ["t3", "claude", "gateway"]).map(name => plan.artifacts[name])]) {
    if (![...readonly, ...optional].some(root => inside(artifact, root))) readonly.push(artifact);
  }
  const companions = await verifyT3Companions(plan);
  if (companions) readonly.push(companions);
  const writable = [lane.cwd, join(lane.base, "userdata"), join(lane.base, "claude-operator"),
    isNativeLogin(plan) ? privateHome(lane.base) : join(lane.base, "claude-routed")];
  return { visible: [...readonly, ...optional, ...writable],
    args: ["--unshare-user", "--disable-userns", "--unshare-pid", "--die-with-parent", "--cap-drop", "ALL",
      "--proc", "/proc", "--dev", "/dev", "--symlink", "usr/bin", "/bin",
      "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/lib32", "/lib32",
      ...optional.flatMap(file => ["--ro-bind-try", file, file]),
      ...writable.flatMap(file => ["--bind", file, file]),
      ...readonly.flatMap(file => ["--ro-bind", file, file]), "--chdir", "/"],
  };
}

function messagesBudgetPredicate(body, plan) {
  if (body?.model !== model) return "model";
  if (body.stream !== true) return "stream";
  if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0 || body.max_tokens > plan.maxOutput) {
    return "max_tokens";
  }
  const cap = isNativeLogin(plan) ? nativeLoginBodyBytes : plan.inputReserve - 1024;
  if (Buffer.byteLength(JSON.stringify(body)) > cap) return "body_bytes";
}

function openOAuthBridge({ key, plan, lifetime, currentTurn, observe, openUpstream, fail }) {
  const pass = isNativeLogin(plan);
  return listener(async (req, res) => {
    if (pass ? !currentTurn() || currentTurn().admitted : !tokenEquals(req.headers["x-api-key"], key)) {
      return res.writeHead(403).end();
    }
    let policyStage = "worker request admission", messagesPredicate;
    try {
      lifetime.throwIfAborted();
      const turn = currentTurn();
      requireScope(turn && req.method === "POST" && messagePath(req.url) && !turn.admitted, "Messages request");
      if (!pass) turn.admitted = true;
      policyStage = "worker request body";
      const body = await readBody(req);
      policyStage = "worker request budget";
      messagesPredicate = messagesBudgetPredicate(body, plan);
      requireScope(!messagesPredicate, "Messages budget");
      policyStage = "worker native run join";
      const run = await observe(undefined, req);
      requireScope(run && (!pass || (currentTurn() === turn && !turn.admitted)), "admitted native run");
      turn.admitted = true;
      policyStage = "worker request headers";
      const headers = messageHeaders(req);
      const authorization = req.headersDistinct.authorization;
      if (pass) requireScope(authorization?.length === 1 && !req.headers["x-api-key"], "native client authorization");
      policyStage = "private relay open";
      const reply = await openUpstream("POST", req.url, {
        body, version: headers["anthropic-version"], beta: headers["anthropic-beta"],
        ...(pass && { authorization: authorization[0] }),
      }, requestSignal(req, res, lifetime), turn.number);
      const wire = { path: req.url, requestId: reply.requestId, stopEvents: 0, maxOutput: body.max_tokens };
      const bodyStream = {
        complete: false,
        async *[Symbol.asyncIterator]() {
          yield* reply.body;
          this.complete = true;
        },
      };
      res.writeHead(200, { "content-type": reply.type, "request-id": reply.requestId });
      policyStage = "worker Messages stream";
      await pipeline(Readable.from(observeSse(bodyStream, wire, async () => {}, model)), res);
      return observe({ ...run, wire });
    } catch (error) {
      fail(policyStage, messagesPredicate);
      throw error;
    }
  });
}

async function joinClaudeAccounting({ base, threadId, profile, beforeRows, rows, projection, observed, budget, attribution }) {
  const { run, attempt, wire } = observed;
  const finished = projection.runs.find(row => row.id === run.id);
  const attempts = projection.attempts.filter(row => row.runId === run.id);
  const turns = projection.providerTurns.filter(row => row.runAttemptId === attempt.id);
  const fresh = rows.filter(row => !beforeRows.has(row.request_id));
  requireScope(wire.cleanEof && finished?.status === "completed" && finished.completedAt &&
    attempts.length === 1 && attempts[0].id === attempt.id && attempts[0].completedAt &&
    turns.length === 1 && fresh.length === 1, "single completed attempt and fresh row");
  const [row] = fresh;
  const pass = isNativeLogin(budget);
  const raw = pass ? null : JSON.parse(row.raw_data);
  const values = [wire.baseInput, wire.output, wire.create, wire.read];
  requireScope(values.every(value => value === null || (Number.isSafeInteger(value) && value >= 0)) &&
    Number.isSafeInteger(wire.baseInput) && Number.isSafeInteger(wire.output) &&
    wire.output <= wire.maxOutput && wire.maxOutput <= budget.maxOutput && wire.baseInput + (wire.create ?? 0) + (wire.read ?? 0) <= budget.inputReserve &&
    values.reduce((sum, value) => sum + (value ?? 0), 0) <= budget.maxTokens &&
    (pass ? row.request_id === wire.requestId && row.model === model && row.status === 200 &&
      row.input_tokens === wire.baseInput && row.output_tokens === wire.output &&
      row.cache_create === wire.create && row.cache_read === wire.read :
      row.provider_id === wire.messageId && row.endpoint === "/p/anthropic/v1/messages" &&
    row.provider_name === "anthropic" && row.model === model && row.cache_type === null &&
    row.user_path === attribution[USER_PATH_HEADER] &&
    isDeepStrictEqual(JSON.parse(row.labels).sort(), attribution[TAGGING_HEADER].split(",").sort()) &&
    row.input_tokens === wire.baseInput && row.output_tokens === wire.output &&
    row.total_tokens === wire.baseInput + wire.output &&
    (raw.cache_creation_input_tokens ?? 0) === (wire.create ?? 0) && (raw.cache_read_input_tokens ?? 0) === (wire.read ?? 0)),
  "usage identity and totals");

  const [sessionId, nativeTurn] = await transcriptIdentity(profile, wire.messageId, wire.requestId, pass);
  const db = new DatabaseSync(join(base, "userdata/statev2.sqlite"), { readOnly: true });
  try {
    const matches = db.prepare(`
      SELECT json_extract(t.payload_json, '$.nativeTurnRef.nativeId') AS nativeTurn
      FROM orchestration_v2_projection_turn_items i
      JOIN orchestration_v2_projection_provider_turns t
        ON t.provider_turn_id = i.provider_turn_id AND t.thread_id = i.thread_id
      WHERE i.thread_id = ? AND i.run_id = ? AND t.provider_turn_id = ? AND t.run_attempt_id = ?
        AND json_extract(i.payload_json, '$.nativeItemRef.nativeId') = ?
    `).all(threadId, run.id, turns[0].id, attempt.id, wire.messageId + ":text:0");
    requireScope(matches.length === 1 && matches[0].nativeTurn === nativeTurn, "native transcript join");
  } finally { db.close(); }
  return { run: digest(run.id), attempt: digest(attempt.id), session: digest(sessionId),
    row: digest(row.request_id), input: wire.baseInput, output: wire.output, create: wire.create, read: wire.read };
}

function savedSelection(base, threadId) {
  const db = new DatabaseSync(join(base, "userdata/statev2.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(threadId);
    return row && JSON.parse(row.payload_json).modelSelection;
  } finally { db.close(); }
}

async function childMatches(child, stagedSettings) {
  const entries = new Set((await readFile("/proc/" + child.pid + "/environ", "utf8")).split("\0"));
  const settings = JSON.parse(stagedSettings).providerInstances.claudeAgent;
  const expected = new Map(settings.environment.map(({ name, value }) => [name, value]));
  const required = ["ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"];
  return required.every(name => entries.has(name + "=" + expected.get(name))) &&
    !Array.from(entries).some(entry => /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)=/.test(entry));
}

// The production entry supplies native and GoModel launchers. The offline
// regression substitutes the two processes and the upstream transport.
export async function runClaudeOperator(plan, {
  planSha, openUpstream, signal, startNative = startNativePiT3, launchGateway = startGateway,
  findChild = claudeProcess, verifyChild = childMatches, verifyExited = noPrivateClaude,
  checkArtifacts = verifyArtifacts, verifyHost = async () => {}, claimed = false, durable = false,
} = {}) {
  const { lane } = plan;
  const settings = join(lane.base, "userdata/settings.json");
  const work = join(lane.base, "claude-operator");
  const tmp = join(work, "tmp");
  const pass = isNativeLogin(plan);
  const profile = pass ? join(privateHome(lane.base), ".claude") : join(lane.base, "claude-routed");
  const baseline = await privateBytes(settings);
  const direct = JSON.parse(baseline).providerInstances?.claudeAgent;
  requireScope(digest(baseline) === plan.baselineSha256 && direct?.config?.binaryPath === plan.artifacts.claude &&
    !direct.environment.some(({ name }) => /proxy|^LD_|^NODE_OPTIONS$/i.test(name)) &&
    isDeepStrictEqual(savedSelection(lane.base, lane.threadId), plan.direct), "direct baseline");
  await verifyExited(lane.cwd);
  // The one-use directory is retained, including on refusal.
  if (!claimed) await mkdir(work, { mode: 0o700 });
  const publish = (name, value) => {
    const path = join(work, name + ".json");
    const bytes = JSON.stringify({ planSha256: planSha, ...value }) + "\n";
    return name === "restored" || name === "restore-refused" ?
      publishTerminalReceipt(path, bytes) : writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  };
  if (!claimed) await publish("claim", {});
  const cancel = new AbortController();
  const lifetime = AbortSignal.any([cancel.signal,
    ...(!durable ? [AbortSignal.timeout(Math.max(1, Date.parse(plan.expires) - Date.now()))] : []),
    ...(signal ? [signal] : [])]);
  const pollCancel = async () => {
    try {
      if ((await privateBytes(join(work, "cancel.json"))).toString() === planSha) cancel.abort();
    } catch (error) {
      if (error.code !== "ENOENT") cancel.abort();
    }
  };
  const watch = setInterval(pollCancel, 150);
  const fence = async () => {
    await pollCancel();
    lifetime.throwIfAborted();
  };
  let phase = "prepare", binding, gateway, native, bridge, child, staged, observed, verifiedRun, queued;
  let closeIntake, activeTurn, readyTurn, pendingTurn, authConnect, usage;
  const ownsRun = run => queued && (!durable || run.userMessageId === activeTurn?.messageId);
  let materialized = false, startup = "not-spawned", startupStep, failure, joined;
  let restoreStage = "admission fence", messagesStage, messagesPredicate;
  const key = randomBytes(32).toString("hex");
  const project = () => native.rpc("orchestration.getThreadProjection", { threadId: lane.threadId }, 5000);
  const dispatch = (type, fields) => native.rpc("orchestration.dispatchCommand", {
    type, commandId: randomUUID(), threadId: lane.threadId, ...fields,
  }, 5000);
  try {
    await fence();
    await mkdir(tmp, { mode: 0o700 });
    if (!claimed && !pass) await mkdir(profile, { mode: 0o700 });
    if (pass) {
      authConnect = await startClaudeAuthConnect(work);
      const usagePath = join(work, "usage.sqlite");
      await writeFile(usagePath, "", { flag: "wx", mode: 0o600 });
      usage = new DatabaseSync(usagePath);
      usage.exec("CREATE TABLE usage (request_id TEXT PRIMARY KEY, model TEXT, status INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_create INTEGER, cache_read INTEGER)");
    }
    const readUsage = () => pass ? usage.prepare("SELECT * FROM usage").all() : usageRows(gateway.db);
    await fence();
    bridge = await openOAuthBridge({
      key, plan, lifetime, openUpstream, currentTurn: () => activeTurn,
      fail: (stage, predicate) => {
        if (!durable || !lifetime.aborted) {
          failure = "Messages transport or policy";
          messagesStage = stage;
          messagesPredicate = predicate;
        }
        cancel.abort();
      },
      async observe(result, request) {
        if (result) {
          if (pass) {
            const wire = result.wire;
            usage.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?)").run(wire.requestId, model, 200,
              wire.baseInput ?? null, wire.output ?? null, wire.create, wire.read);
          }
          observed = result;
          return;
        }
        let view = await project();
        const runs = view.runs.filter(unfinished);
        if (runs.length !== 1 || !ownsRun(runs[0]) || runs[0].status !== "running") return;
        if (pass) {
          const run = runs[0];
          const resolveLane = createT3AttributionResolver({ stateDbPath: join(lane.base, "userdata/statev2.sqlite"),
            registryDbPath: join(lane.base, "roles.sqlite"), environmentId: lane.environmentId, ttlMs: 0 });
          const matches = () => isDeepStrictEqual(resolveLane({
            projectId: lane.project, threadId: lane.threadId, provider: selection.instanceId,
            providerInstanceId: selection.instanceId, environmentId: lane.environmentId, runId: run.id,
          }), { project: lane.project, role: lane.role, ambiguous: false });
          if (!matches() || !isDeepStrictEqual(run.modelSelection, selection)) return;
          child = await findChild(native, { lane, artifacts: plan.artifacts });
          if (!await ownsClaudeSocket(child.pid, request.socket) || !matches()) return;
          view = await project();
          const current = view.runs.filter(unfinished);
          if (current.length !== 1 || current[0].id !== run.id ||
              current[0].status !== "running" || !ownsRun(current[0]) || lifetime.aborted) return;
          verifiedRun = run;
        }
        if (runs[0].id !== verifiedRun?.id) return;
        const attempts = view.attempts.filter(row => row.runId === runs[0].id);
        if (attempts.length === 1 && !attempts[0].completedAt) return { run: runs[0], attempt: attempts[0] };
      },
    });
    await fence();
    if (pass) {
      const candidate = JSON.parse(baseline);
      requireScope(Object.keys(candidate.providerInstances).length === 1 &&
        direct.driver === selection.instanceId && direct.enabled === true && direct.environment.length === 0, "native provider scope");
      candidate.providerInstances.claudeAgent.environment = Object.entries({
        ANTHROPIC_BASE_URL: loopback(bridge), HTTPS_PROXY: authConnect.url, NO_PROXY: "127.0.0.1",
        CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      }).map(([name, value]) => ({ name, value, sensitive: false }));
      const bytes = Buffer.from(JSON.stringify(candidate));
      binding = { stagedSettings: bytes, async revert(read, stop) {
        await stop();
        requireScope(bytes.equals(await read()), "native staged settings");
        return { settings: baseline, modelSelection: structuredClone(plan.direct) };
      } };
    } else {
      gateway = await launchGateway({ artifacts: plan.artifacts, lane: { model } },
        { tmp, site: { gatewayPort: plan.gatewayPort } }, loopback(bridge), key);
      lifetime.throwIfAborted();
      binding = await bindPrivateClaude({
        lane, directSettings: baseline, directSelection: plan.direct, signal: lifetime,
        gateway: { origin: gateway.origin, token: gateway.key, model, authMode: "oauth" },
        async observeRun() {
          if (!queued || lifetime.aborted) return;
          const runs = (await project()).runs.filter(unfinished);
          if (runs.length === 1 && ownsRun(runs[0])) return { ...runs[0], threadId: lane.threadId };
        },
        async verifyChild(run) {
          child = await findChild(native, { lane, artifacts: plan.artifacts });
          if (!await verifyChild(child, staged)) return false;
          verifiedRun = run;
          return true;
        },
      });
    }
    staged = binding.stagedSettings;
    await verifyHost("stage");
    await fence();
    // Mark before replacement so a rename followed by readback failure is
    // subject to conservative restoration.
    materialized = true;
    await replaceSettings(settings, baseline, staged);
    const sanitized = JSON.parse(staged);
    for (const entry of sanitized.providerInstances.claudeAgent.environment) {
      if (entry.name === "CLAUDE_CODE_OAUTH_TOKEN" || entry.sensitive) entry.value = "[redacted]";
    }
    await publish("staged", { baselineSha256: plan.baselineSha256,
      candidateSanitizedSha256: digest(JSON.stringify(sanitized)) });
    phase = "native startup";
    await verifyHost("native");
    await fence();
    startup = "unverified";
    try {
      native = await startNative({ bin: plan.artifacts.t3, base: lane.base, cwd: lane.cwd,
        env: { PATH: "/usr/bin:/bin", HOME: pass ? privateHome(lane.base) : lane.base, TMPDIR: tmp, XDG_RUNTIME_DIR: tmp, LANG: "C.UTF-8",
          GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", T3CODE_DISABLE_TELEMETRY: "1",
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(plan.maxOutput), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1" } });
    } catch (error) {
      startup = error.shutdown ?? "unverified";
      if (error instanceof NativePiT3StartupError && ["session issue", "serve spawn", "environment discovery",
        "RPC ticket", "RPC websocket"].includes(error.step)) startupStep = error.step;
      throw error;
    }
    phase = "native projection";
    requireScope(native.environmentId === lane.environmentId && !(await project()).runs.some(unfinished),
      "native identity or active run");
    lifetime.throwIfAborted();
    const attribution = buildAttributionHeaders({ project: lane.project, role: lane.role, provider: "claudeagent" });
    async function runTurn(text, number) {
      phase = "gateway usage baseline";
      const beforeRows = new Set(readUsage().map(row => row.request_id));
      observed = verifiedRun = undefined;
      activeTurn = { number, messageId: randomUUID(), admitted: false };
      phase = "message dispatch";
      await fence();
      queued = true;
      await dispatch("message.dispatch", {
        messageId: activeTurn.messageId, text, attachments: [], createdBy: "user", creationSource: "server",
        freshContext: true, dispatchMode: { type: "start_immediately" },
      });
      phase = "joined accounting";
      const accounting = await until(async () => {
        lifetime.throwIfAborted();
        if (!observed) return;
        const projection = await project();
        const rows = readUsage();
        const completed = projection.runs.find(row => row.id === observed.run.id && row.completedAt);
        if (completed?.status !== undefined && completed.status !== "completed") throw new Error("Native turn failed");
        if (completed && rows.some(row => !beforeRows.has(row.request_id))) return { projection, rows };
      }, "Claude accounting", 80_000);
      joined = await joinClaudeAccounting({ ...accounting, base: lane.base, threadId: lane.threadId, profile, beforeRows,
        observed, budget: plan, attribution });
      lifetime.throwIfAborted();
      if (durable) {
        queued = false;
        activeTurn = undefined;
      }
      await publish(durable ? "accounting-" + number : "accounting", joined);
    }
    phase = "routed model selection";
    await dispatch("thread.model-selection.set", { modelSelection: selection });
    if (durable) {
      phase = "ordinary work intake";
      closeIntake = await serveDurableIntake(work, async ({ planSha256, turn, text } = {}, connected) => {
        await pollCancel();
        if (lifetime.aborted || !connected() || !Number.isSafeInteger(turn) || turn !== readyTurn ||
            pendingTurn || planSha256 !== planSha || !validTurnText(text)) return false;
        pendingTurn = { text };
        return true;
      }, maxTurnWireBytes);
      const turnLimit = plan.maxTurns ?? Number.MAX_SAFE_INTEGER;
      for (let turn = 1; turn <= turnLimit && !lifetime.aborted; turn++) {
        phase = "ordinary work intake";
        readyTurn = turn;
        await publishPilotPiJson(join(work, "ordinary-ready.json"), { planSha256: planSha, turn });
        while (!pendingTurn && !lifetime.aborted) await delay(100, undefined, { signal: lifetime }).catch(() => {});
        readyTurn = undefined;
        if (lifetime.aborted) break;
        const { text } = pendingTurn;
        pendingTurn = undefined;
        await runTurn(text, turn);
      }
    } else {
      await runTurn(plan.prompt, 1);
      if (!lifetime.aborted) await once(lifetime, "abort");
    }
  } catch {
    if (!durable || !lifetime.aborted) failure ??= phase;
  } finally {
    clearInterval(watch);
    cancel.abort();
    let stopped;
    const stopOwned = () => stopped ??= (async () => {
      let reset = true;
      let resetStage = "active run ownership";
      try {
        if (native?.environmentId === lane.environmentId) {
          const runs = (await project()).runs.filter(unfinished);
          requireScope(runs.length <= 1 && (!runs.length || ownsRun(runs[0])), "interrupt ownership");
          if (runs.length) {
            resetStage = "active run interruption";
            await dispatch("run.interrupt", { runId: runs[0].id });
            await until(async () => {
              const view = await project();
              return !view.runs.some(unfinished) && view.runs.some(run =>
                run.id === runs[0].id && run.completedAt && ["interrupted", "cancelled", "canceled"].includes(run.status));
            }, "Claude interruption", 9000);
          }
          resetStage = "direct selection reset";
          await dispatch("thread.model-selection.set", { modelSelection: plan.direct });
        }
      } catch { reset = false; }
      const exits = await Promise.allSettled([gateway?.stop(), native?.stop(), closeListener(bridge), closeIntake?.(), authConnect?.stop()]);
      usage?.close();
      const failedExit = exits.findIndex(result => result.status === "rejected");
      restoreStage = failedExit >= 0 ? ["gateway stop", "native stop", "bridge stop", "intake stop", "auth tunnel stop"][failedExit] :
        !reset ? resetStage : "owned exit verification";
      requireScope(exits.every(result => result.status === "fulfilled") && reset &&
        (native ? native.processState() === "exited" : ["not-spawned", "stopped"].includes(startup)),
      "verified shutdown");
      await verifyExited(lane.cwd, child?.pid);
      restoreStage = "stopped staged settings";
    })();
    try {
      if (materialized) {
        let restored;
        try { restored = await binding.revert(() => privateBytes(settings), stopOwned); }
        finally { await stopOwned(); }
        restoreStage = "direct artifact verification";
        await checkArtifacts(plan, ["claude", "t3"]);
        restoreStage = "saved direct selection";
        requireScope(isDeepStrictEqual(savedSelection(lane.base, lane.threadId), plan.direct) &&
          baseline.equals(restored.settings) && isDeepStrictEqual(restored.modelSelection, plan.direct), "direct restore");
        restoreStage = "host stopped-state verification";
        await verifyHost("restore");
        restoreStage = "exact baseline replacement";
        await replaceSettings(settings, staged, restored.settings);
      } else {
        try { await binding?.close(); } finally { await stopOwned(); }
      }
      restoreStage = "restore receipt";
      await publish("restored", { baselineSha256: plan.baselineSha256, direct: plan.direct, ...(failure && { failure }),
        ...(messagesStage && { messagesStage }), ...(messagesPredicate && { messagesPredicate }) });
    } catch {
      await publish("restore-refused", { failure: "strict stopped-state verification", restoreStage,
        ...(failure && { operationStage: failure }), ...(messagesStage && { messagesStage }), ...(messagesPredicate && { messagesPredicate }), ...(startupStep && { nativeStartupStep: startupStep }) });
      throw new Error("Claude operator restore refused");
    }
  }
  requireScope((durable || joined) && !failure, "accounting");
  return joined;
}

const claudeRelayStages = new Map([
  ["before_connection", "relay request policy"],
  ["claude_dns", "relay DNS"],
  ["transport", "relay connection"],
  ["tls_connected", "relay HTTP response"],
  ["http_status", "relay HTTP status"],
  ["claude_media", "relay response media"],
  ["claude_request_id", "relay response identity"],
  ["response_body", "relay response body"],
]);

export async function observeClaudeOpen(upstream, { method, route, input }, signal, record) {
  let policyStage = "relay open", httpStatus;
  try {
    return await upstream(method, route, input, signal, (event, value) => {
      if (claudeRelayStages.has(event)) policyStage = claudeRelayStages.get(event);
      if (event === "http_status" && Number.isInteger(value) && value >= 100 && value <= 599) httpStatus = value;
    });
  } catch (error) {
    if (!signal.aborted) await record({ policyStage, ...(httpStatus !== undefined && { httpStatus }) });
    throw error;
  }
}

async function cli([action, path, planSha, ...extra]) {
  const durable = ["enroll", "turn", "stop"].includes(action);
  requireScope((durable || ["apply", "rollback"].includes(action)) && isAbsolute(path ?? "") &&
    /^[a-f0-9]{64}$/.test(planSha ?? "") &&
    (action === "turn" ? extra.length === 1 && isAbsolute(extra[0]) : !extra.length), "command");
  const bytes = await privateBytes(path);
  requireScope(digest(bytes) === planSha, "plan digest");
  const plan = JSON.parse(bytes);
  const pass = isNativeLogin(plan);
  requireScope(!pass || (durable && plan.lane?.role === "vp-claude-persistent"), "native login scope");
  requireScope(durable ? plan.durableEnrollment === true : plan.durableEnrollment === undefined, "operator mode");
  if (["enroll", "turn"].includes(action) && plan.lane?.role === "vp-claude-persistent" && !isNativeLogin(plan)) {
    process.stderr.write("Claude subscription pass-through unavailable for this lane.\n");
    process.exitCode = 1;
    return;
  }
  if (["rollback", "stop", "turn"].includes(action)) {
    const base = plan.lane.base;
    requireScope(isAbsolute(base) && dirname(path) === base, "rollback scope");
    const work = join(base, "claude-operator");
    await privateDirectory(base);
    await privateDirectory(work);
    const claim = JSON.parse(await privateBytes(join(work, "claim.json")));
    requireScope(claim.planSha256 === planSha, "rollback claim");
    if (action === "turn") {
      const { text } = JSON.parse(await privateBytes(extra[0]));
      const { planSha256, turn } = JSON.parse(await privateBytes(join(work, "ordinary-ready.json")));
      requireScope(validTurnText(text) && planSha256 === planSha && Number.isSafeInteger(turn) && turn >= 1,
        "ordinary work unavailable");
      await submitDurableIntake(work, { planSha256, turn, text });
      process.stdout.write(JSON.stringify({ turn, receipt: join(work, "accounting-" + turn + ".json") }) + "\n");
      return;
    }
    const cancelPath = join(work, "cancel.json");
    try { await writeFile(cancelPath, planSha, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if (!durable || error.code !== "EEXIST" || (await privateBytes(cancelPath)).toString() !== planSha) throw error;
    }
    if (durable) {
      const terminal = await until(async () => {
        for (const name of ["restore-refused", "restored"]) {
          try {
            const bytes = await privateBytes(join(work, name + ".json"), true);
            // The publisher still holds the temporary link. Read only after it
            // is removed, as for all other private operator files.
            if (bytes === undefined) return;
            return { name, receipt: JSON.parse(bytes) };
          }
          catch (error) { if (error.code !== "ENOENT") throw error; }
        }
      }, "Claude restoration", 90_000);
      requireScope(terminal.name === "restored" && terminal.receipt.planSha256 === planSha &&
        terminal.receipt.baselineSha256 === plan.baselineSha256, "restore receipt");
    }
    return;
  }
  requireScope(dirname(path) === plan.lane.base, "apply scope");
  await validatePlan(plan, durable);
  const registry = join(plan.lane.base, "roles.sqlite");
  requireScope(registry === await realpath(registry) && (await lstat(registry)).isFile(), "private registry");
  await requireHostStopped(plan);
  const mounts = await workerMounts(plan, path);
  let upstream;
  if (pass) {
    upstream = createClaudeStageEgress(undefined, model, "native");
  } else {
    // The private namespace contains the wildcard GoModel listener. Only
    // the parent can route to Anthropic, and it never passes OAuth to the child.
    const { closeSync, fstatSync, readSync } = await import("node:fs");
    const bytesFromFd = Buffer.alloc(4097);
    let credential;
    try {
      const info = fstatSync(3);
      const custody = await readlink("/proc/self/fd/3");
      requireScope(info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
        (info.mode & 0o777) === 0o600 && info.size > 0 && info.size < bytesFromFd.length &&
        isAbsolute(custody) && custody === await realpath(custody) &&
        !mounts.visible.some(root => inside(custody, root)), "OAuth custody");
      const length = readSync(3, bytesFromFd);
      requireScope(length === info.size, "OAuth custody read");
      credential = bytesFromFd.toString("utf8", 0, length).trim();
    } finally {
      bytesFromFd.fill(0);
      closeSync(3);
    }
    upstream = createClaudeStageEgress(credential, model, "oauth");
  }
  const work = join(plan.lane.base, "claude-operator");
  await mkdir(work, { mode: 0o700 });
  if (!pass) await mkdir(join(plan.lane.base, "claude-routed"), { mode: 0o700 });
  await writeFile(join(work, "claim.json"), JSON.stringify({ planSha256: planSha }), { flag: "wx", mode: 0o600 });
  const hostNet = await readlink("/proc/self/ns/net");
  let authLog = Promise.resolve();
  const authLogFile = pass ? await open(join(work, "auth.ndjson"), "wx", 0o600) : undefined;
  let stopAuth;
  let authStopped;
  const closeAuth = () => authStopped ??= (async () => {
    try { await stopAuth?.(); await authLog; } finally { await authLogFile?.close(); }
  })();
  try {
    if (pass) {
      stopAuth = await startClaudeAuthRelay(work, { record(entry) {
        authLog = authLog.then(() => authLogFile.writeFile(JSON.stringify(entry) + "\n"));
        void authLog.catch(() => {});
      } });
      const socket = join(work, "auth.sock");
      mounts.args.push("--ro-bind", socket, socket);
    }
    const child = startQualification(["--fork", "--mount-proc", "/bin/sh", "-c",
      '/usr/bin/ip link set lo up && exec "$@"', "claude-operator", "/usr/bin/bwrap", ...mounts.args,
      process.execPath, fileURLToPath(import.meta.url), "worker", path, planSha, hostNet], {
      cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: plan.lane.base, LANG: "C.UTF-8" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let opened = 0, stopping = false;
    const diagnose = (name, value) => publishTerminalReceipt(join(work, name + ".json"),
      JSON.stringify({ planSha256: planSha, ...value }) + "\n");
    const peer = createQualificationPeer(child, async (operation, { phase }) => {
      requireScope(operation === "host-stopped" && ["stage", "native", "restore"].includes(phase), "worker operation");
      let hostStage = "host direct artifact verification";
      try {
        if (phase === "restore") {
          hostStage = "host auth relay stop";
          await closeAuth();
          hostStage = "host direct artifact verification";
          await verifyArtifacts(plan, ["claude", "t3"]);
        }
        await requireHostStopped(plan, stage => { hostStage = stage; });
        return true;
      } catch (error) {
        await diagnose("host-" + phase + "-refused", { hostStage });
        throw error;
      }
    },
      async (operation, { method, route, input, turn }, signal) => {
        let policyStage = "outer cancellation read", messagesPredicate;
        try {
          if (durable) {
            const canceled = await lstat(join(work, "cancel.json")).then(() => true, error => {
              if (error.code !== "ENOENT") throw error;
              return false;
            });
            policyStage = "outer serial admission";
            requireScope(!canceled && Number.isSafeInteger(turn) && turn === opened + 1 &&
              turn <= (plan.maxTurns ?? Number.MAX_SAFE_INTEGER), "durable OAuth admission");
          }
          policyStage = "outer request admission";
          requireScope(operation === "messages" && method === "POST" && messagePath(route) &&
            (durable || (Date.now() < Date.parse(plan.expires) && !opened)) && !stopping && !signal.aborted,
          "outer OAuth admission");
          policyStage = "outer request budget";
          messagesPredicate = messagesBudgetPredicate(input?.body, plan);
          requireScope(!messagesPredicate, "outer OAuth budget");
        } catch (error) {
          if (!signal.aborted) await diagnose("messages-refused", { policyStage, ...(messagesPredicate && { messagesPredicate }) });
          throw error;
        }
        opened++;
        return observeClaudeOpen(upstream, { method, route, input }, signal,
          record => diagnose("messages-refused", record));
      });
    const stop = () => {
      stopping = true;
      void peer.call("cancel", {}).catch(() => {});
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    try {
      const [code, signal] = await once(child, "close");
      requireScope(code === 0 && !signal, "namespace worker");
      const result = JSON.parse(await privateBytes(join(plan.lane.base, "claude-operator/restored.json")));
      requireScope(result.planSha256 === planSha && result.baselineSha256 === plan.baselineSha256 && !result.failure,
        "restored receipt");
    } finally {
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
    }
  } finally { await closeAuth(); }
}

async function worker(path, planSha, hostNet) {
  requireScope(process.connected && typeof hostNet === "string" &&
    await readlink("/proc/self/ns/net") !== hostNet, "private network namespace");
  const interfaces = (await readFile("/proc/net/dev", "utf8")).trimEnd().split("\n").slice(2)
    .map(line => line.split(":")[0].trim());
  requireScope(isDeepStrictEqual(interfaces, ["lo"]), "loopback-only worker");
  const bytes = await privateBytes(path);
  requireScope(digest(bytes) === planSha, "worker plan digest");
  const plan = JSON.parse(bytes);
  await verifyT3Companions(plan);
  const stop = new AbortController();
  process.once("disconnect", () => stop.abort());
  const peer = createQualificationPeer(process, operation => {
    requireScope(operation === "cancel", "worker operation");
    stop.abort();
    return true;
  });
  try {
    await runClaudeOperator(plan, { planSha, signal: stop.signal, claimed: true, durable: plan.durableEnrollment === true,
      async verifyHost(phase) {
        const deadline = phase === "restore" ? hostRestoreTimeoutMs : undefined;
        requireScope(await peer.call("host-stopped", { phase }, deadline) === true, "host stopped-state");
      },
      openUpstream: (method, route, input, signal, turn) => peer.stream("messages", { method, route, input, turn }, signal,
        { openTimeoutMs: 45_000, pullTimeoutMs: 20_000 }) });
  } finally {
    if (process.connected) process.disconnect();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [action, ...args] = process.argv.slice(2);
  const run = action === "worker" ? worker(...args) : cli([action, ...args]);
  run.catch(() => {
    console.error("Claude operator failed; inspect the scoped receipt.");
    process.exitCode = 1;
    if (process.connected && action === "worker") process.disconnect();
  });
}
