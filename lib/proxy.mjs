import http from "node:http";

const hopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

function cleanHeaders(headers) {
  const out = { ...headers };
  const tokens = String(headers.connection || "")
    .toLowerCase()
    .split(",")
    .map((v) => v.trim());
  for (const key of [...hopHeaders, ...tokens]) delete out[key];
  return out;
}

function isolateFrame(req, headers) {
  if (headers["cross-origin-embedder-policy"]) return;
  const vary = headers.vary ? headers.vary.split(",").map(value => value.trim()) : [];
  if (!vary.some(value => ["*", "sec-fetch-dest"].includes(value.toLowerCase())))
    headers.vary = [...vary, "Sec-Fetch-Dest"].join(", ");
  if (req.headers["sec-fetch-dest"] === "iframe")
    headers["cross-origin-embedder-policy"] = "require-corp";
}

function upstreamHeaders(req) {
  const headers = cleanHeaders(req.headers);
  for (const key of Object.keys(headers)) {
    if (
      key === "forwarded" ||
      key.startsWith("x-forwarded-") ||
      key.startsWith("tailscale-")
    )
      delete headers[key];
  }
  return headers;
}

export function proxyWorkspace(req, res, target, environmentId, verifyEnvironment = async () => false, isolateWorkspace = false) {
  // The caller may have awaited a descriptor after the client went away.
  // A close listener installed below cannot observe an earlier close.
  if (res.destroyed || res.writableEnded || req.aborted) return;
  const request = http.request(
    target,
    { method: req.method, path: req.url, headers: upstreamHeaders(req) },
    async (upstream) => {
      let failed = false;
      const failUpstream = () => {
        failed = true;
        if (!res.destroyed) res.destroy();
      };
      upstream.on("error", failUpstream);
      upstream.on("aborted", failUpstream);
      upstream.on("close", () => { if (!upstream.complete) failUpstream(); });
      const headers = cleanHeaders(upstream.headers);
      const path = req.url.split("?")[0];
      const workspace =
        path === "/" ||
        (environmentId &&
          path.startsWith("/" + environmentId + "/") &&
          /^\/[\w-]+\/[\w-]+\/?$/.test(path));
      const html = upstream.statusCode === 200 && /^text\/html(?:\s*;|$)/i.test(headers["content-type"] || "");
      // Only T3's SPA entry documents get a relaxation of upstream framing restrictions.
      if (
        workspace &&
        html &&
        headers["content-security-policy"] === "frame-ancestors 'none'" &&
        await verifyEnvironment()
      ) {
        headers["content-security-policy"] = "frame-ancestors 'self'";
        headers["x-frame-options"] = "SAMEORIGIN";
        // A verified, same-origin workspace iframe must opt into the isolated desk's embedder policy.
        if (isolateWorkspace) isolateFrame(req, headers);
      } else if (
        isolateWorkspace && html && ["GET", "HEAD"].includes(req.method) &&
        /^\/api\/assets\/[\w-]+\.[\w-]+\/[^/]+$/.test(path) &&
        !/^attachment(?:\s*;|$)/i.test(headers["content-disposition"] || "")
      ) {
        // T3 authorizes the signed asset upstream. Keep its framing, sandbox and asset headers intact.
        isolateFrame(req, headers);
      }
      if (failed || res.destroyed || res.writableEnded) return;
      res.writeHead(upstream.statusCode, headers);
      upstream.pipe(res);
    },
  );
  res.on("close", () => {
    if (!res.writableEnded) request.destroy();
  });
  request.on("error", () => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) res.writeHead(502);
    res.end("T3 is unavailable.");
  });
  req.pipe(request);
}

export function proxyUpgrade(req, socket, head, target) {
  const headers = {
    ...upstreamHeaders(req),
    connection: "Upgrade",
    upgrade: "websocket",
  };
  const request = http.request(target, { path: req.url, headers });
  const abortHandshake = () => request.destroy();
  const deadline = setTimeout(abortHandshake, 10_000);
  deadline.unref();
  const cleanHandshake = () => {
    clearTimeout(deadline);
    socket.off("close", abortHandshake);
    socket.off("error", abortHandshake);
  };
  socket.once("close", abortHandshake);
  socket.once("error", abortHandshake);
  request.once("close", cleanHandshake);
  request.on("error", () => socket.destroy());
  request.on("response", (response) => {
    response.resume();
    socket.end(
      "HTTP/1.1 " +
        response.statusCode +
        " Rejected\r\nConnection: close\r\n\r\n",
    );
  });
  request.on("upgrade", (response, upstream, upstreamHead) => {
    cleanHandshake();
    const lines = ["HTTP/1.1 101 Switching Protocols"];
    for (let i = 0; i < response.rawHeaders.length; i += 2)
      lines.push(response.rawHeaders[i] + ": " + response.rawHeaders[i + 1]);
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length) upstream.write(head);
    if (upstreamHead.length) socket.write(upstreamHead);
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.pipe(socket).pipe(upstream);
  });
  request.end();
}
