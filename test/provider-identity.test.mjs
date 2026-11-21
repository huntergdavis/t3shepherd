import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBoundSnapshot } from '../provider-identity.mjs';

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
  await assert.rejects(readBoundSnapshot(new URL('http://localhost'), ''), /cannot be verified/);
  assert.equal(socket.closed, true);
});
