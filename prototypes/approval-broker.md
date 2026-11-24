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

The broker writes one durable SQLite claim per exact target immediately before sending. A competing response cannot claim the target, including after database reopen. Recovery depends on the result.

| Result | Recovery |
| --- | --- |
| `preflight-unavailable` | No send or claim. Retry the explicit decision when T3 or the connection is available. |
| `approval-changed`, `choice-withdrawn`, `decision-unavailable` | Review the current request in T3 before deciding again. |
| `dispatch-recorded` | T3 returned a dispatch sequence. Check the request in T3 if its provider outcome matters. |
| `dispatch-unknown` or `duplicate` | Keep the claim. Use `node scripts/approval-broker.mjs inspect CLAIMED_ACTOR ATTEMPT` for the recorded outcome and latest verified request state. A duplicate returns the prior attempt to its originating eligible caller. |

The inspection uses the original request identity and verifies the current environment. An observed same or different decision describes the request's state. It does not attribute that decision to the broker. If a send remains uncertain, inspect the request in native T3 before taking any further action. Never delete a claim to retry. An approval that already released work cannot be undone by the broker.

### Automatic watcher recovery

The decision socket has a 30-second budget for identity, projection, dispatch and confirmation. The ticket and ordinary read budgets stay separate. The Unix client and broker allow 75 seconds for a complete command, including preflight reads.

For a new automatic accept with an unknown result, the broker checks again after 30 seconds and at roughly two minutes. It observes the exact request and card in the verified environment. A matching recorded decision yields `dispatch-confirmed-late`, which describes observed T3 state without attributing it to this broker. A different decision or closed card yields `dispatch-closed-late`. Neither triggers a resend.

