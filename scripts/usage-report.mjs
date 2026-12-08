import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const metrics = ["input", "output", "cacheWrite", "cacheRead", "reasoning"];
const known = value => typeof value === "string" && value.trim() ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const instant = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const unique = values => [...new Set(values.filter(value => value != null))];
const one = values => {
  const distinct = unique(values);
  return distinct.length === 1 ? distinct[0] : null;
};
const providerOf = driver => driver === "claudeAgent" || driver === "claude" ? "claude" : driver === "codex" ? "codex" : null;
const contains = (root, cwd) => {
  const path = relative(root, cwd);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
};
const parse = line => {
  try { return JSON.parse(line); }
  catch { return null; }
};

async function readMetadata(path) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { return (await file.stat()).isFile() ? await file.readFile("utf8") : null; }
    finally { await file.close(); }
  } catch { return null; }
}

function query(path, sql) {
  try {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    try { return db.prepare(sql).all(); }
    finally { db.close(); }
  } catch { return []; }
}

async function discover(home, env, extraHomes) {
  const defaultT3 = join(home, ".local/share/t3shepard/t3");
  const statePaths = unique([
    env.T3_STATE_DB,
    ...unique([defaultT3, join(home, ".t3"), join(home, ".t3code"), env.T3CODE_HOME, ...extraHomes])
      .map(base => join(base, "userdata/statev2.sqlite")),
  ]).map(path => resolve(path));
  const roots = new Map();
  function add(provider, base, instance = null) {
    if (!known(base) || !isAbsolute(base)) return;
    const path = resolve(base, provider === "claude" ? "projects" : "sessions");
    const key = JSON.stringify([provider, path]);
    const entry = roots.get(key) ?? { provider, path, instances: [] };
    if (instance) entry.instances.push(instance);
    roots.set(key, entry);
  }
  add("claude", join(home, ".claude"));
  add("codex", join(home, ".codex"));
  add("claude", env.CLAUDE_CONFIG_DIR);
  add("codex", env.CODEX_HOME);

  const sessions = new Map();
  const projects = [];
  const desk = join(env.DESK_DATA || join(home, ".local/share/t3shepard/desk"), "roles.db");
  for (const state of statePaths) {
    const userdata = dirname(state);
    const base = dirname(userdata);
    const settings = parse(await readMetadata(join(userdata, "settings.json")));
    for (const [instance, config] of Object.entries(settings?.providerInstances ?? {})) {
      const provider = providerOf(config?.driver);
      if (!provider) continue;
      const name = provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
      for (const row of Array.isArray(config.environment) ? config.environment : []) {
        if (row?.name === name && !row.sensitive) add(provider, row.value, instance);
      }
      if (provider === "codex") add(provider, config.config?.homePath, instance);
    }
    projects.push(...query(state, "SELECT project_id AS project, workspace_root AS cwd FROM projection_projects"));
    projects.push(...query(state, `SELECT project_id AS project,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END AS cwd
        FROM orchestration_v2_projection_threads`));
    const environment = known((await readMetadata(join(userdata, "environment-id")))?.trim());
    const bindings = [...query(desk, "SELECT environment_id, project, thread, role FROM bindings WHERE until IS NULL"),
      ...query(join(base, "roles.sqlite"), "SELECT environment_id, project, thread, role FROM bindings WHERE until IS NULL")];
    const lanes = new Map();
    for (const row of bindings) {
      if (!environment || row.environment_id !== environment) continue;
      const key = JSON.stringify([row.project, row.thread]);
      const roles = lanes.get(key) ?? [];
      roles.push(row.role);
      lanes.set(key, roles);
    }
    for (const row of query(state, `SELECT pt.driver, pt.provider_thread_id, pt.provider_session_id,
        pt.provider_instance_id AS agent, pt.thread_id AS thread, t.project_id AS project
        FROM orchestration_v2_projection_provider_threads pt
        JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id`)) {
      const provider = providerOf(row.driver);
      if (!provider) continue;
      const entry = { project: row.project, thread: row.thread, agent: row.agent,
        role: one(lanes.get(JSON.stringify([row.project, row.thread])) ?? []) };
      for (const id of unique([row.provider_thread_id, row.provider_session_id])) {
        const key = JSON.stringify([provider, id]);
        const list = sessions.get(key) ?? [];
        list.push(entry);
        sessions.set(key, list);
      }
    }
  }
  return { roots: [...roots.values()], sessions, projects };
}

