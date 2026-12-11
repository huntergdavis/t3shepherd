import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const SCRIPT = new URL("../scripts/completion-wake-expire-legacy.mjs", import.meta.url).pathname;
const CUTOFF = "2026-12-09T00:00:00.000Z";
const CUTOFF_MS = Date.parse(CUTOFF);

function makeFixture() {
  const directory = mkdtempSync(join(tmpdir(), "legacy-expire-"));
  const dbPath = join(directory, "outbox.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE completion_candidates (
      environment TEXT NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL,
      run TEXT NOT NULL, coordinator TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('pending','uncertain','accepted','denied')),
      validated INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(environment, project, source, run)
    );
    CREATE TABLE completion_shell_readbacks (
      command_id TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      redeliver INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE completion_shell_ledger (
      command_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      terminal_at INTEGER,
      sends INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      outcome_at INTEGER
    );
  `);

  const insertCandidate = db.prepare("INSERT INTO completion_candidates (environment,project,source,run,coordinator,command_id,status,validated) VALUES (?,?,?,?,?,?,?,1)");
  const insertReadback = db.prepare("INSERT INTO completion_shell_readbacks (command_id,attempts,due_at,redeliver) VALUES (?,?,?,0)");
  const insertLedger = db.prepare("INSERT INTO completion_shell_ledger (command_id,kind,observed_at,terminal_at,sends,outcome,outcome_at) VALUES (?,?,?,NULL,0,?,NULL)");

  // eligible
  insertCandidate.run("env", "proj", "src", "run1", "coord", "cmd-eligible", "uncertain");
  insertReadback.run("cmd-eligible", 2, CUTOFF_MS - 1000);
  // after cutoff
  insertCandidate.run("env", "proj", "src", "run2", "coord", "cmd-after", "uncertain");
  insertReadback.run("cmd-after", 2, CUTOFF_MS + 1000);
  // already terminal
  insertCandidate.run("env", "proj", "src", "run3", "coord", "cmd-terminal", "uncertain");
  insertReadback.run("cmd-terminal", 2, CUTOFF_MS - 1000);
  insertLedger.run("cmd-terminal", "shell", CUTOFF_MS - 2000, "missed:superseded");

  db.close();
  return { directory, dbPath };
}

function runScript(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

test("script file exists (fails on origin/main where it is absent)", () => {
  assert.ok(existsSync(SCRIPT));
});

test("dry-run reports counts and changes nothing", () => {
  const { directory, dbPath } = makeFixture();
  try {
    const r = runScript([dbPath]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.eligible, 1);
    assert.equal(out.skippedAfterCutoff, 1);
    assert.equal(out.skippedAlreadyTerminal, 1);
    assert.equal(out.apply, false);

    const db = new DatabaseSync(dbPath);
    const eligible = db.prepare("SELECT status FROM completion_candidates WHERE command_id='cmd-eligible'").get();
    assert.equal(eligible.status, "uncertain");
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--apply expires only eligible row and is idempotent", () => {
  const { directory, dbPath } = makeFixture();
  try {
    const beforeApply = readFileSync(dbPath);
    const r1 = runScript([dbPath, "--apply"]);
    assert.equal(r1.status, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout);
    assert.equal(out1.expired, 1);
    assert.ok(existsSync(out1.backupPath), "backup file must exist beside the DB");
    assert.deepEqual(readFileSync(out1.backupPath), beforeApply);

    const db = new DatabaseSync(dbPath);
    const eligible = db.prepare("SELECT status FROM completion_candidates WHERE command_id='cmd-eligible'").get();
    const after = db.prepare("SELECT status FROM completion_candidates WHERE command_id='cmd-after'").get();
    const terminal = db.prepare("SELECT status FROM completion_candidates WHERE command_id='cmd-terminal'").get();
    const ledger = db.prepare("SELECT outcome FROM completion_shell_ledger WHERE command_id='cmd-eligible'").get();
    const readback = db.prepare("SELECT 1 AS x FROM completion_shell_readbacks WHERE command_id='cmd-eligible'").get();
    assert.equal(eligible.status, "denied");
    assert.equal(after.status, "uncertain");
    assert.equal(terminal.status, "uncertain");
    assert.equal(ledger.outcome, "missed:legacy-expired");
    assert.equal(readback, undefined);
    // terminal ledger untouched
    const terminalLedger = db.prepare("SELECT outcome FROM completion_shell_ledger WHERE command_id='cmd-terminal'").get();
    assert.equal(terminalLedger.outcome, "missed:superseded");
    db.close();

    const r2 = runScript([dbPath, "--apply"]);
    assert.equal(r2.status, 0, r2.stderr);
    const out2 = JSON.parse(r2.stdout);
    assert.equal(out2.eligible, 0);
    assert.equal(out2.expired, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unvalidated uncertain legacy row is NOT expired", () => {
  const { directory, dbPath } = makeFixture();
  try {
    // Add an unvalidated uncertain legacy row (validated = 0) that would otherwise be eligible.
    // The wake's due/deny queries filter on validated = 1 (completion-shell-wake.mjs:313,323,330),
    // so this row must be ignored by legacy expiry too.
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT INTO completion_candidates (environment,project,source,run,coordinator,command_id,status,validated) VALUES (?,?,?,?,?,?,?,0)")
      .run("env", "proj", "src", "run-unvalidated", "coord", "cmd-unvalidated", "uncertain");
    db.prepare("INSERT INTO completion_shell_readbacks (command_id,attempts,due_at,redeliver) VALUES (?,?,?,0)")
      .run("cmd-unvalidated", 2, CUTOFF_MS - 1000);
    db.close();

    const r = runScript([dbPath, "--apply"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    // Only the original validated row is eligible/expired; the unvalidated row must be ignored.
    assert.equal(out.eligible, 1);
    assert.equal(out.expired, 1);

    const db2 = new DatabaseSync(dbPath);
    const row = db2.prepare("SELECT status, validated FROM completion_candidates WHERE command_id='cmd-unvalidated'").get();
    const readback = db2.prepare("SELECT 1 AS x FROM completion_shell_readbacks WHERE command_id='cmd-unvalidated'").get();
    const ledger = db2.prepare("SELECT outcome FROM completion_shell_ledger WHERE command_id='cmd-unvalidated'").get();
    assert.equal(row.status, "uncertain");
    assert.equal(row.validated, 0);
    assert.ok(readback, "unvalidated row readback must remain");
    assert.equal(ledger, undefined);
    db2.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("dry-run opens the DB read-only and leaves the file byte-identical", () => {
  const { directory, dbPath } = makeFixture();
  try {
    const before = readFileSync(dbPath);
    const r = runScript([dbPath]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.apply, false);
    assert.equal(out.eligible, 1);
    const after = readFileSync(dbPath);
    assert.deepEqual(after, before);

    // Item 4: dry-run must open the DB read-only.
    const src = readFileSync(SCRIPT, "utf8");
    assert.match(src, /new DatabaseSync\(dbPath,\s*\{\s*readOnly\s*:\s*!args\.apply/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy expiry derives ledger kind like the wake (completion-shell-wake.mjs:190-191)", () => {
  const directory = mkdtempSync(join(tmpdir(), "legacy-expire-kind-"));
  const dbPath = join(directory, "outbox.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE completion_candidates (
      environment TEXT NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL,
      run TEXT NOT NULL, coordinator TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('pending','uncertain','accepted','denied')),
      validated INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(environment, project, source, run)
    );
    CREATE TABLE completion_shell_readbacks (
      command_id TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      redeliver INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE completion_shell_ledger (
      command_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      terminal_at INTEGER,
      sends INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      outcome_at INTEGER
    );
    CREATE TABLE completion_shell_events (
      command_id TEXT PRIMARY KEY,
      event TEXT NOT NULL
    );
    CREATE TABLE completion_shell_delegates (
      command_id TEXT PRIMARY KEY,
      parent TEXT NOT NULL,
      task_node TEXT NOT NULL,
      requested_at INTEGER NOT NULL
    );
    CREATE TABLE completion_shell_swept (
      command_id TEXT PRIMARY KEY,
      sweep_status TEXT NOT NULL CHECK(sweep_status IN ('completed', 'failed'))
    );
  `);

  const insertCandidate = db.prepare("INSERT INTO completion_candidates (environment,project,source,run,coordinator,command_id,status,validated) VALUES (?,?,?,?,?,?,?,1)");
  const insertReadback = db.prepare("INSERT INTO completion_shell_readbacks (command_id,attempts,due_at,redeliver) VALUES (?,?,?,0)");
  insertCandidate.run("env", "proj", "src-live", "run-live", "coord", "cmd-live", "uncertain");
  insertReadback.run("cmd-live", 2, CUTOFF_MS - 1000);
  insertCandidate.run("env", "proj", "src-event", "run-event", "coord", "cmd-event", "uncertain");
  insertReadback.run("cmd-event", 2, CUTOFF_MS - 1000);
  db.prepare("INSERT INTO completion_shell_events (command_id,event) VALUES (?,?)")
    .run("cmd-event", JSON.stringify({ kind: "approval", project: "proj" }));
  insertCandidate.run("env", "proj", "src-delegate", "run-delegate", "coord", "cmd-delegate", "uncertain");
  insertReadback.run("cmd-delegate", 2, CUTOFF_MS - 1000);
  db.prepare("INSERT INTO completion_shell_delegates (command_id,parent,task_node,requested_at) VALUES (?,?,?,?)")
    .run("cmd-delegate", "parent-thread", "task-node", CUTOFF_MS - 2000);
  insertCandidate.run("env", "proj", "src-sweep", "run-sweep", "coord", "cmd-sweep", "uncertain");
  insertReadback.run("cmd-sweep", 2, CUTOFF_MS - 1000);
  db.prepare("INSERT INTO completion_shell_swept (command_id,sweep_status) VALUES (?,?)")
    .run("cmd-sweep", "completed");
  db.close();

  try {
    const r = runScript([dbPath, "--apply"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.expired, 4);

    const verify = new DatabaseSync(dbPath);
    const kindOf = (id) => verify.prepare("SELECT kind, outcome FROM completion_shell_ledger WHERE command_id=?").get(id);
    const live = kindOf("cmd-live");
    const event = kindOf("cmd-event");
    const delegate = kindOf("cmd-delegate");
    const sweep = kindOf("cmd-sweep");
    assert.equal(live.kind, "live");
    assert.equal(live.outcome, "missed:legacy-expired");
    assert.equal(event.kind, "approval");
    assert.equal(event.outcome, "missed:legacy-expired");
    assert.equal(delegate.kind, "delegate");
    assert.equal(delegate.outcome, "missed:legacy-expired");
    assert.equal(sweep.kind, "sweep");
    assert.equal(sweep.outcome, "missed:legacy-expired");
    verify.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("apply classifies inside BEGIN IMMEDIATE so a row that becomes terminal before the snapshot is skipped", async () => {
  const { expireLegacyUncertain } = await import("../scripts/completion-wake-expire-legacy.mjs");
  const { directory, dbPath } = makeFixture();
  try {
    const db = new DatabaseSync(dbPath);
    // Mutate the eligible row via a second connection at the moment the apply
    // transaction begins. If classification already happened (origin/main bug),
    // the stale pre-read will still expire this now-terminal row.
    const realExec = db.exec.bind(db);
    let injected = false;
    db.exec = (sql) => {
      if (!injected && /\bBEGIN\s+IMMEDIATE\b/i.test(sql)) {
        injected = true;
        const other = new DatabaseSync(dbPath);
        other.prepare(
          "INSERT INTO completion_shell_ledger (command_id,kind,observed_at,terminal_at,sends,outcome,outcome_at) VALUES (?,?,?,?,?,?,?)",
        ).run("cmd-eligible", "shell", CUTOFF_MS - 500, null, 0, "missed:superseded", CUTOFF_MS - 100);
        other.close();
      }
      return realExec(sql);
    };

    const result = expireLegacyUncertain(db, { cutoffMs: CUTOFF_MS, apply: true });
    db.close();

    assert.equal(result.eligible, 0, "row became terminal before apply snapshot; must not be eligible");
    assert.equal(result.skippedAlreadyTerminal, 2);
    assert.equal(result.expired, 0, "must not expire a row that was terminal at apply time");

    const verify = new DatabaseSync(dbPath);
    const candidate = verify.prepare("SELECT status FROM completion_candidates WHERE command_id='cmd-eligible'").get();
    const readback = verify.prepare("SELECT 1 AS x FROM completion_shell_readbacks WHERE command_id='cmd-eligible'").get();
    const ledger = verify.prepare("SELECT outcome FROM completion_shell_ledger WHERE command_id='cmd-eligible'").get();
    assert.equal(candidate.status, "uncertain", "candidate must remain uncertain");
    assert.ok(readback, "readback must remain");
    assert.equal(ledger.outcome, "missed:superseded", "pre-existing terminal outcome must be preserved");
    verify.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("no send path is invoked (script has no dispatch)", async () => {
  // Structural: script source does not reference dispatch/send.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(SCRIPT, "utf8");
  assert.doesNotMatch(src, /dispatchCommand|\.send\b/);
});
