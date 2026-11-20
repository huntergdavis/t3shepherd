import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { candidateStore } from '../completion-candidates.mjs';

const event = { environment: 'env', project: 'project', source: 'worker', run: 'run1', status: 'completed' };
const assignment = { ...event, coordinator: 'coord' };

test('changing accessors cannot redirect a claim into a quarantined row', () => {
  const db = new DatabaseSync(':memory:'); const store = candidateStore(db);
  store.observe(event, assignment);
  db.prepare("INSERT INTO completion_candidates VALUES (?, ?, ?, ?, ?, ?, 'pending', 0)")
    .run('env', 'project', 'worker', 'legacy', 'coord', 'legacy-command');
  let reads = 0;
  const changing = { ...event, get run() { return ++reads <= 3 ? 'run1' : 'legacy'; } };
  const claimed = store.claim(changing, assignment);
  assert.equal(reads, 1);
  assert.equal(claimed.run, 'run1');
  const rows = db.prepare('SELECT run, status FROM completion_candidates ORDER BY run').all();
  assert.deepEqual(rows.map(({ run, status }) => [run, status]), [['legacy', 'pending'], ['run1', 'uncertain']]);
  db.close();
});

test('observation, lookup and resolution capture each identifier once', () => {
  const db = new DatabaseSync(':memory:'); const store = candidateStore(db);
  const changing = () => {
    let reads = 0;
    return { value: { ...event, get run() { return ++reads === 1 ? 'run1' : 'other'; } }, reads: () => reads };
  };
  const first = changing(); assert.equal(store.observe(first.value, assignment).run, 'run1'); assert.equal(first.reads(), 1);
  const second = changing(); assert.equal(store.get(second.value).run, 'run1'); assert.equal(second.reads(), 1);
  store.claim(event, assignment);
  const third = changing(); assert.equal(store.resolve(third.value, 'accepted'), true); assert.equal(third.reads(), 1);
  db.close();
});

test('lossy identifiers are rejected before insertion and cannot alias another mapping', () => {
  for (const field of ['environment', 'project', 'source', 'run', 'coordinator']) {
    for (const suffix of ['\0hidden', '\ud800']) {
      const db = new DatabaseSync(':memory:'); const store = candidateStore(db);
      const badEvent = { ...event }, badAssignment = { ...assignment };
      badAssignment[field] += suffix;
      if (field !== 'coordinator') badEvent[field] += suffix;
      assert.equal(store.observe(badEvent, badAssignment), null, field);
      assert.equal(db.prepare('SELECT count(*) AS n FROM completion_candidates').get().n, 0);
      assert.equal(store.claim(event, assignment), null);
      db.close();
    }
  }
  const db = new DatabaseSync(':memory:'); const store = candidateStore(db);
  store.observe(event, assignment);
  assert.equal(store.claim(event, { ...assignment, coordinator: 'coord\0hidden' }), null);
  assert.equal(store.claim(event, { ...assignment, coordinator: 'other' }), null);
  assert.ok(store.claim(event, assignment));
  db.close();
  const other = new DatabaseSync(':memory:'); const clean = candidateStore(other);
  assert.equal(clean.observe(event, { ...assignment, coordinator: 'coord\ud800' }), null);
  assert.equal(clean.claim(event, { ...assignment, coordinator: 'coord\ufffd' }), null);
  assert.ok(clean.observe(event, { ...assignment, coordinator: 'coord\ufffd' }));
  assert.ok(clean.claim(event, { ...assignment, coordinator: 'coord\ufffd' }));
  other.close();
});

test('legacy rows are quarantined even if decoding hides the original destination', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE completion_candidates (environment TEXT NOT NULL, project TEXT NOT NULL,
    source TEXT NOT NULL, run TEXT NOT NULL, coordinator TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL, PRIMARY KEY(environment, project, source, run))`);
  db.prepare('INSERT INTO completion_candidates VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('env', 'project', 'worker', 'run1', 'coord\0hidden', 'legacy', 'pending');
  const store = candidateStore(db);
  assert.equal(store.observe(event, assignment), null);
  assert.equal(store.claim(event, assignment), null);
  assert.equal(store.get(event), undefined);
  db.close();
});

test('claim refuses an outer transaction and never returns a rollbackable claim', (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.candidate-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'outbox.db');
  let a = new DatabaseSync(path), b = new DatabaseSync(path);
  const first = candidateStore(a), second = candidateStore(b);
  first.observe(event, assignment);
  a.exec('BEGIN');
  assert.throws(() => first.claim(event, assignment), /transaction/i);
  assert.equal(second.get(event).status, 'pending');
  a.close(); // rolls back the caller's transaction
  const claimed = second.claim(event, assignment);
  assert.ok(claimed);
  b.close();
  a = new DatabaseSync(path);
  assert.equal(candidateStore(a).get(event).status, 'uncertain');
  assert.equal(candidateStore(a).claim(event, assignment), null);
  a.close();
});

test('replay, competing claims and restart retain an uncertain command', (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.candidate-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'outbox.db');
  let db = new DatabaseSync(path), store = candidateStore(db);
  const item = store.observe(event, assignment);
  assert.equal(store.observe(event, assignment).command_id, item.command_id);
  assert.equal(store.claim(event, assignment).command_id, item.command_id);
  assert.equal(store.claim(event, assignment), null);
  db.close();
  db = new DatabaseSync(path); store = candidateStore(db);
  assert.equal(store.get(event).status, 'uncertain');
  assert.equal(store.claim(event, assignment), null);
  assert.throws(() => store.resolve(event, 'unknown'));
  assert.equal(store.resolve(event, 'accepted'), true);
  assert.equal(store.resolve(event, 'accepted'), false);
  db.close();
});

test('only an explicitly mapped terminal run is a candidate, never a verdict', () => {
  const db = new DatabaseSync(':memory:'); const store = candidateStore(db);
  assert.equal(store.observe({ ...event, status: 'running' }, assignment), null);
  assert.equal(store.observe(event, { ...assignment, project: 'other' }), null);
  assert.equal(store.observe(event, { ...assignment, run: 'other' }), null);
  assert.equal(store.observe(event, { ...assignment, coordinator: 'worker' }), null);
  assert.equal(store.observe(event, assignment).status, 'pending');
  assert.equal(store.observe(event, { ...assignment, coordinator: 'new' }), null);
  assert.equal(store.claim(event, { ...assignment, coordinator: 'new' }), null);
  assert.equal(store.claim(event, assignment).status, 'uncertain');
  assert.equal(store.resolve(event, 'denied'), true);
  assert.equal(store.claim(event, assignment), null);
  db.close();
});

test('mock lost response requires reconciliation and never repeats a wake', async () => {
  const db = new DatabaseSync(':memory:'); const store = candidateStore(db);
  const accepted = new Map(); let wakes = 0;
  const mockDispatch = async ({ command_id }) => {
    if (!accepted.has(command_id)) { accepted.set(command_id, 17); wakes++; }
    throw new Error('response lost after commit');
  };
  store.observe(event, assignment);
  const claimed = store.claim(event, assignment);
  await assert.rejects(mockDispatch(claimed), /response lost/);
  assert.equal(store.claim(event, assignment), null, 'unknown outcome cannot trigger another send');
  assert.equal(accepted.get(claimed.command_id), 17, 'mock receipt reconciliation finds the committed command');
  assert.equal(store.resolve(event, 'accepted'), true);
  assert.equal(wakes, 1);
  db.close();
});
