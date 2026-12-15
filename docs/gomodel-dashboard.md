# Embedded GoModel dashboard (Cost & ROI, #403, #422)

The Desk's Cost & ROI toggle shows GoModel's own dashboard, read-only, inside the Desk: every page, with GoModel's own sidebar (#422). The panel has no heading or caption of its own (#421); the section keeps its accessible name. Dollar figures are API list-price equivalents, not subscription charges. It replaces the old totals that the Desk read from the Decisions gateway on :8080.

## Owner-approved constraint ([constraints-need-owner])

The owner chose option 3 on 2026-12-08: a read-only proxy with the key injected, where the Desk never reads the key. On 2026-12-09 the owner widened it to the full dashboard with its sidebar, still read-only (#422), and the VP ruled the live log stream, stored media and the invoice export allowed as reads. The allowlist below is that owner-approved constraint. `lib/gomodel-dashboard-routes.mjs` defines it, and both the Desk and the sidecar enforce it before anything leaves the process.

- Methods: `GET` and `HEAD` only. Every other method gets 405, including every write route of the pinned release; write controls that still render fail with that 405.
- Upstream reads, exact paths only: the GET routes of the pinned release (`internal/admin/routes.go` at v0.2.11) that its dashboard pages call.
  - Usage: `/admin/usage/{summary,daily,models,user-paths,labels,endpoints,breakdown,sessions,log,benchmark,throughput}`, `/admin/cache/overview`.
  - Requests: `/admin/request-logs`, `/admin/request-logs/{sessions,stats,detail,conversation}`.
  - Providers: `/admin/providers/status`, `/admin/provider-credentials`, `/admin/provider-credentials/types`.
  - Budgets and limits: `/admin/budgets`, `/admin/budgets/settings`, `/admin/rate-limits`.
  - Settings: `/admin/tagging/settings`, `/admin/runtime/settings`.
  - Models: `/admin/models`, `/admin/models/{categories,metadata}`, `/admin/virtual-models`, `/admin/model-pricing-overrides`.
  - MCP: `/admin/mcp-servers`, `/admin/mcp-servers/{name}/catalog`, `/admin/mcp-virtual-servers`; the tool catalog is an export (below).
  - Keys and users: `/admin/auth-keys`, `/admin/users`.
  - Plugins, guardrails and workflows: `/admin/plugins`, `/admin/guardrails`, `/admin/guardrails/types`, `/admin/workflows`, `/admin/workflows/guardrails`, `/admin/workflows/{id}`.
  - Path parameters are one segment of letters, digits and `._~-`.
- VP ruling, 2026-12-09:
  - `/admin/live/logs`: the live log event stream, relayed unbuffered (see Sidecar).
  - `/admin/media/{id}`: one stored object, with the release's id shape `med_` and 32 hex digits.
  - `/admin/usage/invoice` and `/admin/mcp-servers/catalog`: the two exports, CSV or JSON. The invoice answers CSV unless `format=json`; the MCP tool catalog answers JSON unless `format=csv` (the MCP Tools window offers the CSV).
- Query parameters: each path accepts only the parameters its handler reads (`handler.go` `parseUsageParams` and `parseUsageFilterParams`, `handler_usage*.go`, `handler_requestlog.go`, `handler_models.go`, `handler_mcpcatalog.go`, `handler_live.go`; the release's `docs/openapi.json` lists the same). Dates, counts, intervals, cache modes, months, cursors and invoice formats are type-checked, filter values are non-empty text, and only the usage filters repeat. The query is rebuilt in canonical order. The only size limit is the 4 KiB query transport bound.
- Answered by the sidecar from its own projections:
  - `/admin/access`: every read permission over `/`, no write permission and no role name, so the dashboard hides its write controls and shows no role label. Never read from upstream.
  - `/admin/runtime/config`: the release's dashboard flags, taken one by one from the gateway. Feature switches cross only as `on` or `off` (`REDIS_URL` too, as the release sends it), and a few settings only in their documented formats. Price recalculation is always `off`, because it is a write. Nothing else crosses.
- Shell: `/admin/dashboard` and every page of the dashboard's router, with one optional sub-page segment. The page's own query never leaves the Desk.
- Assets: only the files listed in the pinned embed artifact's manifest.
- Everything else is refused with no upstream request: every write, the deprecated `/admin/audit/*` aliases, the MCP OAuth callback, `/version` and `/v1/*` (the Playground's requests fail cleanly). Paths that use percent escapes, dot segments, doubled or trailing slashes, or a normalized alias are also refused.

## Pieces

| Piece | Role |
|---|---|
| `lib/gomodel-dashboard-routes.mjs` | The allowlist, the timezone check, the child CSP, the asset and media types and the invoice file name. |
| `lib/gomodel-dashboard-projection.mjs` | The usage aggregate projection and the secret redaction. |
| `lib/gomodel-dashboard-redact.mjs`, `lib/gomodel-dashboard-redact-worker.mjs` | Redaction of answers of 64 KiB or more in a worker thread, off the sidecar's event loop. |
| `lib/gomodel-dashboard-desk.mjs` and `server.mjs` | Desk relay at `/desk/gomodel/*` and readiness at `/desk/api/gomodel-status`. |
| `lib/gomodel-dashboard-sidecar.mjs`, `scripts/gomodel-dashboard-sidecar.mjs` | Credential-holding sidecar. |
| `packaging/t3shepherd-gomodel-dashboard.service` | systemd user unit for the sidecar. |
| `packaging/gomodel-dashboard-embed/embed.patch`, `scripts/build-gomodel-dashboard-embed.sh` | Pinned embed build of GoModel's dashboard. |
| `public/roi-panel.js`, `public/app.js` | The toggle: status preflight, iframe and down state. |

### Desk

For each `/desk/gomodel/*` request (shell, asset or data), the Desk:

- binds the T3 environment and requires an owner session (`access:write`) before asking the sidecar;
- checks the owner session and the environment again before it releases the answer;
- sends the sidecar only the method, the canonical target and a validated IANA `X-GoModel-Timezone`. Client `Cookie`, `Authorization`, scope and label headers, method overrides, forwarding headers and hop-by-hop headers are dropped;
- rebuilds the response headers:
  - `Cache-Control: no-store`, `nosniff` and a fixed content type for each kind;
  - the child CSP `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; …; frame-ancestors 'self'`;
  - `X-Frame-Options: SAMEORIGIN`.

Stored media keeps its allowed type; a CSV export keeps only a plain `.csv` file name in `Content-Disposition`. The live log stream is relayed as it arrives, as `text/event-stream`. While it runs, the Desk checks the owner session and the environment again every 5 seconds and ends the stream on a failure. It also ends it after 10 minutes; the page reconnects from its cursor. Closing the panel or the frame closes the browser connection, which closes the sidecar stream and the gateway connection behind it.

The top-level Desk CSP (`frame-src 'self'`, `frame-ancestors 'none'`) is unchanged. The child CSP adds `media-src 'self' blob:`, because the request log plays stored audio from blob URLs. The Desk holds no gateway credential, path or environment variable for one. Its only setting is `DESK_GOMODEL_DASHBOARD_SOCKET`, the absolute socket path.

Opening the panel first calls `/desk/api/gomodel-status`, which is owner-only and environment-bound. The iframe loads only when the answer is `ready`. The Desk drops the iframe, and its pending requests, when the panel closes, when the page hides, on unpair and on an environment change. A down, uncredentialed or failing sidecar, or any upstream refusal, shows `GoModel dashboard unavailable.` The panel never falls back to older totals.

### Sidecar

- Listens only on `$RUNTIME_DIRECTORY/dashboard.sock`, mode 0600. It refuses to start unless the runtime directory is 0700 and owned by its user. It has no TCP listener.
- Reads the bearer only from `$CREDENTIALS_DIRECTORY/gomodel-dashboard-key`, delivered by systemd `LoadCredential=`. There is no environment, argv or path alternative, and no fallback to the master key or any other key. When the key is missing, it serves the down state.
- Sends permitted reads only to the fixed `127.0.0.1:8081`. No environment variable or argument of the production entry changes it; only the test fixture entry (`test/fixtures/gomodel-dashboard-sidecar.mjs`) passes a fixture port.
- Builds request headers anew: `Authorization`, `Accept` and the optional timezone. It follows no redirects and uses no proxy.
- Accepts only a `200` answer of the expected type within the 8 MiB transport bound (15 MiB for media):
  - **Usage aggregates** (summary, daily, models, user paths, labels, endpoints, cache overview) are projected field by field (`lib/gomodel-dashboard-projection.mjs`) to the pinned release's declared usage struct fields:
    - **required** fields (no `omitempty` in the struct) must be present; a missing one makes the answer malformed, so it can never render as zero;
    - **nullable** fields (the cost pointers) must be present and may be null, which stays null;
    - **optional** fields (`omitempty`: cache splits, `provider_name`, `operation`) are relayed only when present;
    - counts are non-negative safe integers, costs finite numbers, names strings without control characters, and period labels the native formats `YYYY-MM-DD` (daily), `YYYY-Www` (ISO weekly), `YYYY-MM` (monthly) and `YYYY` (yearly), for usage and cache series alike;
    - there is no row-count or string-length cap beyond the transport bound.

    Undeclared fields are dropped. A wrong type, a missing required field or a malformed row becomes a generic 503, never a partial or zero figure. In the embedded page, a failed aggregate read makes the whole page show *GoModel dashboard unavailable. Some figures could not be read, so none are shown.* with a Retry button. Other pages show GoModel's own error for a failed read.
  - **Every other JSON answer**, each live event and the JSON exports are redacted (`redactSecrets`). The release already masks most secrets in its admin views, but some masks keep part of the value: provider keys as `sk-pr***********7Qa#2` and auth keys' `redacted_value`. The sidecar replaces the whole value of every secret field, at any depth, with the release's full mask `***********`, so the page still sees that a value is set, and how many there are.
    - Secret fields: the release's `api_keys`, `service_account_json(_base64)`, `proxy_url`, MCP `headers` values named like credentials and `env`, `oauth` `client_secret` and tokens, `redacted_value`, `secret_hash`, `api_key_hash`, request-log `Authorization`, `Cookie` and API-key headers, and `REDIS_URL`. Also any field named like a credential, or whose name ends in `apikey`, `secret`, `password`, `token` or `privatekey`. Names are compared in lower case without punctuation; counts such as `input_tokens` are not secrets.
    - Inside any text: a partial mask and `Bearer`, `Basic` or `Token` values are masked. In every URL (`scheme://…`, also glued to a preceding word), the userinfo (everything from `://` to the last `@` before the path or whitespace, as Go's `url.Parse` reads it), every query value (names stay) and the fragment are masked; scheme, host, port and path stay. A protocol-relative `//host/…` URL is masked the same way. Secret-shaped path segments are masked too (VP ruling on #430): a segment starting with a known credential prefix (`sk_`, `sk-`, `ghp_`-style, `github_pat_`, `xox…-`, `eyJ`), 24 or more token characters that are not a lower-case slug, or the segment after `/s/` (hosted MCP keys); ordinary path segments stay readable, and so do IDs: canonical UUIDs and the release's own generated IDs (`med_`, `conv_`, `batch_`, `msgbatch_`, `resp_`, `msg_`, `rs_`, `ig_`, `call_`, `fc_`, `fco_`, `bgt_` over a UUID or lower-case hex, from its source at afea6bd1). A URL runs to whitespace, so quotes or markup after a query value are masked with it, but trailing sentence punctuation and an unmatched closing bracket stay outside it. A `?` or `#` before that last `@` starts a query or fragment, which Go parses first, so the mask runs to the URL's end (host included); so does a password with an unencoded `/` (a non-numeric port before the path and an `@` later in the URL), up to that later `@`. Each rule is one forward scan from native substring searches, so redaction is linear in the answer's size: an 8 MiB base64 body is masked in well under a second. A hostile answer made of millions of tiny URLs or query values still costs seconds, so the sidecar redacts any answer or live event of 64 KiB or more in a worker thread (`lib/gomodel-dashboard-redact.mjs`, two at most) and its event loop never pauses for it; nothing is limited, truncated or refused for its shape. The release stores MCP server URLs as configured, query included, and shows them.
    - Request and response bodies in the request log otherwise cross as stored: they are the owner's own traffic, which the Requests page shows.
  - **Stored media** crosses only as one of the image types the release renders passively (PNG, JPEG, GIF, WebP, BMP, AVIF; no SVG) or the audio types it stores, whole (no ranges).
  - **CSV exports** (invoice, MCP tool catalog) cross as `text/csv` with only a plain `.csv` file name. Every cell is redacted like JSON text, and every cell under a secret-named column is masked whole. A body that does not parse as CSV is unavailable.

  An answer that still contains the credential, or of an unexpected type, becomes a generic 503. 401 and 403, redirects, HTML and 5xx answers become the same 503. Upstream headers, `Set-Cookie`, auth challenges, `Location` and error bodies are never relayed or logged.
- Relays the live log stream unbuffered, event by event. Each event is parsed and re-encoded with its secret fields masked. Only its `id`, `event` name and `data` cross; comments and an event that is not a JSON object are dropped. The 10-second limit covers only connecting and the response headers; after that, the gateway connection closes when the Desk disconnects, after 90 seconds without data (the gateway sends a heartbeat every 15 seconds), when an event exceeds the transport bound, or when an event still contains the credential. Each chunk is searched for a frame end once, with the three characters before it, so a large event costs one pass. Every JSON, CSV and live answer is checked for the credential raw, JSON-escaped and CSV-quoted, so a key with a quote or backslash is caught as encoded.
- At startup, loads the embed artifact into memory. The artifact's `manifest.json` must hash to `GOMODEL_DASHBOARD_ARTIFACT_SHA256`, the directory must match the manifest file for file, and the manifest must name the pinned release's tag, commit and source digest from `lib/gomodel-release.mjs` and the SHA-256 of this release's `embed.patch`. On a mismatch the sidecar serves only the down state.
- Runs from the same verified, read-only release folder as the Desk (`t3shepard-current`, switched by `scripts/deploy.sh`); `PartOf=t3shepherd.service` restarts it with every Desk deploy, so both always run one release.

### Embed artifact

`scripts/build-gomodel-dashboard-embed.sh SOURCE_ARCHIVE WORK_DIR OUT_DIR` builds the artifact:

1. Reads the tag, commit and source digest from the one pin, `lib/gomodel-release.mjs`, and verifies the GoModel source archive of that commit against it.
2. Applies `embed.patch`.
3. Installs the exact upstream `package-lock.json` with install scripts disabled.
4. Builds with `VITE_GOMODEL_EMBED=1` and the asset base `/desk/gomodel/admin/static/`. The live gateway's `BASE_PATH` is unchanged.
5. Writes the runtime globals to a static `embed-globals.js`, so the page has no inline script.
6. Writes `manifest.json` and prints its SHA-256.

The patch adds a compile-time embed mode. In that mode the dashboard:

- never reads, stores or sends an API key, never opens the key dialog and never shows the key banner;
- shows GoModel's own sidebar and every page (#422);
- does not check for updates or set the version visit cookie;
- treats a failed, refused or unreadable read of the usage aggregates as a failure of the whole page, never zeros or a partial set of figures.

Two independent builds of the same patch produced byte-identical bundles, also for this patch (#422); its manifest pin is recorded in the pull request. The pin is the SHA-256 of the artifact's `manifest.json`, which names the release from `lib/gomodel-release.mjs` and the patch digest. Record the printed manifest pin at deploy.

## Trust model (state plainly)

- **The Desk never reads the key: a code property, checked by review and tests.** It is not OS isolation. The Desk, the sidecar and every agent run as the same UID. A hostile same-UID process can call the sidecar socket, read the credential while the unit runs, or change configuration outside the Desk code. Socket and directory modes and `LoadCredential=` limit accidental exposure only.
- **The embedded page now reads everything a read-only admin can see** (#422): provider, key and user lists, MCP and guardrail configuration, and the request log with request and response bodies, live. Secret fields are masked as above, but bodies are the owner's own traffic and cross as stored. The Desk shows it only to an owner session.
- **The managed key is broad.** The pinned GoModel release cannot restrict `/admin` routes with `api_access`: `pattern.go` rejects admin patterns. The narrowest stock bearer that reads the whole gateway's usage is an independent, revocable managed key with exactly `api_access: ["admin"]`. It has no `standard`, `info`, inference, passthrough or wildcard group, no legacy flags and no user-path binding. Managed keys hold every admin permission within their scope. **If that bearer leaks, it can perform broad admin writes on the gateway** (keys, budgets, providers and so on) when it is used outside the sidecar. Only this sidecar's allowlist, which is code, makes the relay read-only. The `admin` group does keep the key away from `/v1` inference.
- **Never the master key.** There is no fallback to the master key or any other credential.
- **Embed origin authority.** The pinned embed bundle is served on the Desk origin (`/desk/gomodel/*`, same origin as the Desk) and framed by the Desk (`frame-src 'self'` in the Desk CSP; the child page sets `frame-ancestors 'self'`). The iframe has no `sandbox` attribute (`public/roi-panel.js`), so the bundle runs with normal same-origin Desk authority (DOM, storage, cookies and same-origin fetch). The child CSP already narrows page capabilities (`default-src 'self'`, `script-src 'self'`, no inline scripts, `style-src 'self' 'unsafe-inline'` (required by Svelte templates and Chart.js), `img-src 'self' data: blob:`, `media-src 'self' blob:`, `font-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, `frame-ancestors 'self'`). Meaningful origin isolation would require a separate origin (an infra/routing and session decision) or a sandbox that omits `allow-same-origin` (which would break the page's same-origin fetch and storage); `allow-scripts` plus `allow-same-origin` gives no origin isolation. No evidenced defect in the reviewed pinned artifact. Origin or CSP separation is an independent hardening decision, not a demonstrated defect. Refs #409
- **Read deadline posture.** The Desk-to-sidecar exchange and the sidecar-to-gateway reads enforce Node idle/inactivity timeouts and byte caps, not a total wall-clock deadline. Heavy `/admin/usage/*` JSON reads use a 55 s Desk idle timeout above the sidecar's 45 s upstream idle timeout, so the sidecar can return its generic unavailable answer first. Other Desk exchanges retain the 15 s timeout and 16 MiB body cap, and other sidecar upstream reads retain the 10 s timeout with 8 MiB JSON/CSV and 15 MiB media caps (`lib/gomodel-dashboard-desk.mjs`, `lib/gomodel-dashboard-sidecar.mjs`). Concurrent identical heavy usage reads share only the in-flight Desk exchange for the same authenticated principal, canonical query and timezone; the entry is removed on either success or failure and stores no result. A slow trickle that stays active can delay availability up to those byte caps; this is a delayed availability signal, not a demonstrated authorization issue. The live log stream is bounded differently: the Desk applies a 10-minute total lifetime and 5 s owner/environment rechecks, while the sidecar closes an idle stream after 90 s (the connect/header phase uses the unchanged 10 s timeout, then the stream read timeout is cleared). No total read deadline is added. Refs #409, #517

## Deploy (VP only; not done by this change)

The VP provisions only at deploy, in this order: the verified sidecar first, then the Desk, then a functional qualification, and only then the issue closure. Merging this change does not close #403 (the PR refers to it without a closing keyword), and the Desk deploy for it must not pass `--issue 403` and must pass `--skip-status`, so the generic deploy status path does not report deployment or close linked issues before the qualification.

1. Deploy the merge commit with `scripts/deploy.sh desk <merge-sha> --skip-status` (no `--issue`), so `t3shepard-current` is the verified, read-only release that contains this change and the deploy does not run the status-label hook. The Desk keeps working without the dashboard until step 7: the panel shows the unavailable state. Never run the sidecar from the development checkout.
2. Confirm the running gateway reports the pinned commit (`node lib/gomodel-release.mjs commit` in that release; `gomodel --version`) and that its binary hash is the pin's `binarySha256`.
3. Create a new managed key with exactly `api_access: ["admin"]` and no other groups, flags or user path. Verify its effective scope on that gateway.
4. Store it at `~/.config/t3shepard/gomodel-dashboard/key`, mode 0600.
5. From the release folder, build the artifact outside any checkout with `scripts/build-gomodel-dashboard-embed.sh`, using the source archive at the pin's `GOMODEL_SOURCE_ARCHIVE_URL`. Write `GOMODEL_DASHBOARD_ARTIFACT` and the printed `GOMODEL_DASHBOARD_ARTIFACT_SHA256` to `~/.config/t3shepard/gomodel-dashboard/artifact.env`. The sidecar refuses an artifact from another commit, source digest or patch.
6. Stage the sidecar first: install `packaging/t3shepherd-gomodel-dashboard.service` from that release unchanged, enable and start it, and check its journal says `ready` and its socket answers `/status` with `ready`.
7. Then the Desk: add `DESK_GOMODEL_DASHBOARD_SOCKET=$XDG_RUNTIME_DIR/t3shepherd-gomodel-dashboard/dashboard.sock` (expanded) to `desk.env` and restart the Desk.
8. Qualify functionally: as the owner, open Cost & ROI and confirm the embedded Usage/Costs view renders real figures with no key prompt; open each sidebar page; confirm the Providers, API Keys and MCP pages show only full masks for secrets; confirm a write control fails; confirm a reader session and an unrelated origin are refused, and that the key cannot be read from the Desk process environment or browser storage.
9. Only after step 8 passes: record deployment and close #403 explicitly with the evidence (`node scripts/status-label.mjs deployed --project t3shepherd --sha <merge-sha> --issue 403`).
10. Remove the now-unused `DESK_GOMODEL_PROJECT` and `DESK_GOMODEL_INGRESS_FILE` from `desk.env`. Leave the Decisions service unchanged.
11. Revoke the key before any rollback to a GoModel version that ignores `api_access`. Rotate or revoke the key out of band.

## Verification

- `node --test --test-concurrency=2 test/gomodel-dashboard.test.mjs test/roi-ui.test.mjs`. This runs the real Desk and real sidecar processes with a fake T3, a fake gateway (`test/fixtures/gomodel-dashboard-upstream.mjs`, answers in the pinned release's shapes with planted synthetic secrets) and synthetic keys and artifact. It covers:
  - every page read through the Desk as one upstream GET, with no planted secret or credential in any answer;
  - every write route of the release, every refused family and malformed target, with zero upstream requests;
  - the redaction rules, the runtime and access projections;
  - `test/gomodel-dashboard-relay-430.test.mjs` (#430): URL query, protocol-relative, query-before-`@` and trailing-punctuation masking, linear redaction on long tokens, the escaped own-credential check, frame splitting across any chunk boundary, and the Desk stream's 10-minute lifetime with a mocked clock;
  - the live stream: redacted events arriving unbuffered, the gateway connection closing when the client goes away, a credential-bearing event or a revoked session ending it;
  - media types, the CSV exports' redaction and file names, and URL query masking;
  - a quiet live stream surviving the gateway's 15-second heartbeat, and an idle one closing;
  - HEAD, header and credential stripping, reflected-credential, redirect and type sanitization, owner-only access, revocation and environment races, a dead sidecar and recovery, a missing key, a pin mismatch, and socket and directory modes.
- `scripts/verify-gomodel-dashboard-browser.mjs` runs real Chromium with the real pinned artifact. It checks:
  - the panel has no heading or caption and keeps its accessible name;
  - the sidebar links every page, and each page loads through the Desk with every read answered and no page error;
  - writes from the frame get 405; media and the invoice download work;
  - no planted secret or credential in any dashboard answer;
  - the live stream opens through the Desk, and closing the panel closes every gateway live connection;
  - frame acceptance and that an unrelated origin cannot frame the dashboard;
  - no external requests;
  - no key prompt and no key in network, storage, cookies or logs, with both empty and pre-populated `gomodel_api_key` storage;
  - no CSP violations;
  - the down state and recovery;
  - a partial aggregate failure (summary, user paths or daily) shows the unavailable state with no figures.

Mock route tests do not prove the native credential scope. Qualify the deployed key against the staged pinned runtime before trusting it.