async function* logs(path) {
  try {
    if (!(await lstat(path)).isDirectory()) return;
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) yield* logs(child);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield child;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function* records(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) return;
    const lines = createInterface({ input: file.createReadStream({ autoClose: false }), crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        const row = parse(line);
        if (row && typeof row === "object") yield row;
      }
    } finally { lines.close(); }
  } finally { await file?.close(); }
}

function claudeUsage(value) {
  return { input: count(value.input_tokens), output: count(value.output_tokens),
    cacheWrite: count(value.cache_creation_input_tokens), cacheRead: count(value.cache_read_input_tokens),
    reasoning: null };
}

function codexUsage(value) {
  const input = count(value.input_tokens);
  const cacheRead = count(value.cached_input_tokens);
  return { input: input !== null && cacheRead !== null && input >= cacheRead ? input - cacheRead : null,
    output: count(value.output_tokens), cacheWrite: null, cacheRead, reasoning: count(value.reasoning_output_tokens) };
}

function absorbUsage(target, source) {
  for (const field of metrics) {
    if (source[field] !== null && (target[field] === null || source[field] > target[field])) target[field] = source[field];
  }
}

function combine(target, sample) {
  absorbUsage(target.usage, sample.usage);
  target.time = Math.min(target.time, sample.time);
  for (const field of ["session", "cwd", "model", "agent"]) target[field] ??= sample[field];
  target.instances = unique([...target.instances, ...sample.instances]);
}

function addClaude(samples, aliases, sample, ids) {
  const existing = unique(ids.map(id => aliases.get(id)));
  const target = existing[0] ?? { ...sample, ids: new Set() };
  if (!existing.length) samples.add(target);
  else combine(target, sample);
  for (const other of existing.slice(1)) {
    combine(target, other);
    for (const id of other.ids) target.ids.add(id);
    samples.delete(other);
  }
  for (const id of ids) target.ids.add(id);
  for (const id of target.ids) aliases.set(id, target);
}

async function collect(metadata) {
  const claude = new Set(), aliases = new Map(), codex = new Map();
  for (const { provider, path, instances } of metadata.roots) {
    for await (const filename of logs(path)) {
      let session = null, cwd = null, model = null, agent = null, scope = null;
      const fallback = basename(filename, ".jsonl");
      for await (const row of records(filename)) {
        const time = instant(row.timestamp);
        if (provider === "claude") {
          if (row.type !== "assistant" || !row.message?.usage || time === null) continue;
          const usage = claudeUsage(row.message.usage);
          if (metrics.every(field => usage[field] === null)) continue;
          const session = known(row.sessionId);
          const ids = [known(row.message.id), known(row.requestId)].flatMap((id, index) =>
            id ? [JSON.stringify([index, id])] : []);
          if (!ids.length) ids.push(JSON.stringify(["snapshot", session ?? fallback, time, usage]));
          addClaude(claude, aliases, { provider, session, cwd: known(row.cwd), model: known(row.message.model),
            agent: known(row.agentId), time, usage, instances }, ids);
          continue;
        }
        const payload = row.payload;
        if (row.type === "session_meta") {
          session = known(payload?.id) ?? session;
          cwd = known(payload?.cwd) ?? cwd;
          model = known(payload?.model) ?? model;
          const spawned = payload?.source?.subagent?.thread_spawn;
          agent = known(payload?.agent_nickname) ?? known(spawned?.agent_nickname) ??
            known(payload?.agent_role) ?? known(spawned?.agent_role) ?? agent;
        } else if (row.type === "turn_context") {
          cwd = known(payload?.cwd) ?? cwd;
          model = known(payload?.model) ?? model;
        } else if (row.type === "event_msg" && payload?.type === "token_count" && time !== null) {
          const info = payload.info;
          if (!info?.last_token_usage) continue;
          const usage = codexUsage(info.last_token_usage);
          if (metrics.every(field => usage[field] === null)) continue;
          scope ??= session ?? fallback;
          // Cumulative counters identify repeated snapshots only. They never contribute usage.
          const totals = info.total_token_usage;
          const signature = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens",
            "total_tokens"].map(field => count(totals?.[field]));
          const fingerprint = signature.some(value => value > 0) ? signature : [time, usage];
          const key = JSON.stringify([scope, fingerprint]);
          const sample = { provider, session, cwd, model, agent, time, usage, instances };
          if (codex.has(key)) combine(codex.get(key), sample);
          else codex.set(key, sample);
        }
      }
    }
  }
  return [...claude, ...codex.values()];
}

