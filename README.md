# t3shepherd

A companion workspace for T3 Code, the successor to Dunking Sheep. The owner desk runs alongside the upstream T3 server and standalone Sheep Recall. The [cutover plan](IMPLEMENTATION_AND_CUTOVER.md) describes fleet acceptance and rollback, and the [interface brief](docs/companion-design.md) describes the owner workflows.

The [one-time T3 0.1.18 runbook](docs/t3-upgrade-0118.md) covers the private `userdata` selector, the authorization gate, and the exact trial, COMMIT, undo and recovery commands. Do not arm the upgrade without the VP's written GO.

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
| `DESK_POOLRAD_REPO` | Poolrad checkout or Git cache, default `~/workspace/poolrad-decomp`. The top-bar figure is the share of functions in readable C, read from `docs/re/readable_progress.json` (`{"readable_c_callables": N, "locked_denominator": 771}`) on the fetched `origin/main` ref; without that file it shows an em dash. The Poolrad function report still reads `docs/re/progress.json`. The repository’s normal fetch process advances that ref. |
| `DESK_PLAY_URL` | Optional address of the existing Pool of Radiance game interface |
| `DESK_PLAY_SAVE_ID` | Optional 64-digit lowercase hex digest identifying the exact emulator build and private media combination. Enables the owner-only quick-save storage API for #71. Leave unset until provisioning the browser integration. |
| `T3_READER_TOKEN` | Ingestion timer’s T3 orchestration-read credential |
| `T3_CODEX_SESSIONS`, `T3_CLAUDE_PROJECTS`, `T3_PI_SESSIONS` | Optional native transcript roots for their respective providers |
| `T3_OPENCODE_DB` | OpenCode source database opened read-only, defaults to `~/.local/share/opencode/opencode.db` |

### Manual model-tier advice

The registered Coordinator can run `node scripts/route-task.mjs --advise` with one JSON assignment on standard input. Set `DESK_DATA` to the private Desk root and set `MODEL_TIER_ENVIRONMENT_ID` and `MODEL_TIER_PROJECT_ID` to the registered scope. For typed advice, set `MODEL_TIER_ORIGIN` to the assigned frontend's explicit IPv4 loopback origin and `MODEL_TIER_INGRESS_FILE` to the absolute path of its private typed caller token file. With both transport settings absent, the command uses local fallback.

The assignment contains `assignmentId`, `scope` (the registered environment and project IDs, workflow `model-tier-advice/v1`, and rubric `model_tier_advice_v1`), and optional bounded task `metadata`. Keep the returned `decisionId` intact. To record the first verified outcome, run `node scripts/route-task.mjs --disposition` with a JSON record containing the same assignment ID and scope, the returned decision ID, `verified: true`, the `outcome` and `actualTier`, and native `taskId`, `threadId`, and `runId` under `native`. `outcome` is `success`, `failure`, or `refused`. Use `fast`, `standard`, or `deep` for the actual tier and omit it for a refusal. The disposition command returns `recorded` and uses no transport.

The Coordinator supplies the verified disposition. These commands provide advice and record outcomes without dispatching work. Invoking `route-task.mjs` with repository-relative paths still uses the path-based advisor.

### Landed model-tier names

The implemented tier names in `lib/decisions/model-tier-router.mjs` are `standard_impl`
and `deep_design_debug` only (`adviceByTier`, lines 10-13). Their action/effort mapping is:

| Tier (`adviceByTier` key) | Action | Effort |
|---|---|---|
| `standard_impl` | `standard` | `medium` |
| `deep_design_debug` | `deep` | `high` |

The deterministic rules in the same file map repository paths to these tiers
(lines 43-50): `sensitive-path` => `deep_design_debug`, `single-doc` => `standard_impl`.
The synthetic decision client's tier field is ignored; only its `probability` is used
to choose between `deep_design_debug` (>= 0.8) and `standard_impl` (lines 59-61).

