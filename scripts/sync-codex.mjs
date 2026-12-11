// Only ingest transcripts named by this pilot T3 environment. DS owns the rest of the fleet.
import {
  readdir,
  realpath,
  readFile,
  writeFile,
  rename,
  stat,
  mkdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { opencodeSource } from "../lib/opencode-source.mjs";
const codexRoot =
  process.env.T3_CODEX_SESSIONS || path.join(homedir(), ".codex/sessions");
const cacheDir =
  process.env.DESK_DATA || path.join(homedir(), ".local/share/t3shepard/desk");
const marker = path.join(cacheDir, "codex-sources.json");
export async function request(url, options, timeoutMs) {
  const opts = { ...(options || {}) };
  const ms =
    timeoutMs != null
      ? timeoutMs
      : opts.timeoutMs != null
        ? opts.timeoutMs
        : 15000;
  delete opts.timeoutMs;
  const r = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(ms),
  });
  if (!r.ok)
    throw new Error(
      "Session sync received HTTP " +
        r.status +
        " from " +
        new URL(url).pathname,
    );
  return r.json();
}
export function t3(route, timeoutMsOrOptions = 15000) {
  let timeoutMs = 15000;
  if (typeof timeoutMsOrOptions === "number") {
    timeoutMs = timeoutMsOrOptions;
  } else if (timeoutMsOrOptions && typeof timeoutMsOrOptions === "object") {
    timeoutMs =
      timeoutMsOrOptions.timeoutMs != null
        ? timeoutMsOrOptions.timeoutMs
        : 15000;
  }
  return request(
    new URL(route, process.env.T3_URL || "http://127.0.0.1:3773"),
    {
      headers: {
        authorization: "Bearer " + process.env.T3_READER_TOKEN,
        "x-t3-orchestration-protocol": "2",
      },
    },
    timeoutMs,
  );
}
function recall(op, data) {
  return request(
    new URL("/v1/" + op, process.env.RECALL_URL || "http://127.0.0.1:7433"),
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + process.env.SHEEP_RECALL_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify(data),
    },
  );
}
async function locateCodex(id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f-]{17}$/i.test(id)) return;
  const ms = parseInt(id.replaceAll("-", "").slice(0, 12), 16);
  for (const delta of [0, -1, 1]) {
    const day = new Date(ms + delta * 86400000)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "/");
    const dir = path.join(codexRoot, day);
    let names;
    try {
      names = await readdir(dir);
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
    const name = names.find((n) => n.endsWith("-" + id + ".jsonl"));
    if (name) return path.join(dir, name);
  }
}
const claudeRoot =
  process.env.T3_CLAUDE_PROJECTS || path.join(homedir(), ".claude/projects");
const piRoot =
  process.env.T3_PI_SESSIONS || path.join(homedir(), ".pi/agent/sessions");
async function insideRoot(root, file) {
  if (!file || !path.isAbsolute(file) || path.extname(file) !== ".jsonl")
    return;
  try {
    const base = await realpath(root);
    const target = await realpath(file);
    if (target.startsWith(base + path.sep) && (await stat(target)).isFile())
      return target;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
}
async function transcript(ref, cwd) {
  const id = ref.nativeId;
  if (ref.driver === "codex")
    return insideRoot(codexRoot, await locateCodex(id));
  if (ref.driver === "pi") return insideRoot(piRoot, id);
  if (ref.driver === "opencode")
    return opencodeSource(
      process.env.T3_OPENCODE_DB ||
        path.join(homedir(), ".local/share/opencode/opencode.db"),
      path.join(cacheDir, "opencode-sessions"),
      id,
    );
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
  if (cwd) {
    const direct = await insideRoot(
      claudeRoot,
      path.join(claudeRoot, cwd.replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl"),
    );
    if (direct) return direct;
  }
  // Claude can keep a resumed session under its original project directory.
  let dirs;
  try {
    dirs = await readdir(claudeRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const dir of dirs.filter((d) => d.isDirectory())) {
    const match = await insideRoot(
      claudeRoot,
      path.join(claudeRoot, dir.name, id + ".jsonl"),
    );
    if (match) return match;
  }
}
await mkdir(cacheDir, { recursive: true, mode: 0o700 });
let cache = {};
try {
  cache = JSON.parse(await readFile(marker, "utf8"));
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
const shell = await t3("/api/orchestration/shell", 120000);
const projects = new Map(shell.projects.map((p) => [p.id, p]));
let accepted = 0;
for (const thread of [...shell.threads, ...shell.archivedThreads]) {
  if (!thread.latestRunId) continue;
  const detail = await t3(
    "/api/orchestration/threads/" + encodeURIComponent(thread.id) + "/bounded",
  );
  for (const provider of detail.projection.providerThreads) {
    const ref = provider.nativeThreadRef;
    const harness = {
      codex: "codex",
      claudeAgent: "claude",
      pi: "pi",
      opencode: "opencode",
    }[ref?.driver];
    if (!harness || typeof ref.nativeId !== "string") continue;
    const project = projects.get(thread.projectId);
    const file = await transcript(
      ref,
      thread.worktreePath || project?.workspaceRoot,
    );
    if (!file) {
      console.warn(
        harness + " transcript unavailable for T3 thread " + thread.id,
      );
      continue;
    }
    const info = await stat(file),
      signature = info.size + ":" + info.mtimeMs;
    if (cache[file] === signature) continue;
    await recall("ingest", {
      path: file,
      harness,
      project: project?.title || thread.projectId,
    });
    cache[file] = signature;
    await writeFile(marker + ".new", JSON.stringify(cache), { mode: 0o600 });
    await rename(marker + ".new", marker);
    accepted++;
  }
}
console.log("Native transcripts accepted for ingestion: " + accepted);
