import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBoundSnapshot } from '../provider-identity.mjs';

async function rejection(promise) {
  let caught;
  await assert.rejects(promise, (error) => { caught = error; return true; });
  return caught;
}

test('one connection returns only referenced provider identities', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 'fixture' }));
  const instances = [];
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    constructor() { instances.push(this); queueMicrotask(() => this.onopen()); }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.tag === 'server.getConfig') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: { environmentId: 'env' }, settings: { providerInstances: { p: { driver: 'pi', displayName: 'Agent', config: { binaryPath: 'secret' } }, other: { driver: 'x' } }, secretProviders: { vault: {} } } } } }) }));
      if (request.tag === 'orchestration.subscribeShell') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Chunk', requestId: 'shell', values: [{ kind: 'snapshot', snapshot: { projects: [], threads: [{ providerInstanceId: 'p' }] } }] }) }));
    }
    close() { this.closed = true; }
  };
  const result = await readBoundSnapshot(new URL('http://localhost'), 'cookie');
  assert.equal(instances.length, 1);
  assert.equal(instances[0].closed, true);
  assert.deepEqual({ ...result.entries }, { p: { id: 'p', driver: 'pi', displayName: 'Agent' } });
  assert.doesNotMatch(JSON.stringify(result), /binaryPath|secretProviders|other/);
});

test('missing environment fails closed and closes the connection', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 'fixture' }));
  let socket;
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    constructor() { socket = this; queueMicrotask(() => this.onopen()); }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.tag === 'server.getConfig') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: {}, settings: {} } } }) }));
      if (request.tag === 'orchestration.subscribeShell') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Chunk', requestId: 'shell', values: [{ kind: 'snapshot', snapshot: { projects: [], threads: [] } }] }) }));
    }
    close() { this.closed = true; }
  };
  await assert.rejects(readBoundSnapshot(new URL('http://localhost'), ''), /cannot be verified/);
  assert.equal(socket.closed, true);
});

test('an array providerInstances is rejected and the connection closes', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 'fixture' }));
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  let socket;
  globalThis.WebSocket = class {
    constructor() { socket = this; queueMicrotask(() => this.onopen()); }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.tag === 'server.getConfig') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: { environmentId: 'env' }, settings: { providerInstances: [] } } } }) }));
      if (request.tag === 'orchestration.subscribeShell') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Chunk', requestId: 'shell', values: [{ kind: 'snapshot', snapshot: { projects: [], threads: [] } }] }) }));
    }
    close() { this.closed = true; }
  };
  const error = await rejection(readBoundSnapshot(new URL('http://localhost'), ''));
  assert.equal(error.bootstrapStage, 'validate');
  assert.equal(socket.closed, true);
});

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

test('initial shell may arrive after 30 seconds while ticket and config retain their shorter bound', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 'fixture' }));
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const configRequested = Promise.withResolvers(), shellRequested = Promise.withResolvers();
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.tag === 'server.getConfig') {
        configRequested.resolve();
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: { environmentId: 'env' }, settings: {} } } }) }), 20_000);
      }
      if (request.tag === 'orchestration.subscribeShell') {
        shellRequested.resolve();
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Chunk', requestId: 'shell', values: [{ kind: 'snapshot', snapshot: { projects: [], threads: [] } }] }) }), 31_000);
      }
    }
    close() { this.closed = true; }
  };
  const pending = readBoundSnapshot(new URL('http://localhost'), '', 30_000, 'env', undefined, 120_000);
  await configRequested.promise;
  t.mock.timers.tick(20_000);
  await shellRequested.promise;
  t.mock.timers.tick(31_000);
  await flush();
  assert.equal((await pending).environment.environmentId, 'env');
});

test('default reads keep one shared 30 second socket deadline across open, config, and shell', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 'fixture' }));
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const configRequested = Promise.withResolvers(), shellRequested = Promise.withResolvers();
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.tag === 'server.getConfig') {
        configRequested.resolve();
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: { environmentId: 'env' }, settings: {} } } }) }), 20_000);
      }
      if (request.tag === 'orchestration.subscribeShell') shellRequested.resolve();
    }
    close() { this.closed = true; }
  };
  const pending = readBoundSnapshot(new URL('http://localhost'), '', 30_000, 'env');
  const rejected = rejection(pending);
  await configRequested.promise;
  t.mock.timers.tick(20_000);
  await shellRequested.promise;
  t.mock.timers.tick(9_999);
  await flush();
  t.mock.timers.tick(1);
  const error = await rejected;
  assert.equal(error.bootstrapStage, 'shell-timeout');
});

test('a duplicate config reply fails validation and cannot rearm the extended shell deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 'fixture' }));
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const duplicateScheduled = Promise.withResolvers();
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.tag === 'server.getConfig') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: { environmentId: 'env' }, settings: {} } } }) }));
      if (request.tag === 'orchestration.subscribeShell') {
        duplicateScheduled.resolve();
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: { environmentId: 'env' }, settings: {} } } }) }), 60_000);
      }
    }
    close() { this.closed = true; }
  };
  const pending = readBoundSnapshot(new URL('http://localhost'), '', 30_000, 'env', undefined, 120_000);
  const rejected = rejection(pending);
  await duplicateScheduled.promise;
  t.mock.timers.tick(60_000);
  const error = await rejected;
  assert.equal(error.bootstrapStage, 'validate');
});

test('initial shell timeout is staged and closes the same socket', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 'fixture' }));
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  let socket;
  const shellRequested = Promise.withResolvers();
  globalThis.WebSocket = class {
    constructor() { socket = this; queueMicrotask(() => this.onopen?.()); }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.tag === 'server.getConfig') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: { environmentId: 'env' }, settings: {} } } }) }));
      if (request.tag === 'orchestration.subscribeShell') shellRequested.resolve();
    }
    close() { this.closed = true; }
  };
  const pending = readBoundSnapshot(new URL('http://localhost'), '', 30_000, 'env', undefined, 120_000);
  const rejected = rejection(pending);
  await shellRequested.promise;
  t.mock.timers.tick(120_000);
  await flush();
  const error = await rejected;
  assert.equal(error.bootstrapStage, 'shell-timeout');
  assert.equal(socket.closed, true);
});

test('socket environment mismatch remains fail-closed and is staged as validation', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 'fixture' }));
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen()); }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.tag === 'server.getConfig') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ _tag: 'Exit', requestId: 'config', exit: { _tag: 'Success', value: { environment: { environmentId: 'other' }, settings: {} } } }) }));
    }
    close() { this.closed = true; }
  };
  const error = await rejection(readBoundSnapshot(new URL('http://localhost'), '', 30_000, 'env', undefined, 120_000));
  assert.equal(error.bootstrapStage, 'validate');
  assert.equal(error.environmentChanged, true);
});
