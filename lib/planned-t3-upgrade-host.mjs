// Host adapters for the planned T3 restart's upgrade mode (#594). Effects: systemctl --user
// stop/start/restart/kill of the CONFIGURED unit, a full copy of T3's userdata into a new backup
// directory, an atomic repoint of the configured live link, and on rollback a restore of that copy.
// Nothing here prints or stores the environment.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, readlink, rename, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const databaseFiles = ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"];
// Backed up: only what the server needs (VP disk rule, 2026-12-26). Logs, caches,
// usage-scan-cache*, server-browser, worktrees and everything else are not copied.
export const backupAllowlist = Object.freeze([...databaseFiles, "settings.json", "secrets", "server-owner.sqlite",
  "server-owner.sqlite-journal", "relay-clients", "model-manifest.json", "keybindings.json"]);
// Provider data: providers/<driver>/<instance>/ holds T3's own provider files (config/,
// t3-runtime-modes.json), which are backed up, and the provider CLI's own profile (antigravity-acp/:
// its OAuth token, conversations, brain, binaries; usage-home/), which the provider CLI writes, not
// the T3 server. Those are not backed up: restoring them would roll back a rotated OAuth token and the
// CLI's own conversations, and they are 1.2 GB.
export const providerProfileDirs = Object.freeze(["antigravity-acp", "usage-home"]);
const smallFileBytes = 64 * 2 ** 20;

export function command(file, args, { run = execFile, timeoutMs = 180_000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    run(file, args, { timeout: timeoutMs, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout) =>
      error ? reject(Object.assign(new Error(file.split("/").pop() + " " + args[0] + " failed"), { code: error.code })) : resolvePromise(String(stdout ?? "").trim()));
  });
}
export const unitCommand = (verb, unit, run) => command("systemctl", ["--user", verb, unit], { run });
export async function unitMainPid(unit, run) {
  return Number(await command("systemctl", ["--user", "show", unit, "-p", "MainPID", "--value"], { run }).catch(() => "-1"));
}

export async function runtimeVersion(runtimeDir, run) {
  return command(join(runtimeDir, "t3"), ["--version"], { run, timeoutMs: 60_000 });
}

// Read-only schema state of a database, to tell whether a new version migrated it: user_version,
// schema_version (the schema cookie) and the applied migrations (T3's effect_sql_migrations).
export function readSchemaState(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const userVersion = db.prepare("PRAGMA user_version").get().user_version;
    const schemaVersion = db.prepare("PRAGMA schema_version").get().schema_version;
    const hasTable = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'").get();
    const migrations = hasTable ? db.prepare("SELECT migration_id AS id FROM effect_sql_migrations ORDER BY migration_id").all().map(row => row.id) : null;
    return { userVersion, schemaVersion, migrations };
  } finally { db.close(); }
}

export function migrationSummary(before, after) {
  if (!before || !after) return { known: false };
  const added = before.migrations && after.migrations ? after.migrations.filter(id => !before.migrations.includes(id)) : null;
  const migrated = before.userVersion !== after.userVersion || before.schemaVersion !== after.schemaVersion || Boolean(added?.length);
  return { known: true, migrated, before: { userVersion: before.userVersion, schemaVersion: before.schemaVersion, migrations: before.migrations?.length ?? null },
    after: { userVersion: after.userVersion, schemaVersion: after.schemaVersion, migrations: after.migrations?.length ?? null }, added };
}

// Adds fields to the backup manifest (atomic replace).
export async function updateManifest(manifestPath, fields) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const temporary = manifestPath + ".tmp-" + process.pid;
  await writeFile(temporary, JSON.stringify({ ...manifest, ...fields }, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, manifestPath);
}

