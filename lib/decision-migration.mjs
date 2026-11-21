// SQLite DDL is transactional: a crash must not commit the default without
// also marking every pre-existing reservation as having unknown evidence.
export function migrateEvidencePending(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const columns = db.prepare("PRAGMA table_info(decisions)").all();
    if (!columns.some(({ name }) => name === "evidence_pending")) {
      db.exec("ALTER TABLE decisions ADD COLUMN evidence_pending INTEGER NOT NULL DEFAULT 0");
    }
    // Older releases could commit the column without its backfill. A column
    // alone is therefore not a completion receipt, even if it already exists.
    db.exec("CREATE TABLE IF NOT EXISTS desk_migrations (name TEXT PRIMARY KEY)");
    if (!db.prepare("SELECT 1 FROM desk_migrations WHERE name=?").get("decision-evidence-v1")) {
      db.exec("UPDATE decisions SET evidence_pending=1");
      db.prepare("INSERT INTO desk_migrations(name) VALUES(?)").run("decision-evidence-v1");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
