import { DatabaseSync } from "node:sqlite";

const [path] = process.argv.slice(2);
const db = new DatabaseSync(path, { timeout: 0 });
try {
  db.exec("BEGIN EXCLUSIVE; UPDATE coordination SET next_slot_ms = next_slot_ms + 1 WHERE singleton = 1");
  process.stdout.write("locked\n");
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    if (chunk.includes("release")) break;
  }
  db.exec("COMMIT");
} catch {
  try { db.exec("ROLLBACK"); } catch {}
  process.exitCode = 1;
} finally {
  db.close();
}
