# Decision router contract (#203)

This note documents the contract as landed on `origin/main`. No behaviour change.

## Components

- `lib/decision-router.mjs` — `createDecisionRouter` / `createTypedDecisionRouter`: an injected-client router. The router itself performs no I/O; the caller supplies `requestDecision` (one request + `AbortSignal`, returns `{ status, body }`). Trusted synchronous rules are evaluated first (highest priority first) and short-circuit with `source: "rule"`.
- `lib/decision-transport.mjs` — opt-in loopback Decisions transport. Not wired into any production decision call path; callers must opt in with an explicit origin + ingress token file (Bearer auth, POST `/v1/decisions`).
- `lib/decision-typed.mjs` — typed admission (rubric/choice/score) layered on top of the same router core.

## Defaults

- Typed admission path (`createTypedDecisionRouter`): `timeoutMs` defaults to `8000` ms and `maxInputChars` defaults to `4096`.
- Non-typed predicate path (`createDecisionRouter`): both `timeoutMs` and `maxInputChars` default to `undefined` — no timeout is applied and input is not truncated unless the caller passes an option. The timeout ceiling constant (`8000` ms) and the `4096`-char bound are enforced only when a value is supplied (and only the typed path may use the `8000` ms ceiling).

These defaults document current behaviour; they are not new constraints.
