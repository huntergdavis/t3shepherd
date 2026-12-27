#!/usr/bin/env node
// Backup integrity check for the planned-restart upgrade (#594): `PRAGMA quick_check` on the
// BACKUP COPY of statev2.sqlite, never the live database. Opened read-only and immutable, so SQLite
// writes nothing (no -shm, no lock) and the copy stays byte-identical for a restore. Run at low
// priority (nice 19, ionice idle) after the new T3 is up. Prints one JSON line
// {"ok":bool,"result":"ok"|first problems,"ms":n}; exit 0 ok, 1 not ok, 2 could not run.
import { DatabaseSync } from "node:sqlite";
import { isAbsolute } from "node:path";

const path = process.argv[2];
if (!path || !isAbsolute(path) || /[?#]/.test(path)) {
  console.log(JSON.stringify({ ok: false, result: "usage: t3-backup-quickcheck.mjs /abs/path/statev2.sqlite", ms: 0 }));
  process.exit(2);
}
const started = Date.now();
try {
  const db = new DatabaseSync("file:" + path + "?immutable=1", { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA quick_check(20)").all().map(row => String(row.quick_check));
    const ok = rows.length === 1 && rows[0] === "ok";
    console.log(JSON.stringify({ ok, result: ok ? "ok" : rows.join("; ").slice(0, 2000), ms: Date.now() - started }));
    process.exitCode = ok ? 0 : 1;
  } finally { db.close(); }
} catch (error) {
  console.log(JSON.stringify({ ok: false, result: "could not run: " + String(error?.message).slice(0, 200), ms: Date.now() - started }));
  process.exitCode = 2;
}
