# Local per-request approval prototype

The loopback adapter uses the existing T3 decision RPC. The final environment and approval checks are made on the socket that sends the decision. The owner accepted the same read-then-respond behavior as the T3 web interface. A provider can change a choice between the final read and native processing. T3 checks that the request is still pending under its target-thread dispatch lock.

Before evaluating a T3 upgrade, run `npm run test:approval-upgrade`, then `node scripts/check-t3-approval-contract.mjs /path/to/t3-source EXACT_40_CHARACTER_COMMIT`. The script compares the source blobs for the approval command, environment RPC, authentication and dispatcher against the installed release baseline. Exit 1 means a file changed and needs review. Exit 2 means candidate source is unavailable. Verify source-to-binary provenance, startup and approval behavior separately against the disposable candidate before any production cutover.

**Caller identity is unverified.** Under the owner's accepted procedural trust model, a caller supplies its claimed T3 thread ID. The broker checks active role registrations and records the claim. Another process with the same UID can claim the same ID or alter the role database, broker, audit store, or upstream service. File modes, a Unix socket, and an inherited credential descriptor do not establish a same-UID security boundary. Anyone controlling that account is trusted. No runtime mode or OS sudo policy is changed.

## Scope and protocol

| Claimed role | Eligible target |
| --- | --- |
| Coordinator | Registered worker in the Coordinator's own project |
| VP | Registered worker or Coordinator in any project |
| Any broker caller | VP targets go to the owner. Self-approval is refused. |

The explicit worker roles are Worker, Writer, Researcher, Reviewer, Reviewer 1, and Reviewer 2. Missing, duplicate, mismatched, or unrecognized target bindings cannot authorize a response. Lookup uses the active desk role table. The broker checks again after the pending-request read and immediately before sending. An unavailable role store at any check refuses the operation and audits the claimed actor, exact target, and decision without recording the underlying diagnostic. Role lookup and native dispatch are separate operations, so this cannot guarantee an atomic revocation across both systems.

For both the initial and final reads the adapter opens a fresh authenticated socket, checks the descriptor returned by `server.getConfig`, and reads `orchestration.getThreadProjection` on that connection. The final read also verifies that the request, provider session, approval card, card revision, and offered choice still match. The native response is sent on that final socket without reconnecting. It verifies the environment, project, thread, request, and waiting approval card before returning the observation. The request must be pending, one of the five approval kinds, and have a live provider response capability. The installed T3 revision defines the public command as `runtime-request.respond` with `commandId`, `threadId`, `requestId`, and a decision. The broker permits only `accept` or `decline` offered by the exact approval item. The native defaults apply when that item omits options. An explicit empty list permits neither choice. Missing or ambiguous approval items and unavailable choices produce no dispatch or durable claim. Native MCP `t3_pending_request` covers user input through its own access checks. This prototype is limited to approvals. [Installed command and result schema](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/contracts/src/orchestrationV2.ts#L3510)

The broker writes one durable SQLite claim per exact target immediately before sending. A competing response or replay cannot send a second command, including after database reopen. Recovery depends on the result.

| Result | Recovery |
| --- | --- |
| `preflight-unavailable` | No send or claim. Retry the explicit decision when T3 or the connection is available. |
| `approval-changed`, `choice-withdrawn`, `decision-unavailable` | Review the current request in T3 before deciding again. |
| `dispatch-recorded` | T3 returned a dispatch sequence. Check the request in T3 if its provider outcome matters. |
| `dispatch-unknown` or `duplicate` | Keep the claim. Use `node scripts/approval-broker.mjs inspect CLAIMED_ACTOR ATTEMPT` for the recorded outcome and latest verified request state. A duplicate returns the prior attempt to its originating eligible caller. |

The inspection uses the original request identity and verifies the current environment. An observed same or different decision describes the request's state. It does not attribute that decision to the broker. If a send remains uncertain, the owner can inspect it in T3 and decide how to handle a still-pending request there. Never delete a claim to retry. An approval that already released work cannot be undone by the broker.

Audit rows contain the claimed actor, decision, exact target, attempt, timestamp, and result. The broker uses the attempt as the native command ID. A valid sequence means **dispatch recorded**. Provider delivery remains unverified with the loopback adapter. The disposable adapter exercises separate delivery evidence correlated by attempt and sequence. No credential, WebSocket ticket, or raw response body is recorded by the broker.

## Operator choices and review

The command is opt-in and has no service unit or desk route. The `serve` mode expects an operator-provided owner T3 session cookie on private inherited FD 3. Run `node scripts/approval-broker.mjs respond CLAIMED_ACTOR ENVIRONMENT PROJECT THREAD REQUEST accept|decline` for an explicit decision. The `inspect` command reads only the caller's eligible attempt. The broker holds the cookie in memory and uses only the fixed loopback T3 service. The client never receives the cookie. T3 requires the existing broader `orchestration:operate` scope for dispatch, so the broker host and local T3 service are in the credential trust boundary. [Installed RPC authorization](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/apps/server/src/auth/RpcAuthorization.ts#L43)

Alternatively, set `DESK_APPROVAL_CREDENTIAL=bearer` and supply a scoped T3 bearer token on FD 3. Issue a session with `t3 auth session issue` using `orchestration:read` and `orchestration:operate`, an appropriate TTL, and `--token-only`. Protect the token as a credential. Issue a replacement and restart the operator-managed broker before expiry, then revoke the previous session. The broker retains the supplied credential in memory for its lifetime. Bearer authentication does not change the procedural role trust model.

On Linux, the absolute socket pathname must fit in 107 bytes. Use a shorter `DESK_DATA` if either command reports an overlong path. The broker serializes startup with a kernel-owned abstract Unix socket. An active listener or a non-socket file is left in place. A refused connection permits recovery only if the original filesystem socket still has the same inode and device. SIGTERM and SIGINT close the listener normally. After a forced exit, the next start can reclaim the stale socket without replacing the audit database.

- **Procedural mode, accepted for this design:** name the person who provisions and revokes the broker session and the person who maintains registrations. Explicitly accept shared-UID impersonation and tampering risk. Keep native owner handling for VP-level, ambiguous, and uncertain requests. The prototype does not issue, copy, or rotate credentials.
- **Stronger isolation, if desired later:** put VP/Coordinator clients and the broker/T3 control plane in separate protected execution domains. Bind grants to an OS-attested caller or an isolated client key and review the credential and audit stores separately. This is optional hardening and has not been verified.

Obtain two independent whole-change reviews. Verify both decisions, role scope, environment and card changes, concurrent and restarted attempts, and receipt loss. Tests use a disposable Unix socket, SQLite databases, and mocked T3 transport. Verify the deployed route with disposable requests before enabling routine approvals.
