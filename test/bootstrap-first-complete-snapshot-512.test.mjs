import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appSource = fs.readFileSync(path.join(repoRoot, "public", "app.js"), "utf8");

test("#512: module-level page-load skip flag is consumed once", () => {
  assert.match(appSource, /let bootstrapSnapshotSkipPending = true;/);
  assert.match(appSource, /let bootstrapSnapshotsSeen = 0;/);
  // consumed (set false) after the first snapshot, never re-armed
  assert.match(appSource, /bootstrapSnapshotSkipPending = false;/);
});
