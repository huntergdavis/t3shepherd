#!/usr/bin/env node
// Operator-started pilot only. The client never receives the T3 session cookie.
import { readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { approvalCheckInterval, createApprovalActivityPoller, matchesApprovalHandoff, reconcileApprovalHandoff } from "../lib/approval-activity.mjs";
import { decodeApprovalRequestId } from "../lib/approval-request-token.mjs";
import { t3SocketRequests } from "../lib/t3-socket.mjs";
import { createApprovalPrototype } from "../prototypes/approval-broker.mjs";
import { localT3ApprovalAdapter } from "../prototypes/approval-t3-adapter.mjs";
import { approvalSocketLimit, approvalSocket, listenApprovalSocket, sendApproval } from "../prototypes/approval-socket.mjs";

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
        const hasAuthority = roles.prepare("PRAGMA table_info(bindings)").all()
          .some(column => column.name === "approval_authority");
        return roles.prepare(`SELECT project, role, thread, ${hasAuthority ? "approval_authority" : "0"} AS approvalAuthority
          FROM bindings WHERE environment_id=? AND until IS NULL`).all(environmentId);
      } finally {
        roles.close();
      }
    }
    const db = new DatabaseSync(join(directory, "audit.db"));
    const adapter = credentialType === "bearer"
      ? localT3ApprovalAdapter({ bearerToken: credential })
      : localT3ApprovalAdapter({ cookie: credential });
    const broker = createApprovalPrototype({ db, readRoles, adapter });
    const environmentId = process.env.DESK_APPROVAL_WATCH_ENVIRONMENT;
    const approverThreadId = process.env.DESK_APPROVAL_WATCH_THREAD;
    const watchEnabled = environmentId !== undefined || approverThreadId !== undefined;
    if (watchEnabled && (credentialType !== "bearer" || ![environmentId, approverThreadId].every(
      id => typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id,
    ))) throw new Error("The approval watcher requires a scoped bearer and exact environment and recipient.");
    const exchange = (env, requests, timeoutMs) => t3SocketRequests(new URL("http://127.0.0.1:3773"),
      undefined, env, requests, { bearerToken: credential, timeoutMs });
    const readHandoff = watchEnabled ? (env, requests) => {
      if (env !== environmentId) throw new Error("Handoff environment changed.");
      return exchange(env, requests, 4000);
    } : undefined;
    const server = approvalSocket(async input => {
      if (input.action === "review-handoff" || input.action === "respond-handoff") {
        const target = await reconcileApprovalHandoff(db, readRoles, input,
          input.claimedActor === approverThreadId ? readHandoff : undefined);
        if (!target) return { outcome: "handoff-unavailable" };
        if (input.action === "respond-handoff") {
          if (!matchesApprovalHandoff(input.handoffReference, target, input.reviewedCard))
            return { outcome: "handoff-changed" };
          return broker.respond({ ...target, decision: input.decision, reviewedCard: input.reviewedCard });
        }
        const review = await broker.review(target);
        if (review.outcome === "review-ready" &&
            !matchesApprovalHandoff(input.handoffReference, target, review.reviewedCard))
          return { outcome: "handoff-changed" };
        return Buffer.byteLength(JSON.stringify(review) + "\n") > approvalSocketLimit
          ? { outcome: "review-too-large" } : review;
      }
      if (input.action === "review") {
        const review = await broker.review(input);
        // Refuse the whole review rather than silently omitting context.
        if (Buffer.byteLength(JSON.stringify(review) + "\n") > approvalSocketLimit)
          return { outcome: "review-too-large" };
        return review;
      }
      if (input.action === "inspect") return broker.inspect(input);
      if (input.action === undefined) return broker.respond(input);
      return { outcome: "invalid-request" };
    });
    const poller = watchEnabled ? createApprovalActivityPoller({
      db, environmentId, approverThreadId, readRoles,
      exchange,
    }) : null;
    await listenApprovalSocket(server, socketPath);
    const check = () => poller.check().then(({ recorded, unavailable }) => {
      if (recorded || unavailable) console.error(`Approval activity: ${recorded} recorded, ${unavailable} unavailable or unconfirmed.`);
    }).catch(() => console.error("Approval activity check unavailable."));
    const timer = poller ? setInterval(check, approvalCheckInterval) : null;
    if (poller) check();
    function shutdown() {
      clearInterval(timer);
      poller?.stop();
      server.close();
    }
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    console.error("Approval broker ready. Role claims are procedural and caller identity is unverified.");
  } else if ((mode === "review-handoff" && args.length === 2) ||
      (mode === "respond-handoff" && args.length === 4)) {
    const [claimedActor, handoffReference, decision, reviewedCard] = args;
    const result = await sendApproval(socketPath, { action: mode, claimedActor, handoffReference, decision, reviewedCard });
    console.log(JSON.stringify(result));
    if (result.outcome !== (mode === "review-handoff" ? "review-ready" : "dispatch-recorded")) process.exitCode = 1;
  } else if (["review", "review-v1"].includes(mode) && args.length === 5) {
    const [claimedActor, environmentId, projectId, threadId, request] = args;
    const requestId = mode === "review-v1" ? decodeApprovalRequestId(request) : request;
    const result = await sendApproval(socketPath, { action: "review", claimedActor, environmentId, projectId, threadId, requestId });
    console.log(JSON.stringify(result));
    if (result.outcome !== "review-ready") process.exitCode = 1;
  } else if ((mode === "respond" && [6, 7].includes(args.length)) || (mode === "respond-v1" && args.length === 7)) {
    const [claimedActor, environmentId, projectId, threadId, request, decision, reviewedCard] = args;
    const requestId = mode === "respond-v1" ? decodeApprovalRequestId(request) : request;
    const result = await sendApproval(socketPath, { claimedActor, environmentId, projectId, threadId, requestId, decision, reviewedCard });
    console.log(JSON.stringify(result));
    if (result.outcome !== "dispatch-recorded") process.exitCode = 1;
  } else if (mode === "inspect" && args.length === 2) {
    const [claimedActor, attempt] = args;
    const result = await sendApproval(socketPath, { action: "inspect", claimedActor, attempt });
    console.log(JSON.stringify(result));
    if (!result.attempt) process.exitCode = 1;
  } else {
    console.error("Usage: approval-broker.mjs serve (owner session on FD 3) | review CLAIM ENV PROJECT THREAD REQUEST | respond CLAIM ENV PROJECT THREAD REQUEST accept|decline [REVIEWED_CARD] | inspect CLAIM ATTEMPT");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.code === "BROKER_SOCKET_PATH_TOO_LONG"
    ? "Approval broker socket path exceeds 107 bytes. Use a shorter DESK_DATA."
    : "Approval broker operation failed.");
  process.exitCode = 1;
}