The spec named a third tier, `mechanical_cheap`, but it was not implemented.
`mechanical_cheap` is not a landed tier: there is no entry for it in `adviceByTier`
(`lib/decisions/model-tier-router.mjs`, lines 10-13), and the documentation/single-file
path rule (`single-doc`, line 49) maps documentation paths to `standard_impl`, not to
a cheaper tier. The router therefore has no mechanical-only branch; the cheapest
landed recommendation is `standard_impl` (`action: standard`, `effort: medium`).

By default, advice also reads `lib/provider-pacing.mjs` and adds a sanitized `pacing` recommendation plus the selected T3 `provider` and concrete `model` within the chosen tier. FREE remains roster-first. A pacing read failure or a tier with no eligible service produces null provider/model fields and a reason; it does not dispatch or escalate automatically. Set `MODEL_TIER_PACING=off` only for legacy offline fixtures that must not read provider quota metadata.

Pacing marks a reading older than 30 minutes as stale, paces every long window (the binding one has the least headroom), reads Codex usage live with Pi's login read-only, and alarms the VP once per state change. See [docs/provider-pacing.md](docs/provider-pacing.md) for sources, the shared env file, the alarm and the dispatch rule (#420).

### OpenCode Go allowance

```sh
node scripts/opencode-go-usage.mjs
node scripts/opencode-go-usage.mjs --json
```

The command reads the rolling 5-hour, weekly, and monthly allowance and reset times for the configured Go account. The owner desk's Providers panel uses the same read and checks it once a minute while visible. These figures apply to the shared Go allowance, without project-level attribution.

