import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(repoRoot, "public");

function allowedDeskAssets() {
  const serverSource = fs.readFileSync(path.join(repoRoot, "server.mjs"), "utf8");
  const match = serverSource.match(/new Map\(\s*\[([\s\S]*?)\]\.map/);
  assert.ok(match, "could not locate desk static allowlist in server.mjs");
  return new Set([...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
}

function walkStaticImports(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const rel = stack.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const full = path.join(publicDir, rel);
    assert.ok(fs.existsSync(full), `missing public file: ${rel}`);
    const source = fs.readFileSync(full, "utf8");
    const specifiers = new Set();
    const patterns = [
      /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/g,
      /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g,
    ];
    for (const pattern of patterns) {
      let match;
      while ((match = pattern.exec(source))) specifiers.add(match[1]);
    }
    for (const spec of specifiers) {
      if (!spec.startsWith(".")) continue;
      const resolved = path.normalize(path.join(path.dirname(rel), spec));
      if (!resolved || resolved.startsWith("..")) continue;
      if (!seen.has(resolved)) stack.push(resolved);
    }
  }
  return seen;
}

test("every static ES module imported from public/app.js is served by the desk static handler", () => {
  const allowed = allowedDeskAssets();
  const modules = walkStaticImports("app.js");
  for (const rel of modules) {
    const name = path.basename(rel);
    assert.ok(
      allowed.has(name),
      `${name} is imported by the desk module graph but is not in the server.mjs static allowlist (would 404)`,
    );
  }
});

test("negative fixture: a required module absent from the allowlist fails the desk static import check", () => {
  const allowed = allowedDeskAssets();
  const modules = walkStaticImports("app.js");
  assert.ok(modules.size > 0);
  // Remove one required module from the allowlist to simulate a missing served asset.
  const victim = path.basename([...modules][0]);
  allowed.delete(victim);
  const missing = [...modules].filter((rel) => !allowed.has(path.basename(rel)));
  assert.ok(missing.length > 0, "removing a required module must leave at least one unserved module");
});