// PRAGMA quick_check of the backup copy at low priority, never the live database. The result is
// written to quick_check.json beside the manifest.
export async function quickCheckBackup(manifestPath, { script, run = execFile, timeoutMs = 60 * 60_000, node = process.execPath } = {}) {
  const db = join(dirname(manifestPath), "userdata", "statev2.sqlite");
  const result = await new Promise(resolvePromise => {
    run("nice", ["-n", "19", "ionice", "-c", "3", node, script, db], { timeout: timeoutMs, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        try { resolvePromise(JSON.parse(String(stdout).trim().split("\n").pop())); }
        catch { resolvePromise({ ok: false, result: error?.killed ? "not finished within " + Math.round(timeoutMs / 60_000) + " min" : "could not run", ms: 0 }); }
      });
  });
  await writeFile(join(dirname(manifestPath), "quick_check.json"), JSON.stringify({ ...result, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  return result;
}

export function liveThreadCount(t3Home) {
  const db = new DatabaseSync(join(t3Home, "userdata", "statev2.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare("SELECT COUNT(*) AS n FROM orchestration_v2_projection_threads WHERE archived_at IS NULL AND deleted_at IS NULL").get().n;
  } finally { db.close(); }
}

// Every regular file below `root` (symlinks recorded, not followed), as relative paths.
export async function walk(root, base = root, out = []) {
  const info = await lstat(root);
  if (info.isDirectory()) for (const name of (await readdir(root)).sort()) await walk(join(root, name), base, out);
  else out.push({ path: relative(base, root), size: info.isFile() ? info.size : 0, kind: info.isFile() ? "file" : info.isSymbolicLink() ? "link" : "other" });
  return out;
}

// The relative paths to back up that exist: the allowlist plus T3's own provider files.
export async function backupEntries(userdata) {
  const present = new Set(await readdir(userdata));
  const entries = backupAllowlist.filter(name => present.has(name));
  if (present.has("providers")) {
    for (const driver of (await readdir(join(userdata, "providers"))).sort())
      for (const instance of (await readdir(join(userdata, "providers", driver)).catch(() => [])).sort())
        for (const name of (await readdir(join(userdata, "providers", driver, instance)).catch(() => [])).sort())
          if (!providerProfileDirs.includes(name)) entries.push(join("providers", driver, instance, name));
  }
  return entries;
}

export async function freeBytes(path) {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    try { const info = await statfs(dir); return info.bavail * info.bsize; } catch (error) { if (dir === dirname(dir)) throw error; }
  }
}

export const inside = (child, parent) => { const rel = relative(resolve(parent), resolve(child)); return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep)); };

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function sqliteHeader(path) {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(100);
    await handle.read(buffer, 0, 100, 0);
    return { magic: buffer.subarray(0, 16).toString("latin1"), schemaCookie: buffer.readUInt32BE(40) };
  } finally { await handle.close(); }
}

// Waits until the unit has no main process and no process holds the database files.
export async function stopUnit({ unit, userdata, run, now = Date.now, sleep, waitMs = 3 * 60_000, holders }) {
  await unitCommand("stop", unit, run);
  const deadline = now() + waitMs;
  const held = holders ?? (async () => {
    const files = databaseFiles.map(name => join(userdata, name));
    // fuser exits 0 when some process uses one of the files, 1 when none does.
    return command("fuser", files, { run, timeoutMs: 30_000 }).then(() => true, error => error.code !== 1);
  });
  for (;;) {
    const pid = await unitMainPid(unit, run);
    if (pid === 0 && !(await held())) return;
    if (now() >= deadline) throw new Error("T3 still running or the database still open after " + Math.round(waitMs / 60_000) + " min");
    await sleep(2_000);
  }
}

function copy(source, target, run) {
  return command("cp", ["-a", "--reflink=auto", source, target], { run, timeoutMs: 60 * 60_000 });
}

