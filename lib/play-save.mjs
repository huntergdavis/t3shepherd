import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const playSaveLimit = 32 * 1024 * 1024;
const uploadTimeoutMs = 15_000;
const identityPattern = /^[0-9a-f]{64}$/;
const revisionPattern = /^"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"$/;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function openDosFileSaveStore(deskData, identity) {
  return openPlaySaveStore(deskData, identity, undefined, "jsdos-dos-files.db");
}

export function openPlaySaveStore(deskData, identity, openDatabase = filename => new DatabaseSync(filename),
  name = "quick-save.db") {
  if (!identityPattern.test(identity)) throw new Error("Invalid Play save identity.");
  const directory = join(deskData, "play");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const scope = lstatSync(directory);
  if (!scope.isDirectory() || scope.uid !== process.getuid() || (scope.mode & 0o077))
    throw new Error("Play save directory must be private and owned by the desk.");
  const filename = join(directory, name);
  const fd = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid() || (file.mode & 0o077))
      throw new Error("Play save database must be a private regular file.");
  } finally { closeSync(fd); }
  const db = openDatabase(filename);
  try {
    // EXTRA syncs the directory after the DELETE journal is unlinked,
    // so the commit acknowledgement includes that filesystem step.
    db.exec(`PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=EXTRA;
      CREATE TABLE IF NOT EXISTS quick_saves (
        identity TEXT PRIMARY KEY, revision TEXT NOT NULL, snapshot BLOB NOT NULL
      )`);
    const meta = db.prepare("SELECT revision, length(snapshot) AS bytes FROM quick_saves WHERE identity=?");
    const load = db.prepare("SELECT revision, snapshot FROM quick_saves WHERE identity=?");
    const insert = db.prepare(`INSERT INTO quick_saves(identity, revision, snapshot) VALUES (?, ?, ?)
      ON CONFLICT(identity) DO NOTHING`);
    const replace = db.prepare("UPDATE quick_saves SET revision=?,snapshot=? WHERE identity=? AND revision=?");
    return {
      close: () => db.close(),
      metadata: () => meta.get(identity),
      load: () => load.get(identity),
      save(expected, snapshot) {
        if (!(snapshot instanceof Uint8Array) || !snapshot.byteLength || snapshot.byteLength > playSaveLimit)
          fail(400, "Invalid Play snapshot size.");
        const revision = '"' + randomUUID() + '"';
        const result = expected === null
          ? insert.run(identity, revision, snapshot)
          : replace.run(revision, snapshot, identity, expected);
        return result.changes === 1 ? revision : null;
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function readSnapshot(req, length) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  const deadline = setTimeout(() => req.destroy(), uploadTimeoutMs);
  try {
    for await (const chunk of req) {
      if (offset + chunk.length > length) fail(400, "Invalid Play snapshot length.");
      chunk.copy(buffer, offset);
      offset += chunk.length;
    }
    if (offset !== length || !req.complete || req.aborted) fail(400, "Incomplete Play snapshot.");
    return buffer;
  } finally { clearTimeout(deadline); }
}

export function playSaveRoute({ identity, store, origins, confirmOwner }) {
  let uploading = false;
  // The caller checks the desk owner session before entry.
  return async (req, res, sessionHeaders) => {
    if (req.method === "PUT" && !origins.has(req.headers.origin))
      fail(403, "Use the signed-in desk to save Play.");
    if (!store) fail(404, "Play quick saves are disabled.");
    if (req.headers["x-play-identity"] !== identity)
      fail(409, "Play runtime or media changed. Reload Play.");
    if (req.method === "GET" || req.method === "HEAD") {
      const save = req.method === "HEAD" ? store.metadata() : store.load();
      if (!save) fail(404, "No Play quick save.");
      res.setHeader("ETag", save.revision);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", save.bytes ?? save.snapshot.byteLength);
      return res.end(save.snapshot);
    }
    if (req.method !== "PUT") {
      res.setHeader("Allow", "GET, HEAD, PUT");
      fail(405, "Unsupported Play save method.");
    }
    if (req.headers["content-type"] !== "application/octet-stream")
      fail(415, "Use a binary Play snapshot.");
    const size = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(size) || size < 1) fail(400, "Specify the Play snapshot length.");
    if (size > playSaveLimit) fail(413, "Play snapshot exceeds the size limit.");
    const match = req.headers["if-match"], none = req.headers["if-none-match"];
    if (!((match && revisionPattern.test(match) && none === undefined) || (match === undefined && none === "*")))
      fail(428, "Specify which Play save may be replaced.");
    if (uploading) fail(409, "Another Play save is uploading. Try again.");
    uploading = true;
    try {
      const snapshot = await readSnapshot(req, size);
      await confirmOwner(sessionHeaders);
      if (req.aborted || res.destroyed) return;
      const revision = store.save(match ?? null, snapshot);
      if (!revision) fail(412, "The Play save changed. Load its latest version before saving.");
      res.setHeader("ETag", revision);
      res.statusCode = 204;
      res.end();
    } finally { uploading = false; }
  };
}
