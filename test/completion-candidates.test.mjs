import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { candidateStore } from '../completion-candidates.mjs';

const event = { environment: 'env', project: 'project', source: 'worker', run: 'run1', status: 'completed' };
const assignment = { ...event, coordinator: 'coord' };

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
