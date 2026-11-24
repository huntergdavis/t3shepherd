import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstatSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";

import { approvalRequestBodyLimit } from "../public/native-approval.js";

export const approvalSocketLimit = 4096;
export const approvalSocketRequestLimit = approvalRequestBodyLimit;
// A broker call can include short ticket/projection reads plus a 30 s send RPC.
const brokerTimeoutMs = 75_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });

// Linux sun_path holds 108 bytes including the terminating zero.
function checkSocketPath(path) {
  if (Buffer.byteLength(path) > 107) {
    const error = new Error("Approval broker socket path exceeds 107 bytes. Use a shorter DESK_DATA.");
    error.code = "BROKER_SOCKET_PATH_TOO_LONG";
    throw error;
  }
}

export function approvalSocket(respond) {
  return createServer((socket) => {
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    const body = [];
    let size = 0;
    socket.on("data", async function receive(chunk) {
      size += chunk.length;
      if (size > approvalSocketRequestLimit) return socket.destroy();
      body.push(chunk);
      const end = chunk.indexOf(10);
      if (end === -1) return;
      if (end !== chunk.length - 1) return socket.destroy();
      socket.off("data", receive);
      socket.setTimeout(brokerTimeoutMs);
      let result;
      try {
        const input = JSON.parse(utf8.decode(Buffer.concat(body, size)));
        result = input && typeof input === "object" && !Array.isArray(input)
          ? await respond(input) : { outcome: "invalid-request" };
      } catch {
        result = { outcome: "broker-unavailable" };
      }
      const reply = JSON.stringify(result) + "\n";
      socket.end(Buffer.byteLength(reply) > approvalSocketLimit
        ? '{"outcome":"broker-response-too-large"}\n' : reply);
    });
  });
}

export async function sendApproval(socketPath, input) {
  checkSocketPath(socketPath);
  const request = JSON.stringify(input) + "\n";
  if (Buffer.byteLength(request) > approvalSocketRequestLimit) throw new Error("Approval broker request is too large.");
  const socket = createConnection(socketPath);
  socket.setTimeout(brokerTimeoutMs, () => socket.destroy(new Error("Approval broker timed out.")));
  socket.once("connect", () => socket.write(request));
  const body = [];
  let size = 0;
  for await (const chunk of socket) {
    size += chunk.length;
    if (size > approvalSocketLimit) throw new Error("Invalid broker response.");
    body.push(chunk);
  }
  return JSON.parse(utf8.decode(Buffer.concat(body, size)));
}

// An abstract Linux socket serializes startup and is released by the kernel on exit.
export async function listenApprovalSocket(server, path) {
  checkSocketPath(path);
  const startup = createServer((socket) => socket.destroy());
  const lock = "\0shepherd-approval-" + createHash("sha256").update(path).digest("hex");
  startup.listen(lock);
  await once(startup, "listening");
  try {
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isSocket()) throw new Error("Broker path is not a socket.");
      const probe = createConnection(path);
      probe.setTimeout(1000, () => probe.destroy(new Error("Broker socket probe timed out.")));
      try {
        await once(probe, "connect");
        throw new Error("An approval broker is already listening.");
      } catch (error) {
        if (error.code !== "ECONNREFUSED") throw error;
        const current = lstatSync(path, { throwIfNoEntry: false });
        if (!current?.isSocket() || current.dev !== existing.dev || current.ino !== existing.ino)
          throw new Error("Broker socket changed during startup.");
        unlinkSync(path);
      } finally {
        probe.destroy();
      }
    }
    server.listen(path);
    await once(server, "listening");
  } finally {
    await new Promise((done) => startup.close(done));
  }
}
