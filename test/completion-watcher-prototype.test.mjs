import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { watcherPrototype } from '../completion-watcher-prototype.mjs';

const record = { environment: 'env', project: 'project', source: 'worker', run: 'run1', status: 'completed', sequence: 1 };
const map = { ...record, coordinator: 'coord' };

test('file-backed ingestion atomically records candidates and resumes replay after restart', (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.watcher-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'data.db'); let db = new DatabaseSync(path), watcher = watcherPrototype(db);
  const result = watcher.ingest(record, map);
  assert.equal(result.link, 't3-thread://v2/env/worker');
  assert.equal(watcher.cursor('env', 'worker'), 1);
  db.close(); db = new DatabaseSync(path); watcher = watcherPrototype(db);
  assert.deepEqual(watcher.ingest(record, map), { replay: true });
  assert.equal(watcher.candidates.get(record).command_id, result.commandId);
  const next = { ...record, run: 'run2', sequence: 3, status: 'failed' };
  assert.equal(watcher.ingest(next, { ...map, run: 'run2' }).replay, false);
  assert.equal(watcher.cursor('env', 'worker'), 3);
  db.close();
});

test('wrong mappings, untrusted link text, and transaction failures do not advance cursor', () => {
  const db = new DatabaseSync(':memory:'); const watcher = watcherPrototype(db);
  assert.throws(() => watcher.ingest(record, { ...map, project: 'other' }));
  assert.throws(() => watcher.ingest({ ...record, source: '../other' }, { ...map, source: '../other' }));
  assert.throws(() => watcher.ingest({ ...record, status: 'running' }, map));
  db.exec("CREATE TRIGGER fail_cursor BEFORE INSERT ON candidate_cursors BEGIN SELECT RAISE(ABORT, 'fail'); END");
  assert.throws(() => watcher.ingest(record, map), /fail/);
  assert.equal(watcher.cursor('env', 'worker'), 0);
  assert.equal(watcher.candidates.get(record), undefined);
  db.close();
});

test('changed destination cannot advance and uncertain outcome requires reconciliation', () => {
  const db = new DatabaseSync(':memory:'); const watcher = watcherPrototype(db);
  watcher.ingest(record, map);
  assert.throws(() => watcher.ingest({ ...record, sequence: 2 }, { ...map, coordinator: 'new' }), /conflicts/);
  assert.equal(watcher.cursor('env', 'worker'), 1);
  const item = watcher.candidates.claim(record, map);
  assert.ok(item);
  assert.equal(watcher.candidates.claim(record, map), null);
  assert.throws(() => watcher.candidates.resolve(record, 'unknown'));
  assert.equal(watcher.candidates.resolve(record, 'accepted'), true);
  assert.equal(watcher.candidates.claim(record, map), null);
  db.close();
});
