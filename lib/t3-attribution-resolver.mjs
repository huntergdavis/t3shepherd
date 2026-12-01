import { isAbsolute, normalize, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { normalizeSlug } from "./gomodel-contract.mjs";

const unattributed = { project: "unattributed", role: "unassigned", ambiguous: false };
const maxCacheEntries = 512;
const liveThread = "t.deleted_at IS NULL AND t.archived_at IS NULL";
const liveProject = "p.deleted_at IS NULL AND p.archived_at IS NULL";

// T3 stores instance IDs in default_provider and runs.provider. Driver evidence
// comes from the provider thread owned by the same T3 thread and instance.
function providerThreadJoin(fromRun) {
  return `LEFT JOIN orchestration_v2_projection_provider_threads pt
    ON pt.provider_thread_id = ${fromRun ? "r.provider_thread_id" : "t.active_provider_thread_id"}
    AND pt.thread_id = t.thread_id AND pt.provider_instance_id = t.provider_instance_id`;
}

function matchingDriver(rows, provider) {
  if (!provider) return rows;
  if (!rows.some(row => row.driver === provider)) return [];
  // An unknown driver cannot prove a match, but can keep a known match ambiguous.
  return rows.filter(row => row.driver === null || row.driver === provider);
}

// A running row superseded by a newer executed run cannot identify current traffic.
const currentRun = `
  r.thread_id = t.thread_id AND r.status = 'running' AND r.completed_at IS NULL
  AND r.provider_instance_id = t.provider_instance_id
  AND (t.active_provider_thread_id IS NULL OR r.provider_thread_id IS NULL
       OR r.provider_thread_id = t.active_provider_thread_id)
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs newer
    WHERE newer.thread_id = r.thread_id AND newer.ordinal > r.ordinal
      AND newer.status <> 'queued'
  )`;

function readSqlite(filename, read) {
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 0 });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function identifier(value) {
  return typeof value === "string" && value.trim() === value && value.length > 0 && !value.includes("\0");
}

function absolutePath(value) {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0") ||
      value.split(sep).includes("..")) return null;
  const path = normalize(value);
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
}

function contains(root, cwd) {
  return cwd === root || cwd.startsWith(root.endsWith(sep) ? root : root + sep);
}

function slug(value) {
  try {
    return normalizeSlug(value);
  } catch {
    return null;
  }
}

function exactThreads(db, hints) {
  const { threadId, projectId, provider, providerInstanceId, providerThreadId, sessionId, runId } = hints;
  const needsRun = !!(providerThreadId || sessionId || runId);
  const conditions = [liveThread, liveProject];
  const parameters = [];
  const add = (condition, ...values) => {
    conditions.push(condition);
    parameters.push(...values);
  };

  if (threadId) add("t.thread_id = ?", threadId);
  if (projectId) add("t.project_id = ?", projectId);
  if (providerInstanceId) add("t.provider_instance_id = ?", providerInstanceId);
  if (runId) add("r.run_id = ?", runId);
  if (providerThreadId) add("r.provider_thread_id = ?", providerThreadId);
  if (sessionId) add("(r.provider_thread_id = ? OR pt.provider_session_id = ?)", sessionId, sessionId);

  const rows = db.prepare(`
    SELECT DISTINCT t.project_id AS project, t.thread_id AS thread${provider ? ", pt.driver" : ""}
    FROM orchestration_v2_projection_threads t
    JOIN projection_projects p ON p.project_id = t.project_id
    ${needsRun ? `JOIN orchestration_v2_projection_runs r ON ${currentRun}` : ""}
    ${provider || sessionId ? providerThreadJoin(needsRun) : ""}
    WHERE ${conditions.join(" AND ")}
  `).all(...parameters);
  return matchingDriver(rows, provider);
}

