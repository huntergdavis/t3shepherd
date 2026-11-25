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

test("Play isolation applies only to verified Workspace iframe documents and keeps upstream policy", async () => {
  const upstream = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    if (req.url === "/env/with-policy") res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
    res.end("<p>fixture</p>");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const target = new URL("http://127.0.0.1:" + upstream.address().port);
  const proxy = http.createServer((req, res) => proxyWorkspace(req, res, target, "env",
    async () => req.url !== "/env/unverified", req.headers["x-test-isolated"] === "yes"));
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const cases = [
      ["/env/thread", "iframe", true, "require-corp", "frame-ancestors 'self'"],
      ["/env/thread", "document", true, null, "frame-ancestors 'self'"],
      ["/env/thread", "iframe", false, null, "frame-ancestors 'self'"],
      ["/env/with-policy", "iframe", true, "credentialless", "frame-ancestors 'self'"],
      ["/env/unverified", "iframe", true, null, "frame-ancestors 'none'"],
      ["/preview", "iframe", true, null, "frame-ancestors 'none'"],
    ];
    for (const [path, dest, isolate, expectedCOEP, expectedCSP] of cases) {
      const response = await fetch("http://127.0.0.1:" + proxy.address().port + path, {
        headers: { "Sec-Fetch-Dest": dest, "X-Test-Isolated": isolate ? "yes" : "no" },
      });
      assert.equal(response.headers.get("cross-origin-embedder-policy"), expectedCOEP, path + " " + dest);
      assert.equal(response.headers.get("content-security-policy"), expectedCSP, path);
      if (path === "/env/thread" && isolate) assert.match(response.headers.get("vary"), /sec-fetch-dest/i);
      await response.text();
    }
  } finally {
    proxy.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
  }
});

test("isolated Workspace can embed signed T3 HTML assets without changing upstream authorization or framing", async () => {
  const signed = "/api/assets/fixture.signature/";
  const csp = "sandbox allow-scripts";
  const upstream = http.createServer((req, res) => {
    res.setHeader("Content-Type", req.url.endsWith(".png") ? "image/png" : "text/html; charset=utf-8");
    res.setHeader("Content-Security-Policy", csp);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Vary", "Accept-Encoding");
    if (req.url === signed + "protected.html" && req.headers.cookie !== "fixture=owner") res.statusCode = 403;
    if (req.url === signed + "download.html") res.setHeader("Content-Disposition", "attachment; filename=download.html");
    if (req.url === signed + "policy.html") res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
    res.end("fixture");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const target = new URL("http://127.0.0.1:" + upstream.address().port);
  const proxy = http.createServer((req, res) => proxyWorkspace(req, res, target, null,
    undefined, req.headers["x-test-isolated"] === "yes"));
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const cases = [
      { policy: "require-corp", varies: true },
      { method: "HEAD", policy: "require-corp", varies: true },
      { dest: "document", varies: true },
      { dest: "empty", varies: true },
      { enabled: false },
      { cookie: "", status: 403 },
      { file: "download.html" },
      { file: "policy.html", policy: "credentialless" },
      { file: "image.png" },
      { method: "POST" },
      { path: "/api/assets/unsigned/report.html" },
      { path: "/api/other/fixture.signature/report.html" },
    ];
    for (const { method = "GET", dest = "iframe", enabled = true, cookie = "fixture=owner", status = 200,
      file = "protected.html", path = signed + file, policy = null, varies = false } of cases) {
      const response = await fetch("http://127.0.0.1:" + proxy.address().port + path, {
        method,
        headers: { "Sec-Fetch-Dest": dest, "X-Test-Isolated": enabled ? "yes" : "no", Cookie: cookie },
      });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get("cross-origin-embedder-policy"), policy, path + " " + dest);
      assert.equal(response.headers.get("content-security-policy"), csp);
      assert.equal(response.headers.get("content-disposition"), file === "download.html" ? "attachment; filename=download.html" : null);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(response.headers.get("vary"), varies ? "Accept-Encoding, Sec-Fetch-Dest" : "Accept-Encoding");
      assert.equal(await response.text(), method === "HEAD" ? "" : "fixture");
    }
  } finally {
    proxy.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
  }
});
