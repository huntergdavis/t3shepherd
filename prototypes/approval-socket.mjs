import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstatSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";

export const approvalSocketLimit = 4096;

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
    socket.setEncoding("utf8");
    socket.setTimeout(30000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    let body = "";
    socket.on("data", async function receive(chunk) {
      body += chunk;
      if (Buffer.byteLength(body) > approvalSocketLimit) return socket.destroy();
      const end = body.indexOf("\n");
      if (end === -1) return;
      socket.off("data", receive);
      let result;
      try {
        const input = JSON.parse(body.slice(0, end));
        result = input && typeof input === "object" && !Array.isArray(input)
          ? await respond(input) : { outcome: "invalid-request" };
      } catch {
        result = { outcome: "broker-unavailable" };
      }
      socket.end(JSON.stringify(result) + "\n");
    });
  });
}

export async function sendApproval(socketPath, input) {
  checkSocketPath(socketPath);
  const socket = createConnection(socketPath);
  socket.setEncoding("utf8");
  socket.setTimeout(30000, () => socket.destroy(new Error("Approval broker timed out.")));
  socket.once("connect", () => socket.write(JSON.stringify(input) + "\n"));
  let body = "";
  for await (const chunk of socket) {
    body += chunk;
    if (Buffer.byteLength(body) > approvalSocketLimit) throw new Error("Invalid broker response.");
  }
  return JSON.parse(body);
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
