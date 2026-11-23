import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function approvalRoleRegistry(path) {
  const filename = resolve(path);
  let registryFile;
  const checkFile = (expected = registryFile) => {
    const current = lstatSync(filename, { bigint: true });
    if (!current.isFile() || (expected &&
        (current.dev !== expected.dev || current.ino !== expected.ino ||
         current.birthtimeNs !== expected.birthtimeNs))) {
      throw new Error("Approval role registry file changed.");
    }
    return current;
  };
  const read = (db, environmentId) => {
    const hasAuthority = db.prepare("PRAGMA table_info(bindings)").all()
      .some(column => column.name === "approval_authority");
    return db.prepare(`SELECT project, role, thread, ${hasAuthority ? "approval_authority" : "0"} AS approvalAuthority
      FROM bindings WHERE environment_id=? AND until IS NULL`).all(environmentId);
  };
  const withRoles = (environmentId, claim) => {
    const expected = checkFile();
    // Node 22.13 accepts filesystem path strings and does not open file: URIs.
    const db = new DatabaseSync(filename, { readOnly: claim === undefined, timeout: 0 });
    try {
      checkFile(expected);
      if (claim !== undefined) {
        // A read transaction would still allow revocations to commit in WAL mode.
        // Reserve the registry writer slot until the synchronous audit claim finishes.
        db.exec("BEGIN IMMEDIATE");
      }
      const bindings = read(db, environmentId);
      checkFile(expected);
      registryFile ??= expected;
      return claim === undefined ? bindings : claim(bindings);
    } finally {
      db.close();
    }
  };
  return {
    readRoles: environmentId => withRoles(environmentId),
    withClaimRoles: (environmentId, claim) => withRoles(environmentId, claim),
  };
}
