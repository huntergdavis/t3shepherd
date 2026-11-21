// SQLite DDL is transactional: a crash must not commit the default without
// also marking every pre-existing reservation as having unknown evidence.
export function migrateEvidencePending(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const columns = db.prepare("PRAGMA table_info(decisions)").all();
    if (!columns.some(({ name }) => name === "evidence_pending")) {
      db.exec("ALTER TABLE decisions ADD COLUMN evidence_pending INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE decisions SET evidence_pending=1");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
