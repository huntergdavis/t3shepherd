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
  --reviewer THREAD --author THREAD [--evidence TEXT]
node scripts/merge-broker.mjs accept --repo R --pr N --head SHA --author THREAD
node scripts/merge-broker.mjs status --repo R --pr N
```

A successful `accept` returns `outcome: "merged"` (or `"already-merged"` on a
rerun) and `mergeSha`.

## Rules enforced before any GitHub call

- The repository is on the allow-list: `huntergdavis/t3shepherd`,
  `huntergdavis/poolrad-decomp`.
- At the exact head SHA, each reviewer's **latest** verdict counts. Any latest
  HOLD blocks (`hold`). At least two distinct reviewer threads must have a latest
  PASS (`insufficient-pass`). Verdicts at other heads never count.
- The author thread may not record a verdict (`author-as-reviewer`). All
  verdicts at a head must name the same author as `accept --author`
  (`author-mismatch`); verdicts are append-only, so a wrongly attributed head
  stays blocked rather than being silently corrected.

## Live gates (Reviewer App installation token)

The PR is open and its head is the SHA; the base is the repository's default
branch; every latest check run on the head is `completed`/`success` and every
commit status is `success` (none pending; at least one check run must exist);
the PR is mergeable (`clean` or `has_hooks`, with unknown mergeability polled a
bounded number of times). A draft passes the first gates without mergeability,
is marked ready, and is then re-checked in full.

The app must hold `contents`, `pull_requests` and `statuses` write and `checks`
read on the installation, or `accept` refuses with
`app-permissions-insufficient` before minting a token.

## Writes, in order, each audited; the first failure stops

1. Draft only: GraphQL `markPullRequestReadyForReview`, as the app. Authors
   never mark their own PR ready (owner ruling i49030).
2. Re-verify every gate, including that the head is unchanged.
3. APPROVE as the app at the head, citing the verdict IDs and stating that the
   app did not review the code. Skipped if the app already approved this head.
4. Commit status `dunkingsheep/review` = `success` on the head. Skipped if
   already present.
5. Re-read the head, then merge with `merge_method=merge` and `sha=head`.
6. Verify the PR is merged at that head and record the merge SHA.

A rerun skips finished steps and reports `already-merged` when the PR merged at
that head. A per-PR lease in SQLite keeps two `accept` runs from overlapping.

## Storage and credentials

SQLite at `$DESK_DATA/merge-broker/merge.db`: `verdicts` and `audit`, both
append-only (enforced by triggers), with timestamps and attempt IDs. The app id
and key are read from `~/.config/dunkingsheep/github-app-reviewer.json` and its
`.pem`. The JWT and installation token live in memory only; key bytes, tokens
and raw upstream response bodies are never printed, logged or stored. Every
GitHub call has a bounded timeout and refuses redirects. The API base can only
be overridden (`MERGE_BROKER_GITHUB_API`) to a loopback address, for tests.

There is no automatic trigger; #118 events may call `accept` later.
