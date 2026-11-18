# t3shepherd

A companion workspace for T3 Code, the successor to Dunking Sheep. The owner desk runs alongside the upstream T3 server and standalone Sheep Recall. The [cutover plan](IMPLEMENTATION_AND_CUTOVER.md) describes fleet acceptance and rollback, and the [interface brief](docs/companion-design.md) describes the owner workflows.

## Run the desk

Use Node 22.13 or later. The companion uses Node's standard HTTP and SQLite modules and has no npm runtime dependencies. Start a T3 environment on loopback, then run the companion.

```sh
npm test
npm start
```

Open `http://127.0.0.1:3774/desk/`. Pair using a short-lived code from the same T3 environment. The desk requires a paired browser with T3 access-management permission. The embedded workspace uses T3's own login, cookies and WebSocket tickets. The proxy permits its own origin to frame the T3 workspace entry documents. OAuth pages and other responses retain the upstream framing policy.

| Setting | Purpose |
|---|---|
| `T3_URL` | T3 server, default `http://127.0.0.1:3773` |
| `PORT` | Loopback companion port, default 3774 |
| `DESK_ORIGINS` | Comma-separated allowed external origins, including scheme and port, for a private HTTPS proxy such as Tailscale Serve |
| `DESK_DATA` | Directory for the role registry and binding history; defaults to `~/.local/share/t3shepard/desk` |
| `RECALL_URL`, `SHEEP_RECALL_TOKEN` | Server-side Sheep Recall connection for Memory; its bearer credential belongs in the service environment |
| `DESK_PLAY_URL` | Address of the existing Pool of Radiance game interface |
| `T3_READER_TOKEN` | Ingestion timer’s T3 orchestration-read credential |
| `T3_CODEX_SESSIONS`, `T3_CLAUDE_PROJECTS`, `T3_PI_SESSIONS` | Optional native transcript roots for their respective providers |
| `T3_OPENCODE_DB` | OpenCode source database opened read-only, defaults to `~/.local/share/opencode/opencode.db` |

## Use the pilot

- **Inbox** sends to the selected role/thread and queues a message in a busy thread. Open recent messages for the actual exchange. Native approval requests link to the T3 workspace.
- **Projects** shows active work, host pressure, repository knowledge, linked issues and PRs. In project detail, bind roles to existing threads or set up missing team slots using the project model. A role replacement retains the binding history. Worker credential grants and GitHub review rules are configured separately.
- **Questions** shows native user-input requests from threads bound to VP or Coordinator. Each project count opens its own queue. The browser submits answers to the original T3 request. Permission approvals remain in T3.
- On a T3 build advertising the **Issues** capability, a dedicated open GitHub issue titled `[Owner decision] Which format should we target?` also enters Questions. Put the context in the issue body and optional choices on Markdown task-list lines. Use a separate issue for the implementation work. The answer is recorded as a comment, delivered to the project's Coordinator, and the decision issue is closed. On older T3 releases, Projects links directly to the repository's Issues page.
- **Workspace** loads the entire upstream app when selected. **Memory** browses recent sessions, searches historical passages and opens a citation with context. **Play** opens the configured game host.

## Host services and ingestion

The [user service units](packaging/) describe the pilot installation under `~/workspace/t3shepard`. Install a checksum-verified upstream T3 release with its adjacent assets. The T3 unit selects a dedicated `T3CODE_HOME`. Generate pairing codes for that environment with `t3 auth pairing create --base-dir ~/.local/share/t3shepard/t3 --ttl 5m`. Keep the returned credential private.

The Sheep Recall pilot unit serves an **online backup** at `~/.local/share/sheep-recall/pilot.db`. The [Codex MCP launcher](scripts/recall-mcp) reads the private service environment. The [Codex wrapper](packaging/codex-with-recall) belongs in the pilot service's private bin directory under the name `codex`. Set the pilot T3 Codex provider instance’s binary path explicitly to that wrapper. T3 can start agent processes in their own systemd scopes with a separate PATH. The wrapper also registers the read-only team directory MCP so a coordinator can resolve a role to its current native thread. Other Codex launches keep their existing configuration.

