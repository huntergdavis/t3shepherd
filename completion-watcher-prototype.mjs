import { candidateStore } from './completion-candidates.mjs';

// Offline ingestion only. No socket, credentials, dispatch or background process.
// Callers must supply a verified, ordered stream and coordinator-maintained map.
export function watcherPrototype(db) {
  const candidates = candidateStore(db);
  db.exec(`CREATE TABLE IF NOT EXISTS candidate_cursors (
    environment TEXT NOT NULL, source TEXT NOT NULL, sequence INTEGER NOT NULL,
    PRIMARY KEY(environment, source)
  )`);
  const cursor = db.prepare('SELECT sequence FROM candidate_cursors WHERE environment=? AND source=?');
  const advance = db.prepare(`INSERT INTO candidate_cursors VALUES (?, ?, ?)
    ON CONFLICT(environment, source) DO UPDATE SET sequence=excluded.sequence`);
  // Restrict link components to URL-safe identifiers, not result text or a URL
  // supplied by the worker. Real T3 identifiers must be verified separately.
  const safe = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
  // Run IDs are not URL components; native IDs contain colons and can be
  // longer than a thread ID. Preserve them losslessly for outbox identity.
  const safeRun = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !v.includes('\0') && v.isWellFormed();
  return {
    cursor(environment, source) {
      if (!safe(environment) || !safe(source)) throw new Error('invalid stream');
      return cursor.get(environment, source)?.sequence ?? 0;
    },
    ingest(record, mapping) {
      const { environment, project, source, run, status, sequence } = record;
      const { environment: me, project: mp, source: ms, run: mr, coordinator } = mapping;
      if (![environment, project, source, coordinator].every(safe) || !safeRun(run) ||
          environment !== me || project !== mp || source !== ms || run !== mr || source === coordinator ||
          !Number.isSafeInteger(sequence) || sequence < 1 ||
          !['completed', 'failed', 'cancelled', 'interrupted'].includes(status)) throw new Error('invalid candidate or mapping');
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = cursor.get(environment, source)?.sequence ?? 0;
        // Duplicate replay still validates the mapping; an old event need not
        // recreate a quarantined/deleted row or move the cursor backwards.
        if (sequence <= previous) {
          const existing = candidates.get({ environment, project, source, run });
          if (!existing || existing.coordinator !== coordinator) throw new Error('replay requires matching existing candidate');
          db.exec('COMMIT'); return { replay: true };
        }
        const candidate = candidates.observe({ environment, project, source, run, status }, { environment, project, source, run, coordinator });
        if (!candidate) throw new Error('candidate conflicts with existing mapping');
        advance.run(environment, source, sequence);
        db.exec('COMMIT');
        return { replay: false, commandId: candidate.command_id, link: `t3-thread://v2/${environment}/${source}` };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* preserve original */ }
        throw error;
      }
    },
    candidates,
  };
}
