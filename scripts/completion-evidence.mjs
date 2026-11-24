#!/usr/bin/env node
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspectCompletionEvidence } from "../completion-evidence.mjs";

const [nativePath, rolesPath, outboxPath, environment, project, source, after, through] = process.argv.slice(2);
if (process.argv.length !== 10 || ![nativePath, rolesPath, outboxPath].every(isAbsolute) ||
    ![after, through].every(value => /^\d+$/.test(value))) {
  console.error("Usage: node scripts/completion-evidence.mjs /captured/t3.db /captured/roles.db /captured/outbox.db ENV PROJECT SOURCE AFTER_SEQUENCE THROUGH_SEQUENCE");
  process.exitCode = 1;
} else {
  const databases = [];
  const open = path => {
    const db = new DatabaseSync(path, { readOnly: true });
    databases.push(db);
    return db;
  };
  try {
    const report = inspectCompletionEvidence({ native: open(nativePath), roles: open(rolesPath),
      outbox: open(outboxPath), environment, project, source, after: Number(after), through: Number(through) });
    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error("Completion evidence unavailable. Verify the captured schemas and exact scope.");
    process.exitCode = 1;
  } finally {
    for (const db of databases.reverse()) db.close();
  }
}