The [ingestion timer](packaging/t3shepard-ingest.timer) uses the T3 environment’s native transcript references. It resolves Codex rollouts, Claude project transcripts and Pi session paths under their configured roots. It checkpoints each accepted source so another failure in the same pass preserves progress. For OpenCode it opens the source database read-only and materializes just the session named by T3 in a private SQLite file for Sheep Recall’s native reader. Codex, Claude, Pi and OpenCode each produced a fresh pilot citation. The [project shell client](scripts/recall) serves reads for providers without a configured memory MCP. Check the Sheep Recall queue for ingestion failures. Rotate its read-only T3 session before expiration. Other retained providers need their own capture verification before moving those agents.

## Deployment and acceptance

Serve the loopback desk through the approved Tailscale HTTPS origin and use the `/desk/` bookmark. An SSH local port forward over Tailscale also supports a browser pilot before HTTPS is available. Mobile push requires T3 Connect enrollment on the owner's device. T3 0.1.10 supports the embedded environment and native questions. The 0.1.11 nightly from 2026-11-17 adds the native Issues capability tested by this adapter.

The pilot preserves DS dispatch and the installed runtime. Complete the team workflow with independent review identities, reconcile the handoff inventory, verify game hosting and phone notifications, and have the owner accept the new desk before transferring production scheduling. Test browser load time on the owner's laptop over Tailscale.

For backlog review, run `node scripts/handoff.mjs <new-private-directory>` from a DS-authorized account. It writes the visible task snapshot and a CSV for recording disposition, destination issue, recipient and next action. It also preserves the context and reason for each blocked owner question, the schedules visible to the operator, and DS user-service and timer names and enablement. Record each schedule’s successor and ownership in `dispatch-handoff.csv`. Reconcile visibility with project coordinators before treating it as a fleet inventory.

For knowledge handoff, run `node scripts/snapshot-knowledge.mjs <new-private-directory>` from each source project. The output preserves the active session digest and the Markdown articles with their original provenance and supersession links. Keep the global material in a private owner-controlled Git repository. Refresh the snapshot at transfer and reconcile later edits before changing which copy agents use.

## t3shepherd naming migration

The display and private package now use **t3shepherd**. Existing GitHub URLs,
historical citations, T3 environment/project/thread IDs, MCP server names, roles,
and transcript identifiers keep their original values.

| Surface | Compatibility mapping |
| --- | --- |
| Desk, ingestion and team directory settings | For each currently supported key, read `T3SHEPHERD_<KEY>`, then `T3SHEPARD_<KEY>`, then the existing bare key. An explicitly empty value masks lower-priority names and uses that setting's normal empty-value behavior. |
| Desk keys | `PORT`, `DESK_ORIGINS`, `T3_URL`, `RECALL_URL`, `DESK_DATA`, `DESK_PLAY_URL`, `SHEEP_RECALL_TOKEN` |
| Ingestion keys | `T3_URL`, `RECALL_URL`, `DESK_DATA`, `T3_READER_TOKEN`, `SHEEP_RECALL_TOKEN`, `T3_CODEX_SESSIONS`, `T3_CLAUDE_PROJECTS`, `T3_PI_SESSIONS`, `T3_OPENCODE_DB` |
| Team directory key | `DESK_DATA` uses the same resolution as desk and ingestion. |
| Upstream settings | `T3CODE_HOME` and the Sheep Recall service configuration retain their upstream names. |
| Unit aliases | `t3shepherd.service`, `t3shepherd-t3.service`, and `t3shepherd-ingest.timer` alias the corresponding `t3shepard*` units via systemd's install metadata. Install the packaged `t3shepherd-ingest.service` symlink alongside its existing target. Preserve symlinks when installing. The timer continues to invoke `t3shepard-ingest.service`. |
| Workspace | `~/workspace/t3shepherd` may be an optional symlink to `~/workspace/t3shepard`. Units and the Codex launcher keep using the original path. |
| Configuration | `~/.config/t3shepherd` may be an optional symlink to `~/.config/t3shepard`. Units keep reading the original `desk.env` and `ingest.env`. |
| State | `~/.local/share/t3shepherd` may be an optional symlink to `~/.local/share/t3shepard`. The default desk, T3 home, and pilot binaries continue to use the original path, preserving bindings, pairing state, and ingestion checkpoints. |

Deployment, repository rename, role changes, and credential changes require VP
approval. During any approved rollout keep one unit and one state directory per
service. Apply unit aliases using the existing unit names when re-enabling units.
Path aliases are optional and should point at the existing directories.

For rollback, restore the previous revision and unit files, remove only aliases
introduced by the rollout, and reload the user unit manager. Before restarting
the original units, ensure all required settings are present under their bare
names and use the same state paths. Preserve existing credentials and state.
