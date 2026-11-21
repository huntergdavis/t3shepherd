#!/usr/bin/env node
// Operator-started pilot only. The client never receives the T3 session cookie.
import { readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApprovalPrototype } from "../prototypes/approval-broker.mjs";
import { localT3ApprovalAdapter } from "../prototypes/approval-t3-adapter.mjs";
import { approvalSocket, listenApprovalSocket, sendApproval } from "../prototypes/approval-socket.mjs";

const desk = process.env.DESK_DATA || join(homedir(), ".local/share/t3shepard/desk");
const directory = resolve(desk, "approval-broker");
const socketPath = join(directory, "broker.sock");
const [mode, ...args] = process.argv.slice(2);

try {
  if (mode === "serve" && !args.length) {
    const credential = readFileSync(3, "utf8").trim();
    if (!credential || /[\r\n]/.test(credential)) throw new Error("Invalid session input.");
    const credentialType = process.env.DESK_APPROVAL_CREDENTIAL || "cookie";
    if (!["cookie", "bearer"].includes(credentialType)) throw new Error("Invalid credential type.");
    process.umask(0o077);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    function readRoles(environmentId) {
      const roles = new DatabaseSync(join(desk, "roles.db"), { readOnly: true });
      try {
        return roles.prepare("SELECT project, role, thread FROM bindings WHERE environment_id=? AND until IS NULL").all(environmentId);
      } finally {
        roles.close();
      }
    }
    const db = new DatabaseSync(join(directory, "audit.db"));
    const adapter = credentialType === "bearer"
      ? localT3ApprovalAdapter({ bearerToken: credential })
      : localT3ApprovalAdapter({ cookie: credential });
    const broker = createApprovalPrototype({ db, readRoles, adapter });
    const server = approvalSocket(input => {
      if (input.action === "inspect") return broker.inspect(input);
      if (input.action === undefined) return broker.respond(input);
      return { outcome: "invalid-request" };
    });
    await listenApprovalSocket(server, socketPath);
    function shutdown() {
      server.close();
    }
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    console.error("Approval broker ready. Role claims are procedural and caller identity is unverified.");
  } else if (mode === "respond" && args.length === 6) {
    const [claimedActor, environmentId, projectId, threadId, requestId, decision] = args;
    const result = await sendApproval(socketPath, { claimedActor, environmentId, projectId, threadId, requestId, decision });
    console.log(JSON.stringify(result));
    if (result.outcome !== "dispatch-recorded") process.exitCode = 1;
  } else if (mode === "inspect" && args.length === 2) {
    const [claimedActor, attempt] = args;
    const result = await sendApproval(socketPath, { action: "inspect", claimedActor, attempt });
    console.log(JSON.stringify(result));
    if (!result.attempt) process.exitCode = 1;
  } else {
    console.error("Usage: approval-broker.mjs serve (owner session on FD 3) | respond CLAIM ENV PROJECT THREAD REQUEST accept|decline | inspect CLAIM ATTEMPT");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.code === "BROKER_SOCKET_PATH_TOO_LONG"
    ? "Approval broker socket path exceeds 107 bytes. Use a shorter DESK_DATA."
    : "Approval broker operation failed.");
  process.exitCode = 1;
}
