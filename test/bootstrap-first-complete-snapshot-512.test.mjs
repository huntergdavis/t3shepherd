import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appSource = fs.readFileSync(path.join(repoRoot, "public", "app.js"), "utf8");

test("#512: first complete snapshot with equal sequence skips only that refresh", () => {
  assert.match(
    appSource,
    /if \(firstConnection && firstSnapshot && snapshot === true && sequence === state\?\.sequence/,
    "must skip only the first complete snapshot with an identical sequence",
  );
});

test("#512: partial/enrichment guard is retained", () => {
  assert.match(appSource, /if \(!snapshot && sequence <= state\?\.sequence\) return;/);
});

test("#512: no redundant first-snapshot skip keyed on !snapshot", () => {
  assert.doesNotMatch(appSource, /if \(firstSnapshot && !snapshot && sequence === state\?\.sequence\) return;/);
});
