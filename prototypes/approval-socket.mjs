import { createConnection, createServer } from "node:net";

const limit = 4096;

export function approvalSocket(respond) {
  return createServer((socket) => {
    socket.setEncoding("utf8");
    socket.setTimeout(30000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    let body = "";
    socket.on("data", async function receive(chunk) {
      body += chunk;
      if (Buffer.byteLength(body) > limit) return socket.destroy();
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
  const socket = createConnection(socketPath);
  socket.setEncoding("utf8");
  socket.setTimeout(30000, () => socket.destroy(new Error("Approval broker timed out.")));
  socket.once("connect", () => socket.write(JSON.stringify(input) + "\n"));
  let body = "";
  for await (const chunk of socket) {
    body += chunk;
    if (Buffer.byteLength(body) > limit) throw new Error("Invalid broker response.");
  }
  return JSON.parse(body);
}
