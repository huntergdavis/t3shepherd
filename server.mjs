import http from "node:http";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import { mkdirSync, readFileSync, statfsSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { proxyWorkspace, proxyUpgrade } from "./lib/proxy.mjs";
import { t3SocketRequests } from "./lib/t3-socket.mjs";
import { cachedAntigravityQuota } from "./lib/antigravity-quota.mjs";
import { createApprovals, dispatchOverT3 } from "./approvals.mjs";
import { readBoundSnapshot } from "./provider-identity.mjs";
import { migrateEvidencePending } from "./lib/decision-migration.mjs";
import { cachedCodexCreditBalance } from "./lib/codex-credit-balance.mjs";
import { cachedOpenCodeGoUsage } from "./lib/opencode-go-usage.mjs";
import { loadPacingEnv } from "./lib/pacing-env.mjs";
import { cachedProviderPacing, readProviderPacingRows } from "./lib/provider-pacing.mjs";
import { readQuotaRefusals } from "./lib/quota-refusals.mjs";
import { cachedGeminiStatus } from "./lib/gemini-status.mjs";
import { FULL_SHELL_READ_TIMEOUT_MS, SHELL_READ_TIMEOUT_MS } from "./lib/shell-deadlines.mjs";
import { readPoolradReport } from "./scripts/reports.mjs";
import { createPoolradProgress } from "./lib/poolrad-progress.mjs";
import { createDashboardClient, relayDashboardStream } from "./lib/gomodel-dashboard-desk.mjs";
import { DASHBOARD_CSP, DASHBOARD_PREFIX } from "./lib/gomodel-dashboard-routes.mjs";

import { approvalRequestBodyLimit, validApprovalRequestId } from "./public/native-approval.js";
import { deliverApprovalActivity } from "./lib/approval-activity.mjs";
import { approvalsRole, isApprovalsRole } from "./public/team-roles.js";
import { createPlayStatus } from "./play-status.mjs";
import { openDosFileSaveStore, playSaveRoute } from "./lib/play-save.mjs";
import { createPlayRuntime } from "./lib/play-runtime.mjs";
import { createHostMonitor } from "./lib/host-monitor.mjs";
import { createTmpConsumers } from "./lib/tmp-consumers.mjs";
import { prepareRoleHistory } from "./lib/role-history.mjs";
import { PROJECTS } from "./lib/project-registry.mjs";
import { queryDecisions } from "./lib/decision-ledger.mjs";
import { summarizeDecisionLedger } from "./lib/decision-learn.mjs";
import {
  createBootstrapTiming,
  recordBootstrapTiming,
  scheduleBootstrapTimingCheckpoint,
} from "./lib/bootstrap-timing.mjs";
import { bootstrapFailureDiagnostic, bootstrapStageError } from "./lib/bootstrap-failure.mjs";
import { createWarmBootstrap, loadWarmBootstrapBearer } from "./lib/warm-bootstrap.mjs";
import { createSubscriptionAlerts } from "./lib/subscription-alerts.mjs";
import { createT3MemoryMonitor } from "./lib/t3-memory-monitor.mjs";

const port = Number(process.env.PORT || 3774);
const local = "http://127.0.0.1:" + port;
const deskOrigins = new Set(
  String(process.env.DESK_ORIGINS || "")
    .split(",")
    .filter(Boolean)
    .map((s) => new URL(s).origin),
);
const origins = new Set([local, ...deskOrigins]);
const playStatus = createPlayStatus(process.env.DESK_PLAY_URL, origins);
const hosts = new Set([...origins].map((origin) => new URL(origin).host));
const t3 = new URL(process.env.T3_URL || "http://127.0.0.1:3773");
const pacingEnv = loadPacingEnv();
const warmBootstrapBearer = loadWarmBootstrapBearer();
const warmBootstrapAlerts = warmBootstrapBearer ? await createSubscriptionAlerts({
  env: process.env, service: "desk-bootstrap", bearerToken: warmBootstrapBearer,
}) : null;
const warmBootstrap = warmBootstrapBearer ? createWarmBootstrap({
  t3, bearerToken: warmBootstrapBearer,
  onStartup: warmBootstrapAlerts?.startup,
  onVerifiedSnapshot: warmBootstrapAlerts?.verifiedSnapshot,
  onDisconnect: warmBootstrapAlerts?.disconnected,
}) : null;
const recall = new URL(process.env.RECALL_URL || "http://127.0.0.1:7433");
// Lane identity is projected server-side; the browser never sees T3 settings.
const dir =
  process.env.DESK_DATA ||
  path.join(os.homedir(), ".local/share/t3shepard/desk");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(dir, "roles.db"));
db.exec(`CREATE TABLE IF NOT EXISTS bindings (id INTEGER PRIMARY KEY, project TEXT NOT NULL,
  role TEXT NOT NULL, thread TEXT NOT NULL, since TEXT DEFAULT CURRENT_TIMESTAMP, until TEXT);
  CREATE TABLE IF NOT EXISTS project_names (id TEXT PRIMARY KEY, title TEXT, repository TEXT, canonical TEXT);
  CREATE TABLE IF NOT EXISTS scoped_project_names (environment_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT, repository TEXT, canonical TEXT, PRIMARY KEY(environment_id,id));
  CREATE TABLE IF NOT EXISTS decisions (issue TEXT PRIMARY KEY, answer TEXT NOT NULL, lease TEXT, deadline INTEGER);
  CREATE TABLE IF NOT EXISTS scoped_decisions (
    environment_id TEXT NOT NULL, issue TEXT NOT NULL, answer TEXT NOT NULL, lease TEXT, deadline INTEGER,
    content TEXT, delivery_started INTEGER NOT NULL DEFAULT 0, marker_seen INTEGER NOT NULL DEFAULT 0,
    claim_version INTEGER NOT NULL DEFAULT 0, evidence_pending INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (environment_id, issue)
  );`);
