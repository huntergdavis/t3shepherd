import { once } from "node:events";
import { createServer, request } from "node:http";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { acknowledgementMaxBytes } from "../lib/gomodel-codex-operator.mjs";

const refused = () => new Error("durable intake unavailable");

async function openSocketDirectory(work) {
  // Use the private directory inode and a short pathname even for deep roots.
  return open(work, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

export async function serveDurableIntake(work, admit, maxBytes = acknowledgementMaxBytes, { useDeadlines = true } = {}) {
  const directory = await openSocketDirectory(work);
  const timeouts = useDeadlines ? { headersTimeout: 5000, requestTimeout: 5000 } :
    { headersTimeout: 0, requestTimeout: 0, keepAliveTimeout: 0 };
  const server = createServer(timeouts, async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/turn") throw refused();
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw refused();
        chunks.push(chunk);
      }
      const submission = JSON.parse(Buffer.concat(chunks));
      if (!await admit(submission, () => !res.destroyed)) throw refused();
      res.writeHead(200).end();
    } catch {
      if (!res.destroyed) res.writeHead(409).end();
    }
  });
  try {
    server.listen(join("/proc/self/fd", String(directory.fd), "intake.sock"));
    await once(server, "listening");
  } catch (error) {
    await directory.close();
    throw error;
  }
  return async () => {
    try {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    } finally { await directory.close(); }
  };
}

export async function submitDurableIntake(work, submission, { signal = AbortSignal.timeout(5000) } = {}) {
  const directory = await openSocketDirectory(work);
  try {
    await new Promise((resolve, reject) => {
      const body = JSON.stringify(submission);
      const client = request({
        socketPath: join("/proc/self/fd", String(directory.fd), "intake.sock"),
        method: "POST", path: "/turn", signal,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, response => {
        response.once("error", reject);
        response.once("end", () => response.statusCode === 200 ? resolve() : reject(refused()));
        response.resume();
      });
      client.once("error", reject);
      client.end(body);
    });
  } catch { throw refused(); }
  finally { await directory.close(); }
}
