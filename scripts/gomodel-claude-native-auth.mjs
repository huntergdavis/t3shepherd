import { once } from "node:events";
import { lookup } from "node:dns/promises";
import { constants } from "node:fs";
import { chmod, open, readFile, readdir, readlink } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { connect, createServer } from "node:net";
import { Transform } from "node:stream";
import { selectDialAddress } from "../lib/gomodel-egress-relay.mjs";

const authHost = "platform.claude.com";
const authority = authHost + ":443";
const maxBytes = 1024 * 1024;

async function listen(server, options) {
  server.listen(options);
  await once(server, "listening");
}

function managed(server, stopExtra = async () => {}) {
  const clients = new Set();
  server.on("connection", socket => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => clients.delete(socket));
  });
  return async () => {
    for (const socket of clients) socket.destroy();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await stopExtra();
  };
}

// Read just the first TLS handshake record. Checking the plaintext SNI
// leaves the authentication HTTP exchange encrypted end to end.
function allowedHello(record) {
  if (record[0] !== 22 || record[1] !== 3 || record[5] !== 1) return false;
  const end = 9 + record.readUIntBE(6, 3);
  if (end !== record.length || end < 44) return false;
  let offset = 43;
  const skip = size => { offset += size; if (offset > end) throw new Error("Invalid TLS hello"); };
  const length = size => {
    if (offset + size > end) throw new Error("Invalid TLS hello");
    const value = record.readUIntBE(offset, size);
    offset += size;
    return value;
  };
  skip(length(1));
  skip(length(2));
  skip(length(1));
  const extensions = length(2);
  if (offset + extensions !== end) return false;
  let names = 0;
  while (offset < end) {
    const type = length(2), bytes = length(2), next = offset + bytes;
    if (next > end) return false;
    if (type === 0) {
      if (++names !== 1 || bytes !== 5 + authHost.length ||
          length(2) !== bytes - 2 || length(1) !== 0 || length(2) !== authHost.length ||
          !record.subarray(offset, next).equals(Buffer.from(authHost))) return false;
      offset = next;
    } else {
      skip(bytes);
    }
  }
  return names === 1;
}

async function firstHello(socket) {
  let record = Buffer.alloc(0);
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    record = Buffer.concat([record, chunk]);
    if (record.length > 64 * 1024) break;
    if (record.length < 5) continue;
    const size = 5 + record.readUInt16BE(3);
    if (size > 16389) break;
    if (record.length < size) continue;
    if (allowedHello(record.subarray(0, size))) return record;
    break;
  }
  throw new Error("Auth TLS hello refused");
}

async function dialAuth(signal) {
  const selected = selectDialAddress(await lookup(authHost, { all: true, order: "verbatim" }));
  signal.throwIfAborted();
  return connect({ host: selected.address, family: selected.family, port: 443, signal });
}

// The filesystem socket is mounted inside the private lane. Its only
// operation carries opaque bytes to the fixed auth endpoint.
export async function startClaudeAuthRelay(directory, { dial = dialAuth, record = () => {} } = {}) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const path = "/proc/self/fd/" + handle.fd + "/auth.sock";
  const server = createServer({ pauseOnConnect: true });
  let active = 0;
  server.on("connection", client => {
    if (active >= 2) return client.destroy();
    active++;
    const started = new Date().toISOString();
    const bytes = [0, 0];
    let target;
    const lifetime = new AbortController();
    const timer = setTimeout(() => client.destroy(), 30_000);
    client.once("close", () => {
      lifetime.abort();
      active--;
      clearTimeout(timer);
      target?.destroy();
      record({ host: authHost, time: started, sentBytes: bytes[0], receivedBytes: bytes[1] });
    });
    const meter = index => new Transform({
      transform(data, _encoding, done) {
        bytes[index] += data.length;
        if (bytes[index] > maxBytes) {
          client.destroy();
          return done();
        }
        done(null, data);
      },
    });
    void firstHello(client).then(async hello => {
      lifetime.signal.throwIfAborted();
      const socket = await dial(lifetime.signal);
      target = socket;
      socket.on("error", () => client.destroy());
      socket.once("close", () => client.destroy());
      if (lifetime.signal.aborted) return socket.destroy();
      bytes[0] = hello.length;
      socket.write(hello);
      client.pipe(meter(0)).pipe(socket);
      socket.pipe(meter(1)).pipe(client);
    }).catch(() => client.destroy());
  });
  const stop = managed(server, () => handle.close());
  try {
    await listen(server, { path });
    await chmod(path, 0o600);
    return stop;
  } catch (error) {
    if (server.listening) await stop(); else await handle.close();
    throw error;
  }
}

export async function startClaudeAuthConnect(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const path = "/proc/self/fd/" + handle.fd + "/auth.sock";
  const server = httpServer({ headersTimeout: 5000 }, (_req, res) => res.writeHead(405).end());
  server.on("connect", (req, client, head) => {
    client.setTimeout(30000, () => client.destroy());
    if (req.url !== authority || req.headersDistinct.host?.length !== 1 ||
        req.headers.host !== authority || req.headers["proxy-authorization"]) {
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
  const stop = managed(server, () => handle.close());
  try {
    await listen(server, { host: "127.0.0.1", port: 0 });
    return { url: "http://127.0.0.1:" + server.address().port, stop };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// This is a lane-local ownership corroboration, not a security boundary
// against another trusted process that obtains a shared descriptor.
export async function ownsClaudeSocket(pid, socket) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || socket.destroyed ||
      socket.localAddress !== "127.0.0.1" || socket.remoteAddress !== "127.0.0.1") return false;
  const endpoint = port => "0100007F:" + port.toString(16).padStart(4, "0").toUpperCase();
  const local = endpoint(socket.remotePort), remote = endpoint(socket.localPort);
  const entries = (await readFile("/proc/net/tcp", "utf8")).split("\n").map(line => line.trim().split(/\s+/));
  const matches = entries.filter(row => row[1] === local && row[2] === remote && row[3] === "01");
  if (matches.length !== 1 || !/^[1-9]\d*$/.test(matches[0][9])) return false;
  const root = "/proc/" + pid + "/fd";
  const target = "socket:[" + matches[0][9] + "]";
  for (const fd of await readdir(root)) {
    if (await readlink(root + "/" + fd).catch(() => null) === target) return !socket.destroyed;
  }
  return false;
}