One resend is possible only after both checks observe the identical waiting card and digest, no decision and the same active provider session. The watcher also requires a current pending hint for the exact project, thread and request, including after a reconnect. The send socket checks the card again, and the broker locks and rechecks the role registry while writing the linked SQLite attempt. The original claim remains in place. `dispatch-not-delivered` means no decision was recorded at the time of verification. A delayed first frame can still arrive. The resend uses the **same native command ID and payload** under a new audit attempt ID. T3 looks up the command receipt under the target-thread lock before processing it. This assumes the local endpoint continues to use the same executor state and receipt store. The environment ID and provider/session identifiers do not establish backend continuity across cloned or restored stores. [Native dispatch and receipt lookup](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/apps/server/src/orchestration-v2/Orchestrator.ts#L15443-L15516) · [Thread lock](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/apps/server/src/orchestration-v2/Orchestrator.ts#L15773-L15778)

If identity, digest, choice, role, or provider liveness cannot be confirmed, the claim is retained and recovery stops with an audit outcome. `inspect` shows any linked retry and its latest result. No retry follows an uncertain retry. The scheduled checks exist only in the starting broker process. Shutdown cancels them and existing claims are never scheduled on startup. Manual accepts and declines retain their original uncertainty handling.

Audit rows contain the claimed actor, decision, exact target, attempt, timestamp, and result. The original attempt ID is the native command ID. A valid sequence means **dispatch recorded**. Provider delivery remains unverified with the loopback adapter. The disposable adapter exercises separate delivery evidence correlated by attempt and sequence. No credential, WebSocket ticket, or raw response body is recorded by the broker.

## Operator choices and review

The command is opt-in and has no service unit or desk route. The `serve` mode expects an operator-provided owner T3 session cookie on private inherited FD 3. Run `node scripts/approval-broker.mjs respond CLAIMED_ACTOR ENVIRONMENT PROJECT THREAD REQUEST accept|decline` for an explicit decision. The `inspect` command reads only the caller's eligible attempt. The broker holds the cookie in memory and uses only the fixed loopback T3 service. The client never receives the cookie. T3 requires the existing broader `orchestration:operate` scope for dispatch, so the broker host and local T3 service are in the credential trust boundary. [Installed RPC authorization](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/apps/server/src/auth/RpcAuthorization.ts#L43)

Alternatively, set `DESK_APPROVAL_CREDENTIAL=bearer` and supply a scoped T3 bearer token on FD 3. Issue a session with `t3 auth session issue` using `orchestration:read` and `orchestration:operate`, an appropriate TTL, and `--token-only`. Protect the token as a credential. Issue a replacement and restart the operator-managed broker before expiry, then revoke the previous session. The broker retains the supplied credential in memory for its lifetime. Bearer authentication does not change the procedural role trust model.

On Linux, the absolute socket pathname must fit in 107 bytes. Use a shorter `DESK_DATA` if either command reports an overlong path. The broker serializes startup with a kernel-owned abstract Unix socket. An active listener or a non-socket file is left in place. A refused connection permits recovery only if the original filesystem socket still has the same inode and device. SIGTERM and SIGINT close the listener normally. After a forced exit, the next start can reclaim the stale socket without replacing the audit database.

- **Procedural mode, accepted for this design:** name the person who provisions and revokes the broker session and the person who maintains registrations. Explicitly accept shared-UID impersonation and tampering risk. Keep native owner handling for VP-level, ambiguous, and uncertain requests. The prototype does not issue, copy, or rotate credentials.
- **Stronger isolation, if desired later:** put VP/Coordinator clients and the broker/T3 control plane in separate protected execution domains. Bind grants to an OS-attested caller or an isolated client key and review the credential and audit stores separately. This is optional hardening and has not been verified.

Obtain two independent whole-change reviews. Verify both decisions, role scope, environment and card changes, concurrent and restarted attempts, and receipt loss. Tests use a disposable Unix socket, SQLite databases, and mocked T3 transport. Verify the deployed route with disposable requests before enabling routine approvals.

## Registered Approvals

The owner can explicitly register one active **Approvals** thread from Projects in a T3 environment. Choose the thread in its home project and use **Register Approvals for all projects**. The ordinary role-name input and team setup cannot grant this authority. The desk preserves the separate VP binding. A historical freeform label does not confer the new authority. Use **Revoke Approvals** on the binding row before moving it to a different home project.

Approvals can respond to registered workers and Coordinators in any project in the same environment. Targets registered as VP or Approvals belong to the owner, and self-approval is refused. Directory lookup for the Approvals role returns the registered home thread even when a different project is specified. The broker still audits the claimed thread and exact target, permits only native offered per-request accept or decline, and preserves declined or uncertain requests against automated replay. Shared-UID trust remains procedural.

An owner can select **Send to Approvals** on a verified eligible Questions card. The desk rechecks the active source and destination in the same T3 environment, binds the exact reviewed card and sends its identifiers as a native thread message. This is an explicit handoff, with no watcher or automatic approval. The same card and recipient use the same native command identity for retries. A returned sequence confirms T3 recorded the message dispatch. It does not establish provider delivery or an approval decision.

### Context review and three-minute checks

The Approvals lane uses the broker's local client for each individual request. Start with the identifiers from the handoff.

```sh
node scripts/approval-broker.mjs review CLAIM ENV PROJECT THREAD REQUEST
node scripts/approval-broker.mjs respond CLAIM ENV PROJECT THREAD REQUEST accept|decline REVIEWED_CARD
```

For the second command, choose one literal decision from the review output and pass its `reviewedCard` digest. Assess the request's purpose and consequences in context. Leave ambiguous or oversized requests for the owner. The broker requires the digest to match the exact current card before it can send a decision for the Approvals role. It rechecks binding and offered choice through the existing final socket. A matching digest confirms the card contents checked by the broker. The procedural model cannot prove the caller's identity or judgment. T3's native pending-state validation remains the final mutation boundary, and provider delivery is separate.

The activity watcher is disabled by default. After review, deployment and verification, an authorized operator can opt in when starting the existing broker by setting both `DESK_APPROVAL_WATCH_ENVIRONMENT` and `DESK_APPROVAL_WATCH_THREAD` to the exact registered environment and thread. It requires the existing `DESK_APPROVAL_CREDENTIAL=bearer` FD 3 path. Never send that bearer to the lane. This code adds no live service unit or schedule.

The watcher keeps one native shell subscription. The initial snapshot and active-thread updates supply pending-request hints. A new hint queues a single-thread projection read. Reconnects use backoff and a fresh snapshot. Every ten minutes the watcher replaces the stream to rescan for missed hints and binding changes.

In watcher mode the broker sends the literal per-request decision `accept` for an eligible registered worker or Coordinator when the exact current approval card offers it. The configured Approvals binding supplies the procedural actor. The existing decision adapter rechecks the environment, exact card and choice on the sending socket. The broker rechecks the role under the registry lock through the durable claim. A cleared or replaced hint fences work before the claim. Manual commands share that claim, so an earlier decline or uncertain decision remains protected against replay.

The decision audit records target, claimed actor, outcome, attempt and sequence. The observation for the same attempt records the automatic source and exact card digest. A sequence records native dispatch, and provider delivery remains a separate observation. Self-approval, reserved targets, waiting cards that offer no accept, and out-of-budget request IDs get one exception entry per target and remain pending. Out-of-budget IDs are represented by a SHA-256 digest of their UTF-16LE bytes. The watcher sends no routine review messages. Manual review, respond, and inspection stay available.

Full shell reads have a 30-second socket timeout. Standalone discovery and handoff reconciliation reads use four seconds, and the decision adapter retains its existing bounded final read and send. Ticket requests have their own timeout. Stream failures log a fixed error category without logging credentials, upstream responses or exception text.

### Runtime request ID budget

T3's pinned `RuntimeRequestId` contract uses a trimmed nonempty string and sets no length limit. The Claude allocator nests URI-encoded provider turn and native request components. The desk preserves the exact value in review, dispatch, inspection and activity records, including values beyond 256 characters. The desk accepts up to **8,192 UTF-8 bytes** per approval request ID. Leading or trailing whitespace, ASCII controls and malformed Unicode are refused without normalization. IDs outside that budget remain in native T3 for owner review.

Approval HTTP bodies and broker request frames have a **32 KiB encoded** limit to allow for JSON escaping. The socket frame limit includes its terminating newline. Broker responses retain the **4 KiB** limit, including the existing refusal for an oversized review response. Other HTTP request limits, identity limits and the Unix socket pathname limit are unchanged. This is a desk transport budget, not a native T3 limit.

An existing handoff message carries the single-request procedure. It includes the sender process's absolute Node and broker script paths, its resolved desk data path, and the registered recipient as the exact claimed actor. Copy each supplied command as one line in its own shell call. Previously emitted watcher handoffs use a 64-character reference with review-handoff and respond-handoff. The broker resolves it against its ledger and rechecks the registered Approvals binding. If the dispatch receipt is delayed or absent, the broker can use one bounded read of the recipient’s native thread projection. It requires the exact persisted message ID, recipient, project and message text hash, using the configured environment and scoped watcher session. When that succeeds the ledger records that the message was observed without inventing a sequence. If it is still unavailable, retry only the read-only review after the message becomes visible or inspect it in native T3. The reference binds the exact target and original card digest. Manual desk handoffs have no watcher ledger row and use review-v1 and respond-v1 with a checksummed base64url token. Existing review and respond commands take literal IDs. For respond, replace only the two final empty arguments with the offered choice and fresh digest. For inspect, replace only the last empty argument with the attempt ID.

For an automatic decision or a response to a prior watcher handoff, the final role check holds the role registry’s SQLite writer lock until the audit claim commits. If the lock is unavailable, the broker stops without claiming or sending. A revocation committed before the final check blocks the claim. A later revocation cannot cancel an already committed claim or establish whether T3 or the provider acted on it.

The broker binds to the first successfully read regular `roles.db` file and checks its filesystem identity on subsequent reads and before a handoff claim. Missing files, final symlinks, and replacements of that file stop the operation. Quiesce the broker before replacing or restoring the registry. The path checks assume operators preserve the registry layout while it is in use. Concurrent removal during SQLite open can leave an empty file, but the identity or schema check prevents a claim. Reconcile the registry before resuming.
