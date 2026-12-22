# OpenRouter free-request coordinator Pi extension

`extensions/openrouter-free-coordinator.js` is an optional, tracked Pi 1.11.0 extension for the Pilot Pi profile. The `.js` suffix is required for normal Pi extension auto-discovery. This change does not install it, edit Pi or T3 configuration, patch either runtime, alter a launcher, or change the model catalog.

## Behavior

The extension acts only when Pi's selected provider is `openrouter` and the selected model ID ends in `:free`. It does not use a fixed model list.

Before a provider request, each Pi process reserves one slot in a shared private SQLite store. Slots are four seconds apart. A process releases the SQLite transaction before waiting, then reacquires the database and rechecks the shared next-slot time and cooldown before proceeding. Valid `429`, `Retry-After`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` observations can extend the shared cooldown. SQLite and extension failures have bounded lock waits and fail open rather than breaking unrelated Pi work.

The extension returns no replacement payload. Other providers return before touching the store. Provider-level retries do not run `before_provider_request`, so the extension cannot delay an already in-flight retry; every HTTP response that Pi exposes to `after_provider_response`, including error and retry responses, is recorded separately.

The local observations are explanatory only. The account daily `used` reading remains authoritative. HTTP status alone is not treated as a successful model outcome, and the extension does not invent a T3 run mapping. Records can be grouped only by pseudonymized Pi session, validated model ID, and observation time.

## Privacy and retention

The state is under the active Pi agent directory at:

```text
state/openrouter-free-coordinator/state.sqlite
```

The dedicated directory is mode `0700`; the database is a same-owner, single-link regular file at mode `0600`. Before opening SQLite, the extension validates any existing `-journal`, `-wal`, and `-shm` siblings with the same owner/link/mode rules, so unsafe substitutions fail open before SQLite can recover, truncate, replace, or remove them. SQLite uses short `BEGIN IMMEDIATE` transactions with full synchronization and rollback journaling. The extension refuses substituted or non-private state files internally, then fails open without logging raw errors.

Persisted observations contain only:

- numeric observation time;
- validated `:free` model ID;
- numeric HTTP status, or `NULL` for a reserved request slot;
- SHA-256 pseudonym of `ctx.sessionManager.getSessionId()`;
- validated numeric rate-limit remaining, reset, or derived cooldown times.

Prompts, serialized payloads, arbitrary headers, credentials, secrets, filesystem paths, raw session IDs, raw errors, and logs are not stored. Retention is bounded to seven days and 100,000 newest rows, with a SQLite page ceiling as a final storage bound. Seven-day age cleanup is write-triggered: there is no background timer, so expired rows remain inert while the extension is idle and are deleted by the next successful reservation or response write.

## Guard limitation

For an OpenRouter model ID without the `:free` suffix, the extension calls `ctx.abort()` and returns without rewriting the payload or reserving a slot. This is a best-effort warning guard, not a hard authorization boundary.

**A manually selected paid OpenRouter model is not blocked by the routing guard.** The optional extension may attempt cancellation but cannot guarantee prevention.

The suffix check therefore must not be described as enforcement, paid-model protection, or a substitute for provider/account controls.

## Prospective Pilot Pi-only install

No install was performed by this change. If separately approved, copy the tracked `extensions/openrouter-free-coordinator.js` file to the Pilot Pi agent profile as `extensions/openrouter-free-coordinator.js`, keeping it owner-only, then start or reload Pilot Pi normally. Pi auto-discovers that supported `.js` filename; no explicit `-e`, settings entry, launcher override, or non-Pilot load is needed.

One-step rollback is to remove that single copied `openrouter-free-coordinator.js` file. It will not load on the next Pi start; an already running Pi process can use its normal `/reload` action to drop it immediately. The retained private SQLite file is inert when the extension is absent and may be removed separately while Pi is stopped if the owner wants to erase the explanatory history.

## Verification boundary

Focused tests use synthetic data only. They cover concurrent processes, four-second-equivalent shared slots, cooldown rechecks, pre-open database/sidecar substitution, storage failures, privacy/retention including write-triggered age expiry, provider isolation, retry response accounting, and a stock Pi 1.11.0 RPC process with a temporary isolated `HOME` and Pi agent directory. The RPC fixture installs the tracked `.js` file only inside that temporary profile, verifies normal auto-discovery with no explicit `-e`, removes the file and verifies the rollback stops new observations, configures only a fake loopback OpenRouter-compatible provider, disables agent-level retry, exercises one provider-level retry, and never loads real authentication, copied credentials, real services, or external network endpoints.

Pi's documented hook coverage still applies: `after_provider_response` does not observe errors inside an already-started SSE stream or WebSocket responses.
