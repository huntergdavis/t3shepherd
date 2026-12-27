# Merge broker

`scripts/merge-broker.mjs` (logic in `lib/merge-broker.mjs`) replaces hand-run
merge mechanics — inline scripts, `gh pr ready`, per-PR `app_finish*.py` — with a
deterministic broker. It makes no LLM calls and exercises no review judgment. It
implements the [acceptance rule](acceptance.md) in code; issue #120 is its
specification.

## Commands

Each command prints one JSON line with `ok`, an `outcome` code and an
`attemptId`. Exit status is 0 on success, 2 on a refusal and 1 on an internal
failure.

```sh
node scripts/merge-broker.mjs verdict --repo R --pr N --head SHA --verdict PASS|HOLD \
  --reviewer THREAD --author THREAD \
  [--finding 'BLOCKER: <summary>' | --finding 'FOLLOW-UP: <summary>' ...] [--evidence TEXT]
node scripts/merge-broker.mjs dispose --repo R --pr N --head SHA --verdict-id ID \
  --finding 'BLOCKER: exact recorded summary' --disposition FOLLOW-UP|BLOCKER \
  --environment ENV --actor VP_THREAD --ruling 'VP message link or reference' --reason 'Ruling rationale'
node scripts/merge-broker.mjs accept --repo R --pr N --head SHA --author THREAD
node scripts/merge-broker.mjs status --repo R --pr N
```

A successful `accept` returns `outcome: "merged"` (or `"already-merged"` on a
rerun) and `mergeSha`.
A `merge-failed` refusal includes available sanitized GitHub response details
in the caller output and audit: the message, documentation URL, and four
allowlisted headers, each capped at 300 characters.

## Rules enforced before any GitHub call

- The repository is on the allow-list: `huntergdavis/t3shepherd`,
  `huntergdavis/poolrad-decomp`.
- At the exact head SHA, each reviewer's **latest** verdict counts. Verdicts at
  other heads never count. At least two distinct reviewer threads must have a
  latest PASS (`insufficient-pass`).
