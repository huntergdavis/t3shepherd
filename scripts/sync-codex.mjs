// Only ingest transcripts named by this pilot T3 environment. DS owns the rest of the fleet.
import {
  readdir,
  readFile,
  writeFile,
  rename,
  stat,
  mkdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
const root =
  process.env.T3_CODEX_SESSIONS || path.join(homedir(), ".codex/sessions");
const cacheDir =
  process.env.DESK_DATA || path.join(homedir(), ".local/share/t3shepard/desk");
const marker = path.join(cacheDir, "codex-sources.json");
async function request(url, options) {
  const r = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15000),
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
function t3(route) {
  return request(
    new URL(route, process.env.T3_URL || "http://127.0.0.1:3773"),
    {
      headers: {
        authorization: "Bearer " + process.env.T3_READER_TOKEN,
        "x-t3-orchestration-protocol": "2",
      },
    },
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
async function locate(id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f-]{17}$/i.test(id)) return;
  const ms = parseInt(id.replaceAll("-", "").slice(0, 12), 16);
  for (const delta of [0, -1, 1]) {
    const day = new Date(ms + delta * 86400000)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "/");
    const dir = path.join(root, day);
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
await mkdir(cacheDir, { recursive: true, mode: 0o700 });
let cache = {};
try {
  cache = JSON.parse(await readFile(marker, "utf8"));
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
const shell = await t3("/api/orchestration/shell");
const projects = new Map(shell.projects.map((p) => [p.id, p.title]));
let accepted = 0;
for (const thread of [...shell.threads, ...shell.archivedThreads]) {
  if (!thread.latestRunId) continue;
  const detail = await t3(
    "/api/orchestration/threads/" + encodeURIComponent(thread.id) + "/bounded",
  );
  for (const provider of detail.projection.providerThreads) {
    const ref = provider.nativeThreadRef;
    if (ref?.driver !== "codex") continue;
    const file = await locate(ref.nativeId);
    if (!file) {
      console.warn("Codex transcript unavailable for T3 thread " + thread.id);
      continue;
    }
    const info = await stat(file),
      signature = info.size + ":" + info.mtimeMs;
    if (cache[file] === signature) continue;
    await recall("ingest", {
      path: file,
      harness: "codex",
      project: projects.get(thread.projectId) || thread.projectId,
    });
    cache[file] = signature;
    accepted++;
  }
}
await writeFile(marker + ".new", JSON.stringify(cache), { mode: 0o600 });
await rename(marker + ".new", marker);
console.log("Codex sources accepted for ingestion: " + accepted);
