# Decision router contract (#203)

This note documents the contract as landed on `origin/main`. No behaviour change.

## Components

- `lib/decision-router.mjs` — `createDecisionRouter` / `createTypedDecisionRouter`: an injected-client router. The router itself performs no I/O; the caller supplies `requestDecision` (one request + `AbortSignal`, returns `{ status, body }`). Trusted synchronous rules are evaluated first (highest priority first) and short-circuit with `source: "rule"`.
- `lib/decision-transport.mjs` — opt-in loopback Decisions transport. `createGoModelDecisionClient` is not wired into any production decision call path; callers must opt in with an explicit origin + ingress token file (Bearer auth, POST `/v1/decisions`). `scripts/route-task.mjs:168` instead uses `createModelTierDecisionClient`.
- `lib/decision-typed.mjs` — typed admission (rubric/choice/score) layered on top of the same router core.

## Defaults

- Typed routers (`createTypedDecisionRouter`) default to `timeoutMs` 8000 and `maxInputChars` 4096 and reject larger values (`lib/decision-router.mjs:39,44,46`); a typed `timeoutMs` of `null` opts out of timing (`:40`). Non-typed routers (`createDecisionRouter`) default to no timeout and no truncation (`:39`), and any supplied non-typed values are validated only as positive integers (timeout up to 2^31-1, no input cap) (`:43-46`).

These defaults document current behaviour; they are not new constraints.
