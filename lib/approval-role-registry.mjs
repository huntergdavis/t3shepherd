import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

export function approvalRoleRegistry(path) {
  const existingFile = pathToFileURL(path);
  existingFile.searchParams.set("mode", "rw");
  const read = (db, environmentId) => {
    const hasAuthority = db.prepare("PRAGMA table_info(bindings)").all()
      .some(column => column.name === "approval_authority");
    return db.prepare(`SELECT project, role, thread, ${hasAuthority ? "approval_authority" : "0"} AS approvalAuthority
      FROM bindings WHERE environment_id=? AND until IS NULL`).all(environmentId);
  };
  return {
    readRoles(environmentId) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return read(db, environmentId);
      } finally {
        db.close();
      }
    },
    withClaimRoles(environmentId, claim) {
      const db = new DatabaseSync(existingFile, { timeout: 0 });
      try {
        // A read transaction would still allow revocations to commit in WAL mode.
        // Reserve the registry writer slot until the synchronous audit claim finishes.
        db.exec("BEGIN IMMEDIATE");
        return claim(read(db, environmentId));
      } finally {
        db.close();
      }
    },
  };
}