function attribution(metadata, sample) {
  const exact = metadata.sessions.get(JSON.stringify([sample.provider, sample.session])) ?? [];
  const project = one(exact.map(item => item.project));
  const thread = one(exact.map(item => item.thread));
  if (exact.length) return { project, thread: project ? thread : null,
    role: thread && project ? one(exact.map(item => item.role)) : null,
    agent: sample.agent ?? one(exact.map(item => item.agent)) ?? one(sample.instances) };

  let longest = 0;
  const projects = [];
  if (isAbsolute(sample.cwd ?? "")) {
    for (const row of metadata.projects) {
      if (!isAbsolute(row.cwd ?? "")) continue;
      const root = resolve(row.cwd);
      if (root.length < longest || !contains(root, sample.cwd)) continue;
      if (root.length > longest) projects.length = 0;
      longest = root.length;
      projects.push(row.project);
    }
  }
  return { project: one(projects), thread: null, role: null, agent: sample.agent ?? one(sample.instances) };
}

async function report({ home, env, t3Homes, bucket }) {
  const metadata = await discover(home, env, t3Homes);
  const rows = new Map();
  const duration = bucket === "hour" ? 3_600_000 : 86_400_000;
  for (const sample of await collect(metadata)) {
    const start = new Date(Math.floor(sample.time / duration) * duration).toISOString();
    const dimensions = { start, provider: sample.provider, model: sample.model, ...attribution(metadata, sample) };
    const key = JSON.stringify(dimensions);
    const row = rows.get(key) ?? { ...dimensions, events: 0, ...Object.fromEntries(metrics.map(field => [field, null])) };
    row.events++;
    for (const field of metrics) {
      if (sample.usage[field] !== null) row[field] = (row[field] ?? 0) + sample.usage[field];
    }
    rows.set(key, row);
  }
  return [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
}

try {
  const { values } = parseArgs({ options: {
    json: { type: "boolean" }, bucket: { type: "string", default: "day" },
    "t3-home": { type: "string", multiple: true, default: [] }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: scripts/usage-report [--bucket hour|day] [--json] [--t3-home PATH]");
    console.log("Buckets use UTC. Omitted or unresolved fields appear as unknown (JSON null).");
    console.log("Input is uncached. Cache writes and reads are separate. Reasoning is a subset of output.");
  } else {
    if (!["hour", "day"].includes(values.bucket)) throw new Error("invalid bucket");
    const rows = await report({ home: homedir(), env: process.env, t3Homes: values["t3-home"], bucket: values.bucket });
    if (values.json) console.log(JSON.stringify(rows, null, 2));
    else if (rows.length) console.table(rows.map(row => Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, value ?? "unknown"]))));
    else console.log("No local provider usage found.");
  }
} catch {
  console.error("Usage report failed. Check usage-log readability or run scripts/usage-report --help.");
  process.exitCode = 1;
}
