# Embedded GoModel dashboard (Cost & ROI, #403)

The Desk's Cost & ROI toggle shows GoModel's own Overview and Usage/Costs pages, read-only, inside the Desk, under one caption: *Dollar figures are API list-price equivalents, not subscription charges.* It replaces the old totals that the Desk read from the Decisions gateway on :8080.

## Owner-approved constraint ([constraints-need-owner])

The owner chose option 3 on 2026-12-08: a read-only proxy with the key injected, where the Desk never reads the key. The allowlist below is that owner-approved constraint. `lib/gomodel-dashboard-routes.mjs` defines it, and both the Desk and the sidecar enforce it before anything leaves the process.

- Methods: `GET` and `HEAD` only. Every other method gets 405.
- Upstream aggregate JSON reads, exact paths only:
  - `/admin/usage/summary`, `/admin/usage/daily`, `/admin/usage/models`, `/admin/usage/user-paths`, `/admin/usage/labels`, `/admin/usage/endpoints`
  - `/admin/cache/overview`
- Accepted query parameters, rebuilt in canonical order:
  - `days`, `start_date`, `end_date`, `interval`, `cache_mode`
  - up to 32 values each of `model`, `provider`, `label`, `user_path`, `endpoint`
  - Anything else is refused, including `auth_key_id`, `session_id`, `limit`, `offset` and `search`.
- Answered locally by the sidecar from fixed projections. They are never forwarded upstream:
  - `/admin/access`: a `usage:read` grant over `/`.
  - `/admin/runtime/config`: live logs, invoice export and logging are off.
- Shell: `/admin/dashboard`, `/admin/dashboard/overview`, `/admin/dashboard/usage`, `/admin/dashboard/usage/{costs,tokens}`.
- Assets: only the files listed in the pinned embed artifact's manifest.
- Everything else is refused with no upstream request. That includes provider credentials and status, auth keys, users, budgets, rate limits, MCP, guardrails, plugins, workflows, models, `/admin/usage/{log,sessions,breakdown,benchmark}`, live logs, request logs, audit, media, `/version`, and `/v1/*`. Paths that use percent escapes, dot segments, doubled or trailing slashes, or a normalized alias are also refused.

## Pieces

| Piece | Role |
|---|---|
| `lib/gomodel-dashboard-routes.mjs` | The allowlist, the timezone check, the child CSP and the asset types. |
| `lib/gomodel-dashboard-desk.mjs` and `server.mjs` | Desk relay at `/desk/gomodel/*` and readiness at `/desk/api/gomodel-status`. |
| `lib/gomodel-dashboard-sidecar.mjs`, `scripts/gomodel-dashboard-sidecar.mjs` | Credential-holding sidecar. |
| `packaging/t3shepherd-gomodel-dashboard.service` | systemd user unit for the sidecar. |
| `packaging/gomodel-dashboard-embed/embed.patch`, `scripts/build-gomodel-dashboard-embed.sh` | Pinned embed build of GoModel's dashboard. |
| `public/roi-panel.js`, `public/app.js` | The toggle: status preflight, iframe, caption and down state. |

### Desk

For each `/desk/gomodel/*` request (shell, asset or data), the Desk:

- binds the T3 environment and requires an owner session (`access:write`) before asking the sidecar;
- checks the owner session and the environment again before it releases the answer;
- sends the sidecar only the method, the canonical target and a validated IANA `X-GoModel-Timezone`. Client `Cookie`, `Authorization`, scope and label headers, method overrides, forwarding headers and hop-by-hop headers are dropped;
- rebuilds the response headers:
  - `Cache-Control: no-store`, `nosniff` and a fixed content type for each kind;
  - the child CSP `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; …; frame-ancestors 'self'`;
  - `X-Frame-Options: SAMEORIGIN`.

The top-level Desk CSP (`frame-src 'self'`, `frame-ancestors 'none'`) is unchanged. The Desk holds no gateway credential, path or environment variable for one. Its only setting is `DESK_GOMODEL_DASHBOARD_SOCKET`, the absolute socket path.

Opening the panel first calls `/desk/api/gomodel-status`, which is owner-only and environment-bound. The iframe loads only when the answer is `ready`. The Desk drops the iframe, and its pending requests, when the panel closes, when the page hides, on unpair and on an environment change. A down, uncredentialed or failing sidecar, or any upstream refusal, shows `GoModel dashboard unavailable.` The panel never falls back to older totals.

### Sidecar

- Listens only on `$RUNTIME_DIRECTORY/dashboard.sock`, mode 0600. It refuses to start unless the runtime directory is 0700 and owned by its user. It has no TCP listener.
- Reads the bearer only from `$CREDENTIALS_DIRECTORY/gomodel-dashboard-key`, delivered by systemd `LoadCredential=`. There is no environment, argv or path alternative, and no fallback to the master key or any other key. When the key is missing, it serves the down state.
- Sends permitted reads only to the fixed `127.0.0.1:8081`. Tests can change the port with `GOMODEL_DASHBOARD_UPSTREAM_PORT`; the host is always the loopback literal.
- Builds request headers anew: `Authorization`, `Accept` and the optional timezone. It follows no redirects and uses no proxy.
- Accepts only a bounded `200 application/json` object or array, then re-serializes it. Any other answer becomes a generic 503 for the Desk. That includes 401 and 403, redirects, HTML and 5xx. Upstream headers, `Set-Cookie`, auth challenges, `Location` and error bodies are never relayed or logged.
- At startup, loads the embed artifact into memory. The artifact's `manifest.json` must hash to `GOMODEL_DASHBOARD_ARTIFACT_SHA256`, and the directory must match the manifest file for file. On a mismatch the sidecar serves only the down state.