function cwdThreads(db, { cwd, projectId, provider, providerInstanceId }) {
  // Keep project selection and running-lane selection in one native read snapshot.
  db.exec("BEGIN");
  const worktreePath = "CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.worktreePath') END";
  const roots = db.prepare(`
    SELECT p.project_id AS project, p.workspace_root AS path
    FROM projection_projects p WHERE ${liveProject}
    UNION
    SELECT t.project_id AS project, ${worktreePath} AS path
    FROM orchestration_v2_projection_threads t
    JOIN projection_projects p ON p.project_id = t.project_id
    WHERE ${liveThread} AND ${liveProject} AND ${worktreePath} IS NOT NULL
  `).all();

  let longest = "";
  const projects = new Set();
  for (const row of roots) {
    const root = absolutePath(row.path);
    if (!root || root.length < longest.length || !contains(root, cwd)) continue;
    if (root.length > longest.length) projects.clear();
    longest = root;
    projects.add(row.project);
  }
  if (projects.size !== 1) return [];
  const [project] = projects;
  if (projectId && projectId !== project) return [];

  const rows = provider || providerInstanceId ? db.prepare(`
    SELECT DISTINCT t.project_id AS project, t.thread_id AS thread, pt.driver,
      CASE WHEN ${worktreePath} IS NULL THEN p.workspace_root ELSE ${worktreePath} END AS path
    FROM orchestration_v2_projection_threads t
    JOIN projection_projects p ON p.project_id = t.project_id
    JOIN orchestration_v2_projection_runs r ON ${currentRun}
    ${providerThreadJoin(true)}
    WHERE ${liveThread} AND t.project_id = ? AND json_valid(t.payload_json)
      AND (? IS NULL OR r.provider_instance_id = ?)
  `).all(project, providerInstanceId, providerInstanceId)
    .filter(row => absolutePath(row.path) === longest) : [];
  const lanes = matchingDriver(rows, provider);
  return lanes.length ? lanes : [{ project, thread: null }];
}

function attribute(candidates, bindings, fromCwd) {
  const projects = new Set(candidates.map(row => row.project));
  if (projects.size !== 1) return unattributed;
  const [projectId] = projects;
  const project = slug(projectId);
  if (!project || project === unattributed.project) return unattributed;

  const threads = new Set(candidates.map(row => row.thread));
  const roles = new Set(bindings
    .filter(row => row.project === projectId && threads.has(row.thread))
    .map(row => slug(row.role)).filter(Boolean));
  if (roles.size > 1 || threads.size > 1) return { project, role: "shared", ambiguous: true };
  if (roles.size === 1) return { project, role: [...roles][0], ambiguous: false };
  return fromCwd ? { project, role: "unassigned", ambiguous: false } : unattributed;
}

// Billing metadata only. The caller supplies the local environment and its database paths.
// provider is a driver name. providerInstanceId and the other ID hints match
// exact T3 projection IDs. Results use stable project IDs and registry role slugs.
// A cwd is a lexical absolute path.
export function createT3AttributionResolver({
  stateDbPath, registryDbPath, environmentId, ttlMs = 3000, now = () => performance.now(),
} = {}) {
  const stateFile = absolutePath(stateDbPath);
  const registryFile = absolutePath(registryDbPath);
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0;
  const cache = new Map();

  return function resolveAttribution(input = {}) {
    try {
      if (!stateFile || !registryFile || !identifier(environmentId) ||
          (input.environmentId !== undefined && input.environmentId !== environmentId)) return { ...unattributed };
      const hints = {};
      for (const key of ["projectId", "threadId", "provider", "providerInstanceId", "providerThreadId", "sessionId", "runId"]) {
        const value = input[key] ?? null;
        if (value !== null && !identifier(value)) return { ...unattributed };
        hints[key] = value;
      }
      const exact = !!(hints.threadId || hints.providerThreadId || hints.sessionId || hints.runId);
      // An explicit but contradictory identity must not silently fall back to cwd.
      if (!exact) {
        hints.cwd = absolutePath(input.cwd);
        if (!hints.cwd) return { ...unattributed };
      }

      const key = JSON.stringify(hints);
      const at = now();
      const cached = cache.get(key);
      if (cached && at < cached.expiresAt) return { ...cached.result };
      cache.delete(key);

      const candidates = readSqlite(stateFile, db => exact ? exactThreads(db, hints) : cwdThreads(db, hints));
      const bindings = candidates.length ? readSqlite(registryFile, db => db.prepare(`
        SELECT project, role, thread FROM bindings WHERE environment_id = ? AND until IS NULL
      `).all(environmentId)) : [];
      const result = attribute(candidates, bindings, !exact);
      if (ttl > 0) {
        if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value);
        cache.set(key, { result, expiresAt: at + ttl });
      }
      return { ...result };
    } catch {
      // Missing, locked or incompatible databases must never interrupt inference.
      return { ...unattributed };
    }
  };
}
