#!/usr/bin/env node
// Usage: DESK_DATA=/approved/desk node scripts/completion-wake-report.mjs [--since ISO] [--until ISO]
// Prints one JSON object counting delivered and missed completion wakes. Read-only.
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { completionWakeReport } from "../lib/completion-wake-report.mjs";

const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = Date.parse(args[index + 1] ?? "");
  if (!Number.isFinite(value)) throw new Error(`${name} needs an ISO time`);
  return value;
};
const desk = process.env.DESK_DATA;
try {
  if (!desk || !isAbsolute(desk)) throw new Error("DESK_DATA must be an absolute path");
  const path = join(desk, "completion-wake", "outbox.db");
  if (!existsSync(path)) throw new Error("No completion wake outbox at DESK_DATA");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    console.log(JSON.stringify(completionWakeReport(db, { since: option("--since"), until: option("--until") }), null, 2));
  } finally {
    db.close();
  }
} catch (error) {
  console.error("Completion wake report: " + error.message);
  process.exitCode = 1;
}