- Severity (owner decision 2026-11-24, #120): every finding is labelled
  `BLOCKER: <summary>` or `FOLLOW-UP: <summary>` (one line, up to 500
  characters; `--finding` is repeatable, up to 50). A HOLD needs at least one
  finding; a PASS may carry FOLLOW-UPs as notes but never a BLOCKER
  (`invalid-finding`). A latest HOLD **with a BLOCKER** blocks (`hold`). A
  latest HOLD with only FOLLOW-UPs neither blocks nor counts as a PASS, so two
  PASSes are still required. FOLLOW-UPs on the latest verdicts are listed in
  the app's approval as recorded non-blocking follow-ups. A HOLD row without a
  severity flag is treated as blocking.
- The author thread may not record a verdict (`author-as-reviewer`). All
  verdicts at a head must name the same author as `accept --author`
  (`author-mismatch`); verdicts are append-only, so a wrongly attributed head
  stays blocked rather than being silently corrected.
- `--reviewer` and `--author` must be native T3 thread ids, matched in full and
  compared as exact strings (VP ruling, #122 round 2). The accepted grammars
  are a lowercase UUID (`8-4-4-4-12` hex), `team-` plus 32 lowercase hex,
  `mcp:launch:` plus 64 lowercase hex, and
  `thread:delegated-task:command%3Amcp%3A<UUID>%3Adelegate-task%3A<UUID>`.
  Nothing is decoded, case-folded or shortened; anything else, including every
  `t3-thread://` URI, is refused with `invalid-reviewer-id` or
  `invalid-author-id`. No spelling can therefore alias another thread.

## VP severity dispositions

Under [review-severity], the VP rules on each remaining finding after the
two-HOLD-round cap. Run `dispose` from the registered VP lane. Supply the
verdict ID and quote the complete recorded finding, including its original
severity prefix. The command requires a VP ruling message citation and reason.

The broker uses the manual approval broker's role-claim pattern. It resolves
the exact actor thread against active bindings in the named environment in
`roles.db`, and holds the registry claim lock through recording. The binding
must be VP. The invoking process supplies the actor and source citation, so
caller identity and message provenance are procedural attestations. Same-user
processes can access the local databases.

Each successful command appends a disposition and a matching audit row in one
transaction. The latest ruling for that exact verdict and finding controls its
effective severity. All original BLOCKER findings on a latest HOLD must have
effective FOLLOW-UP rulings for the HOLD to stop blocking, and an effective
BLOCKER on any finding keeps the HOLD blocking. A VP BLOCKER requires a HOLD.
The original verdict stays intact and two distinct non-author PASSes at the
same head are required. Effective VP follow-ups travel in the app's approval
with their ruling references. The audit preserves the full finding and reason.
A ruling on an older verdict or head remains in the audit.

## Live gates (Reviewer App installation token)

The PR is open and its head is the SHA; the base is the repository's default
branch; every latest check run on the head is `completed`/`success` and every
commit status is `success` (none pending; at least one check run must exist);
the PR is mergeable (`clean` or `has_hooks`, with unknown mergeability polled a
bounded number of times). A draft passes the first gates without mergeability,
is marked ready, and is then re-checked in full.

Before the approval and status writes, `blocked` also passes when GitHub
reports `mergeable: true`: branch protection that requires an approving review
and the `dunkingsheep/review` status necessarily reports `blocked` until the
app records them (poolrad-decomp #1986 deadlocked on this). After both writes
and immediately before the merge, the head is re-pinned and `clean` or
`has_hooks` is required, polled a bounded number of times while GitHub
recomputes; a PR still `blocked` then has another unmet protection requirement
and is refused `not-mergeable` without a merge attempt.

Only `success` passes: `skipped`, `neutral` and every other conclusion refuse,
and so does a pre-existing non-success `dunkingsheep/review` status.

The app must hold `contents`, `pull_requests` and `statuses` write and `checks`
read on the installation, or `accept` refuses with
`app-permissions-insufficient` before minting a token. The owner granted
`checks: read` on 2026-11-24. There is no user-token fallback. The token is
minted with a repository filter only (`{"repositories": [name]}`), because a
requested permissions subset is answered 422 for this app
(sheep-recall:chunk:266841). The response must name exactly that repository
and carry the required permissions, or the broker refuses.

The base branch is checked by name, not pinned by SHA: the base may advance
between review and merge, and the merge commit integrates whatever the base is
then. The base SHA is recorded in the audit at each gate and at the merge.

## Writes, in order, each audited; the first failure stops

1. Draft only: GraphQL `markPullRequestReadyForReview`, as the app. Authors
   never mark their own PR ready (owner ruling i49030).
2. Re-verify every gate, including that the head is unchanged.
3. APPROVE as the app at the head, citing the verdict IDs and stating that the
   app did not review the code. A retry reuses the latest app approval at the
   pinned head only when its recorded PASS IDs and complete effective evidence
   gaps match the current set. The body includes a digest covering the gaps
   beyond the displayed excerpt.
4. Commit status `dunkingsheep/review` = `success` on the head. Skipped if
   already present.
5. Re-read the head, then merge with `merge_method=merge` and `sha=head`.
6. Verify the PR is merged at that head and record the merge SHA.

A rerun skips finished steps and reports `already-merged` when the PR merged at
that head.

### Serialisation and write fences

`accept` takes a per-PR lease (10 minutes, renewed at every write) in the
same SQLite transaction that snapshots the exact-head verdicts and VP
dispositions. The attempt uses that snapshot for eligibility, approval
reuse, evidence and merge. While the lease is live, another eligible
`accept` refuses with `busy` and `verdict` refuses with `accept-in-progress`.
`dispose` can record rulings at any head during acceptance. A ruling recorded
after the snapshot is available to the next attempt.

Immediately before each write (ready, approve, status, merge), a fence checks
and renews the lease and appends a write-ahead audit row in one transaction.
The fence also checks for ineligible verdicts written outside the broker,
using the pinned dispositions. If the process dies, the lease lapses at its
expiry.

### Uncertain and post-merge results

If the merge response is lost or unclear, GitHub's record decides: merged at
this head is `merged` (audited `merge:recovered`); not merged is
`merge-uncertain`. Once merged, a failing audit store or lease release does not
turn the result into a failure: the result is still `merged` with `mergeSha`,
flagged `auditIncomplete: true`. A lease that could not be released makes
reruns `busy` until it lapses. A failed post-merge re-read is
`merge-unverified` with the `mergeSha` in its detail.

## Status-label hook (#130)

After `accept` prints a verified `merged` or `already-merged` result with a
merge SHA, the CLI runs `scripts/status-label.mjs merged-from-broker` with a
minimal receipt on stdin: `{repo, pr, head, outcome, mergeSha}`. The hook
applies `ready-to-deploy` (and board moves) as the **operator's own `gh`
identity**; the Reviewer App is not used for bookkeeping and gains no grant.

The hook is best effort and bounded: it gets at most 60 s (killed with
`SIGKILL`; `MERGE_BROKER_HOOK_TIMEOUT_MS` can only lower it) as the leader of
its own process group. When it exits or hits the bound, the broker kills that
group (the hook and ordinary descendants such as `gh`) and waits, bounded,
until it is empty, so a suggested rerun cannot overlap a leftover mutation. A
descendant that deliberately leaves the group (`setsid`) is out of scope. It
also gets an allow-listed
environment (`PATH`, `HOME`, locale, `TZ`, `DESK_DATA`, `GH_BIN`, `GH_TOKEN`,
`GH_HOST`, `GH_CONFIG_DIR`, `XDG_CONFIG_HOME`). The app JWT and installation
token are never in any environment. Hook output goes to stderr. A missing,
failing or hanging hook prints a warning with the rerun command; the broker's
stdout line, outcome, merge SHA and exit code never change. Refusals never run
the hook.

## Trust model

- Reviewer and author thread references are **asserted by the caller** (the
  Coordinator recording verdicts). The broker checks their grammar and compares them exactly;
  it cannot prove that a thread gave a verdict, or that two threads are
  different agents.
- Anything running as the same Unix user can read and write
  `merge.db` directly. The append-only triggers stop mistakes through the
  broker; they are not tamper-proof. Integrity rests on the same procedural
  trust as the rest of the desk. The Coordinator records verdicts and runs
  acceptance, and the registered VP records dispositions.
- Evidence text is **published** in the app's review body on the PR. Before
  publishing, the broker strips control characters, neutralises `@` mentions,
  removes `<`/`>`, redacts token and private-key shapes and truncates. That is
  a safety net, not a confidentiality guarantee: never put confidential text in
  `--evidence`.

## Storage and credentials

SQLite at `$DESK_DATA/merge-broker/merge.db`: `verdicts`, `severity_dispositions` and `audit`, all
append-only (enforced by triggers), with timestamps and attempt IDs. The app id
and key are read from `~/.config/dunkingsheep/github-app-reviewer.json` and its
`.pem`. The JWT and installation token live in memory only; key bytes, tokens
and raw upstream response bodies are never printed, logged or stored. Every
GitHub call has a bounded timeout and refuses redirects. The API base can only
be overridden (`MERGE_BROKER_GITHUB_API`) to a loopback address, for tests.

There is no automatic trigger; #118 events may call `accept` later.
