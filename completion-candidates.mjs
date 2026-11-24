import { createHash } from 'node:crypto';

export const completionCommandId = values =>
  'command:completion-candidate:' + createHash('sha256').update(JSON.stringify(values)).digest('hex');

// Prototype only: the caller must validate and own the assignment mapping. No
// credential, T3 transport, event subscription, or automatic wake is provided.
export function candidateStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS completion_candidates (
    environment TEXT NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL,
    run TEXT NOT NULL, coordinator TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending','uncertain','accepted','denied')),
    PRIMARY KEY(environment, project, source, run)
  )`);
  // Rows created before lossless validation have unknown provenance. SQLite's
  // text decoding can hide their original bytes, so quarantine all of them.
  if (!db.prepare('PRAGMA table_info(completion_candidates)').all().some((column) => column.name === 'validated')) {
    db.exec('ALTER TABLE completion_candidates ADD COLUMN validated INTEGER NOT NULL DEFAULT 0');
  }
  const find = db.prepare('SELECT * FROM completion_candidates WHERE environment=? AND project=? AND source=? AND run=? AND validated=1');
  const key = (v) => [v.environment, v.project, v.source, v.run];
  const valid = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !v.includes('\0') && v.isWellFormed();
  const capture = (v) => {
    if (!v) return null;
    const values = key(v);
    return values.every(valid) ? values : null;
  };
  const get = (v) => {
    const values = capture(v);
    return values ? find.get(...values) : undefined;
  };
  return {
    observe(event, assignment) {
      if (!event || !assignment || !['completed','failed','cancelled','interrupted'].includes(event.status)) return null;
      const values = capture(event), assigned = capture(assignment);
      const { coordinator } = assignment;
      if (!values || !assigned || !valid(coordinator) || assigned.some((v, i) => v !== values[i]) || coordinator === values[2]) return null;
      const id = completionCommandId(values);
      db.prepare("INSERT OR IGNORE INTO completion_candidates (environment, project, source, run, coordinator, command_id, status, validated) VALUES (?, ?, ?, ?, ?, ?, 'pending', 1)").run(...values, coordinator, id);
      const item = find.get(...values);
      // A changed destination must not silently redirect an existing receipt.
      return item && valid(item.coordinator) && item.coordinator === coordinator ? item : null;
    },
    get,
    claim(event, assignment) {
      const values = capture(event), assigned = capture(assignment);
      const coordinator = assignment?.coordinator;
      if (!values || !assigned || !valid(coordinator) || assigned.some((v, i) => v !== values[i])) return null;
      // BEGIN must succeed before entering the try: if the caller owns a
      // transaction, do not roll it back or return an uncommitted claim.
      db.exec('BEGIN IMMEDIATE');
      try {
        const item = find.get(...values);
        let claimed = null;
        if (item && valid(item.coordinator) && item.coordinator === coordinator) {
          const result = db.prepare("UPDATE completion_candidates SET status='uncertain' WHERE environment=? AND project=? AND source=? AND run=? AND status='pending' AND validated=1").run(...values);
          if (result.changes) claimed = { ...item, status: 'uncertain' };
        }
        db.exec('COMMIT');
        return claimed;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* Preserve the original failure. */ }
        throw error;
      }
    },
    resolve(event, outcome) {
      if (!['accepted','denied'].includes(outcome)) throw new Error('unknown outcome must remain uncertain');
      const values = capture(event);
      if (!values) return false;
      return db.prepare("UPDATE completion_candidates SET status=? WHERE environment=? AND project=? AND source=? AND run=? AND status='uncertain' AND validated=1").run(outcome, ...values).changes === 1;
    },
  };
}
