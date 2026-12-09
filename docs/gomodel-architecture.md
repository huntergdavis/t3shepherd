# GoModel attribution and decision contract

This contract is shared by the gateway and shim, provider wrappers, Desk ROI, and the native decision engine. Phase 0 adds pure helpers in `lib/gomodel-contract.mjs`. It makes no service or provider changes. [Phase 0 issue](https://github.com/huntergdavis/t3shepherd/issues/196) · [Refactor epic](https://github.com/huntergdavis/t3shepherd/issues/210)

## Routing and authority

Stock T3 stays untouched. The project will neither fork T3 nor contribute changes upstream. Compatible T3 traffic from `claudeAgent`, `codex`, `pilot-pi` and `opencode-go` will route through the shim and GoModel, with a bypass for each provider cutover. Antigravity (`agy`) continues to connect directly and its quota appears separately in Desk ROI.

For shared Codex, the initial resolver correlates provider requests with a read-only T3 `statev2.sqlite` view. A known project with multiple plausible lanes uses role `shared`. When the project is unknown, use the unattributed path and include a role only if it is known. Attribution is reporting metadata. It supplies no authenticated caller, owner identity, or approval authority. The broker keeps its own identity, request-scope and decision checks.

## Loopback origins

| Override | Default |
| --- | --- |
| `GOMODEL_URL` | `http://127.0.0.1:8080` |
| `SHIM_URL` | `http://127.0.0.1:3775` |

Pass an explicit environment object to `resolveGoModelUrls(env)`. Omitted variables use the defaults. Overrides require distinct `http://` origins on literal `127.0.0.1` or `[::1]` with an explicit decimal port from 1 to 65535 and no leading zero. An optional trailing slash is removed. Empty values, DNS aliases, credentials, other schemes, whitespace, paths, queries and fragments fail validation. The helper does not read environment or bind listeners. Deployment must bind listeners to loopback and recheck port availability.

## Paths and headers

Slug components must contain 1–64 ASCII characters, begin with a letter or digit and use only letters, digits, dots, underscores or hyphens. Input is lowercased. Whitespace, delimiters, `..`, invalid types and empty values are rejected. Use an omitted field for absence.

| Input to `buildUserPath` | Canonical path |
| --- | --- |
| Project and explicit role | `/projects/<project>/roles/<role>` |
| Known project, ambiguous shared Codex lane | `/projects/<project>/roles/shared` |
| Role only | `/unattributed/roles/<role>` |
| Neither project nor role | `/unattributed` |
| Service only | `/system/<service>` |

Project attribution requires a role value supplied by the caller. A service cannot be combined with project or role. `buildLabels` emits the present dimensions `project`, `role`, `provider`, `vmodel`, and `feature` as `key:value`. Only canonical virtual aliases may contain a slash. `serializeLabels` validates labels, deduplicates identical normalized pairs and rejects competing values for a dimension. `buildAttributionHeaders` emits the path and adds the comma-separated tagging header when labels exist.

GoModel defaults to `X-GoModel-User-Path` for the effective path. The tagging header name is configurable. This contract selects `X-GoModel-Labels`, so the gateway must configure exactly that name with comma separation and upstream stripping. The shim should emit its validated attribution instead of forwarding inbound claims. [GoModel user path](https://github.com/ENTERPILOT/GoModel/blob/afea6bd14ba1533746c333981cff54c1af3bb0e7/docs/features/user-path.mdx#L36-L52) · [GoModel tagging rules](https://github.com/ENTERPILOT/GoModel/blob/afea6bd14ba1533746c333981cff54c1af3bb0e7/docs/features/labelling.mdx#L141-L195)

```yaml
tagging:
  headers:
    - header: X-GoModel-Labels
      delimiter: ","
      do_not_pass: true
```

For shim-backed inference keys, omit `user_path` when provisioning with a globally scoped gateway credential and set `dashboard_access: false`. A scoped provisioner defaults an omitted path to its scope root. The pinned GoModel source preserves the difference between the empty path and `/`. Any nonempty key path, including explicit `/`, overwrites the request path header. Both can have global access scope, but only an actually unbound key leaves the shim's attribution header effective. A dedicated key can instead intentionally bind to `/system/decision-router`. [Key provisioning scope](https://github.com/ENTERPILOT/GoModel/blob/afea6bd14ba1533746c333981cff54c1af3bb0e7/internal/admin/scope.go#L60-L79) · [Path normalization](https://github.com/ENTERPILOT/GoModel/blob/afea6bd14ba1533746c333981cff54c1af3bb0e7/internal/core/user_path.go#L35-L66) · [Key path overwrite](https://github.com/ENTERPILOT/GoModel/blob/afea6bd14ba1533746c333981cff54c1af3bb0e7/internal/server/auth.go#L452-L478)

## Virtual models and decisions

Canonical aliases are `shepherd/coord`, `shepherd/worker`, `shepherd/reviewer`, and `shepherd/decision`. Keep upstream targets in gateway configuration. The planned `shepherd/decision` route uses `POST /v1/decisions` and the `jev` provider instance `opencode-decisions` at `https://opencode.ai/zen/go`, using the existing OpenCode Go `go-plus` subscription. The primary target is `gpt-6-luna-decision` with `jev-1.14` and `gemini-decision-1` as failovers. GoModel translates Decisions requests for `jev` to System One. The reported direct OpenCode Go probes returned HTTP 200 and zero incremental cash charge, with roughly $0.000015 list-equivalent cost per call. Those observations neither establish general pricing nor verify routing through a configured gateway. [GoModel Decisions API](https://github.com/ENTERPILOT/GoModel/blob/afea6bd14ba1533746c333981cff54c1af3bb0e7/docs/advanced/decisions-api.mdx#L8-L24) · [Probe context in epic #210](https://github.com/huntergdavis/t3shepherd/issues/210)

### MID task tier alias

Stock GoModel supports declarative virtual models but does not create
`shepherd/mid` from direct provider model IDs. The disabled configuration
example stages it through the existing OpenCode Go provider. GoModel's native
`failover` strategy tries `opencode-go/qwen4-max` before
`opencode-go/kimi-k3.1-pro`. To switch a target, edit only that `virtual_models`
entry. Merge by `source` and leave any owner-configured `shepherd/frontier`
entry and its targets unchanged. No FREE row is supplied; a supported FREE
backend has not been verified.

An isolated test with the stock release and a synthetic provider confirmed
alias discovery and ordered failover. It did not inspect the live gateway's
alias inventory or establish availability of the target models on any account.

The native t3shepherd decision flow uses the Laya pattern. Run deterministic rules first, consult calibrated decisions for unresolved cases, gate recommendations on confidence, then record outcomes and candidate rule improvements. Decisions are advisory. They do not grant approvals, bypass explicit denials, or promote rules automatically.

## Offline review-triage evaluation

```sh
node scripts/evaluate-review-triage.mjs
```

The command reads the checked-in [synthetic severity corpus](../test/fixtures/review-triage-severity.json), with ceilings of 32 cases and 16 KiB. Each case has a policy label and rationale. Only the finding is passed to the advisory. All citations are fictional. Some cases establish a blocker in the rationale and supply the advisory with incomplete, mismatched, or unverified evidence.

The command emits one aggregate JSON report. It runs each case once with the offline default and once with a scripted 0.99 evidence probability. The output has fixed keys and counts, with source counts showing whether the rules, script, or fallback provided the advice.

- `false_blockers` counts blocker advice on a case labeled follow-up or noise, including advice flagged for human review.
- `missed_blockers` counts labeled blockers that receive follow-up or noise advice without a human-review flag. `deferred_blockers` counts the same disagreement with the flag set.
- `human_review` counts all raised flags. `abstentions` counts the flagged cases that lack a rule-backed disposition. A rule-backed blocker at the two-HOLD cap still counts toward human review.

The report is descriptive. Reviewers retain verdict authority and the broker retains its existing gates. The command writes only to stdout on success and uses a local scripted response. [#207](https://github.com/huntergdavis/t3shepherd/issues/207) tracks reviewer integration and real calibration.

## Billing buckets

| Bucket | What it measures |
| --- | --- |
| `cash_api` | Metered pay-as-you-go API spend |
| `subscription_equiv` | Estimated list-equivalent value for ChatGPT Codex, Claude OAuth and OpenCode Go |
| `direct_quota` | Direct Antigravity quota, outside GoModel metering |

Report cash spend and subscription-equivalent estimates separately. Keep direct quota in its native units.
