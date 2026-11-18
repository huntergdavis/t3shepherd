// Produce only the rows consumed by Sheep Recall's existing OpenCode SQLite reader.
import { DatabaseSync } from "node:sqlite";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export async function opencodeSource(input, directory, sessionId) {
  if (!/^ses_[a-zA-Z0-9_-]{1,130}$/.test(sessionId)) return;
  try {
    await stat(input);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, sessionId + ".db");
  const temp = file + "." + randomUUID();
  const source = new DatabaseSync(input, { readOnly: true });
  let dest;
  try {
    source.exec("BEGIN");
    const session = source
      .prepare(
        "SELECT id,title,directory,time_created,time_updated FROM session WHERE id=?",
      )
      .get(sessionId);
    if (!session) return;
    const changes = (table) =>
      source
        .prepare(
          `SELECT count(*) AS n,max(time_updated) AS last FROM ${table} WHERE session_id=?`,
        )
        .get(sessionId);
    const signature = JSON.stringify([
      session,
      changes("message"),
      changes("part"),
    ]);
    let previous;
    try {
      previous = new DatabaseSync(file, { readOnly: true });
    } catch (error) {
      if (error.errcode !== 14) throw error;
    }
    if (previous) {
      try {
        if (
          previous.prepare("SELECT signature FROM snapshot").get()
            ?.signature === signature
        )
          return file;
      } finally {
        previous.close();
      }
    }
    dest = new DatabaseSync(temp);
    await chmod(temp, 0o600);
    dest.exec(`BEGIN;
      CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT,directory TEXT,time_created INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,time_created INTEGER,data TEXT);
      CREATE TABLE snapshot(signature TEXT);`);
    dest
      .prepare("INSERT INTO session VALUES(?,?,?,?)")
      .run(session.id, session.title, session.directory, session.time_created);
    const messages = dest.prepare("INSERT INTO message VALUES(?,?,?,?)");
    for (const row of source
      .prepare(
        "SELECT id,session_id,time_created,data FROM message WHERE session_id=?",
      )
      .iterate(sessionId))
      messages.run(row.id, row.session_id, row.time_created, row.data);
    const parts = dest.prepare("INSERT INTO part VALUES(?,?,?,?)");
    for (const row of source
      .prepare(
        "SELECT p.id,p.message_id,p.time_created,p.data FROM part p JOIN message m ON m.id=p.message_id WHERE m.session_id=? AND p.session_id=?",
      )
      .iterate(sessionId, sessionId))
      parts.run(row.id, row.message_id, row.time_created, row.data);
    dest.prepare("INSERT INTO snapshot VALUES(?)").run(signature);
    dest.exec("COMMIT");
    dest.close();
    dest = null;
    await rename(temp, file);
    return file;
  } finally {
    dest?.close();
    source.close();
    await rm(temp, { force: true });
  }
}