Set `OPENCODE_GO_API_KEY` or point `OPENCODE_GO_API_KEY_FILE` to a private key file to select a specific account. Otherwise the reader looks for an `opencode-go` API-key entry in OpenCode's auth store, then in Pi's auth store. The desk reads credentials on the server. Supply a resolved API key when Pi uses a command, environment reference, or escape in [its credential configuration](https://github.com/badlogic/pi-mono/blob/6215bf0511f2142baa8c5b9637e07c9be953796c/packages/coding-agent/src/core/resolve-config-value.ts#L137-L145).

The [Go allowance calculation](https://github.com/anomalyco/opencode/blob/9f8db119fcbd4999379129ac7734375ac23460fb/packages/console/core/src/subscription.ts#L74-L151) reports numeric percentage points. The [usage handler](https://github.com/anomalyco/opencode/blob/9f8db119fcbd4999379129ac7734375ac23460fb/packages/console/app/src/routes/zen/go/v1/usage.ts) formats the reset as an ISO 8601 UTC timestamp. A read-only HTTP 200 from `GET https://opencode.ai/inference/go/v1/usage` on 2026-11-23 at 15:58 UTC confirmed all three windows use that shape, with millisecond precision and a `Z` suffix. The [test fixture](test/fixtures/opencode-go-usage.json) uses synthetic percentages and timestamps in the observed shape.

## Use the pilot

- **Inbox** sends to the selected role/thread and queues a message in a busy thread. Open recent messages for the actual exchange. Native approval requests link to the T3 workspace.
- **Projects** shows active work, host pressure, repository knowledge, linked issues and PRs. Host details show pressure (`/proc/pressure` cpu, memory and io, avg10 and avg60), load average, and free space on `/` and the RAM-backed `/tmp`. Each reading names its source and sample time and is marked stale or unavailable; nothing is read per request or by shelling out (one timer takes the samples every 30 seconds). Known limits: readings age on a monotonic clock plus the wall clock (the larger elapsed time wins, so a sleep or a forward clock step shows a reading as stale until the next 30-second sample); a filesystem that does not report its free-block count shows what is available and that used space is unknown (it is never estimated from the available figure); and a `ramfs` or `size=0` tmpfs, which report no size, are shown as having no size limit. Expanded projects show unsettled agents, workspace disk usage, and issue and pull request backlog. Issues and pull requests display as they arrive. GitHub links open the project's tracker directly.
- **Sampled /tmp directories** in Host details shows up to five immediate directories ranked by allocated blocks in the current sample. A separate worker runs at startup and at most every five minutes. It rotates a bounded root cursor and limits traversal to three nested directory levels, 512 entries per directory tree, 8,192 entries per sample, and a 250 ms scan budget. A two-second watchdog fences late or stuck workers. The scan skips symlinks, avoids traversing other mounts, and counts hard links once per directory tree. Partial samples can miss directories or undercount a tree. The list is available through the existing owner-only Host status cache. Requests do not start scans.
- **Questions** is retired as an owner surface (owner decision 2026-11-23): it is no longer in the top navigation and has no badge. The former audit bookmark (`#questions-audit`) still opens the standalone read-only cross-project audit: user-input questions from every thread T3 lists, archived ones included, newest first, with project, time and recorded answer (pending, answered or closed), and no answer controls. Threads bound to VP or Coordinator now or in the past (the newest 500 replaced bindings the desk remembers) or holding a pending request are always read; the other threads follow most recently active first, up to 300, with at most six read at once; starting a new read (a reload, a refresh, leaving the page) aborts the previous one's RPC sockets, so the number of calls open at once stays at six however often the page is re-rendered. The page states what it read and what it did not, counts only the threads it actually read, and names unreadable ones, so a question answered in an ordinary Worker, Reviewer or Writer thread stays in the audit. Not covered: threads beyond the 300-thread limit, owner-decision GitHub issues and coordinator reports, threads T3 no longer lists, and replaced bindings older than the newest 500. The `#questions` route is kept unchanged for answering; its data is unchanged. It shows native user-input requests from threads bound to VP or Coordinator. A scoped `#questions/<project>` bookmark opens its own queue in the legacy layout. The browser submits answers to the original T3 request. Permission approvals remain in T3.
- On a T3 build advertising the **Issues** capability, a dedicated open GitHub issue titled `[Owner decision] Which format should we target?` also enters Questions. Put the context in the issue body and optional choices on Markdown task-list lines. Use a separate issue for the implementation work. The answer is recorded as a comment, delivered to the project's Coordinator, and the decision issue is closed. Projects includes a link to the GitHub issue tracker when its repository is known.
- **Workspace** loads the entire upstream app when selected. **Memory** browses recent sessions, searches historical passages and opens a citation with context. **Play** opens the private browser DOS player when its runtime and media are provisioned. [Browser Play provisioning](docs/play-browser.md).

## Reporting an owner need in Questions

Use your existing GitHub account to file an open issue in the project's
configured GitHub tracker. Prefix the title with `[Owner decision]`, describe
the owner action, and add this advisory marker to include it under Reported
needs. The marker leaves the issue actionable as a GitHub decision and does
not verify anyone's role. Put it on its own line. A marker inside a fenced
example also matches, and trailing whitespace after `-->` prevents a match.

```html
<!-- t3shepherd-owner-need -->
```

If the ask already has an open decision issue or pending native request in the
same project, use the matching reference below in place of the plain marker.
Copy the exact IDs from the originating request or the GitHub issue.

```html
<!-- t3shepherd-owner-need {"source":"github","host":"github.com","repository":"owner/repo","number":123} -->
<!-- t3shepherd-owner-need {"source":"native","projectId":"project-id","threadId":"thread-id","requestId":"request-id"} -->
```

Questions attributes the report to the GitHub issue author and shows the filing
date and link. This is the issue author recorded by GitHub, even if someone
else edited the marker. A linked request or issue keeps its existing action
after its details are fetched and verified in the same project. If the target
cannot be verified, the filing keeps its own decision action. If the filing's
own details are unavailable, Questions still shows the known GitHub link and
reports that Reported needs is unavailable or partially unavailable. Close a
linked filing in GitHub once the original action resolves the need. Decisions
from the desk retain their
existing owner authorization. GitHub's tracker and permissions govern filing.
There is no separate Coordinator record or desk write endpoint.

## Host services and ingestion

The [user service units](packaging/) describe the pilot installation under `~/workspace/t3shepard`. Install a checksum-verified upstream T3 release with its adjacent assets. The T3 unit selects a dedicated `T3CODE_HOME`. Generate pairing codes for that environment with `t3 auth pairing create --base-dir ~/.local/share/t3shepard/t3 --ttl 5m`. Keep the returned credential private.

The Sheep Recall pilot unit serves an **online backup** at `~/.local/share/sheep-recall/pilot.db`. The [Codex MCP launcher](scripts/recall-mcp) reads the private service environment. The [Codex wrapper](packaging/codex-with-recall) belongs in the pilot service's private bin directory under the name `codex`. Set the pilot T3 Codex provider instance’s binary path explicitly to that wrapper. T3 can start agent processes in their own systemd scopes with a separate PATH. The wrapper also registers the read-only team directory MCP so a coordinator can resolve a role to its current native thread. Other Codex launches keep their existing configuration.

The [ingestion timer](packaging/t3shepherd-ingest.timer) uses the T3 environment’s native transcript references. It resolves Codex rollouts, Claude project transcripts and Pi session paths under their configured roots. It checkpoints each accepted source so another failure in the same pass preserves progress. For OpenCode it opens the source database read-only and materializes just the session named by T3 in a private SQLite file for Sheep Recall’s native reader. Codex, Claude, Pi and OpenCode each produced a fresh pilot citation. The [project shell client](scripts/recall) serves reads for providers without a configured memory MCP. Check the Sheep Recall queue for ingestion failures. Rotate its read-only T3 session before expiration. Other retained providers need their own capture verification before moving those agents.

## Deployment and acceptance

Serve the loopback desk through the approved Tailscale HTTPS origin and use the `/desk/` bookmark. An SSH local port forward over Tailscale also supports a browser pilot before HTTPS is available. Mobile push requires T3 Connect enrollment on the owner's device. T3 0.1.10 supports the embedded environment and native questions. The 0.1.11 nightly from 2026-11-17 adds the native Issues capability tested by this adapter.

The pilot preserves DS dispatch and the installed runtime. Complete the team workflow with independent review identities, reconcile the handoff inventory, verify game hosting and phone notifications, and have the owner accept the new desk before transferring production scheduling. Test browser load time on the owner's laptop over Tailscale.

Acceptance and merge authority are defined in [docs/acceptance.md](docs/acceptance.md): two independent reviewer verdicts at one pinned commit, then the reviewer app's approval, which counts as project acceptance and may merge. An app approval is not a code review.

For backlog review, run `node scripts/handoff.mjs <new-private-directory>` from a DS-authorized account. It writes the visible task snapshot and a CSV for recording disposition, destination issue, recipient and next action. It also preserves the context and reason for each blocked owner question, the schedules visible to the operator, and DS user-service and timer names and enablement. Record each schedule’s successor and ownership in `dispatch-handoff.csv`. Reconcile visibility with project coordinators before treating it as a fleet inventory.

For knowledge handoff, run `node scripts/snapshot-knowledge.mjs <new-private-directory>` from each source project. The output preserves the active session digest and the Markdown articles with their original provenance and supersession links. Keep the global material in a private owner-controlled Git repository. Refresh the snapshot at transfer and reconcile later edits before changing which copy agents use.

The repository ships units named `t3shepherd*`. The live pilot still uses the
`t3shepard*` unit names, and the VP coordinates that rename. The shipped units
and launcher retain the pilot's existing workspace, config and data paths.
The MCP registration and server names and the stored owner-answer marker keep
their original spelling so existing registrations and recorded answers remain
valid. Historical links retain their original URLs.

Projects supports [explicit environment-wide Approvals registration and per-request handoffs](prototypes/approval-broker.md#registered-approvals). The VP role is otherwise separate. Under the owner decision on registered VP per-request approvals, the VP binding can instead hold the single approval authority (see [registered approvals](prototypes/approval-broker.md#registered-approvals)).

### Project reports

Projects with a registered report expose a **Reports** section. The Desk loads
the report on demand. `node scripts/reports.mjs [poolrad-checkout]` emits the
same versioned JSON as the Desk API using one locally fetched `origin/main`
revision for both Poolrad inputs. The generator reads only committed data.
To add a project, register an owner-reviewed data adapter and project repository
mapping. The renderer consumes the same panel schema for each project.

Poolrad uses the working census as both denominators. The bounded manifest
supplies a total. The strict address ledger supplies the exact credited
function IDs and original units. Remaining strict slots are displayed without
unit assignments. Per-system bounded reports require a reviewed identity ledger
for the bounded baseline.