const bindingColumns = new Set(db.prepare("PRAGMA table_info(bindings)").all().map((column) => column.name));
if (!bindingColumns.has("environment_id")) db.exec("ALTER TABLE bindings ADD COLUMN environment_id TEXT");
if (!bindingColumns.has("approval_authority")) db.exec("ALTER TABLE bindings ADD COLUMN approval_authority INTEGER NOT NULL DEFAULT 0");
// Existing unscoped bindings cannot be assigned to an environment safely.
db.exec("BEGIN IMMEDIATE; DROP INDEX IF EXISTS current_role; CREATE UNIQUE INDEX IF NOT EXISTS current_role_scoped ON bindings(environment_id,project,role COLLATE NOCASE) WHERE until IS NULL; COMMIT");
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS current_approver_environment ON bindings(environment_id)
  WHERE approval_authority=1 AND until IS NULL`);
const decisionColumns = new Set(db.prepare("PRAGMA table_info(decisions)").all().map((column) => column.name));
if (!decisionColumns.has("content")) db.exec("ALTER TABLE decisions ADD COLUMN content TEXT");
if (!decisionColumns.has("delivery_started")) db.exec("ALTER TABLE decisions ADD COLUMN delivery_started INTEGER NOT NULL DEFAULT 0");
if (!decisionColumns.has("marker_seen")) db.exec("ALTER TABLE decisions ADD COLUMN marker_seen INTEGER NOT NULL DEFAULT 0");
if (!decisionColumns.has("claim_version")) db.exec("ALTER TABLE decisions ADD COLUMN claim_version INTEGER NOT NULL DEFAULT 0");
migrateEvidencePending(db);
// Version zero predates marker tracking; its prior history is unknown.
db.exec("UPDATE decisions SET marker_seen=1 WHERE claim_version=0");
// Preserve claims created by the earlier full-content format without sending
// that potentially large content through the bounded request body again.
const migrateDecisionContent = db.prepare("UPDATE decisions SET content=? WHERE issue=? AND content=?");
for (const row of db.prepare("SELECT issue,content FROM decisions WHERE content IS NOT NULL").iterate()) {
  try {
    const value = JSON.parse(row.content);
    if (Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === "string"))
      migrateDecisionContent.run("sha256:" + createHash("sha256").update(row.content).digest("hex"), row.issue, row.content);
  } catch { /* Fingerprints and unrecognized legacy rows remain unchanged. */ }
}
const approvals = createApprovals({
  db,
  dispatch: (command, cookie, ...scope) => dispatchOverT3(t3, cookie, command, ...scope),
});
const activeBindings = db.prepare(`SELECT project,role,thread,approval_authority AS approvalAuthority
  FROM bindings WHERE environment_id=? AND until IS NULL ORDER BY project,role`);
const pastBindings = prepareRoleHistory(db);
const rememberProject = db.prepare(
  `INSERT INTO scoped_project_names(environment_id,id,title,repository,canonical) VALUES(?,?,?,?,?)
   ON CONFLICT(environment_id,id) DO UPDATE SET title=excluded.title, repository=excluded.repository, canonical=excluded.canonical
   WHERE title IS NOT excluded.title OR repository IS NOT excluded.repository OR canonical IS NOT excluded.canonical`,
);
const assets = new Map(
  ["index.html", "app.js", "provider-panel.js", "workspace.js", "desk-resize.js", "host-strip.js", "compact-provider-usage.js", "provider-pacing-card.js", "roi-panel.js", "reports.js", "host-monitor.js", "t3.js", "project.js", "confirmation.js", "native-approval.js", "team-roles.js", "style.css"].map((name) => [
    name,
    readFileSync(new URL("./public/" + name, import.meta.url)),
  ]),
);
const assetEtags = new Map(
  [...assets.entries()].map(([name, bytes]) => [
    name,
    '"' + createHash("sha256").update(bytes).digest("hex") + '"',
  ]),
);
// Pressure, load and free-space readings (issue #11): timer-sampled, never per request.
const hostMonitor = createHostMonitor();
hostMonitor.start();
const bootstrapTiming = createBootstrapTiming();
const tmpConsumers = createTmpConsumers();
// Sample locally; history begins when this desk process starts, never backfills.
const hostHistory = [];
const t3MemoryMonitor = await createT3MemoryMonitor({ env: pacingEnv });
let previousCpu;
function sampleHost() {
  const cpus = os.cpus();
  const total = cpus.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0);
  const idle = cpus.reduce((sum, cpu) => sum + cpu.times.idle, 0);
  const delta = previousCpu && total - previousCpu.total;
  const cpu = delta > 0 ? Math.max(0, Math.min(100, 100 * (1 - (idle - previousCpu.idle) / delta))) : null;
  previousCpu = { total, idle };
  const now = Date.now();
  hostHistory.push({ time: now, cpu, memory: 100 * (1 - os.freemem() / os.totalmem()) });
  while (hostHistory.length && hostHistory[0].time < now - 30 * 60 * 1000) hostHistory.shift();
  void t3MemoryMonitor.sample();
}
sampleHost();
setInterval(sampleHost, 15000).unref();
// du runs asynchronously, never follows symlinks, stays on the workspace filesystem,
// and is bounded so a large tree cannot hold up bootstrap.
let workspaceUsage = new Map();
let workspaceUsageEnvironment;
function measureWorkspace(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return null;
  const cached = workspaceUsage.get(dir);
  if (cached && (cached.pending || Date.now() - cached.checkedAt < 60000)) return cached;
  const entry = { ...cached, pending: true, checkedAt: cached?.checkedAt ?? Date.now() };
  workspaceUsage.set(dir, entry);
  execFile("du", ["-skx", "--", dir], { timeout: 15000, maxBuffer: 4096 }, (error, stdout) => {
    const match = !error && /^(\d+)\s/.exec(stdout);
    Object.assign(entry, { pending: false, checkedAt: Date.now(), bytes: match ? Number(match[1]) * 1024 : null });
  });
  return entry;
}
function temperature() {
  try {
    for (const name of readdirSync("/sys/class/thermal").filter((x) => /^thermal_zone[0-9]+$/.test(x))) {
      const base = "/sys/class/thermal/" + name;
      const sensor = readFileSync(base + "/type", "utf8").trim();
      if (sensor !== "x86_pkg_temp") continue;
      const celsius = Number(readFileSync(base + "/temp", "utf8").trim()) / 1000;
      if (Number.isFinite(celsius)) return { sensor, celsius, sampledAt: Date.now() };
    }
  } catch { /* Sensor not exposed to the desk. */ }
  return null;
}
// The `free` field carries bavail (blocks a non-root user can use, df's Avail), not bfree; the desk labels it "available".
function filesystemStats(dir) {
  try {
    const fs = statfsSync(dir);
    return { total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize, sampledAt: Date.now() };
  } catch { return null; }
}
// Role assignments are ordered by arrival: a slow shell read must not let an older request overwrite a newer committed choice.
let roleRequestSerial = 0;
const roleCommitted = new Map();
let observationSerial = 0, latestObservation = 0, observedEnvironment = null, environmentRevision = 0;
function observeEnvironment(serial, id) {
  // A late conflicting observation cannot select the current environment, but
  // it must still invalidate in-flight framing decisions whose provenance is now uncertain.
  if (serial < latestObservation && observedEnvironment !== id) {
    environmentRevision++;
    return null;
  }
  if (serial >= latestObservation) {
    latestObservation = serial;
    if (observedEnvironment !== id) { observedEnvironment = id; environmentRevision++; }
  }
  return observedEnvironment === id ? environmentRevision : null;
}
async function descriptor() {
  const response = await fetch(new URL("/.well-known/t3/environment", t3), {
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) fail(503, "T3 environment is unavailable.");
  const environment = await response.json();
  const environmentId = typeof environment?.environmentId === "string" ? environment.environmentId.trim() : "";
  if (!environmentId)
    fail(503, "T3 environment is unavailable.");
  return { ...environment, environmentId };
}
function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}
function json(res, body) {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}
async function payload(req, limit) {
  const body = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) fail(413, "Request too large.");
    body.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(body, size)));
  } catch {
    fail(400, "Invalid JSON.");
  }
}
// Desk routes that need the whole shell wait up to 120 s for the snapshot alone
// (see lib/shell-deadlines.mjs). Ticket, socket-open, config, projection,
// descriptor, dispatch and every unrelated route keep their original bounds.
const INITIAL_DESK_SHELL_READ_TIMEOUT_MS = FULL_SHELL_READ_TIMEOUT_MS;
// projectsOnly is for a caller that reads no thread row (GET status uses shell.projects alone). It asks T3 to
// omit idle subagent threads only when this socket's own config advertises shellThreadFamilies === true;
// otherwise, and for every other caller, the payload is the original full read. Deadlines are unchanged.
async function readT3Shell(cookie, environmentId, threadId, { projectsOnly = false } = {}) {
  const shellPayload = projectsOnly
    ? config => config?.shellThreadFamilies === true ? { omitIdleSubagents: true } : {} : {};
  const requests = [
    ...(threadId ? [{ tag: "orchestration.getThreadProjection", payload: { threadId } }] : []),
    { tag: "orchestration.subscribeShell", payload: shellPayload, snapshot: true, timeoutMs: FULL_SHELL_READ_TIMEOUT_MS },
  ];
  try {
    // The full shell snapshot is ~1.9 MB and took 9–13 s under host load on
    // 2026-11-23, past the 8 s default; match the watcher's 30 s shell budget (#79).
    const results = await t3SocketRequests(t3, cookie, environmentId, requests, { timeoutMs: SHELL_READ_TIMEOUT_MS });
    return { projection: threadId ? results[0] : null, shell: results.at(-1) };
  } catch (error) {
    fail(503, error.message);
  }
}
const shellThreads = (shell) => [...shell.threads, ...(shell.archivedThreads || [])];

const openCodeGoUsage = cachedOpenCodeGoUsage();
const geminiStatus = cachedGeminiStatus();
const codexCreditBalance = cachedCodexCreditBalance();
const poolradProgress = createPoolradProgress({
  repo: process.env.DESK_POOLRAD_REPO,
  refreshMs: Number(process.env.DESK_POOLRAD_REFRESH_MS) || undefined,
  timeoutMs: Number(process.env.DESK_POOLRAD_FETCH_TIMEOUT_MS) || undefined,
});
poolradProgress.start();
// The Desk's Poolrad figure: functions in readable C (docs/re/readable_progress.json).
const poolradFields = (poolrad) => ({ poolradReadablePercent: poolrad.readablePercent, poolradReadable: poolrad.readable,
  poolradTotal: poolrad.total, poolradReason: poolrad.reason, poolradRefreshedAt: poolrad.refreshedAt });
// The GoModel dashboard sidecar's private socket. The Desk holds no gateway credential.
const goModelDashboard = createDashboardClient(process.env.DESK_GOMODEL_DASHBOARD_SOCKET);

async function deskSession(headers) {
  const auth = await fetch(new URL("/api/auth/session", t3), {
    headers,
    signal: AbortSignal.timeout(5000),
  });
  if (!auth.ok) fail(503, "T3 sign-in is unavailable.");
  return auth.json();
}

function requireDeskOwner(session) {
  if (!session.authenticated) fail(401, "Pair this browser with T3.");
  if (!(session.permissions || []).includes("access:write"))
    fail(403, "An owner desk session is required.");
}

const playSaveIdentity = process.env.DESK_PLAY_SAVE_ID;
const playEnvironment = process.env.DESK_PLAY_ENVIRONMENT_ID?.trim();
const playScope = async expected => {
  if ((await descriptor()).environmentId !== expected)
    fail(503, "T3 environment changed during the Play request. Reload the desk.");
};
let playRuntime, playSaveStore, playSetupError;
try {
  if (playSaveIdentity) {
    if (!playEnvironment) throw new Error("Play environment not configured.");
    if (!/^[0-9a-f]{64}$/.test(playSaveIdentity)) throw new Error("Play save identity is invalid.");
    const slot = createHash("sha256").update(JSON.stringify([playEnvironment, playSaveIdentity])).digest("hex");
    playSaveStore = openDosFileSaveStore(dir, slot);
  }
} catch {
  playSetupError = "Play quick-save storage is unavailable. Ask the desk operator to check its private directory.";
  console.error(playSetupError);
}
try {
  if (!playSetupError) playRuntime = createPlayRuntime({ dataDirectory: process.env.DESK_PLAY_RUNTIME_DIR,
    mediaPath: process.env.DESK_PLAY_MEDIA,
    saveIdentity: playSaveIdentity,
  });
} catch {
  playSetupError = "Browser Play provisioning failed. Ask the desk operator to check its runtime and private files.";
  console.error(playSetupError);
}
const playSave = playSaveRoute({ identity: playSaveIdentity, store: playSaveStore, origins,
  confirmOwner: async headers => {
    await playScope(playEnvironment);
    requireDeskOwner(await deskSession(headers));
    await playScope(playEnvironment);
  },
});

const antigravityLifetime = new AbortController();
const localQuotaOrigin = ["127.0.0.1", "[::1]"].includes(t3.hostname);
const antigravityQuota = cachedAntigravityQuota({ env: pacingEnv, cwd: dir, signal: antigravityLifetime.signal });
// Host observations (and their in-flight/cache entries) belong only to the
// local, operator-bound environment, never to a newly paired environment.
const pacingEnvironment = pacingEnv.DESK_ANTIGRAVITY_ENVIRONMENT_ID;
const providerPacing = cachedProviderPacing(() => readProviderPacingRows({
  env: pacingEnv, cwd: dir, signal: antigravityLifetime.signal,
}), Date.now, 120_000, { readRefusals: nowMs => readQuotaRefusals(pacingEnv.PROVIDER_PACING_REFUSALS, nowMs) });

async function antigravityQuotaRoute(req, res) {
  const { environmentId } = await descriptor();
  const checkEnvironment = async () => {
    if ((await descriptor()).environmentId !== environmentId)
      fail(503, "T3 environment changed during the Antigravity read. Retry.");
  };
  const verifyOwner = async () => {
    requireDeskOwner(await deskSession({ cookie: req.headers.cookie || "" }));
    await checkEnvironment();
  };
  await verifyOwner();
  const usage = localQuotaOrigin ? await antigravityQuota(environmentId) : { state: "scope-unverified" };
  await checkEnvironment();
  await verifyOwner();
  res.setHeader("cache-control", "no-store");
  return json(res, { environmentId, usage });
}

// Owner-only pacing report (#420): each service's binding window, action and
// reading age, so a stale or capped service is visible on the desk.
async function providerPacingRoute(req, res) {
  const { environmentId } = await descriptor();
  const verifyOwner = async () => {
    requireDeskOwner(await deskSession({ cookie: req.headers.cookie || "" }));
    if ((await descriptor()).environmentId !== environmentId)
      fail(503, "T3 environment changed during the pacing read. Retry.");
  };
  await verifyOwner();
  let snapshot, unavailable;
  if (!localQuotaOrigin || !pacingEnvironment || environmentId !== pacingEnvironment) {
    unavailable = { state: "scope-unverified", unavailable: "Provider pacing is not bound to this desk environment." };
  } else {
    try {
      snapshot = await providerPacing();
    } catch {
      unavailable = { unavailable: "Provider pacing could not be read." };
    }
  }
  await verifyOwner();
  res.setHeader("cache-control", "no-store");
  return json(res, { environmentId, usage: snapshot ? snapshot() : unavailable });
}

// Owner-only, environment-bound relay to the GoModel dashboard sidecar (#403).
// Each shell, asset and data request is authorized before the sidecar is
// asked, and again before its answer is released.
async function goModelDashboardRoute(req, res, target) {
  res.setHeader("Content-Security-Policy", DASHBOARD_CSP);
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  const { environmentId } = await descriptor();
  const sessionHeaders = { cookie: req.headers.cookie || "" };
  const verify = async () => {
    requireDeskOwner(await deskSession(sessionHeaders));
    if ((await descriptor()).environmentId !== environmentId)
      fail(503, "T3 environment changed during the GoModel read. Reload the desk.");
  };
  await verify();
  const principal = createHash("sha256").update(environmentId).update("\0").update(sessionHeaders.cookie).digest("hex");
  const answer = await goModelDashboard.forward(req.method, target, req.headers["x-gomodel-timezone"], principal);
  try {
    await verify();
  } catch (error) {
    answer.stream?.close();
    throw error;
  }
  if (answer.refused) fail(answer.status, "Not available in the embedded GoModel dashboard.");
  if (answer.unavailable) fail(503, "GoModel dashboard unavailable.");
  if (res.destroyed || req.aborted) return answer.stream?.close();
  if (answer.stream) return relayDashboardStream(req, res, answer.stream, verify);
  res.statusCode = 200;
  res.setHeader("Content-Type", answer.type);
  for (const [name, value] of Object.entries(answer.headers ?? {})) res.setHeader(name, value);
  res.end(answer.body);
}

async function api(req, res, route) {
  if (route === "antigravity-quota" && req.method === "GET") return antigravityQuotaRoute(req, res);
  if (route === "provider-pacing" && req.method === "GET") return providerPacingRoute(req, res);
  // Reserve ordering before authentication or request-body reads can suspend.
  // Reserving does not publish an environment; only authenticated results do.
  const observation = route === "bootstrap" ? ++observationSerial : null;
  const sessionHeaders = { cookie: req.headers.cookie || "" };
  const balanceRead = route === "codex-credit-balance" && req.method === "GET";
  const geminiRead = route === "gemini-status" && req.method === "GET";
  const roiRead = route === "gomodel-status" && req.method === "GET";
  const projectReportsRead = route === "reports/poolrad-decomp" && req.method === "GET";
  const projectDiskRead = route === "status" && req.method === "GET" &&
    new URL(req.url, "http://desk").searchParams.get("panel") === "project-disk";
  const playRead = route === "play/save" || route.startsWith("play/runtime/");
  if (playRead && playEnvironment) await playScope(playEnvironment);
  // Account reads bind the environment before authenticating, so the owner verdict is for it.
  const readEnvironment = balanceRead || geminiRead || roiRead || projectDiskRead || projectReportsRead
    ? (await descriptor()).environmentId : undefined;
  const session = await deskSession(sessionHeaders);
  if (!session.authenticated && route === "bootstrap")
    return json(res, { paired: false });
  // Host metrics, role bindings and the shared memory corpus are owner-desk resources.
  requireDeskOwner(session);
  let bootstrapEnvironment, warmOwnerBound = false;
  if (route === "bootstrap" && req.method === "GET" && warmBootstrap) {
    bootstrapEnvironment = await descriptor();
    if (warmBootstrap.available(bootstrapEnvironment.environmentId)) {
      requireDeskOwner(await deskSession(sessionHeaders));
      const ownerAfter = await descriptor();
      if (ownerAfter.environmentId !== bootstrapEnvironment.environmentId)
        fail(503, "T3 environment changed during owner verification. Retry.");
      bootstrapEnvironment = ownerAfter; warmOwnerBound = true;
    }
  }
  if (projectReportsRead) {
    if ((await descriptor()).environmentId !== readEnvironment)
      fail(503, "T3 environment changed before the report read. Retry.");
    const report = await readPoolradReport(process.env.DESK_POOLRAD_REPO);
    if ((await descriptor()).environmentId !== readEnvironment)
      fail(503, "T3 environment changed during the report read. Retry.");
    res.setHeader("cache-control", "no-store");
    return json(res, { environmentId: readEnvironment, report });
  }
  if (projectDiskRead) {
    if ((await descriptor()).environmentId !== readEnvironment)
      fail(503, "T3 environment changed during the disk read. Retry.");
    // Roots come only from this environment's verified status or bootstrap.
    const usage = workspaceUsageEnvironment === readEnvironment
      ? Object.fromEntries([...workspaceUsage.keys()].map(root => [root, measureWorkspace(root)])) : {};
    res.setHeader("cache-control", "no-store");
    return json(res, { environmentId: readEnvironment, workspaceUsage: usage });
  }
  if (playRead && playEnvironment) await playScope(playEnvironment);
  if (route === "play/save") return await playSave(req, res, sessionHeaders);
  if (route.startsWith("play/runtime/")) {
    if (!playRuntime?.(req, res, route.slice("play/runtime/".length))) fail(404, "Browser Play is unavailable.");
    return;
  }
  if (balanceRead || geminiRead || roiRead) {
    const checkEnvironment = async () => {
      if ((await descriptor()).environmentId !== readEnvironment)
        fail(503, "T3 environment changed during the " + (roiRead ? "GoModel" : geminiRead ? "Gemini" : "balance") + " read. Retry.");
    };
    await checkEnvironment();
    const verifyOwner = async () => {
      await checkEnvironment();
      requireDeskOwner(await deskSession(sessionHeaders));
      await checkEnvironment();
    };
    if (roiRead) {
      // Readiness only: whether the sidecar answers an aggregate read. Never why not.
      const state = await goModelDashboard.status();
      await verifyOwner();
      res.setHeader("cache-control", "no-store");
      return json(res, { environmentId: readEnvironment, state });
    }
    if (geminiRead) {
      const usage = await geminiStatus();
      // The read took time: the same owner must still hold access in the same environment.
      await verifyOwner();
      res.setHeader("cache-control", "no-store");
      return json(res, { environmentId: readEnvironment, usage });
    }
    // T3's effective configuration for this owner and environment, including any managed policy.
    const effectiveConfig = async () => (await t3SocketRequests(t3, sessionHeaders.cookie, readEnvironment,
      [{ tag: "server.getConfig", payload: {} }], { timeoutMs: SHELL_READ_TIMEOUT_MS }))[0];
    const usage = ["127.0.0.1", "[::1]"].includes(t3.hostname)
      ? await codexCreditBalance(readEnvironment, verifyOwner, effectiveConfig) : { state: "scope-unverified" };
    res.setHeader("cache-control", "no-store");
    return json(res, { environmentId: readEnvironment, usage });
  }
  if (route === "opencode-go-usage" && req.method === "GET") {
    const { environmentId } = await descriptor(true);
    const usage = await openCodeGoUsage();
    if ((await descriptor(true)).environmentId !== environmentId)
      fail(503, "T3 environment changed during the usage read. Retry.");
    res.setHeader("cache-control", "no-store");
    return json(res, { environmentId, usage });
  }
  if (route === "decisions/summary" && req.method === "GET") {
    const { environmentId } = await descriptor(true);
    const ledger = path.join(dir, "decisions-ledger.sqlite");
    const rows = queryDecisions(ledger, { limit: 100 });
    const truncated = rows.length === 100
      && queryDecisions(ledger, { limit: 1, beforeId: rows.at(-1).id }).length > 0;
    if ((await descriptor(true)).environmentId !== environmentId)
      fail(503, "T3 environment changed during the decision summary read. Retry.");
    const summary = summarizeDecisionLedger(rows);
    res.setHeader("cache-control", "no-store");
    return json(res, { environmentId, summary, window: { latestRows: 100, truncated } });
  }
  if (["status", "bootstrap"].includes(route) && req.method === "GET") {
    const bootstrapTimingSample = route === "bootstrap" ? { startedAt: performance.now() } : null;
    const desk = {
      roles: [],
      ...(playSetupError ? { browserPlayError: playSetupError } : {}),
      host: {
        name: os.hostname(),
        load: os.loadavg()[0],
        cpus: os.availableParallelism(),
        free: os.freemem(),
        total: os.totalmem(),
        history: hostHistory,
        disk: filesystemStats("/"),
        temperature: temperature(),
        monitor: { ...hostMonitor.snapshot(), tmpConsumers: tmpConsumers.snapshot() },
      },
    };
    const hostOnly = route === "status" && new URL(req.url, "http://desk").searchParams.get("panel") === "host";
    const poolrad = (hostOnly || route === "bootstrap") ? poolradProgress.snapshot() : null;
    let environment, shell, entries, warmLease;
    if (route === "status") {
      // Status carries no lane identity, so it keeps the plain environment-scoped read.
      environment = await descriptor();
      if (hostOnly) {
        Object.assign(desk, poolradFields(poolrad));
        return json(res, { environmentId: environment.environmentId, host: desk.host, ...poolradFields(poolrad) });
      }
      Object.assign(desk, await playStatus.read());
      // Status reads only shell.projects below (workspace roots and usage), never a thread row.
      ({ shell } = await readT3Shell(sessionHeaders.cookie, environment.environmentId, undefined, { projectsOnly: true }));
      if ((await descriptor()).environmentId !== environment.environmentId)
        fail(503, "T3 environment changed during the project read. Retry.");
    } else {
      Object.assign(desk, playStatus.current());
      // A warm candidate is owner/environment bracketed: same-environment advances refresh,
      // uncertainty falls cold, while environment mismatch or post-projection expiry fails closed.
      let bound;
      const bootstrapIdentityStartedAt = performance.now();
      const readCold = async expectedEnvironmentId => {
        const snapshotTiming = bootstrapTimingSample ? {} : undefined;
        const value = await readBoundSnapshot(t3, sessionHeaders.cookie, SHELL_READ_TIMEOUT_MS,
          expectedEnvironmentId, snapshotTiming, INITIAL_DESK_SHELL_READ_TIMEOUT_MS);
        if (bootstrapTimingSample && snapshotTiming) {
          if (snapshotTiming.totalMs !== undefined) bootstrapTimingSample.readBoundSnapshotTotalMs = snapshotTiming.totalMs;
          if (snapshotTiming.firstShellChunkMs !== undefined) bootstrapTimingSample.firstShellChunkMs = snapshotTiming.firstShellChunkMs;
        }
        return value;
      };
      try {
        const descriptorBeforeStartedAt = performance.now();
        let before = bootstrapEnvironment ?? await descriptor().catch(() => { throw bootstrapStageError("descriptor-before", "T3 environment is unavailable."); });
        if (bootstrapTimingSample) bootstrapTimingSample.descriptorBeforeMs = performance.now() - descriptorBeforeStartedAt;
        warmLease = warmOwnerBound ? warmBootstrap.read(before.environmentId) : null;
        bound = warmLease?.bound ?? await readCold(before.environmentId);
        let after = await descriptor().catch(() => { throw bootstrapStageError("descriptor-after", "T3 environment is unavailable."); });
        if (before.environmentId !== bound.environment.environmentId || after.environmentId !== bound.environment.environmentId)
          throw bootstrapStageError("descriptor-after", "T3 environment changed during the project read.", { environmentChanged: true });
        Object.assign(desk, poolradFields(poolrad));
        if (warmLease) {
          const finalEnvironment = await descriptor().catch(() => { throw bootstrapStageError("descriptor-after", "T3 environment is unavailable."); });
          if (finalEnvironment.environmentId !== bound.environment.environmentId)
            throw bootstrapStageError("descriptor-after", "T3 environment changed during the project read.", { environmentChanged: true });
          if (!warmBootstrap.isCurrent(warmLease)) {
            const refreshed = warmBootstrap.read(finalEnvironment.environmentId);
            if (refreshed) { bound = refreshed.bound; warmLease = refreshed; }
            else {
              bound = await readCold(finalEnvironment.environmentId); warmLease = null;
              const coldAfter = await descriptor().catch(() => { throw bootstrapStageError("descriptor-after", "T3 environment is unavailable."); });
              if (coldAfter.environmentId !== bound.environment.environmentId)
                throw bootstrapStageError("descriptor-after", "T3 environment changed during the project read.", { environmentChanged: true });
            }
          }
        }
      } catch (error) {
        console.error(bootstrapFailureDiagnostic(error, performance.now() - bootstrapIdentityStartedAt));
        fail(503, error?.environmentChanged ? "T3 environment changed during the project read. Retry." : "T3 environment and project identity cannot be verified.");
      }
      ({ environment, shell, entries } = bound);
      if (observeEnvironment(observation, environment.environmentId) === null)
        fail(503, "T3 environment changed during bootstrap.");
      if (bootstrapTimingSample) bootstrapTimingSample.localProcessingStartedAt = performance.now();
    }
    if (playRuntime && environment.environmentId === playEnvironment) desk.browserPlay = true;
    desk.roles = activeBindings.all(environment.environmentId).map(({ approvalAuthority, ...binding }) =>
      approvalAuthority === 1 ? { ...binding, approvalAuthority } : binding);
    desk.roleHistory = pastBindings.all(environment.environmentId);
    if (workspaceUsageEnvironment !== environment.environmentId) {
      workspaceUsage = new Map();
      workspaceUsageEnvironment = environment.environmentId;
    }
    const activeRoots = new Set((shell.projects || []).filter((p) => !p.archivedAt && typeof p.workspaceRoot === "string" && path.isAbsolute(p.workspaceRoot)).map((p) => p.workspaceRoot));
    for (const root of workspaceUsage.keys()) if (!activeRoots.has(root)) workspaceUsage.delete(root);
    for (const p of shell.projects || []) {
      if (p.archivedAt) continue;
      p.workspaceUsage = measureWorkspace(p.workspaceRoot);
      p.workspaceDisk = typeof p.workspaceRoot === "string" && path.isAbsolute(p.workspaceRoot)
        ? filesystemStats(p.workspaceRoot) : null;
      const repo = p.repositoryIdentity;
      if (repo?.provider === "github" && repo.owner && repo.name) {
        const source = (repo.owner + "/" + repo.name).toLowerCase();
        const tracked = Object.values(PROJECTS).find(project => project.sourceRepo?.toLowerCase() === source);
        if (tracked) p.backlogRepository = tracked.repo;
      }
      rememberProject.run(
        environment.environmentId,
        p.id,
        p.title ?? null,
        repo?.displayName ?? null,
        repo?.canonicalKey ?? null,
      );
    }
    desk.environmentId = environment.environmentId;
    desk.workspaceUsage = Object.fromEntries([...workspaceUsage].filter(([root]) => activeRoots.has(root)));
    if (route === "status") return json(res, desk);
    const bootstrapBody = {
      paired: true,
      desk: {
        ...desk,
        identities: entries,
        identitiesCheckedAt: new Date().toISOString(),
        identitiesError: null,
      },
      env: environment,
      shell,
    };
    if (bootstrapTimingSample) bootstrapTimingSample.localProcessingMs = performance.now() - bootstrapTimingSample.localProcessingStartedAt;
    const bootstrapPayload = JSON.stringify(bootstrapBody);
    if (warmLease && !warmBootstrap.isCurrent(warmLease))
      fail(503, "T3 environment and project identity cannot be verified.");
    if (bootstrapTimingSample) bootstrapTimingSample.serializedBytes = Buffer.byteLength(bootstrapPayload);
    if (bootstrapTimingSample) {
      res.once("finish", () => {
        try {
          bootstrapTimingSample.responseFinishMs = performance.now() - bootstrapTimingSample.startedAt;
          recordBootstrapTiming(bootstrapTiming, bootstrapTimingSample);
        } catch {}
      });
    }
    res.setHeader("Content-Type", "application/json");
    res.end(bootstrapPayload);
    return;
  }
  if (
    req.method !== "POST" ||
    !origins.has(req.headers.origin) ||
    !req.headers["content-type"]?.startsWith("application/json")
  )
    fail(403, "Use the signed-in desk for this operation.");
  const input = await payload(req, ["approval", "approval/activity"].includes(route) ? approvalRequestBodyLimit : 16_384);
  if (route === "approval") {
    // Owner-facing, per-request only. The acting identity is the owner desk
    // session, so the project-scope guard is structural scaffolding: it bites on
    // unknown threads today and would bind a scoped credential later.
    const { threadId, requestId, decision, expectedEnvironmentId, expectedProjectId, reviewedCard } = input || {};
    let shellPromise;
    const shell = () =>
      (shellPromise ??= (async () => {
        if (typeof expectedEnvironmentId !== "string" || !expectedEnvironmentId.trim())
          throw new Error("The originating T3 environment is required.");
        if (typeof expectedProjectId !== "string" || !expectedProjectId.trim())
          throw new Error("The originating T3 project is required.");
        if (typeof reviewedCard !== "string" || !/^[0-9a-f]{64}$/.test(reviewedCard))
          throw new Error("Review the current approval card in Questions.");
        if ((await descriptor(true)).environmentId !== expectedEnvironmentId)
          throw new Error("T3 environment changed. Refresh Questions.");
        const { shell } = await readT3Shell(sessionHeaders.cookie, expectedEnvironmentId);
        if ((await descriptor(true)).environmentId !== expectedEnvironmentId)
          throw new Error("T3 environment changed. Refresh Questions.");
        return shell;
      })());
    const result = await approvals.decide({
      actor: "owner-desk-session",
      source: "desk-approval",
      cookie: sessionHeaders.cookie,
      environmentId: expectedEnvironmentId,
      reviewedCard,
      threadId,
      requestId,
      decision,
      scope: async () => {
        const matches = (await shell()).projects.filter(project => project.id === expectedProjectId);
        return new Set(matches.length === 1 && !matches[0].archivedAt ? [expectedProjectId] : []);
      },
      resolveThread: async (id) => {
        const matches = shellThreads(await shell()).filter((thread) => thread.id === id);
        return matches.length === 1 && matches[0].projectId === expectedProjectId && !matches[0].archivedAt
          ? matches[0] : null;
      },
    });
    res.statusCode =
      result.outcome === "accepted" ? 200 : result.outcome === "refused" ? 400 : 502;
    return json(res, {
      outcome: result.outcome,
      auditId: result.auditId,
      decision: result.decision ?? (typeof decision === "string" ? decision : null),
      project: result.project ?? null,
      sequence: result.sequence ?? null,
      detail: result.detail ?? null,
      ...(result.outcome === "accepted" ? {} : { error: result.detail }),
    });
  }
  if (route === "bootstrap" && input?.refresh === true) {
    // Same gate as every other desk write (owner session, same origin, JSON).
    // No entries in the response: the next bootstrap sends the shell's instances.
    let bound;
    const bootstrapIdentityStartedAt = performance.now();
    try { bound = await readBoundSnapshot(t3, sessionHeaders.cookie, SHELL_READ_TIMEOUT_MS, undefined, undefined, FULL_SHELL_READ_TIMEOUT_MS); }
    catch (error) {
      console.error(bootstrapFailureDiagnostic(error, performance.now() - bootstrapIdentityStartedAt));
      fail(503, "T3 environment and project identity cannot be verified.");
    }
    if (observeEnvironment(observation, bound.environment.environmentId) === null)
      fail(503, "T3 environment changed during refresh.");
    return json(res, {
      refreshed: true,
      env: { environmentId: bound.environment.environmentId },
      identitiesCheckedAt: new Date().toISOString(),
      identitiesError: null,
    });
  }
  if (route === "play/refresh") return json(res, await playStatus.refresh());
  if (route.startsWith("decision/")) {
    const issue = input?.issue;
    if (typeof issue !== "string" || !issue || issue.length > 2048)
      fail(400, "Choose a decision issue.");
    const expected = input.expectedEnvironmentId;
    if (typeof expected !== "string" || !expected.trim()) fail(400, "The originating T3 environment is required.");
    if ((await descriptor(true)).environmentId !== expected) fail(409, "T3 environment changed. Refresh Questions.");
    // Legacy rows cannot establish which environment owns the unpublished answer.
    if (db.prepare("SELECT 1 FROM decisions WHERE issue=?").get(issue)) {
      if (route === "decision/read") return json(res, { answer: null, legacyUnassigned: true });
      fail(409, "An older answer needs owner reconciliation before this decision can resume.");
    }
    const row = db
      .prepare("SELECT answer,content,delivery_started,marker_seen,claim_version,evidence_pending FROM scoped_decisions WHERE environment_id=? AND issue=?")
      .get(expected, issue);
    if (route === "decision/read")
      return json(res, { answer: row?.answer ?? null, content: row?.content ?? null, deliveryStarted: Boolean(row?.delivery_started), markerSeen: Boolean(row?.marker_seen || row?.evidence_pending) });
    if (route === "decision/release" && typeof input.lease === "string") {
      db.prepare(
        "UPDATE scoped_decisions SET lease=NULL,deadline=NULL WHERE environment_id=? AND issue=? AND lease=?",
      ).run(expected, issue, input.lease);
      return json(res, { released: true });
    }
    if (route === "decision/start" && typeof input.lease === "string" && typeof input.content === "string") {
      const started = db.prepare("UPDATE scoped_decisions SET delivery_started=1 WHERE environment_id=? AND issue=? AND lease=? AND content=? AND deadline>?")
        .run(expected, issue, input.lease, input.content, Date.now());
      if (!started.changes) fail(409, "Decision claim changed or expired. Review it again.");
      return json(res, { started: true });
    }
    if (route === "decision/observe" && typeof input.lease === "string" && typeof input.content === "string") {
      const seen = db.prepare("UPDATE scoped_decisions SET marker_seen=1,evidence_pending=0 WHERE environment_id=? AND issue=? AND lease=? AND content=? AND deadline>?")
        .run(expected, issue, input.lease, input.content, Date.now());
      if (!seen.changes) fail(409, "Decision claim changed or expired. Review it again.");
      return json(res, { observed: true });
    }
    if (route === "decision/clear-uncertainty" && typeof input.lease === "string" && typeof input.content === "string") {
      const cleared = db.prepare("UPDATE scoped_decisions SET evidence_pending=0 WHERE environment_id=? AND issue=? AND lease=? AND content=? AND deadline>? AND delivery_started=0 AND marker_seen=0")
        .run(expected, issue, input.lease, input.content, Date.now());
      if (!cleared.changes) fail(409, "Decision evidence cannot be cleared. Review it again.");
      return json(res, { cleared: true });
    }
    if (route !== "decision/claim") fail(404, "Unknown decision operation.");
    const answer = input.answer;
    if (typeof answer !== "string" || !answer.trim())
      fail(400, "Enter an answer.");
    const content = input.content;
    if (typeof content !== "string" || !/^sha256:[0-9a-f]{64}$/.test(content))
      fail(400, "Review the current decision before answering.");
    if (typeof input.markerObserved !== "boolean") fail(400, "Review the answer history before claiming.");
    const lease = randomUUID(),
      now = Date.now();
    let claimed, prior;
    db.exec("BEGIN IMMEDIATE");
    try {
      prior = db.prepare("SELECT answer,content,delivery_started,marker_seen,claim_version,evidence_pending FROM scoped_decisions WHERE environment_id=? AND issue=?").get(expected, issue);
      claimed = db
      .prepare(
        `INSERT INTO scoped_decisions(environment_id,issue,answer,lease,deadline,content,delivery_started,marker_seen,claim_version,evidence_pending) VALUES(?,?,?,?,?,?,0,?,1,1)
      ON CONFLICT(environment_id,issue) DO UPDATE SET answer=excluded.answer,lease=excluded.lease,deadline=excluded.deadline,
        marker_seen=CASE WHEN scoped_decisions.content=excluded.content THEN MAX(scoped_decisions.marker_seen,excluded.marker_seen) ELSE excluded.marker_seen END,
        content=excluded.content,claim_version=scoped_decisions.claim_version+1,evidence_pending=1
      WHERE (scoped_decisions.lease IS NULL OR scoped_decisions.deadline<=?) AND
        ((scoped_decisions.content=excluded.content AND scoped_decisions.answer=excluded.answer) OR
         (scoped_decisions.content IS NOT NULL AND scoped_decisions.content<>excluded.content AND scoped_decisions.delivery_started=0 AND scoped_decisions.marker_seen=0 AND scoped_decisions.evidence_pending=0))`,
      )
      .run(expected, issue, answer, lease, now + 120_000, content, Number(input.markerObserved), now);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    if (!claimed.changes)
      fail(
        409,
        row?.answer !== answer
          ? "An answer has already been recorded. Refresh Questions to see it."
          : "This answer is being delivered. Refresh Questions shortly.",
      );
    return json(res, { lease, priorStarted: Boolean(prior?.delivery_started), priorPending: prior?.content === content && Boolean(prior?.evidence_pending), previousVersion: prior?.claim_version ?? 0,
      claimVersion: (prior?.claim_version ?? 0) + 1, markerSeen: prior?.content === content ? Boolean(prior?.marker_seen || input.markerObserved) : input.markerObserved });
  }
  if (route === "approval/activity") {
    const { expectedEnvironmentId, projectId, threadId, requestId, approverThreadId, reviewedCard } = input || {};
    if (![expectedEnvironmentId, projectId, threadId, approverThreadId].every(
      (id) => typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id,
    ) || !validApprovalRequestId(requestId) || typeof reviewedCard !== "string" || !/^[a-f0-9]{64}$/.test(reviewedCard))
      fail(400, "Review the exact approval and select its registered recipient.");
    return json(res, await deliverApprovalActivity(input, {
      // Only the snapshot waits longer; the projections and the dispatch after it
      // share a fresh window no longer than the original 30 s.
      exchange: (environmentId, requests) => t3SocketRequests(t3, sessionHeaders.cookie, environmentId,
        requests.map(request => request.snapshot ? { ...request, timeoutMs: FULL_SHELL_READ_TIMEOUT_MS } : request),
        { timeoutMs: SHELL_READ_TIMEOUT_MS, afterSnapshotTimeoutMs: SHELL_READ_TIMEOUT_MS }),
      readRoles: (environmentId) => activeBindings.all(environmentId),
    }));
  }
  if (route === "role/revoke-approvals") {
    const { expectedEnvironmentId, project, thread } = input || {};
    if (![expectedEnvironmentId, project, thread].every((id) => typeof id === "string" && id.trim()))
      fail(400, "Choose the exact registered Approvals binding.");
    if ((await descriptor(true)).environmentId !== expectedEnvironmentId)
      fail(409, "T3 environment changed before role revocation. Retry.");
    const revoked = db.prepare(`UPDATE bindings SET until=CURRENT_TIMESTAMP
      WHERE environment_id=? AND project=? AND thread=? AND lower(role)='approvals'
        AND approval_authority=1 AND until IS NULL`).run(expectedEnvironmentId, project, thread);
    // A VP that holds approval authority keeps its VP binding; revocation only clears the authority.
    const cleared = revoked.changes === 0 ? db.prepare(`UPDATE bindings SET approval_authority=0
      WHERE environment_id=? AND project=? AND thread=? AND lower(role)='vp'
        AND approval_authority=1 AND until IS NULL`).run(expectedEnvironmentId, project, thread).changes : 0;
    if (revoked.changes + cleared !== 1) fail(409, "The Approvals binding changed. Refresh Projects.");
    return json(res, { revoked: true });
  }
  if (route === "role") {
    const { project, thread } = input;
    if (typeof input.expectedEnvironmentId !== "string" || !input.expectedEnvironmentId.trim())
      fail(400, "The originating T3 environment is required.");
    const role = typeof input.role === "string" ? input.role.trim() : "";
    const registerApprovals = input.approvalAuthority === true;
    if (registerApprovals !== isApprovalsRole(role) || (registerApprovals && input.ifVacant))
      fail(400, "Use explicit Approvals registration for the environment-wide role.");
    if (input.ifVacant !== undefined && typeof input.ifVacant !== "boolean")
      fail(400, "Invalid role assignment mode.");
    if (
      ![project, role, thread].every(
        (s) => typeof s === "string" && s.trim().length && s.length < 200,
      )
    )
      fail(400, "Choose a role and a thread.");
    const roleSerial = ++roleRequestSerial;
    const roleKey = JSON.stringify([input.expectedEnvironmentId, project, role.toLowerCase()]);
    const environment = await descriptor(true);
    if (environment.environmentId !== input.expectedEnvironmentId)
      fail(409, "T3 environment changed before role assignment. Retry.");
    const { projection, shell: currentShell } = await readT3Shell(sessionHeaders.cookie, environment.environmentId, thread);
    const record = projection?.thread;
    if (!record || record.id !== thread || record.archivedAt || record.projectId !== project)
      fail(400, "Choose an active thread in this project.");
    if ((await descriptor(true)).environmentId !== environment.environmentId)
      fail(503, "T3 environment changed during role assignment. Retry.");
    if (!Array.isArray(currentShell.projects) || !Array.isArray(currentShell.threads))
      fail(503, "T3 project and thread identities are unavailable.");
    const projects = currentShell.projects.filter((item) => item.id === project);
    const threads = shellThreads(currentShell).filter((item) => item.id === thread);
    if (projects.length !== 1 || projects[0].archivedAt || threads.length !== 1 ||
        threads[0].archivedAt || threads[0].projectId !== project)
      fail(400, "Choose a unique active project and thread in that project.");
    db.exec("BEGIN IMMEDIATE");
    try {
      if (input.ifVacant && db.prepare(
        "SELECT 1 FROM bindings WHERE environment_id=? AND project=? AND lower(role)=lower(?) AND until IS NULL",
      ).get(environment.environmentId, project, role)) {
        db.exec("COMMIT");
        return json(res, { saved: false });
      }
      if (roleCommitted.get(roleKey) > roleSerial)
        fail(409, "A newer role assignment replaced this one.");
      const occupied = db
        .prepare(
          "SELECT project,role FROM bindings WHERE environment_id=? AND thread=? AND until IS NULL",
        )
        .get(environment.environmentId, thread);
      if (
        occupied &&
        (occupied.project !== project ||
          occupied.role.toLowerCase() !== role.toLowerCase())
      )
        fail(409, "This thread already fills another team role.");
      if (
        role.toLowerCase() === "vp" &&
        db
          .prepare(
            "SELECT 1 FROM bindings WHERE environment_id=? AND lower(role)='vp' AND project<>? AND until IS NULL",
          )
          .get(environment.environmentId, project)
      )
        fail(409, "A VP is already assigned in another project.");
      if (registerApprovals && db.prepare(`SELECT 1 FROM bindings WHERE environment_id=? AND
          approval_authority=1 AND project<>? AND until IS NULL`).get(environment.environmentId, project))
        fail(409, "Approvals is already assigned in another project.");
      db.prepare(
        "UPDATE bindings SET until=CURRENT_TIMESTAMP WHERE environment_id=? AND project=? AND lower(role)=lower(?) AND until IS NULL",
      ).run(environment.environmentId, project, role);
      db.prepare("INSERT INTO bindings(environment_id,project,role,thread,approval_authority) VALUES(?,?,?,?,?)").run(
        environment.environmentId,
        project,
        registerApprovals ? approvalsRole : role,
        thread,
        Number(registerApprovals),
      );
      db.exec("COMMIT");
      roleCommitted.set(roleKey, roleSerial);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return json(res, { saved: true });
  }
  if (route.startsWith("memory/")) {
    const op = route.slice(7);
    if (
      ![
        "search",
        "sessions",
        "session",
        "passage",
        "status",
        "projects",
      ].includes(op)
    )
      fail(404, "Unknown memory operation.");
    if (!process.env.SHEEP_RECALL_TOKEN)
      fail(503, "Sheep Recall is unconfigured.");
    const response = await fetch(new URL("/v1/" + op, recall), {
      method: "POST",
      headers: {
        authorization: "Bearer " + process.env.SHEEP_RECALL_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok)
      fail(
        response.status >= 500 ? 503 : 400,
        "Sheep Recall could not complete the request.",
      );
    return json(res, await response.json());
  }
  fail(404, "Unknown operation.");
}
function valid(req) {
  return (
    hosts.has(req.headers.host) &&
    req.url.startsWith("/") &&
    !req.url.startsWith("//") &&
    !req.url.includes("\\")
  );
}
function normalizeEtag(value) {
  let tag = String(value).trim();
  if (tag.slice(0, 2).toLowerCase() === "w/") tag = tag.slice(2).trim();
  return tag;
}
function isEtagChar(code) {
  return code === 0x21 || (code >= 0x23 && code <= 0x7e) || (code >= 0x80 && code <= 0xff);
}
function parseEtagList(header) {
  const s = String(header);
  const n = s.length;
  // A lone wildcard is only valid by itself.
  if (s.trim() === "*") return ["*"];
  const result = [];
  let i = 0;
  function skipOws() {
    while (i < n && (s[i] === " " || s[i] === "\t")) i++;
  }
  skipOws();
  if (i >= n) throw new Error("empty");
  while (true) {
    // Optional weak indicator, case-sensitive, with no gap before the quote.
    let weak = "";
    if (s.slice(i, i + 2) === "W/") {
      weak = "W/";
      i += 2;
    }
    if (i >= n || s[i] !== "\"") throw new Error("expected-quote");
    let j = i + 1;
    let opaque = "";
    while (j < n && s[j] !== "\"") {
      if (!isEtagChar(s.charCodeAt(j))) throw new Error("bad-etagc");
      opaque += s[j];
      j++;
    }
    if (j >= n) throw new Error("unterminated-quote");
    result.push(weak + '"' + opaque + '"');
    i = j + 1;
    skipOws();
    if (i >= n) break;
    // Tags must be comma-delimited; no adjacent tags.
    if (s[i] !== ",") throw new Error("expected-comma");
    i++;
    skipOws();
    if (i >= n) throw new Error("trailing-comma");
    // Wildcard cannot be mixed with a list.
    if (s[i] === "*") throw new Error("mixed-wildcard");
  }
  return result;
}

function etagMatches(ifNoneMatch, etag) {
  try {
    const target = normalizeEtag(etag);
    const tags = parseEtagList(ifNoneMatch);
    for (const tag of tags) {
      if (tag === "*") return true;
      if (normalizeEtag(tag) === target) return true;
    }
    return false;
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (!valid(req)) fail(400, "Unknown desk address.");
    const pathname = new URL(req.url, local).pathname;
    if (pathname === "/desk") {
      res.writeHead(302, { location: "/desk/" });
      return res.end();
    }
    if (!pathname.startsWith("/desk/")) {
      const documentRequest = pathname === "/" || /^\/[\w-]+\/[\w-]+\/?$/.test(pathname) || req.headers.accept?.includes("text/html");
      if (!documentRequest) return proxyWorkspace(req, res, t3, null);
      const observation = ++observationSerial;
      let before;
      try { before = await descriptor(); }
      catch { return proxyWorkspace(req, res, t3, null); }
      if (res.destroyed || res.writableEnded || req.aborted) return;
      const revision = observeEnvironment(observation, before.environmentId);
      return proxyWorkspace(req, res, t3, before.environmentId, async () => {
        try {
          const after = await descriptor();
          if (res.destroyed || res.writableEnded || req.aborted) return false;
          const currentRevision = observeEnvironment(observation, after.environmentId);
          return revision !== null && before.environmentId === after.environmentId &&
            currentRevision === revision;
        } catch { return false; }
      });
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    if (pathname.startsWith(DASHBOARD_PREFIX + "/")) {
      // Only the literal prefix: a normalized alias never reaches the relay.
      if (!req.url.startsWith(DASHBOARD_PREFIX + "/")) fail(404, "Page unavailable.");
      return await goModelDashboardRoute(req, res, req.url.slice(DASHBOARD_PREFIX.length));
    }
    if (pathname.startsWith("/desk/play/"))
      return await api(req, res, "play/runtime/" + pathname.slice("/desk/play/".length));
    if (pathname.startsWith("/desk/api/"))
      return await api(req, res, pathname.slice(10));
    const name = pathname.slice(6) || "index.html";
    if (req.method !== "GET" || !assets.has(name))
      fail(404, "Page unavailable.");
    const warmAsset = /\.(?:js|css)$/.test(name);
    if (warmAsset) {
      res.setHeader("Cache-Control", "private, no-cache");
      const etag = assetEtags.get(name);
      if (etag) res.setHeader("ETag", etag);
      const ifNoneMatch = req.headers["if-none-match"];
      if (etag && ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
        res.statusCode = 304;
        res.end();
        return;
      }
    }
    res.setHeader(
      "Content-Type",
      name.endsWith(".js")
        ? "text/javascript"
        : name.endsWith(".css")
          ? "text/css"
          : "text/html; charset=utf-8",
    );
    res.end(assets.get(name));
  } catch (error) {
    res.statusCode = error.status || 503;
    json(res, { error: error.status ? error.message : "Service unavailable." });
  }
});
const upgradedConnections = new Set();
server.on("upgrade", (req, socket, head) => {
  if (
    !valid(req) ||
    req.headers.upgrade?.toLowerCase() !== "websocket" ||
    !origins.has(req.headers.origin)
  )
    return socket.destroy();
  const connection = proxyUpgrade(req, socket, head, t3);
  upgradedConnections.add(connection);
  socket.once("close", () => upgradedConnections.delete(connection));
});
server.on("close", () => {
  poolradProgress.stop();
  antigravityLifetime.abort();
  warmBootstrap?.stop();
  warmBootstrapAlerts?.stop();
  tmpConsumers.stop();
  playSaveStore?.close();
});
let shuttingDown = false;
let shutdownTimer;
const finishShutdown = () => {
  clearTimeout(shutdownTimer);
  process.exitCode = 0;
};
const forceShutdown = () => {
  for (const connection of upgradedConnections) connection.close();
  upgradedConnections.clear();
  server.closeAllConnections();
};
const shutdown = () => {
  if (shuttingDown) {
    forceShutdown();
    return;
  }
  shuttingDown = true;
  const lastResortShutdownTimer = setTimeout(() => process.exit(0), 8_000);
  lastResortShutdownTimer.unref();
  poolradProgress.stop();
  for (const connection of upgradedConnections) connection.close();
  upgradedConnections.clear();
  server.close(finishShutdown);
  server.closeIdleConnections();
  shutdownTimer = setTimeout(() => {
    forceShutdown();
  }, 5_000);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
server.listen(port, "127.0.0.1", () => {
  warmBootstrap?.start();
  void playStatus.refresh();
  tmpConsumers.start();
  scheduleBootstrapTimingCheckpoint(bootstrapTiming);
});
