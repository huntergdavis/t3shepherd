# Disposable GoModel boundary qualification

The boundary in this PR is a disposable proof on [#197](https://github.com/huntergdavis/t3shepherd/issues/197). The production service and bootstrap CLI remain disabled. The qualification runner starts an unmodified GoModel v0.2.8 in a private Linux network namespace with temporary SQLite and synthetic credentials. It launches no production service and uses no T3 session or provider account.

## Reproduce

Use Linux amd64, Node 22.13 or newer, util-linux `unshare` and `nsenter`, iproute2 `ip`, and OpenSSL. All were already present on the qualified host. The host must allow unprivileged user, network and PID namespaces and the worker must be able to bring its own namespace loopback up. The runner fails if namespace setup fails. Bubblewrap can create a namespace on the reference host, but using it for this contract requires requalifying inherited IPC. A host without working isolation needs a separately approved equivalent. No host firewall rules, Docker networking, daemon, or privileges are required.

Put the release and scratch files outside the checkout. Use the official GoModel v0.2.8 Linux amd64 tarball. Its SHA-256 is `038606b704e1d58a9cdd46e73eae03b9eeafb21742282c5c673addf75d1d2a5c` and the executable SHA-256 is `2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c`. The executable reports build commit `4909e5239872917d189a6d91762583077c223cdb`. Verify the archive before extracting `gomodel` to scratch. The runner also verifies the binary digest before executing it. [Pinned release](https://github.com/ENTERPILOT/GoModel/releases/tag/v0.2.8)

```sh
TMPDIR=/absolute/external/scratch/tmp node --test --test-concurrency=2 test/gomodel-boundary.test.mjs
TMPDIR=/absolute/external/scratch/tmp node scripts/qualify-gomodel-boundary.mjs /absolute/external/scratch/gomodel
```

The runner puts GoModel under a PID namespace init and starts the launcher in a private host process group. On forced shutdown it signals the group. The kernel ends and reaps the PID namespace descendants, including descendants in separate groups. The runner confirms launcher exit and process-group disappearance before removing scratch or reporting success. A failed qualification retains its scratch path. Unconfirmed teardown exits with an error.

The runner uses explicit HTTP and HTTPS agents on its loopback connections. The focused proxy regression uses a disposable proxy with a positive control from Node's environment-proxy client. On Node versions supporting `--use-env-proxy`, set `GOMODEL_QUALIFICATION_BINARY` to the same absolute pinned executable path when running the focused suite to exercise the complete qualification under that proxy. Without the binary, the regression exercises the same direct transport against a loopback stub.

## Network and credential boundaries

The host only listens on a temporary port at `127.0.0.1`. GoModel's wildcard backend and its provider adapter listen inside the private network namespace. The frontend and worker use inherited IPC. There is no backend host TCP listener or published filesystem socket. The probe checks every enumerated host address, including both loopbacks, against the backend and private adapter ports. It also checks that the public frontend cannot be reached on the other host addresses.

| Frontend role | Allowed request | Private authority |
| --- | --- | --- |
| Inference | Exact `POST /v1/chat/completions` | One configured model and trusted project/role/provider/virtual-model headers |
| Desk | Exact `GET /usage` or `GET /usage?days=1`, `?days=7`, `?days=30` | Dashboard-disabled gateway credential bound to the one configured project |

The frontend tokens are distinct from each other and from the private gateway credentials. The runner keeps the synthetic master credential on its operator side. Bare `GET /usage` still returns `{scope, requests}`. The Desk client receives only its ingress credential. The frontend enforces read-only use, since the gateway's dashboard flag does not make a key an HTTP read-only credential. The worker builds its native query from the allowed window and uses the bound key. Caller paths, headers and filters cannot select downstream operations or scopes. The inference route reconstructs attribution headers from the configured identity and accepts only the configured model and text messages. Caller-supplied tag metadata is rejected. The fixed Chat Completions relay below qualifies a narrow SSE path. Tool calling, discovery, arbitrary provider routing and live T3 attribution resolution are outside this proof.

The windowed response includes the verified `scope` and inclusive `start_date` and `end_date` in UTC. It carries provider-bound request and token totals, the three provider prompt-cache input token counts, and GoModel's nullable `total_cost` and `total_billed_cost` fields. The billed total may include charges for GoModel response-cache hits. Prices reflect native accounting. The private request has a three-second deadline and the production frontend waits up to five seconds for IPC. The frontend caches successful projections for up to 30 seconds per configured scope and window, with cache misses at UTC midnight. Missing or invalid data returns HTTP 502 with `{"error":"usage unavailable"}`. [Native window and cache modes](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/server/usage_status_handler.go#L179-L202) · [Native summary fields](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/usage/reader.go#L49-L78)

### Desk ROI API

`GET /desk/api/roi?days=1`, `?days=7` and `?days=30` require an owner Desk session. Desk rechecks the owner and T3 environment before publishing, including on cache hits. The report contains `scope`, a calendar `window` with `timeZone: "UTC"` and inclusive dates, and `totals` for requests, tokens, prompt-cache parts and the native provider and billed costs. A valid empty report has zero counts and costs remain nullable. An unavailable read returns HTTP 200 with `status: "degraded"`, `totals: null`, null dates and a fixed error code.

The adapter is opt-in. `DESK_GOMODEL_PROJECT` specifies the canonical project slug and `DESK_GOMODEL_INGRESS_FILE` names an absolute private file owned by the Desk process user (mode 0400 or 0600) containing the assigned Desk ingress bearer. The adapter uses the validated literal loopback `GOMODEL_URL` and only sends the matching `GET /usage?days=N` request. Desk bounds the full response read to five seconds and 64 KiB and caches validated results for 30 seconds per scope and window. This cache sits in front of the existing gateway cache. Both roll over at UTC midnight.

The synthetic provider listens on a host loopback HTTPS port. The host relay verifies the fixture's generated certificate with a per-request trust anchor. The HTTPS fixture rejects a call using default trust and accepts the explicitly trusted calls. This verifies TLS from the host relay to the synthetic upstream, plus the private HTTP and IPC hops that precede it. Direct GoModel HTTPS, third-party egress, DNS policies, and real provider parity remain unverified.

The real gateway control shows that an unbound inference key can read `/v1/usage` at a caller-selected project or root. Dashboard denial alone leaves that route available. The allowlist denies usage and admin routes to inference clients, and the bound Desk key receives 403 from the gateway's admin endpoint. [GoModel usage scope resolution](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/server/usage_status_handler.go#L173-L191)

The same-UID `nsenter` check is observational. Even when the kernel denies that join, this proof does not isolate credentials or processes from arbitrary same-UID code or privileged operators. Production needs credential custody suitable for the actual lane identities and a separately qualified egress and route policy before activation. The inert foundation decision remains in force.

## Fixed HTTPS relay

This slice qualifies OpenAI Chat Completions on exact `POST /v1/chat/completions` with one configured model and text messages. The pinned GoModel OpenAI provider sends `POST /chat/completions` to its configured `/v1` base, including for streaming. The disposable adapter accepts that resulting path, JSON content type and GoModel's placeholder Bearer credential. It rejects attribution headers on the outbound provider hop. The host relay constructs a new authorization header using its own provider credential and forwards only the permitted operation. The relay credential never enters the gateway's configuration, process environment, or managed-key API. [Pinned provider request path](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/openai/compatible_provider.go#L195-L269)

The OpenAI relay constructor fixes `https://api.openai.com` and uses an explicit HTTPS agent and certificate authorization, with system trust and configured-hostname verification. The dial requires authorization even under Node's ambient TLS override. Each request resolves the origin once. It rejects empty sets and any set containing a non-public answer, selects one checked IPv4 or IPv6 address and dials that numeric address directly while preserving the TLS hostname. The focused DNS-to-dial tests call the production constructor with controlled resolution and dial inputs. They make no live requests or DNS lookups and open no network socket. A failing connection has no alternative address or proxy path. Redirect responses are errors. The fixture constructor alone uses `fixture-upstream.invalid`, a supplied local trust anchor, and explicit IPv4 or IPv6 loopback wiring. Neither test invokes the live constructor. Public DNS reachability and production DNS/HTTPS egress remain unverified.

The runner exercises both buffered and SSE responses. Inherited IPC pulls one chunk at a time, and the HTTPS relay checks a bounded complete SSE frame before forwarding it. The intended upstream is trusted with its credential. The relay discards upstream error bodies and rejects exact credential echoes in buffered or streamed data. The fixture deliberately reflects its token in errors and across writes in one SSE frame, and scans persisted gateway files after teardown. This test covers those reflection cases and is not protection against a provider deliberately encoding the credential across independent events.

The disposable fixture holds the completion tail until the client reads the first frame. A client disconnect closes the synthetic HTTPS upstream before the idle timer. A separate silent-upstream case triggers the relay timer and GoModel's `stream_incomplete` error. The tests retain the frontend role allowlist and Desk scope checks under conflicting client attribution headers. A local proxy spy checks the complete qualification under Node's environment proxy setting. Only existing Node, util-linux, iproute2 and OpenSSL tools are needed.

The slice does not qualify Codex/OAuth, Responses, Anthropic passthrough, streaming tools, or user-selected provider routes. The service and managed-key issuance holds remain in effect. Same-UID process and file access remains outside the credential boundary. [#197](https://github.com/huntergdavis/t3shepherd/issues/197)

## Jev Decisions slice

The only additional public operation is exact `POST /v1/decisions` with a separate frontend token. The accepted request uses `shepherd/decision`, a nonempty text input and one named predicate with instructions. A private managed key permits only that virtual model and has dashboard and passthrough access disabled. The Chat Completions and Desk tokens cannot submit decisions. The Decisions token cannot use chat, raw System One, usage or admin paths. Caller-provided attribution is ignored. The boundary emits the configured project, `decision-router` role, `opencode-decisions` provider and `shepherd/decision` model label.

GoModel v0.2.8 registers the native Decisions handler, resolves the virtual model to `opencode-decisions/gpt-6-luna-decision`, rewrites the model and calls the Jev provider's System One translation. The fixture adapter observes JSON `POST /v1/systemone` authenticated by the placeholder bearer. The shared TLS relay maps only that internal operation to `https://opencode.ai/zen/go/v1/systemone`. In qualification the explicit synthetic fixture substitutes its own loopback HTTPS origin, receives a relay-only synthetic bearer and returns a System One `noul` answer. The pinned gateway converts it to a Decisions predicate probability. The hosted constructor's live origin is not queried. [Native registration](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/server/http.go#L577-L580) · [Jev bearer and path](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/jev/jev.go#L110-L121) · [System One translation](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/systemone/decisions.go#L38-L105)

The runner checks the exact translated request, returned predicate and token total, cross-key model denial, trusted decision usage labels, and an upstream failure containing a synthetic credential. It also checks persisted gateway files after confirmed teardown. Choice, score, image, failover and live OpenCode Go behavior are outside this qualification. Earlier direct OpenCode Go calls were separate observations about their own billing.

## Option A rollout candidate

The installed `--serve` entry does not supply a typed model-tier arm.
A separately authorized operator can use the dedicated foreground launcher
for one named Coordinator assignment. The launcher selects a separate IPv4
loopback port that accepts only the typed advisory route. It owns shutdown on expiry, SIGTERM, SIGINT, or an explicit
disarm request. The private host consumes the arm before the first upstream
attempt and validates the original choice evidence before normalization.

```sh
node scripts/gomodel-model-tier-once.mjs --apply "$private_plan"
node scripts/gomodel-model-tier-once.mjs --disarm "$one_shot_state"
```

Run disarm from a second terminal after the advice attempt, or earlier to
cancel. Its receipt confirms shutdown only after the listener and worker
stop. The stock unit is outside this lifecycle. The plan is an operator-owned
0400 or 0600 JSON file with absolute `state`, `credentialDirectory` and
`callerIngressFile` paths, the approved `assignmentId`, and integer epoch
milliseconds `expiresAt` within ten minutes. The credential directory is
private and dedicated to this operation. Use the existing production
credential contract there and a distinct private typed ingress file. Pass
file paths only. The ready receipt provides the selected origin for the
registered Coordinator's `route-task.mjs --advise` call.

For rules-first advice, pass a `taskKind`, a `tierSignals` list or a
`priorLowerTierFailures` count alongside the scoped assignment and
metadata. The Coordinator's advisor reloads the VP-maintained
`~/.local/share/t3shepard/knowledge/model-tiers.md` for each recommendation.
The `t3-tier` HTML comments identify the inputs. The visible cells define
the fixed placements, weights, thresholds, task catalog and roster.
`MODEL_TIER_TABLE_PATH` lets the CLI use a fixture.

Fixed placements take precedence. A catalog entry supplies its listed
tier, and the computed score picks among multiple listed tiers. Other
tasks with explicit scoring inputs use the score thresholds. A fixed
minimum raises a cheaper recommendation to its floor. The result includes
the virtual model, effort and current human-readable roster entry.

An invalid or missing table adds a `policyWarning`. A long-lived advisor
keeps the last valid VP snapshot until the next valid read. A cold advisor
uses its existing default. The Coordinator controls dispatch.

Use `--disposition` with the existing scoped decision receipt and the
Coordinator's verified outcome. An `objectiveCheck` of `tests`, `ci`, or
`verifier` can add a next-tier recommendation to a failed local rule's
first recorded outcome. If the caller has no validated policy for an
eligible escalation, the result is `pending: true` with a policy warning.
Submit the same receipt after restoring the policy to record the outcome
and get the escalation once.

The positional `route-task.mjs <path> ...` form reads the roster for its
selected tier. Documentation paths use the MID roster default. A policy
warning with no validated table leaves the model fields empty.

Both advice forms consume the read-only provider-pacing report by default.
The result adds only the selected service's sanitized recommendation and
maps it to a T3 provider instance and concrete model within the tier. FREE
uses the free roster first. Unknown pacing or no eligible service leaves
provider and model null with a reason; the Coordinator still decides any
escalation and dispatch. `MODEL_TIER_PACING=off` preserves legacy offline
fixtures without reading quota metadata. Dispositions and their synchronous
escalation contract are unchanged.

The one-shot state must be a fresh, private 0700 directory. Its absolute
`stop.sock` path must fit in 107 bytes. The reservation
marker persists after shutdown or failed setup. Retain the directory and
receipt on exit, especially when teardown is unconfirmed. Reusing the
state is refused. Creating another state directory requires a separate
authorization for another attempt.

Only Jev Decisions and one project's read-only Desk usage are exposed on 127.0.0.1:8080. Chat remains a disposable qualification. The production system unit generates a fixed GoModel config inside its dedicated state directory. GoModel binds within a separate Linux network namespace, with no host TCP port or filesystem socket for raw access. Its only egress is loopback to the inherited IPC adapter. The host relay validates the translated System One text predicate and uses the fixed HTTPS path, checked DNS address and endpoint certificate. There is no client-selected upstream, fallback route or automatic upstream retry.

The unit uses a dedicated dynamic UID. Keep its code and pinned binary root-owned at /opt/t3shepherd-gomodel. Only the root operator and dedicated service identity can access the loaded credentials. GoModel receives the private gateway master and a disposable adapter placeholder in its environment. The provider bearer is used by the host relay and is not passed in child arguments, environment, IPC, config or backend logs. The gateway and relay share the dedicated UID. Code executing under that UID and privileged operators are inside the trust boundary. Never run T3, Desk or user workloads under that UID. Loopback callers need separate ingress credentials.

After broker merge and green head and main CI, VP verifies Linux amd64, Node 22.13+, systemd with LoadCredential and DynamicUser, cgroup v2, unprivileged user/network/PID namespaces under the unit, and an available TCP 8080. Install the distribution ACL tooling at /usr/bin/getfacl for systemd copies that grant read access through a named service UID ACL. The worker accepts the group-class read bit only on a root-owned 0440 inode with exactly that ACL and no owning-group or other access. The operator smoke FD still requires a private file. Qualify one real Jev predicate through the pinned gateway and fixed relay on a temporary loopback port and separate mode-0700 state using an explicitly assigned credential. Use a neutral synthetic prompt, one request and no retry. Record only status, fixed path/model, predicate-shape acceptance and teardown. A successful request does not establish billing or repeatability. Do not provision the activation permit if the credential, namespace or provider check fails.

1. Install the exact merged checkout files used by gomodel-production.mjs and the verified amd64 binary at /opt/t3shepherd-gomodel. Install packaging/t3shepherd-gomodel-decisions.service as a system unit. The old example unit and standalone bootstrap remain disabled. The new unit has no boot-time install target.
2. Under root-only /etc/t3shepherd/gomodel, create a mode-0700 directory and mode-0600 regular files. Set project to the approved canonical project slug. Provision jev-provider with the assigned credential and generate separate random values for gateway-master, decision-ingress and desk-ingress. A 32-byte random base64url or hex token fits the validated format. Give each approved client only its corresponding ingress credential under its own protected identity. Keep the legacy configuration and database intact.
3. Place enable-jev-decisions-v1 in the protected permit file once the smoke passes. Run sudo systemctl daemon-reload and sudo systemctl start t3shepherd-gomodel-decisions.service. Verify the sanitized ready line and loopback-only socket. Confirm authenticated GET /usage has the expected scope and requests, and that /admin/auth-keys and /v1/usage are denied at the frontend. The managed decision key allows only shepherd/decision and stays unbound for trusted attribution. The private Desk key is project-bound with an unmatched model allowlist. The worker verifies inference and admin denial for that key before the frontend serves. No backend key goes to Desk. A conflict or interrupted issuance stops startup. Preserve the database, keys, pending intent and lock together. Reconcile any pending issuance privately with the operator. An absent list row is insufficient reason to remove an intent or issue a replacement.
4. Roll back by stopping the system unit and removing the permit. The supervisor closes ingress and gives GoModel up to seven seconds to exit and flush before forcing namespace teardown. A forced or unconfirmed exit is a failure. Verify the service cgroup is empty and port 8080 is released before removing the unit and reloading systemd. To retire a deployment, revoke the allocated provider credential through its issuer and withdraw distributed ingress credentials. Retain the stopped database, key files and pending state under operator custody. T3 bindings and the separate held configuration are outside this rollout.

The approved smoke command takes the assigned private regular file on FD 3 and prints only sanitized status and teardown evidence. Run it as the approved unprivileged operator from the exact reviewed tree. Each invocation emits a JSON receipt with the phase, local HTTP status and predicate acceptance when observed, and a separate teardown outcome. Relay entry establishes only that the relay was invoked. It does not establish a dial, provider receipt, or billing. A process that never started has teardown status not_started. An unconfirmed shutdown retains disposable state. A new live call requires newly approved scope, including after an ambiguous result. Pass absolute paths, with a dedicated scratch parent and no credential text in arguments or environment.

```sh
node scripts/gomodel-production.mjs --smoke-fd3 "$pinned_binary" "$private_scratch" 3< "$assigned_provider_file"
```


The smoke receipt's upstream phase is the last observed relay stage. Before connection covers the fixed request and resolution checks. Transport means the relay entered its connection/HTTPS request path without observing final response headers. It does not establish that a connection or request reached the provider. An upstream status is recorded only when the relay observes it on response headers. HTTP status and response-headers stages distinguish a non-200 response from a 200 with a rejected content type. Response body covers interrupted, oversized, invalid or disallowed JSON. Body validated means the relay checked the JSON. GoModel still has to translate the answer and the local frontend still has to accept the predicate. Local HTTP status, acceptance and teardown are separate. A null upstream field means that observation was unavailable. The receipt does not report provider bodies, addresses or billing.

Smoke receipts also separate the private adapter, native GoModel and frontend observations. Adapter response finished means Node finished writing its private HTTP response. It does not prove GoModel accepted the body. Native status records observed GoModel response headers. Native phase distinguishes no headers, unreadable body and decoded body. The frontend decision result distinguishes an observed native non-200, unavailable native status, an unreadable native 200 body, an invalid answer envelope or type, a named native refusal, rejection of the predicate name or probability, and acceptance. An internal 502 fallback alone cannot establish a native status. A native decoded body may still contain a refusal. Null means the endpoint did not supply an observation to the receipt. No response content or exception text is included.

## Disposable Codex credential acknowledgement

The synthetic #199 operator fixture owns the only admin transport to its loopback GoModel and the only writes to its SQLite state. Its private IPC accepts one operation, `rotate-codex`, for the one pre-vetted disabled row. Exclusive ownership covers other admin callers, direct database edits and restore operations. The native handler serializes its mutations, but offers no conditional write across an operator's list and save. Same-UID or privileged interference is outside the fixture's ownership guarantee. [GoModel v0.2.8 save handler](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/admin/handler_provider_credentials.go#L251-L281)

The operator keeps a mode-0600 journal in a mode-0700 directory separate from the database. It binds the full token SHA-256 to the operator-assigned gateway and state identities, backend epoch, row name and full vetted settings. The operator writes a pending record before submitting PUT, then records a confirmed save only after native HTTP 200 and a consistent list readback. Both journal replacements synchronize the file and directory. An unchanged result requires continuous custody by the same dispatcher and backend, the matching saved record, an unexpired credential and a fresh list matching the row and hint. The fixture's replies contain only fixed status and result values.

| Observation | Operator action |
| --- | --- |
| Operator or backend restarted, with the same verified destination | Revalidate the row and save again before allowing skips. |
| A save was rejected, interrupted, or gave inconsistent acknowledgement or readback | Retain pending state and refuse further saves in that backend epoch. Confirm backend exit, start a new epoch, then revalidate and save. A timeout or matching key hint alone cannot fence a write. |
| SQLite restored from a snapshot of the same state | Stop the old backend first, keep the journal separate from the restore, then start a new epoch and save again. |
| Different gateway, replacement state identity, or changed journal binding | Refuse without contacting the destination. The operator must explicitly vet the new state and begin with a new private journal. |
| Missing, duplicate, or drifted native row | Refuse before PUT. Re-vet the destination before resuming. |

GoModel returns only a masked key hint. Different keys can produce the same hint, and the API supplies no authenticated state generation or row revision. The fixture infers equality only from a confirmed write and uninterrupted exclusive custody. The disposable supervisor owns the fixture identities. Recovery after losing that supervisor requires a new fixture. Skipping across restarts or unobserved restores needs authenticated gateway and state identity plus a current full-credential equality signal, such as a protected digest comparison or a revision bound to the saved credential and settings. Operation receipts with fencing and conditional updates are needed to reconcile an uncertain write without stopping the backend or to qualify multiple writers. [GoModel v0.2.8 mask format](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/admin/provider_api_key_masks.go#L10-L60)

The test retains private synthetic scratch when process-tree exit cannot be confirmed or teardown is forced or unsuccessful. Inspect retained files only after confirming exit. A save receipt covers local persistence. Live OAuth acceptance, egress and service activation remain open under [#199](https://github.com/huntergdavis/t3shepherd/issues/199).

## Disposable ChatGPT Responses egress

The #199 fixture starts one declarative ChatGPT provider in the private loopback namespace with a placeholder JWT and a model-scoped inference key. The test calls GoModel's native `POST /v1/responses` over inherited IPC. GoModel v0.2.8 posts to `/responses` under its configured base, whose default is `https://chatgpt.com/backend-api/codex`. Its client sends JSON and a bearer from the provider keyring, adds an account header when the JWT has the account claim, and does not set `Accept`. It derives `session-id` from the request context or prompt cache key when available. [Native base](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/chatgpt/chatgpt.go#L27-L41) · [Native request](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/chatgpt/chatgpt.go#L122-L171) · [HTTP builder](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/llmclient/client_request.go#L273-L327)

The private adapter accepts exact `POST /backend-api/codex/responses` with JSON, the placeholder bearer and its account header. The host relay dials only its fixed loopback HTTPS fixture. It adds the operator's separate synthetic bearer and derives `chatgpt-account-id` from the nested `chatgpt_account_id` under the bearer's `https://api.openai.com/auth` claim. The only header carried from the adapter is an optional, bounded ASCII `session-id`. The tests exercise requests with and without it, including a GoModel-scoped session identifier distinct from `prompt_cache_key`. [Account claim](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/chatgpt/auth.go#L10-L38)

The native provider builds list-shaped input, drops unsupported fields and always sends `stream: true` and `store: false`. The test observes incremental SSE before releasing the terminal event. It also observes GoModel adding one `[DONE]` on terminal EOF and collapsing an upstream SSE completion into a buffered response with reconstructed output and usage. The relay bounds the JSON request and each SSE frame to 64 KiB and the entire Codex response to 1 MiB. The fixture exercises upstream errors, wrong content type, redirect refusal, truncation, both body limits, caller cancellation, idle closure and a JWT reflected as escaped text across writes in one SSE frame. After confirmed process-tree exit it scans the disposable files and gateway logs for exact credential bytes. The reflection test covers one frame. The fixture trusts its synthetic upstream with the bearer. [Native dialect](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/chatgpt/request.go#L26-L98) · [Native collapse](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/chatgpt/stream.go#L19-L84) · [DONE handling](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/responses_done_wrapper.go#L20-L92)

The relay rebuilds each SSE frame with LF line endings, one validated JSON object, and an optional event name. Comments become a fixed heartbeat or are discarded from data frames. A standalone `[DONE]` terminates the relay stream. Duplicate fields or JSON keys, conflicting event names, invalid UTF-8 and incomplete frames fail before publication. Credential checks cover the source frame and the normalized JSON strings. Both native streaming and buffered Responses consume the same checked representation.

With the checksum-verified GoModel v0.2.8 executable and an external scratch directory, run the fixture as follows.

```sh
TMPDIR=/absolute/external/scratch/tmp GOMODEL_QUALIFICATION_BINARY=/absolute/external/scratch/gomodel \
  node --test --test-concurrency=2 test/gomodel-codex-egress.test.mjs
```

The #226 journal still qualifies saves to the separate disabled fixture row under an exclusive writer and a backend restart fence. Native ChatGPT reads its bearer from the GoModel provider keyring, so saving the real bearer to that row would place it in GoModel's custody. The smallest integration change consistent with relay custody is to keep the dedicated GoModel provider on a placeholder and make the operator-owned relay the rotation destination. The relay would load the bearer and account claim together and acknowledge the exact credential and relay/state binding under an exclusive writer and restart fence. Live operator integration and OAuth acceptance remain open in [#199](https://github.com/huntergdavis/t3shepherd/issues/199). The synthetic egress result and native save acknowledgement provide separate evidence, with remote equality still unresolved. [Native credential use](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/chatgpt/chatgpt.go#L124-L151)

## Disposable operator-owned relay rotation

The synthetic supervisor owns one mode-0700 relay state directory and one operator capability. The slot acquires an exclusive file lease and binds its private journal to the configured provider and model, fixed loopback HTTPS origin and path, trust-anchor digest, relay and state IDs, directory identity and a fresh relay epoch. The GoModel provider keeps its placeholder. Its IPC can request inference through the relay but cannot rotate the slot. Same-UID or privileged interference is outside the fixture's ownership guarantee.

Rotation verifies the exact scope and token expiry, derives the account claim from the same bearer, and commits pending and saved journal records before admitting the new snapshot. The journal contains a full credential digest but carries no bearer or raw account claim. Each admitted request retains one snapshot for authorization, account selection and bearer redaction through response close. New requests pause during a write. Operator replies contain a fixed status and result. `applied` acknowledges local publication, and `unchanged` requires the active snapshot and the matching current-epoch journal record.

An interrupted or inconsistent save fences new admissions for that epoch. The supervisor drains old requests and confirms slot close before starting a new epoch. A restarted slot begins empty and requires an explicit apply even when its predecessor saved the same digest. A copied journal in a different state directory cannot authorize rotation. If a supervisor dies while holding the lease, the disposable fixture refuses takeover. Recovery requires confirming old process exit and explicitly reconciling the retained state. The fixture exercises clean epoch transitions and fail-closed stale leases. [#199](https://github.com/huntergdavis/t3shepherd/issues/199) remains open for live integration, upstream OAuth acceptance and any durable remote equality contract.

The supervisor can bind the one-shot expiry monitor to the slot with an explicit absolute path to a private synthetic auth file and a status directory. The fixture keeps the source file in the supervisor's scratch directory, separate from GoModel's state. Each run reads the file afresh and writes the usual sanitized status. The slot validates the scope and current journal before skipping an unchanged credential. A forced run commits again. The monitor records `lastSyncedAt` only on a confirmed `applied` reply. If a reply is lost, the monitor keeps the prior confirmed time and fences new admissions and updates until a clean epoch transition. The supervisor holds the slot lease through the status write. The CLI continues to report expiry offline, and the staged timer remains inert.

## Codex expiry monitor

The standalone `gomodel-codex-sync` CLI checks expiry offline using the private auth file explicitly selected with `--auth-file`. It decodes the expiry claim locally and writes sanitized status JSON. The CLI leaves `lastSyncedAt` null and reports `rotation_unavailable` if `--force` is used with a valid, unexpired credential. The staged service and hourly timer are inert under `ConditionPathExists=!/`. The service points to `/usr/bin/false`, and the timer has no install target.

Use the absolute path of an existing private directory owned by the account running the monitor. Pass it as `--status-dir` for the CLI or supply it through the relay supervisor. Use mode `0700` to give the owner read, write and search permissions. The protected canary path enforces exact mode `0700`.

The writer opens the directory with `O_RDONLY | O_DIRECTORY` and anchors temporary-file creation, rename and cleanup to the open descriptor via Linux `/proc/self/fd`. It fsyncs the mode-`0600` temporary file, atomically renames it to `gomodel-codex-sync.json`, then fsyncs the directory to persist the rename. Support for write/search-only directories (`0300`) is deferred until required. Any future `O_PATH` approach must preserve descriptor anchoring and directory durability.
