import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearQuotaRefusal, recordQuotaRefusal, readQuotaRefusals } from "../lib/quota-refusals.mjs";

const scratch = () => mkdtemp(join(tmpdir(), "quota-refusals-489-"));
const NOW = Date.parse("2026-12-09T21:47:00Z");
const iso = ms => new Date(ms).toISOString();

test("concurrent record/clear calls all persist", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "refusals.json");
    const ops = [];
    for (let i = 0; i < 20; i++) {
      const resetsAt = iso(NOW + (i + 1) * 3600 * 1000);
      ops.push(recordQuotaRefusal(path, { service: `svc-${i}`, resetsAt }, NOW));
    }
    ops.push(clearQuotaRefusal(path, { service: "svc-clear", reason: "test" }, NOW));
    await Promise.all(ops);
    const raw = JSON.parse(await readFile(path, "utf8"));
    assert.equal(raw.refusals.length, 20);
    assert.equal(raw.clears.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("corrupt file preserved as .corrupt-* after write", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "refusals.json");
    await writeFile(path, "{not json", "utf8");
    await recordQuotaRefusal(path, { service: "svc", resetsAt: iso(NOW + 3600 * 1000) }, NOW);
    const entries = await readdir(dir);
    assert.ok(entries.some(e => e.startsWith("refusals.json.corrupt-")), entries.join(","));
    const raw = JSON.parse(await readFile(path, "utf8"));
    assert.equal(raw.refusals.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("stale lock from dead pid does not block", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "refusals.json");
    await writeFile(path + ".lock", "999999999", "utf8");
    await recordQuotaRefusal(path, { service: "svc", resetsAt: iso(NOW + 3600 * 1000) }, NOW);
    const raw = JSON.parse(await readFile(path, "utf8"));
    assert.equal(raw.refusals.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
