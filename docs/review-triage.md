# Review-finding triage CLI

`scripts/triage-finding.mjs` is an advisory-only CLI. It never labels, blocks,
approves, or merges anything; it only attaches a calibrated disposition and
probability to a single review finding and does not silently drop findings.

## Input

One JSON object on stdin describing a review finding:

- `kind` — finding kind (e.g. `changed_behavior_bug`, `security_flaw`, `polish`)
- `evidence` — `{ verified: boolean, kind: string, ref: "path:line" }`
- `holdRounds` — integer >= 0 (optional, default 0)
- `disputed` — boolean (optional, default false)

Unknown/extra fields are ignored. Input is capped at 8192 bytes.

## Output

One JSON object on stdout:

`workflow`, `advisory`, `disposition`, `source`, `confidence`, `reason`,
`needs_human_review`, `needs_vp_ruling`, and related fields. Invalid input
yields a conservative `valid_followup` advice.

## Usage

```
jq .confirmedBug test/fixtures/review-triage.json | node scripts/triage-finding.mjs
node scripts/triage-finding.mjs --help
```

The tool has no authority over review or merge decisions.
