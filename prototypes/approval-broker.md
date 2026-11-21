# Local per-request approval prototype

**Current limitation:** the shipped loopback adapter cannot prove that ticket and socket dispatch remain bound to the intended T3 environment. It refuses both accept and decline with `environment-binding-unavailable` before a claim or dispatch. This pilot cannot currently approve requests; use native owner handling. Descriptor checks do not eliminate an environment-switch race. A replacement adapter must explicitly declare environment binding, which is a contract assertion requiring independent evidence, not proof by itself.

**Caller identity is unverified.** Under the owner's accepted procedural trust model, a caller supplies its claimed T3 thread ID. The broker checks active role registrations and records the claim. Another process with the same UID can claim the same ID or alter the role database, broker, audit store, or upstream service. File modes, a Unix socket, and an inherited credential descriptor do not establish a same-UID security boundary. Anyone controlling that account is trusted. No runtime mode or OS sudo policy is changed.

## Scope and protocol

| Claimed role | Eligible target |
| --- | --- |
| Coordinator | Registered worker in the Coordinator's own project |
| VP | Registered worker or Coordinator in any project |
| Any broker caller | VP targets go to the owner. Self-approval is refused. |

The explicit worker roles are Worker, Writer, Researcher, Reviewer, Reviewer 1, and Reviewer 2. Missing, duplicate, mismatched, or unrecognized target bindings cannot authorize a response. Lookup uses the active desk role table. The broker checks again after the pending-request read. An unavailable role store at either read refuses the operation and audits the claimed actor, exact target, and decision without recording the underlying diagnostic. Role lookup and native dispatch are separate operations, so this cannot guarantee an atomic revocation across both systems.

The adapter reads the environment descriptor and exact thread projection, then matches environment, project, thread, and request. The request must be pending, one of the five approval kinds, and have a live provider response capability. The installed T3 revision defines the public command as `runtime-request.respond` with `commandId`, `threadId`, `requestId`, and a decision. The broker permits only `accept` or `decline` offered by the exact approval item. The native defaults apply when that item omits options. An explicit empty list permits neither choice. Missing or ambiguous approval items and unavailable choices produce no dispatch or durable claim. Native MCP `t3_pending_request` covers user input through its own access checks. This prototype is limited to approvals. [Installed command and result schema](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/contracts/src/orchestrationV2.ts#L3510)

For an independently verified environment-bound adapter, one durable SQLite claim per exact target is inserted before dispatch. A competing broker response or a replay cannot send a second command, including after database reopen. Native T3 checks pending state under its target-thread dispatch lock, which protects a denial already recorded by the owner or another native client. The prototype does not alter that state. After an uncertain dispatch or process death, keep the claim and reconcile with T3 as the owner. Never delete a claim to retry blindly.

Audit rows contain the claimed actor, decision, exact target, attempt, timestamp, and result. The broker uses the attempt as the native command ID. A valid sequence means **dispatch recorded**. Provider delivery remains unverified with the loopback adapter. The disposable adapter exercises separate delivery evidence correlated by attempt and sequence. No credential, WebSocket ticket, or raw response body is recorded by the broker.

## Operator choices and review

The command is opt-in and has no service unit or desk route. The `serve` mode expects an operator-provided owner T3 session cookie on private inherited FD 3. The client mode accepts only the claimed actor, environment, project, thread, request, and decision. The broker holds the cookie in memory and uses only the fixed loopback T3 service. The client never receives the cookie. T3 requires the existing broader `orchestration:operate` scope for dispatch, so the broker host and local T3 service are in the credential trust boundary. [Installed RPC authorization](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/apps/server/src/auth/RpcAuthorization.ts#L43)

On Linux, the absolute socket pathname must fit in 107 bytes. Use a shorter `DESK_DATA` if either command reports an overlong path. The pilot serializes startup with a kernel-owned abstract Unix socket. An active listener or a non-socket file is left in place. A refused connection permits recovery only if the original filesystem socket still has the same inode and device. SIGTERM and SIGINT close the listener normally. After a forced exit, the next start can reclaim the stale socket without replacing the audit database.

- **Procedural mode, accepted for this design:** name the person who provisions and revokes the broker session and the person who maintains registrations. Explicitly accept shared-UID impersonation and tampering risk. Keep native owner handling for VP-level, ambiguous, and uncertain requests. The prototype does not issue, copy, or rotate credentials.
- **Stronger isolation, if desired later:** put VP/Coordinator clients and the broker/T3 control plane in separate protected execution domains. Bind grants to an OS-attested caller or an isolated client key and review the credential and audit stores separately. This is optional hardening and has not been verified.

First independent review should cover scope, role ambiguity, credentials, and how the audit labels caller claims. Second should exercise the installed protocol fixture, concurrent denial, restart/replay, and uncertainty about provider delivery. Tests use a disposable Unix socket, SQLite databases, and mocked T3 transport. Live credential provisioning, real provider delivery, and operational hardening are outside this draft.
