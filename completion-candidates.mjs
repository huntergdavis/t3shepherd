import { createHash } from 'node:crypto';

// Prototype only: the caller must validate and own the assignment mapping. No
// credential, T3 transport, event subscription, or automatic wake is provided.
export function candidateStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS completion_candidates (
    environment TEXT NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL,
    run TEXT NOT NULL, coordinator TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending','uncertain','accepted','denied')),
    PRIMARY KEY(environment, project, source, run)
  )`);
  const find = db.prepare('SELECT * FROM completion_candidates WHERE environment=? AND project=? AND source=? AND run=?');
  const key = (v) => [v.environment, v.project, v.source, v.run];
  const valid = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512;
  const get = (v) => find.get(...key(v));
  return {
    observe(event, assignment) {
      if (!event || !assignment || !['completed','failed','cancelled','interrupted'].includes(event.status)) return null;
      const { environment, project, source, run } = event;
      const { coordinator } = assignment;
      if (![environment, project, source, run, coordinator].every(valid) ||
          assignment.environment !== environment || assignment.project !== project || assignment.source !== source || assignment.run !== run || coordinator === source) return null;
      const id = 'command:completion-candidate:' + createHash('sha256').update(JSON.stringify([environment, project, source, run])).digest('hex');
      db.prepare("INSERT OR IGNORE INTO completion_candidates VALUES (?, ?, ?, ?, ?, ?, 'pending')").run(environment, project, source, run, coordinator, id);
      const item = get(event);
      // A changed destination must not silently redirect an existing receipt.
      return item.coordinator === coordinator ? item : null;
    },
    get,
    claim(event, assignment) {
      // BEGIN must succeed before entering the try: if the caller owns a
      // transaction, do not roll it back or return an uncommitted claim.
      db.exec('BEGIN IMMEDIATE');
      try {
        const item = get(event);
        let claimed = null;
        if (item && assignment && !key(event).some((v, i) => v !== key(assignment)[i]) && item.coordinator === assignment.coordinator) {
          const result = db.prepare("UPDATE completion_candidates SET status='uncertain' WHERE environment=? AND project=? AND source=? AND run=? AND status='pending'").run(...key(event));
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
      return db.prepare("UPDATE completion_candidates SET status=? WHERE environment=? AND project=? AND source=? AND run=? AND status='uncertain'").run(outcome, ...key(event)).changes === 1;
    },
  };
}
