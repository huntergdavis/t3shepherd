# Per-project status and label automation

Owner decision 2026-11-24 (SESSION-DIGEST `[github-status-per-project]`): GitHub is the single status
source, kept **separate per project**. Projects and repositories are never combined. Issue #130.

| Project key | GitHub repo (the only repo read or written) | T3 project | Board |
|---|---|---|---|
| `t3shepherd` | `huntergdavis/t3shepherd` | `t3shepherd` | `t3shepherd` (#1) |
| `poolrad` | `huntergdavis/poolrad-decomp` | `poolrad-decomp` | `poolrad-decomp` (#2) |
| `lookingglass` | `huntergdavis/LookingGlassNX-tracker` (private; issues and board only) | `LookingGlassNX` | `LookingGlassNX` (#3) |

The public `huntergdavis/LookingGlassNX` holds source only and is never read.

## Status script

```
scripts/status.sh <t3shepherd|poolrad|lookingglass> [--json]
```

Deterministic, no LLM, one project per run. Zero or several project arguments are refused (exit 2); there
is no combined view. It prints:

- open PRs with head SHA, CI (`passing|failing|pending|none`, from check runs and commit statuses, not
  counting the `dunkingsheep/review` status) and verdict state at that head: the merge broker's recorded
  PASS/HOLD counts when its store exists (#120), GitHub review approvals and change requests at the head,
  and the `dunkingsheep/review` status;
- issues by label `in-progress`, `in-review`, `blocked-owner`, `ready-to-deploy`. `ready-to-deploy` is read
  across open and closed issues and drops anything labelled `deployed`, because GitHub closes a
  `Closes #N` issue at merge;
- what is deployed: `t3shepherd` runs `scripts/deploy.sh audit` (#123); `lookingglass` shows the newest
  `install-*/receipt.txt` under `/home/hunter/workspace/alice-14-device` (override
  `T3SHEPHERD_LG_RECEIPT_DIR`); `poolrad` shows its latest `deployed`-labelled closed issues;
- T3 lanes of that project that are running, queued or waiting on a card, and cards waiting more than
  5 minutes.

A section that cannot be read prints `unavailable: <reason>`, the rest still print, and the exit code is 3.
Exit 4 means a response named another project's repository; nothing from it is printed.

Lanes are read **read-only** from T3's local projection database (`T3_STATE_DB`, default
`~/.local/share/t3shepard/t3/userdata/statev2.sqlite`), selecting the single T3 project whose title equals
the registry entry. This needs no credential. The tables are T3 internals: the script verifies the columns
it uses and reports `T3 schema changed` rather than guessing.

### Isolation

- Every GitHub path is built from the selected project's repo (`lib/project-gh.mjs`), so a call cannot name
  another repo.
- Responses that carry a repository URL are checked against the project's repo (`CrossProjectError`).
- T3 rows are selected by one T3 project id and the thread ids that belong to it.
- Tests use one fake `gh` and one fake T3 database holding all three projects with distinctive markers, and
  assert that no output or call touches another project.

## Label hooks

```
scripts/status-label.mjs assign   --project P --issue N --state in-progress|in-review
scripts/status-label.mjs merged   --project P --pr N [--issue N ...]
scripts/status-label.mjs merged-from-broker [--no-board]      # merge-broker accept output on stdin
scripts/status-label.mjs deployed --project P (--sha FULL_SHA and/or --issue N ...)
scripts/status-label.mjs setup-board --project P
```

One JSON line per command. Exit 0 ok, 2 refusal or bad arguments, 4 cross-project data, 1 internal. Add
`--no-board` to skip the board. Only the six status labels can be written, and only in the `--project`
repo (there is no `--repo`). Each command is idempotent (it applies the difference), and appends one row to
`$DESK_DATA/status-labels/audit.jsonl` (mode 0600; never a credential). The GitHub identity is whatever `gh`
is authenticated as; each caller sets its own role's `GH_TOKEN`.

| Hook | Caller | Effect |
|---|---|---|
| `assign` | coordinator, when assigning | sets `in-progress` or `in-review`, removing the other; refused for a `deployed` item (a stale assignment never takes it back) |
| `merged` | merge broker (#120), after a verified merge | refuses unless the PR is merged with a merge commit. Issues linked by GitHub's closing keywords only (`close/closes/closed`, `fix/fixes/fixed`, `resolve/resolves/resolved`; not "fixing" or "closing") plus any `--issue` become `ready-to-deploy` and lose `in-*`. An issue GitHub closed at **this** merge (its `closed` event names the merge commit) is reopened until deployed; an issue closed any other way is left untouched and reported. The PR is labelled last. `deployed` items are terminal and skipped, so a replayed receipt changes nothing |
| `deployed` | deploy tool (#123), after a verified deploy | with `--sha`, every merged `ready-to-deploy` PR whose merge commit is contained in that commit (GitHub compare `identical|ahead`) and the **`ready-to-deploy`** issues it links get `deployed` and lose `ready-to-deploy`/`in-*`; issues are closed. `--issue N` deploys that issue directly. Each PR is labelled last, after its issues, so a failure part-way leaves the PR `ready-to-deploy` and the same call finishes the work. Refuses when 100 or more `ready-to-deploy` items exist (possibly partial list). `deploy.sh --skip-status` deploys the code without running this hook, for a feature that needs post-deploy functional qualification before deployment is reported or its issues are closed; run the hook manually only after qualification |

The closing-issue set of a merged PR is fixed on the first run for each (repo, PR, merge SHA) and recorded in
`$DESK_DATA/status-labels/ledger.jsonl` (append-only, 0600, first row wins). Retries and replays of `merged` and
`deployed` act only on that recorded set, so editing the PR body later neither strands nor adds an issue. The PR must
be merged, and its merge commit must equal the receipt's `mergeSha` when one is given, and every candidate issue must
exist in the repo, before the set is recorded or any issue is written (a typo such as `Closes #999` refuses without
freezing anything, so a corrected description succeeds; a concurrent winner's set is validated before use); an unreadable or unwritable ledger refuses before any write.

Every item a hook acts on is read first and must positively identify itself (`number` and `html_url` naming this
project's repo); a foreign, missing or mismatched response is refused (`CrossProjectError`) before any write.

### Wiring the merge broker (#120) and deploy tool (#123)

Those are other authors' tools, and this change does not edit them. Each needs one best-effort call after its
own success; a hook failure must not undo a merge or a deploy.

- merge broker: its `accept` result is already the input. Today, pipe it:
  `set -o pipefail; node scripts/merge-broker.mjs accept ... | tee /dev/stderr | node scripts/status-label.mjs merged-from-broker`
  (with `pipefail` a broker refusal still fails the pipeline; the hook's own exit status is the last stage's otherwise)
  (`merged-from-broker` takes only a `merged` or `already-merged` result for a registered repo; the project comes
  from the result's `repo`. It accepts the broker's `accept` line or the slimmer `{repo,pr,head,outcome,mergeSha}`
  payload, and a `mergeSha` that differs from the PR's merge commit is refused as a stale receipt. A caller that
  runs the hook with a minimal environment must still pass `PATH`, `HOME` (for `gh` auth) or `GH_TOKEN`, and `DESK_DATA`.) The permanent wiring is one call after the broker's merge verification step.
- deploy tool, after the health checks pass:
  `node scripts/status-label.mjs deployed --project t3shepherd --sha <full-sha> [--issue <N>]`
  (`deploy.sh` runs this automatically; pass `--skip-status` when a feature needs post-deploy functional qualification, then run it manually only after qualification so deployment reporting and issue closure do not precede it)

`scripts/status.sh` already reads their stores and output when present (broker verdict database, `deploy.sh audit`)
and says exactly what is missing when they are not.

## Project boards

Boards must have the Status columns `Next, In progress, In review, Ready to deploy, Blocked on owner, Done`.
`setup-board` installs them idempotently (GitHub creates boards with `Todo/In Progress/Done`). Existing options keep
their ids (matched by name, with Todo→Next and In Progress→In progress), so cards keep their column; an option that
matches no agreed column is refused rather than dropped, and the ids are re-checked after the update. Label hooks
then place the issue on the board: `deployed` → Done, `blocked-owner` → Blocked on owner, `ready-to-deploy`,
`in-review`, `in-progress`, otherwise Next. Boards need the `project` token scope
(`gh auth refresh -s project`). The board write follows the label write and is best effort; the label is the
source of truth. Before any write, the board's title is checked against the registry, so a wrong board
number is refused.
