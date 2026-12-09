// Read-only view of the merge broker's recorded verdicts for completion wakes (#405).
// It applies the broker's own acceptance rule to one exact head and never writes,
// records, accepts or merges. The broker re-checks everything live at `accept`.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { evaluateVerdicts } from "./merge-broker.mjs";

const sha = /^[0-9a-f]{40}$/;

export function mergeReadiness(dbPath) {
  return (repo, number, head) => {
    if (typeof repo !== "string" || !Number.isSafeInteger(number) || number < 1 || !sha.test(head ?? "")) return null;
    if (!existsSync(dbPath)) return null;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 1000");
      const rows = db.prepare(`SELECT id, head, reviewer, reviewer_key, author, author_key, verdict, findings, blocking, recorded_at
        FROM verdicts WHERE repo = ? COLLATE NOCASE AND pr = ? AND head = ? ORDER BY id`).all(repo, number, head);
      if (!rows.length) return null;
      const dispositions = db.prepare(`SELECT d.*, v.head FROM severity_dispositions d JOIN verdicts v ON v.id = d.verdict_id
        WHERE v.repo = ? COLLATE NOCASE AND v.pr = ? AND v.head = ? ORDER BY d.id`).all(repo, number, head);
      // Every verdict at a head must name one author; evaluateVerdicts refuses a mismatch.
      const result = evaluateVerdicts(rows, rows.at(-1).author_key, dispositions);
      return result.ok ? result.passes.map(Number) : null;
    } finally {
      db.close();
    }
  };
}
