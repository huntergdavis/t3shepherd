# Acceptance and merge authority

Owner rule, recorded on issue #22. It applies prospectively to every change after
2026-11-18.

## The rule

Two independent agent reviewers give verdicts at one pinned commit. The distinct
reviewer app (`dunkingsheep-reviewer`, GitHub App id 5531872) then records a
GitHub APPROVE that **counts as project acceptance** for that commit and may
merge it.

The Coordinator may perform a mechanical merge on the shared account as a
fallback, under the same conditions: a merge commit, an evidence-citing note, no
approval claim, and the post-merge `main` CI result reported.

## What an app approval does and does not assert

It asserts that project acceptance is granted on the strength of two recorded
reviewer verdicts at that exact commit. It does **not** assert that the app
reviewed the code. The app reads nothing and judges nothing; its review body must
say so in those terms, cite both verdicts, and name the commit.

An app approval is never described as a human approval, as an independent code
review, or as an enforced gate.

## What every merge preserves

- Both reviewer verdicts, with their thread references and the commit they reviewed.
- The pinned commit hash, so the reviewed object is identifiable in history.
- The reviewers' stated evidence gaps. Unverified stays unverified; a merged
  change does not inherit confidence it was never given.
- A merge commit rather than a squash, so the reviewed commit remains in history.
- The post-merge `main` CI run, reported as the merge's acceptance evidence. A red
  result is a same-day repair-or-revert decision, not a follow-up.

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
- The app does not post a status check. No approval here should be read as a
  required check.
- There is no second human account and there will not be one. Independence comes
  from two independent agent reviewers; the app supplies a distinct identity that
  records their outcome and merges.