// Copies the stopped userdata (all but the excluded entries) and verifies it; returns the manifest.
export async function makeBackup({ t3Home, backupDir, oldTarget, oldVersion, newRuntime, newVersion, threadCount, unit, link, run, now = Date.now }) {
  const userdata = join(t3Home, "userdata");
  const startedMs = now();
  await mkdir(dirname(backupDir), { recursive: true, mode: 0o700 });
  await mkdir(backupDir, { mode: 0o700 });
  const target = join(backupDir, "userdata");
  await mkdir(target, { mode: 0o700 });
  try {
    const entries = await backupEntries(userdata);
    for (const name of entries) {
      await mkdir(dirname(join(target, name)), { recursive: true, mode: 0o700 });
      await copy(join(userdata, name), join(target, name), run);
    }
    const files = [];
    for (const name of entries) files.push(...await walk(join(userdata, name), userdata));
    let bytes = 0;
    for (const file of files) {
      const copied = await lstat(join(target, file.path));
      if ((file.kind === "file") !== copied.isFile() || (file.kind === "file" && copied.size !== file.size))
        throw new Error("copy differs: " + file.path);
      bytes += file.size;
      if (file.kind === "file" && file.size <= smallFileBytes && !databaseFiles.includes(file.path)) file.sha256 = await sha256(join(target, file.path));
    }
    if (entries.includes("statev2.sqlite")) {
      const [original, copied] = await Promise.all([sqliteHeader(join(userdata, "statev2.sqlite")), sqliteHeader(join(target, "statev2.sqlite"))]);
      if (copied.magic !== "SQLite format 3\0" || copied.schemaCookie !== original.schemaCookie) throw new Error("database header check failed");
    }
    const manifest = { version: 1, complete: true, createdAt: new Date(startedMs).toISOString(), unit, link, t3Home, oldTarget, oldVersion,
      newRuntime, newVersion, threadCount, entries, files, bytes, durationMs: now() - startedMs };
    const manifestPath = join(backupDir, "manifest.json");
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    return { bytes, durationMs: manifest.durationMs, manifestPath };
  } catch (error) {
    // A partial copy is useless and takes space: remove only the directory this run created.
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function switchLink(link, target) {
  const temporary = link + ".upgrade-" + process.pid;
  await rm(temporary, { force: true });
  await symlink(target, temporary);
  await rename(temporary, link);
}

export async function readManifest(path) {
  const manifest = JSON.parse(await readFile(path, "utf8"));
  if (manifest?.version !== 1 || manifest.complete !== true || !Array.isArray(manifest.entries) || !Array.isArray(manifest.files) ||
      typeof manifest.oldTarget !== "string" || typeof manifest.t3Home !== "string" || typeof manifest.link !== "string" || typeof manifest.unit !== "string")
    throw new Error("manifest not recognized");
  return manifest;
}

// The newest complete manifest under the backup root (directories are UTC stamps).
export async function latestManifest(root) {
  for (const name of (await readdir(root)).sort().reverse()) {
    const path = join(root, name, "manifest.json");
    try { await readManifest(path); return path; } catch { /* incomplete or not a backup */ }
  }
  throw new Error("no complete backup manifest under " + root);
}

// Rollback: stop (kill if needed), old link, restore every backed-up entry, verify, start.
export async function restoreBackup(manifestPath, { run, now = Date.now, sleep, waitMs = 3 * 60_000, holders } = {}) {
  const manifest = await readManifest(manifestPath);
  const userdata = join(manifest.t3Home, "userdata"), source = join(dirname(manifestPath), "userdata");
  try { await stopUnit({ unit: manifest.unit, userdata, run, now, sleep, waitMs, holders }); }
  catch {
    await unitCommand("kill", manifest.unit, run).catch(() => {});
    await command("systemctl", ["--user", "kill", "-s", "KILL", manifest.unit], { run }).catch(() => {});
    await stopUnit({ unit: manifest.unit, userdata, run, now, sleep, waitMs: 60_000, holders });
  }
  await switchLink(manifest.link, manifest.oldTarget);
  for (const name of databaseFiles) await rm(join(userdata, name), { force: true });
  // Only the entries this job backed up are replaced; nothing else is deleted.
  for (const name of manifest.entries) {
    await rm(join(userdata, name), { recursive: true, force: true });
    await mkdir(dirname(join(userdata, name)), { recursive: true });
    await copy(join(source, name), join(userdata, name), run);
  }
  for (const file of manifest.files) {
    const restored = await lstat(join(userdata, file.path));
    if (file.kind === "file" && restored.size !== file.size) throw new Error("restore differs: " + file.path);
    if (file.sha256 && await sha256(join(userdata, file.path)) !== file.sha256) throw new Error("restore checksum differs: " + file.path);
  }
  await unitCommand("start", manifest.unit, run);
  return manifest;
}

// A FREE model only: "<provider>/<id>" must be in Pi's models-store.json with every cost at 0.
export async function isFreeModel(slug, storePath, readText = readFile) {
  const [provider, ...rest] = String(slug).split("/");
  const id = rest.join("/");
  if (!provider || !id) return false;
  const store = JSON.parse(await readText(storePath, "utf8"));
  const model = (store?.[provider]?.models ?? []).find(entry => entry?.id === id);
  const cost = model?.cost;
  return Boolean(cost) && ["input", "output", "cacheRead", "cacheWrite"].every(key => cost[key] === 0);
}

// One MCP call through the t3shepherd teams server (scripts/team-mcp.mjs), the way the job resolves
// the VP: team_directory must answer a well-formed list (it reads the T3 descriptor). Resolves to
// the number of rows.
export function teamDirectoryCall({ script, deskData, t3Url, node = process.execPath, timeoutMs = 20_000 }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(node, [script], { stdio: ["pipe", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin", DESK_DATA: deskData, ...(t3Url ? { T3_URL: t3Url } : {}) } });
    let output = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("team_directory timed out")); }, timeoutMs);
    child.stdout.on("data", chunk => { output += chunk; if (output.length > 256 * 1024) child.kill("SIGKILL"); });
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(output.split("\n").find(line => line.trim()) ?? "");
        if (reply.error || reply.result?.isError) throw new Error("team_directory returned an error");
        const rows = JSON.parse(reply.result.content[0].text);
        if (!Array.isArray(rows)) throw new Error("team_directory answer not a list");
        resolvePromise(rows.length);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "team_directory", arguments: { role: "VP" } } }) + "\n");
  });
}

// One Pi session: a disposable thread on the configured provider/model, waited for. The CLI has
// no archive command, so the thread stays, titled "[planned-restart smoke]".
export function piSmoke({ cli, cliHome, project, provider, model, run = execFile, at = new Date() }) {
  const args = ["thread", "start", ...(cliHome ? ["--base-dir", cliHome] : []), "--provider", provider, "--model", model,
    "--title", "[planned-restart smoke] " + at.toISOString(), "--wait", project, "Reply with the single word OK."];
  return command(cli, args, { run, timeoutMs: 5 * 60_000 }).then(() => true);
}

export { spawn };
