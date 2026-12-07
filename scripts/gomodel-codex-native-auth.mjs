import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { connect, createServer } from "node:net";
import { Transform } from "node:stream";
import { openAcknowledgementDirectory } from "../lib/gomodel-codex-operator.mjs";
import { selectDialAddress } from "../lib/gomodel-egress-relay.mjs";
import { directoryAnchor } from "../lib/gomodel-stage-supervision.mjs";

export const codexAuthHost = "auth.openai.com";
const authority = codexAuthHost + ":443";
const serverName = Buffer.from(codexAuthHost);
const maxBytes = 1024 * 1024;

// As in the Claude lane, inspect only the TLS ClientHello. Auth HTTP
// messages stay encrypted end to end.
function allowedHello(record) {
  if (record[0] !== 22 || record[1] !== 3 || record[5] !== 1) return false;
  const end = 9 + record.readUIntBE(6, 3);
  if (end !== record.length || end < 44) return false;
  let offset = 43;
  const length = size => {
    if (offset + size > end) throw new Error("Auth TLS hello refused");
    const value = record.readUIntBE(offset, size);
    offset += size;
    return value;
  };
  for (const size of [1, 2, 1]) {
    const bytes = length(size);
    offset += bytes;
  }
  const extensions = length(2);
  if (offset + extensions !== end) return false;
  let names = 0;
  while (offset < end) {
    const type = length(2), bytes = length(2), next = offset + bytes;
    if (next > end) return false;
    if (type === 0 && (++names !== 1 || bytes !== 5 + serverName.length ||
        length(2) !== bytes - 2 || length(1) !== 0 || length(2) !== serverName.length ||
        !record.subarray(offset, next).equals(serverName))) return false;
    offset = next;
  }
  return names === 1;
}

async function firstHello(socket) {
  let bytes = Buffer.alloc(0);
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    bytes = Buffer.concat([bytes, chunk]);
    if (bytes.length > 65536) break;
    if (bytes.length < 5) continue;
    const length = 5 + bytes.readUInt16BE(3);
    if (length > 16389) break;
    if (bytes.length < length) continue;
    if (allowedHello(bytes.subarray(0, length))) return bytes;
    break;
  }
  throw new Error("Auth TLS hello refused");
}

async function dialAuth(signal) {
  const selected = selectDialAddress(await lookup(codexAuthHost, { all: true, order: "verbatim" }));
  signal.throwIfAborted();
  return connect({ host: selected.address, family: selected.family, port: 443, signal, autoSelectFamily: false });
}

async function listen(server, options, root) {
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  });
  let closing;
  const stop = () => closing ??= (async () => {
    for (const socket of sockets) socket.destroy();
    try {
      if (server.listening) await new Promise((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
    } finally { await root.close(); }
  })();
  try { server.listen(options); await once(server, "listening"); }
  catch (error) { await stop(); throw error; }
  return stop;
}

export async function startCodexAuthRelay(directory, dial = dialAuth) {
  const root = await openAcknowledgementDirectory(directory);
  const path = directoryAnchor(root) + "/auth.sock";
  const pending = new Set();
  const server = createServer({ pauseOnConnect: true });
  server.on("connection", client => {
    if (pending.size >= 2) return client.destroy();
    const lifetime = new AbortController();
    const timer = setTimeout(() => client.destroy(), 30_000);
    client.once("close", () => { clearTimeout(timer); lifetime.abort(); });
    const job = (async () => {
      const hello = await firstHello(client);
      lifetime.signal.throwIfAborted();
      const target = await dial(lifetime.signal);
      const done = new Promise(resolve => target.once("close", resolve));
      const stop = () => target.destroy();
      target.on("error", () => client.destroy());
      target.once("close", () => client.destroy());
      lifetime.signal.addEventListener("abort", stop, { once: true });
      try {
        if (lifetime.signal.aborted) return;
        function meter(initial) {
          let bytes = initial;
          return new Transform({ transform(chunk, _encoding, finish) {
            bytes += chunk.length;
            if (bytes > maxBytes) { client.destroy(); return finish(); }
            finish(null, chunk);
          } });
        }
        target.write(hello);
        client.pipe(meter(hello.length)).pipe(target);
        target.pipe(meter(0)).pipe(client);
        await done;
      } finally {
        stop();
        await done;
        lifetime.signal.removeEventListener("abort", stop);
      }
    })().catch(() => client.destroy());
    pending.add(job);
    void job.then(() => pending.delete(job));
  });
  const stop = await listen(server, { path }, root);
  try { await chmod(path, 0o600); }
  catch (error) { await stop(); throw error; }
  return async () => { await stop(); await Promise.all(pending); return true; };
}

export async function startCodexAuthConnect(directory) {
  const root = await openAcknowledgementDirectory(directory);
  const path = directoryAnchor(root) + "/auth.sock";
  const server = httpServer({ headersTimeout: 5000, maxHeaderSize: 4096 }, (_req, res) => res.writeHead(405).end());
  server.maxConnections = 4;
  server.on("connect", (req, client, head) => {
    client.setTimeout(30_000, () => client.destroy());
    if (req.url !== authority || req.headersDistinct.host?.length !== 1 || req.headers.host !== authority ||
        req.headers["proxy-authorization"] || req.headers["content-length"] || req.headers["transfer-encoding"]) {
      return client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
    const target = connect(path);
    client.once("close", () => target.destroy());
    target.on("error", () => client.destroy());
    target.once("close", () => client.destroy());
    target.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) target.write(head);
      client.pipe(target).pipe(client);
    });
  });
  const stop = await listen(server, { host: "127.0.0.1", port: 0 }, root);
  return { url: "http://127.0.0.1:" + server.address().port, stop };
}
