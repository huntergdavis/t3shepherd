# Provider pacing, alarm and dispatch (#420)

`node scripts/provider-pacing.mjs [--json]` reports, for each paid service, how
much of each usage window is used and whether the service may take new work.
`node scripts/route-task.mjs` (the #400 recommender) and the desk's Providers →
Pacing card use the same report. It implements the owner's
`[provider-balancing]` rule (reserve r = 15%, target T = (1 − r) × e,
headroom h = T − u) with the fixes from #420. The existing reserve-only
threshold is u ≥ 1 − r (85%), applied to each service-wide long window.

**Final-day release** (owner `[provider-balancing]` addendum, 2026-12-09):
within the final 24 hours before a weekly or monthly window resets,
its reserve is released and that window is paced with r = 0 (#427): T = e and
h = e − u, so the last day spreads out rather than becoming flatly eligible up
to 100%. Its 85% reserve-only threshold does not apply; the action reads
`reserve released` when it binds. The boundary is
inclusive: exactly 24 hours to reset is released. Other long windows keep
their reserve, 100% (or a reported limit) is still `capped`, and 5-hour
windows still block at 85%. Only weekly and monthly windows are released: a
daily or other custom long window (for example a Codex window of 1 day) keeps
its reserve. A Codex window is monthly only when it lasts exactly 28, 29, 30
or 31 days, and weekly only at exactly 7 days, compared in seconds (live
usage) or whole minutes (rollouts); one second off is a custom window. Claude's per-model weekly windows are display-only: they carry the same
`released` flag and headroom, but never bind the service or make it reserve-only.

**Start-of-window allowance** (#427, VP): pacing uses max(e, 1/7) for a weekly
window and max(e, 1/30) for a monthly window, so a service is on pace while
u ≤ (1 − r) × max(e, 1/7) (weekly) or (1 − r) × max(e, 1/30) (monthly). For
example 1% used just after a weekly reset (e = 0) is under pace. The reported
`e` is still the measured elapsed fraction.

**OpenCode Go 5% floor** (owner `[go-floor-5pct]`, 2026-12-10, via the VP):
"For opencode-go, make sure there's always 5% left even on the last day of the
week, as that model also handles my media server separately." OpenCode Go is
never eligible at u ≥ 95% in any window (weekly, monthly or 5-hour). There
it is `capped (owner floor)` (#434): never `reserve-only` and never eligible,
and VP-flagged spikes, override flags or a caller's policy cannot unlock it.
Only an explicit owner instruction for a specific case can override it. The final-day release lifts Go only to 95%, and its
final-day target is T = 0.95 × e. Other services are unchanged.

**Reset times** (owner `[explicit-time-zones]`): the table's RESETS column shows
the binding window's reset as ISO 8601 UTC with `Z`, and every other printed
reset time uses the same form.

## What changed in #420

| Problem on 2026-12-08/09 | Fix |
|---|---|
| Codex usage came from Codex CLI rollouts, which stopped when agents moved to Pi. A Nov 20 rollout was still treated as fresh while the account was at 100%. | Codex usage is read live from ChatGPT (`GET https://chatgpt.com/backend-api/wham/usage`) with Pi's `openai-codex` login, read in place and read-only (`lib/codex-live-usage.mjs`). The rollout reader stays as a fallback and is labelled `rollout-fallback` with the live failure reason. |
| No staleness rule. | Every service: a reading older than 30 minutes, without an observation time, or whose observed long window has reset is `stale`. Stale is never recommended. The desk recomputes age and reset validity even when it serves cached observations during a refresh. |
| Claude's weekly reset was unread, so e, T and h were null. | The `/usage` reset parser reads every format Claude Code prints: on-the-hour times without minutes (`Dec 10, 1am`), a year when it differs (`Jan 2, 2027, 1:30am`) and time-only (`8:49am`). |
| Only one window was paced. The OpenCode Go weekly cap stopped work while pacing looked at its monthly window. | Every long window (weekly, monthly) is paced; the binding window is the one with the least h, shown as BINDING. A service at 100% in any window, or reported `limit_reached`, is `capped`. A long window at 85% or more is reserve-only, except in its final 24 hours (see Final-day release). Five-hour windows keep the owner's rule: blocked at 85%, and room breaks near ties. Claude's per-model weekly windows are shown and paced but do not bind the whole service. Both Go long windows must be observed to recommend Go; an explicit Codex refusal is still a live cap even without windows. |
| Antigravity showed "not-configured" outside the desk. | One env file, read by the CLI, route-task, the alarm and the desk route, supplies `DESK_ANTIGRAVITY_CLI` and the Claude CLI path (`lib/pacing-env.mjs`). |
| Nothing alerted. | `scripts/provider-pacing-alarm.mjs` tells the VP thread once per state change (see Alarm). |

## OpenRouter request forecast observations

The optional Pi OpenRouter coordinator extension writes a private SQLite store
under the active Pi agent directory. `readProviderPacing` invokes one bounded
isolated helper after provider quota reads finish. The helper opens the source
with `O_NOFOLLOW|O_NONBLOCK`, rejects every existing SQLite sidecar and a WAL
header before SQLite is loaded, and copies a pre/post-validated consistent
rollback-mode image into a private temporary snapshot. SQLite opens only that
snapshot, which is unlinked before queries; the helper enforces the writer's
exact strict schema and 100,000-row bound before grouping. The parent removes
the scratch directory on every outcome. Only sanitized aggregate counts cross
stdout, never database bytes or pseudonyms.

The helper has a ten-second process deadline. This adds one short process to a
default pacing read, but keeps source descriptors and POSIX lock effects out of
the long-lived caller, prevents SQLite from following a substituted source
path, and avoids persistent copies or source-side WAL/SHM creation. A missing,
locked, sidecar-bearing, WAL-mode, changing, substituted, oversized,
unrecognized, over-limit or corrupt store simply leaves request history
unknown; no raw error or filesystem path enters pacing output.

Forecast samples are deliberately limited in meaning. For each qualified
`openrouter/<vendor>/<model>:free` model, response rows are grouped by the
extension's pseudonymous Pi session and the latest 50 session groups feed the
selector's nearest-rank p90. This is a **per-session proxy for job requests,
not run attribution**. Every observed response counts, including provider
retries; NULL reservation rows do not count. Anonymous sessions are not mixed,
and request rows never imply task or run success. Session pseudonyms, response
rows, identifiers and database paths are not returned. Rows older than the
extension's seven-day retention horizon or later than the pacing clock are not
used. Provider quota rows finish before this private observation read, and
final eligibility uses a fresh post-read clock, so a UTC rollover or cooldown
recorded during a slow provider read applies immediately. An active
account-wide cooldown from the same store excludes every qualified OpenRouter
candidate until its epoch-millisecond deadline.

The validated daily `{used, limit, remaining}` account reading remains the sole
budget authority. Observation history can only forecast whether a qualified
candidate appears to fit that remaining count; it cannot add quota, override a
refusal, infer success or authorize paid fallback. Explicit `history` and
`cooldowns` injections remain available for pure computation and fixtures.

## Credential rules

- Pi's `~/.pi/agent/auth.json` is read in place. It is never copied, moved or
  written ([no-copied-oauth-probes]).
- Only the `openai-codex` access token, its expiry and account id are used, in
  memory, for one GET. The refresh token is never sent. An expired login (or one
  within two minutes of expiry) is skipped: this tool never refreshes a login;
  Pi renews its own.
- No token, header, account email or response body is printed, logged or
  returned. Gateway log messages (which can name an account) are never
  forwarded; the alarm reads only provider, status and type.

## Env file

`~/.config/t3shepherd/provider-pacing.env` (override with
`PROVIDER_PACING_ENV_FILE`). Plain `KEY=VALUE` lines; only these keys are read,
and values already in the process environment win:
`DESK_ANTIGRAVITY_CLI`, `DESK_ANTIGRAVITY_ENVIRONMENT_ID`, `PACING_CLAUDE_CLI`,
`PI_CODING_AGENT_DIR`, `CODEX_HOME`, `PROVIDER_PACING_ALARM_THREAD`,
`PROVIDER_PACING_ALARM_STATE`, `PROVIDER_PACING_T3_CLI`,
`PROVIDER_PACING_T3_HOME`, `PROVIDER_PACING_GATEWAY_UNIT`,
`PROVIDER_PACING_REFUSALS`. It holds paths and
IDs only. See `packaging/provider-pacing.env.example`. To display host quota in
the desk, set `DESK_ANTIGRAVITY_ENVIRONMENT_ID` to the local T3 environment, as
for the Antigravity quota route. The desk will not read or return this host's
pacing data for an unbound, remote or re-paired environment.

The local one-shot Antigravity CLI reader keeps its version and path checks: it
requires an absolute DESK_ANTIGRAVITY_CLI (absolute binary, HOME and cwd) and a
qualified --version before it reads /usage, and it never reads
DESK_ANTIGRAVITY_ENVIRONMENT_ID. The environment-ID scope check applies to the
desk browser path: the cached desk reader bound to DESK_ANTIGRAVITY_ENVIRONMENT_ID
returns scope-unverified when the reader's environment ID does not match, so the
desk does not serve host pacing data for an unbound, remote or re-paired
environment. Refs #401

## Codex quota provenance (#401)

Codex windows are selected by their reported duration, not by field position:
`lib/codex-live-usage.mjs:44-45` reads `primary_window`/`secondary_window`, and
`lib/provider-pacing.mjs:284-295` (`codexWindowName`/`codexWindow`) classifies each
by its `limit_window_seconds`/`windowMinutes` (5h, weekly, monthly, custom), so a
weekly-first account shape is handled regardless of which field carries which
window. `lib/codex-rate-limits.mjs:10-15` defines `rateWindow`, used at :29 and :34, applying the same duration-based
`rateWindow` to rollout readings.

A Codex observation's age is accounted for before its reset: `readingAge`
(`lib/provider-pacing.mjs:133-140`) marks a reading stale when it is older than
`staleAfterMs` (`lib/provider-pacing.mjs:33`), has no observation time, or its long window has
reset (`lib/provider-pacing.mjs:83`, `lib/provider-pacing.mjs:189-191`). Because a Codex reading reports use as of its observation time, reported
local use is a lower bound on current use for an aged reading; the staleness
rule (and the desk's recomputation of age/reset validity on cached observations)
keeps an aged reading from being treated as fresh. Refs #401

## Alarm

`node scripts/provider-pacing-alarm.mjs [--dry-run]`, run every 10 minutes by
`packaging/t3shepherd-provider-alarm.{service,timer}`. Conditions per service:

- `high:<window>`: at or above 85% in any window (long, 5-hour or per-model);
- `capped`: 100% in a window, or the provider reports its limit reached;
- `stale`: reading older than 30 minutes, without an observation time, or past
  a long-window reset;
- `unavailable`: no reading;
- `limit-refusal`: a 429 or `rate_limit_error` for that provider in the
  gateway journal (`journalctl --user -u t3shepherd-gateway`) in the last hour;
- `quota-refusal` (with `capped`): an agent quota refusal is recorded and its
  reset has not passed (see below).

When a service's set of conditions differs from the last delivered set
(including when it clears), one message goes to the VP thread through T3's own
`t3 thread send`. The state file is written only after a successful send, so a
failed delivery is retried on the next run. `--dry-run` prints the message and
saves nothing.

## Agent quota refusals (#431)

A provider's refusal of a run is authoritative over its usage page. On
2026-12-09T21:47Z (13:47 PST) agy /usage read the Antigravity Claude/GPT
weekly pool as 50% remaining, but a run was refused with "Third-party quota
reached ... Resets in 162h53m". Whoever sees such a refusal (worker,
coordinator or VP) records it:

    node scripts/provider-pacing-refusal.mjs --service antigravity-claude-gpt \
      --message "Third-party quota reached ... Resets in 162h53m" \
      [--observed-at 2026-12-09T21:47:00Z]
    node scripts/provider-pacing-refusal.mjs --service SERVICE --resets-at 2026-12-16T16:40:00Z

To capture from raw agent output automatically (safe for a hook or pipeline:
exits 0 with "no quota refusal captured" when none is found, and stores only
the reset fragment, never the full message):

    node scripts/provider-pacing-refusal.mjs capture --service antigravity-claude-gpt \
      --message "$OUTPUT" [--observed-at 2026-12-09T21:47:00Z]
    node scripts/provider-pacing-refusal.mjs capture --service SERVICE --message-file /path/to/output.txt
    some-command 2>&1 | node scripts/provider-pacing-refusal.mjs capture --service SERVICE --stdin

Clearing a refusal early (VP or owner only, #436; a procedural rule — the
command does not authenticate its caller):

    node scripts/provider-pacing-refusal.mjs clear SERVICE --reason "<text>"

`--service` is a pacing service name (`claude`, `codex`, `opencode-go`,
`antigravity-gemini`, `antigravity-claude-gpt`). The relative reset ("Resets
in 1d 2h 30m", any of `d h m s`) is added to the observation time (default:
now) to give an absolute ISO UTC time; `--resets-at` takes one directly and
must end in `Z`. Units are whole words or single letters; "3 months" or "2
weeks" is rejected rather than misread. A message without a quota/limit phrase
and a reset, an invalid time, or a reset already in the past is a usage error
(exit 2).

**Record source and format.** `PROVIDER_PACING_REFUSALS` in the env file names
an absolute JSON file (written mode 600, directory 700), for example under the
desk data directory:

    {"version":1,"refusals":[{"service":"antigravity-claude-gpt",
      "observedAt":"2026-12-09T21:47:00.000Z","resetsAt":"2026-12-16T16:40:00.000Z",
      "resetText":"Resets in 162h53m","source":"agent refusal"}],
     "clears":[{"service":"antigravity-claude-gpt","clearedAt":"2026-12-10T10:00:00.000Z",
      "reason":"VP: pool verified usable"}]}

Only the reset fragment is kept, never the full provider message. Refusal
records stay until their reset (each write drops expired ones); per service the
latest uncleared reset applies. Clear rows are appended and never removed, as
the audit trail: a clear ends every refusal of that service observed at or
before it, and a refusal recorded after it applies again.

**Effect.** While `resetsAt` is in the future, the service reads
`capped (quota refusal)`, is not eligible and is never recommended, whatever
its usage reading (or with no reading). The pacing table shows "agent quota
refusal until <ISO Z>". A later fresh reading supersedes the refusal only when
it shows headroom (the service is eligible on that reading alone) in a long
window that began after the refusal was observed; a later reading of the same
window, like the 50% agy reading above, does not. The table and JSON then show
`quotaRefusalSuperseded` with the superseding reading's time. The alarm adds `capped` and
`quota-refusal` and its message names the reset time. At the reset the record
stops applying on the next read, so the row returns to its usage reading and
the alarm reports the change. Without `PROVIDER_PACING_REFUSALS`, or with a
missing or malformed file, no refusal applies.

**Ending a refusal early (VP ruling, #436).** Besides its reset, a refusal ends
in exactly two ways:

1. *Audited clear:* the VP or owner runs `clear SERVICE --reason "<text>"`,
   which appends a clear row; it ends that service's refusals observed at or
   before `clearedAt`, including a hand-written record with no `observedAt`.
2. *Superseding live reading:* a fresh reading with headroom in a long window
   that began after the refusal, as above. A record with no `observedAt`
   cannot be superseded this way; only a clear or its reset ends it.

Without either, a record with no `observedAt` still caps its service until
its reset. A hand-edited `observedAt` that is not a valid ISO UTC time is read
the same way (unknown); a clear row with an invalid `clearedAt` is ignored.
The CLI never writes either.

The desk re-reads the file on
every pacing request, so a record or clear applies at once rather than after
its 120 s usage cache. The `capture` subcommand can be run automatically on raw
agent output (it is a no-op when no quota refusal is found and stores only the
reset fragment). Wiring capture into every agent runtime output path remains a
follow-up.

## Dispatch rule (coordinators and the VP)

**Owner-approved 2026-12-09 (#420).** Coordinators add this procedure to
their RUNBOOKs and assignment briefs, and the VP adds it to the hourly audit.
This is a dispatch procedure, not a T3 permission check:
`route-task` still returns advice only and neither CLI dispatches or grants an
exception.

1. **Select from current pacing before each assignment.** Use
   `node scripts/route-task.mjs --advise` with the assignment record or
   `node scripts/provider-pacing.mjs --json`. Choose FREE when suitable;
   otherwise use the recommendation for the required MID or FRONTIER tier and
   the current roster's provider instance and model for that service. Claude
   and Codex recommendations use `pilot-pi` with concrete Anthropic and OpenAI
   models, not the native T3 Claude or Codex instances. Record
   the tier, provider/model, pacing check time and recommendation in the brief.
   If nothing eligible fits, defer or ask the VP; do not default to Opus or Codex.
2. **Verify and record a VP override before dispatching an exception.** The VP
   explicitly authorizes one named assignment for one service and model, with
   the mode (`reserve` or `Codex credits`) and reason. Record those fields on
   the work issue before dispatch and cite the comment in the brief. Verify
   the decision directly from the VP in native T3; a shared GitHub account or
   an issue comment claiming VP approval is not proof of identity. No blanket
   grants or reuse for another assignment, retry or session. If authorization
   is missing, unclear or doesn't match the assignment, don't use the exception.
3. **Keep subscription capacity separate from credits.** A reserve override
   may spend verified remaining subscription capacity for a flagged spike; it
   does not make stale or unavailable data reliable or reopen a capped window.
   A Codex-credit override uses the separately enabled paid-credit path; verify
   that path is available before dispatch. The current Codex-credit permission
   is for #420 only, not a default fallback or a grant for other issues. The
   pacing report still shows the subscription as capped and does not recommend
   it. Do not alter credentials or credit settings to obtain an exception.
4. **Record quota refusals.** A coordinator that sees an agent or provider
   quota refusal records it at once with `scripts/provider-pacing-refusal.mjs`
   (see "Agent quota refusals"); only the VP or owner clears one early.
5. **VP hourly audit.** Compare the last hour's assignments with the recorded
   recommendations and issue-linked overrides, correct drift in the next
   assignments, and act on open provider alarms.

## Deploy (after merge, by the VP)

1. Write `~/.config/t3shepherd/provider-pacing.env` from the example, with the
   local T3 environment ID, VP thread, `/home/<owner>/.local/bin/{agy,claude,t3}`,
   the T3 data directory and a state path under the desk data directory (mode
   600, directory 700).
2. Check `node scripts/provider-pacing.mjs` shows all five rows and
   `node scripts/provider-pacing-alarm.mjs --dry-run` prints the expected change.
3. Install and start `t3shepherd-provider-alarm.timer`. The first run tells the
   VP the current state once.
4. Restart the desk service so it serves the Pacing card.
