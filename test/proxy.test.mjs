import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { proxyWorkspace } from '../lib/proxy.mjs';

test('upstream disconnect during frame verification terminates downstream', async () => {
  let upstreamResponse;
  const upstream = http.createServer((_req, res) => {
    upstreamResponse = res;
    res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "frame-ancestors 'none'" });
    res.flushHeaders();
    res.write('partial');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const started = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
  const proxy = http.createServer((req, res) => {
    res.on('close', () => finished.resolve({ destroyed: res.destroyed, ended: res.writableFinished }));
    proxyWorkspace(req, res, new URL('http://127.0.0.1:' + upstream.address().port), 'env', async () => {
      started.resolve();
      await release.promise;
      return true;
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    const response = fetch('http://127.0.0.1:' + proxy.address().port + '/env/thread', { signal: AbortSignal.timeout(3000) });
    // Attach the rejection handler before forcing the disconnect.
    const rejected = assert.rejects(response, (error) => error.name !== 'TimeoutError');
    await started.promise;
    upstreamResponse.socket.destroy();
    const closed = await Promise.race([
      finished.promise,
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('downstream did not close')), 3000); timer.unref(); }),
    ]);
    assert.equal(closed.destroyed, true);
    assert.equal(closed.ended, false);
    await rejected;
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    release.resolve();
    proxy.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise((resolve) => proxy.close(resolve)), new Promise((resolve) => upstream.close(resolve))]);
  }
});
