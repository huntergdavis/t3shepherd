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
| Desk | Exact `GET /usage` | Dashboard-disabled gateway credential bound to the one configured project |

The frontend tokens are distinct from each other and from the private gateway credentials. The runner keeps the synthetic master credential on its operator side. The Desk route uses its own bound managed key and returns only the verified scope and request count. The private key is never given to the Desk client. The frontend enforces read-only use, since the gateway's dashboard flag does not make a key an HTTP read-only credential. Path, query, header and method variations cannot select a different downstream operation or user path. The inference route reconstructs attribution headers from the configured identity and accepts only the configured model and text messages. Caller-supplied tag metadata is rejected. The fixed Chat Completions relay below qualifies a narrow SSE path. Tool calling, discovery, arbitrary provider routing and live T3 attribution resolution are outside this proof.

The synthetic provider listens on a host loopback HTTPS port. The host relay verifies the fixture's generated certificate with a per-request trust anchor. The HTTPS fixture rejects a call using default trust and accepts the explicitly trusted calls. This verifies TLS from the host relay to the synthetic upstream, plus the private HTTP and IPC hops that precede it. Direct GoModel HTTPS, third-party egress, DNS policies, and real provider parity remain unverified.

The real gateway control shows that an unbound inference key can read `/v1/usage` at a caller-selected project or root. Dashboard denial alone leaves that route available. The allowlist denies usage and admin routes to inference clients, and the bound Desk key receives 403 from the gateway's admin endpoint. [GoModel usage scope resolution](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/server/usage_status_handler.go#L173-L191)

The same-UID `nsenter` check is observational. Even when the kernel denies that join, this proof does not isolate credentials or processes from arbitrary same-UID code or privileged operators. Production needs credential custody suitable for the actual lane identities and a separately qualified egress and route policy before activation. The inert foundation decision remains in force.

## Fixed HTTPS relay

This slice qualifies OpenAI Chat Completions on exact `POST /v1/chat/completions` with one configured model and text messages. The pinned GoModel OpenAI provider sends `POST /chat/completions` to its configured `/v1` base, including for streaming. The disposable adapter accepts that resulting path, JSON content type and GoModel's placeholder Bearer credential. It rejects attribution headers on the outbound provider hop. The host relay constructs a new authorization header using its own provider credential and forwards only the permitted operation. The relay credential never enters the gateway's configuration, process environment, or managed-key API. [Pinned provider request path](https://github.com/ENTERPILOT/GoModel/blob/4909e5239872917d189a6d91762583077c223cdb/internal/providers/openai/compatible_provider.go#L195-L269)

The OpenAI relay constructor fixes `https://api.openai.com` and uses an explicit HTTPS agent and certificate authorization, with system trust and configured-hostname verification. The dial requires authorization even under Node's ambient TLS override. Each request resolves the origin once. It rejects empty sets and any set containing a non-public answer, selects one checked IPv4 or IPv6 address and dials that numeric address directly while preserving the TLS hostname. The focused tests exercise the production constructor with controlled resolution and dial inputs, without a live DNS lookup or socket. A failing connection has no alternative address or proxy path. Redirect responses are errors. The fixture constructor alone uses `fixture-upstream.invalid`, a supplied local trust anchor, and explicit IPv4 or IPv6 loopback wiring. Neither test invokes the live constructor. Public DNS reachability and production DNS/HTTPS egress remain unverified.

The runner exercises both buffered and SSE responses. Inherited IPC pulls one chunk at a time, and the HTTPS relay checks a bounded complete SSE frame before forwarding it. The intended upstream is trusted with its credential. The relay discards upstream error bodies and rejects exact credential echoes in buffered or streamed data. The fixture deliberately reflects its token in errors and across writes in one SSE frame, and scans persisted gateway files after teardown. This test covers those reflection cases and is not protection against a provider deliberately encoding the credential across independent events.

The disposable fixture holds the completion tail until the client reads the first frame. A client disconnect closes the synthetic HTTPS upstream before the idle timer. A separate silent-upstream case triggers the relay timer and GoModel's `stream_incomplete` error. The tests retain the frontend role allowlist and Desk scope checks under conflicting client attribution headers. A local proxy spy checks the complete qualification under Node's environment proxy setting. Only existing Node, util-linux, iproute2 and OpenSSL tools are needed.

The slice does not qualify Codex/OAuth, Responses, Decisions, Anthropic passthrough, streaming tools, or user-selected provider routes. The service and managed-key issuance holds remain in effect. Same-UID process and file access remains outside the credential boundary. [#197](https://github.com/huntergdavis/t3shepherd/issues/197)
