# Acceptance and merge authority

Owner rule, recorded on issue #22 on 2026-11-19. It applies to every change from
that day forward. The merges before it — #15 and #24, both on 2026-11-18 — ran
under the interim pull-based acceptance recorded on #15 and are not retroactively
governed by this rule.

## The rule

Two independent agent reviewers give verdicts at one pinned commit. The distinct
reviewer app (`dunkingsheep-reviewer`, GitHub App id 5531872) then records a
GitHub APPROVE that **counts as project acceptance** for that commit and may
merge it.

Both paths require the same precondition, two independent verdicts at the pinned
commit, and both require that commit's checks to be completed and successful
before merging. An absent check is not a green check.

The Coordinator may perform a mechanical merge on the shared account as a
fallback, under that same two-verdict precondition and the four conditions
recorded for #15: a merge commit, an evidence-citing note, no approval claim, and
the post-merge `main` CI result reported.

The Coordinator supplies the two verdicts after reading both reviewer threads,
recording their thread references in the approval body. Tooling transcribes that
attestation; it cannot verify that a verdict exists or that two verdicts are
distinct, so the attestation is the Coordinator's and a hand-made approval
bypasses every mechanical check.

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
- There is no second human account and there will not be one. Independence comes
  from two independent agent reviewers; the app supplies a distinct identity that
  records their outcome and merges.
