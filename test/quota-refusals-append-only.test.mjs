import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendFile } from "node:fs/promises";
import { clearQuotaRefusal, readQuotaRefusalEvents, readQuotaRefusals, recordQuotaRefusal } from "../lib/quota-refusals.mjs";

const scratch = () => mkdtemp(join(tmpdir(), "qr-489-"));
const OBSERVED = Date.parse("2026-12-09T21:47:00Z");
const iso = ms => new Date(ms).toISOString();
const RESET = "2026-12-16T16:40:00.000Z";

test("concurrent appends from two writers keep both rows", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    const now = OBSERVED + 1000;
    await Promise.all([
      recordQuotaRefusal(path, { service: "a", resetsAt: iso(OBSERVED + 2 * 3600000) }, now),
      recordQuotaRefusal(path, { service: "b", resetsAt: iso(OBSERVED + 3 * 3600000) }, now),
    ]);
    const lines = (await readFile(path, "utf8")).trim().split(/\n/).filter(Boolean);
    assert.equal(lines.length, 2);
    const services = lines.map(l => JSON.parse(l).service).sort();
    assert.deepEqual(services, ["a", "b"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("legacy single-object file plus new lines fold correctly", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    const now = OBSERVED + 1000;
    await writeFile(path, JSON.stringify({ version: 1, refusals: [{ service: "legacy", observedAt: iso(OBSERVED), resetsAt: RESET }], clears: [] }) + "\n");
    await recordQuotaRefusal(path, { service: "newsvc", resetsAt: iso(OBSERVED + 2 * 3600000) }, now);
    const active = await readQuotaRefusals(path, now);
    assert.ok(active.legacy);
    assert.ok(active.newsvc);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("one corrupt line loses nothing else and is counted", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    const now = OBSERVED + 1000;
    await writeFile(path, JSON.stringify({ kind: "refusal", service: "good", observedAt: iso(OBSERVED), resetsAt: RESET, source: "agent refusal" }) + "\n");
    await appendFile(path, "{not json\n", { flag: "a" });
    await appendFile(path, JSON.stringify({ kind: "refusal", service: "good2", observedAt: iso(OBSERVED), resetsAt: iso(OBSERVED + 2 * 3600000), source: "agent refusal" }) + "\n", { flag: "a" });
    const data = await readQuotaRefusalEvents(path, now);
    assert.equal(data.skipped, 1);
    const active = await readQuotaRefusals(path, now);
    assert.ok(active.good);
    assert.ok(active.good2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("clear-after-refusal ordering holds", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    const now = OBSERVED + 1000;
    await recordQuotaRefusal(path, { service: "svc", observedAt: iso(OBSERVED), resetsAt: RESET }, OBSERVED);
    await clearQuotaRefusal(path, { service: "svc", reason: "vp ruling" }, OBSERVED + 3600000);
    const active = await readQuotaRefusals(path, OBSERVED + 3600000);
    assert.equal(active.svc, undefined);
    // a later refusal after the clear applies again
    await recordQuotaRefusal(path, { service: "svc", observedAt: iso(OBSERVED + 2 * 3600000), resetsAt: RESET }, OBSERVED + 2 * 3600000);
    assert.ok((await readQuotaRefusals(path, OBSERVED + 2 * 3600000)).svc);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("legacy file without trailing newline folds with appended rows", async () => {
  const dir = await scratch();
  try {
    const path = join(dir, "r.json");
    const now = OBSERVED + 1000;
    await writeFile(path, JSON.stringify({ version: 1, refusals: [{ service: "legacy", observedAt: iso(OBSERVED), resetsAt: RESET }], clears: [] }));
    await recordQuotaRefusal(path, { service: "newsvc", resetsAt: iso(OBSERVED + 2 * 3600000) }, now);
    await clearQuotaRefusal(path, { service: "legacy", reason: "vp ruling" }, now + 1000);
    const data = await readQuotaRefusalEvents(path, now + 1000);
    assert.equal(data.skipped, 0);
    const legacyRefusal = data.refusals.find(r => r.service === "legacy");
    assert.ok(legacyRefusal);
    const clear = data.clears.find(c => c.service === "legacy");
    assert.ok(clear);
    const newRefusal = data.refusals.find(r => r.service === "newsvc");
    assert.ok(newRefusal);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