### Embed artifact

`scripts/build-gomodel-dashboard-embed.sh SOURCE_ARCHIVE WORK_DIR OUT_DIR` builds the artifact:

1. Verifies the GoModel v0.2.11 source archive (commit `afea6bd14ba1533746c333981cff54c1af3bb0e7`, SHA-256 `dfcb3fe48522a97a9ee787c88bfa9c13f42c4bb670c78dc480710a9cf7e2bcd1`).
2. Applies `embed.patch`.
3. Installs the exact upstream `package-lock.json` with install scripts disabled.
4. Builds with `VITE_GOMODEL_EMBED=1` and the asset base `/desk/gomodel/admin/static/`. The live gateway's `BASE_PATH` is unchanged.
5. Writes the runtime globals to a static `embed-globals.js`, so the page has no inline script.
6. Writes `manifest.json` and prints its SHA-256.

The patch adds a compile-time embed mode. In that mode the dashboard:

- never reads, stores or sends an API key and never opens the key dialog or banner;
- shows only Overview and Usage, with a two-button nav in place of the admin sidebar;
- does not fetch the model inventory, `/version`, live logs or tokens, the usage log, sessions, the breakdown pivot, the benchmark, the key or user directories, invoice export or the session filter.

Two independent builds produced identical bundles (`assets/index-DVYbMKF-.js`, SHA-256 `cedff698a131…`) before the last presentation change. Record the printed pin at deploy.

## Trust model (state plainly)

- **The Desk never reads the key: a code property, checked by review and tests.** It is not OS isolation. The Desk, the sidecar and every agent run as the same UID. A hostile same-UID process can call the sidecar socket, read the credential while the unit runs, or change configuration outside the Desk code. Socket and directory modes and `LoadCredential=` limit accidental exposure only.
- **The managed key is broad.** GoModel 0.2.11 cannot restrict `/admin` routes with `api_access`: `pattern.go` rejects admin patterns. The narrowest stock bearer that reads the whole gateway's usage is an independent, revocable managed key with exactly `api_access: ["admin"]`. It has no `standard`, `info`, inference, passthrough or wildcard group, no legacy flags and no user-path binding. Managed keys hold every admin permission within their scope. **If that bearer leaks, it can perform broad admin writes on the gateway** (keys, budgets, providers and so on) when it is used outside the sidecar. Only this sidecar's allowlist, which is code, makes the relay read-only. The `admin` group does keep the key away from `/v1` inference.
- **Never the master key.** There is no fallback to the master key or any other credential.

## Deploy (VP only; not done by this change)

The VP provisions only at deploy.

1. Create a new managed key with exactly `api_access: ["admin"]` and no other groups, flags or user path. Verify its effective scope on the running v0.2.11 gateway.
2. Store it at `~/.config/t3shepard/gomodel-dashboard/key`, mode 0600.
3. Build the artifact outside any checkout. Write `GOMODEL_DASHBOARD_ARTIFACT` and `GOMODEL_DASHBOARD_ARTIFACT_SHA256` to `~/.config/t3shepard/gomodel-dashboard/artifact.env`.
4. Install and start `t3shepherd-gomodel-dashboard.service`.
5. Add `DESK_GOMODEL_DASHBOARD_SOCKET=$XDG_RUNTIME_DIR/t3shepherd-gomodel-dashboard/dashboard.sock` (expanded) to `desk.env`, then restart the Desk.
6. Remove the now-unused `DESK_GOMODEL_PROJECT` and `DESK_GOMODEL_INGRESS_FILE` from `desk.env`. Leave the Decisions service unchanged.
7. Revoke the key before any rollback to a GoModel version that ignores `api_access`. Rotate or revoke the key out of band.

## Verification

- `node --test --test-concurrency=2 test/gomodel-dashboard.test.mjs test/roi-ui.test.mjs`. This runs the real Desk and real sidecar processes with a fake T3, a fake gateway and synthetic keys and artifact. It covers every refused family and malformed target with zero upstream requests, HEAD, header and credential stripping, reflected-credential, redirect and type sanitization, owner-only access, revocation and environment races, a dead sidecar and recovery, a missing key, a pin mismatch, and socket and directory modes.
- `scripts/verify-gomodel-dashboard-browser.mjs` runs real Chromium with the real pinned artifact. It checks:
  - frame acceptance and that an unrelated origin cannot frame the dashboard;
  - every dashboard URL and status, with no external requests;
  - no key prompt and no key in network, storage, cookies or logs, with both empty and pre-populated `gomodel_api_key` storage;
  - no CSP violations;
  - the down state and recovery.

Mock route tests do not prove the native credential scope. Qualify the deployed key against the staged v0.2.11 runtime before trusting it.
