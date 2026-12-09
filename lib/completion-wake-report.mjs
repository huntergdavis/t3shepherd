// Counts delivered and missed completion wakes from the watcher's outbox (#405).
// Read-only. Rows from before the delivery ledger existed are reported separately:
// an uncertain legacy row has no confirmation and is counted as unconfirmed.
const percentile = (values, fraction) => values.length
  ? values[Math.min(values.length - 1, Math.floor(fraction * values.length))] : null;

export function completionWakeReport(db, { since = 0, until = Number.MAX_SAFE_INTEGER, listLimit = 200 } = {}) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
  if (!tables.has("completion_candidates")) return { kinds: {}, open: [], legacy: { uncertain: 0, pending: 0 } };
  const ledger = tables.has("completion_shell_ledger");
  const kinds = {}, latencies = {}, open = [];
  if (ledger) {
    const rows = db.prepare(`SELECT l.*, c.status, c.project, c.source, c.run, c.coordinator
      FROM completion_shell_ledger l JOIN completion_candidates c USING (command_id)
      WHERE l.observed_at >= ? AND l.observed_at < ? ORDER BY l.observed_at`).all(since, until);
    for (const row of rows) {
      const outcome = row.outcome ?? (row.status === "uncertain" ? "unconfirmed" : row.status);
      const tally = kinds[row.kind] ??= {};
      tally[outcome] = (tally[outcome] ?? 0) + 1;
      if (["delivered", "redelivered", "read-back"].includes(row.outcome) && row.outcome_at !== null) {
        (latencies[row.kind] ??= []).push(Math.max(0, row.outcome_at - (row.terminal_at ?? row.observed_at)));
      }
      if (row.outcome === null || row.outcome.startsWith("missed:")) {
        if (open.length < listLimit) open.push({
          kind: row.kind, outcome, project: row.project, source: row.source, run: row.run,
          coordinator: row.coordinator, observedAt: new Date(row.observed_at).toISOString(), sends: row.sends,
        });
      }
    }
  }
  const legacyRows = db.prepare(`SELECT c.status, count(*) AS n FROM completion_candidates c
    ${ledger ? "LEFT JOIN completion_shell_ledger l USING (command_id) WHERE l.command_id IS NULL AND" : "WHERE"}
    c.status IN ('pending', 'uncertain') GROUP BY c.status`).all();
  const legacy = { uncertain: 0, pending: 0 };
  for (const row of legacyRows) legacy[row.status] = Number(row.n);
  const latency = Object.fromEntries(Object.entries(latencies).map(([kind, values]) => {
    values.sort((a, b) => a - b);
    return [kind, { count: values.length, p50Ms: percentile(values, 0.5), p95Ms: percentile(values, 0.95), maxMs: values.at(-1) }];
  }));
  return { kinds, latency, open, legacy };
}
