# Acceptance and merge authority

Owner rule, recorded on issue #22 at 2026-11-19T00:50Z and restated at 01:25Z.
It applies from that record, not from the calendar day. Three earlier merges are
outside it and keep the shape they were given at the time: #15 and #24 (both
2026-11-18) ran under the interim pull-based acceptance recorded on #15, and #4
was approved twice by the reviewer app at its head under the earlier arrangement
and merged on the shared account at 00:35Z, before this rule existed.

## The rule

Two independent agent reviewers give verdicts at one pinned commit. **Both verdicts
must be in favour** — an approval or a pass — and neither may carry an outstanding
blocking finding; two holds, or one hold, do not constitute acceptance. The
distinct reviewer app (`dunkingsheep-reviewer`, GitHub App id 5531872) then
records a GitHub APPROVE that **counts as project acceptance** for that commit and
may merge it.

*Independent* means each reviewer is a distinct agent lane that neither authored
nor modified the change under review — distinct from each other and from the
authoring lane — and neither reviewer is the lane that records or merges the
outcome. The author of a change may not be one of its two reviewers.

Both paths require the same precondition, two independent verdicts at the pinned
commit, and both require that commit's checks to be completed and successful
before merging. An absent check is not a green check.

The check requirement is adopted by the Coordinator on 2026-11-19 and is not part
of the owner's recorded rule; the adoption is recorded in the acceptance evidence
on PR #29. It was adopted, rather than left as a tool-only safeguard, because a
rule that permits merging on red pre-merge checks is worse than one that does
not. It has no exception: a change that cannot produce a green
check requires the owner to amend this rule, not an invented bypass. On the app
path the check requirement is enforced by tooling; on the Coordinator fallback it
is attested by the Coordinator, so the same sentence is not equally strong on both
paths.

The Coordinator may perform a mechanical merge on the shared account as a
fallback, under that same two-verdict precondition and the four conditions
recorded for #15: a merge commit, an evidence-citing note, no approval claim, and
the post-merge `main` CI result reported.

On either path the acting Coordinator is the lane the owner or VP has assigned to
this project; the role is never self-assumed. No single actor both supplies a
verdict and records or performs the merge: on the fallback the Coordinator
performing the merge must not be the author of the change and must not have
supplied either verdict.

The Coordinator records the two verdicts as the reviewers gave them, quoting their
thread references in the approval body. Tooling transcribes that attestation; it
cannot verify that a verdict exists, that it was favourable, or that two verdicts
are distinct, so the attestation is the Coordinator's and a hand-made approval
bypasses every mechanical check.

Under [review-severity], the VP resolves each remaining finding after the
two-HOLD-round cap. The merge broker records the ruling against the exact
repository, PR, head, verdict ID and finding, with the VP message citation and
reason. When the VP dispositions every BLOCKER on a HOLD as FOLLOW-UP and no
effective BLOCKER remains, the HOLD stops blocking. The original verdict
remains a HOLD. Two independent non-author PASSes at that head and the live
merge checks are still required. The dispositioned follow-ups travel as
recorded evidence gaps. Acceptance uses the verdicts and dispositions pinned
at the start of the attempt. Later rulings apply to the next attempt. See [the broker command and trust model](merge-broker.md#vp-severity-dispositions).

## What an app approval does and does not assert

It asserts that project acceptance is granted on the strength of two recorded
reviewer verdicts at that exact commit. It does **not** assert that the app
reviewed the code. The app reads nothing and judges nothing; its review body must
say so in those terms, cite both verdicts, and name the commit.

An app approval is never described as a human approval, as an independent code
review, or as an enforced gate.

## Recognising a merge made under this rule

A merge under this rule shows `dunkingsheep-reviewer` as the merging identity and
carries an approval whose body cites both verdicts and the commit. As of
2026-11-19 no merge had yet been performed under it: the only earlier merge by
that app is #8, from the Dunking Sheep era and before this rule, and #15 and #24
were merged on the shared account under the interim process.

## What every merge preserves

- Both reviewer verdicts, with their thread references and the commit they reviewed.
- The pinned commit hash, so the reviewed object is identifiable in history.
- The reviewers' stated evidence gaps. Unverified stays unverified; a merged
  change does not inherit confidence it was never given.
- A merge commit rather than a squash, so the reviewed commit remains in history.
- The post-merge `main` CI run, reported as the merge's acceptance evidence. The
  same-day repair-or-revert rule for a red result is adopted by the Coordinator on
  2026-11-19, alongside the check requirement, and is not part of the owner's
  recorded rule; the adoption is recorded in the acceptance evidence on PR #29.
- The record itself, in a place a later reader can find: the PR review body or the
  issue comment that cites both verdicts, their threads and the commit. A pinned
  commit that moves voids both verdicts and restarts the review; nothing here
  survives a new head.

## Known limits

- This repository is private and branch protection is unavailable on the current
  plan, so an app approval is policy-binding and recorded but not enforced by
  GitHub. Acceptance rests on the record, not on a gate.
- The reviewer app has no `workflows` permission, so a change touching
  `.github/workflows/` takes the Coordinator fallback path instead.
- The app installation covers every repository on the owner account; tooling that
  uses it must refuse anything outside an explicit repository allowlist.
- An app approval cannot be retracted. If a verdict is later found wrong after a
  merge, the honest remedy is a revert commit and a recorded correction, never an
  edited history.
- The merge broker (see [merge-broker.md](merge-broker.md), issue #120) posts a
  `dunkingsheep/review` commit status as a record of acceptance at the head. It
  is not a required check and no branch protection enforces it. This is distinct
  from the policy precondition above, which is a rule about when a merge may
  happen and not a GitHub status check.
- The app may not approve a change it authored. It authors none; the tooling
  refuses the case anyway.
- The app key stays in owner custody outside this repository with mode `0600`.
  Reviewers never hold a token. The installation token is repository-scoped,
  minted in memory and never written or printed. A leaked key can act on every
  repository the installation covers.
- If the app is uninstalled, suspended, loses a permission, or its key is lost or
  rotated, acceptance does not lapse and does not silently change shape: the
  change takes the Coordinator fallback under the same two-verdict precondition,
  and the record then carries no app identity and must say so.
- If the two reviewers disagree, or one holds with a blocking finding, there is no
  acceptance. Disagreement is resolved by re-examination at the same commit, never
  by counting one verdict as enough, and only the reviewer who gave a hold may
  convert it to a pass — at the same commit, with its notes then travelling as
  recorded evidence gaps. A reviewer whose findings are all non-blocking gives a
  pass with notes; that is a pass, not a hold.
- There is no second human account and there will not be one. Independence comes
  from two independent agent reviewers; the app supplies a distinct identity that
  records their outcome and merges.
