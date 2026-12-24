# GoModel provider cutover and rollback

The configuration rehearsal uses in-memory snapshots. Claude and Codex use synthetic launch arguments and environment data. Pilot Pi uses the native provider instance envelope and a separate disposable Pi profile. [#204](https://github.com/huntergdavis/t3shepherd/issues/204) · [#210](https://github.com/huntergdavis/t3shepherd/issues/210)

## Offline rehearsal

From a checkout or exact-head archive in `/home/hunter/workspace/t3shepherd-scratch/<lane>-<pin>/checkout`, use a sibling temporary directory.

```sh
mkdir -p ../tmp
TMPDIR="$(cd ../tmp && pwd -P)" node --test --test-concurrency=2 test/gomodel-provider-config.test.mjs
```

1. Prepare a plan from a direct fixture snapshot for one provider. Apply it twice with the same plan. The second apply is a no-op. Check the selected entry and compare all other entries and defaults to the baseline.
2. With the plan still staged, pass `T3SHEPHERD_BYPASS_GOMODEL=1` to the fixture selector. Compare the returned entry, including launch arguments and environment, to the original. The selector returns the saved direct entry without editing the staged snapshot.
3. Restore the selected entry using the same plan. Check the baseline again, including a later unrelated settings edit. Restoration is idempotent and refuses to overwrite a divergent selected entry. Recover its original direct launch from the retained plan and reconcile the entry before restoring.

| Provider | Intended configuration from the fixture |
| --- | --- |
| `pilot-pi` | Stage a disposable agent directory on the selected instance. The scoped Chat Completions route passed in a loopback fixture. Live launcher and private gateway qualification remain open. |
| `claudeAgent` | Resolve the CWD lane and use `/attr/p/<project>/r/<role>/prov/claudeagent` as `ANTHROPIC_BASE_URL`. The launcher supplies the shim bearer as `ANTHROPIC_AUTH_TOKEN`. The pinned shim forwards exact `POST /v1/messages` under that base to gateway `/p/anthropic/v1/messages`, using a separate scoped gateway bearer for `claude-agent.key`. |
| `codex` | Select `model_provider=gomodel` with the `/shared/prov/codex/v1` base and the Responses wire API. Resolve the scoped `codex.key` via a launch-only environment reference. Preserve the existing `sheep-recall` and `t3shepard-team` MCP arguments. |
| Antigravity (`agy`) | Keep the existing direct launch and native quota. Use Gemini through `pilot-pi` when gateway routing for Gemini is qualified. |

The Claude and Codex credential fields are references. The Claude case follows the existing synthetic listener's separate bearer contract. The Codex case follows the existing shared Responses path. [Claude fixture](../test/gomodel-claude-wrapper.test.mjs) · [Shared Codex fixture](../test/gomodel-attribution-shim.test.mjs) · [Codex provider configuration](https://learn.chatgpt.com/docs/config-file/config-reference)

## Pilot Pi qualification

**Launch configuration.** T3 nightly `v0.1.11-nightly.20261117.4851` at `b387e3a179d7495321019363c5ba11e847834cd0` takes `binaryPath` and the `launchArgs` string from `providerInstances["pilot-pi"].config` and environment rows from the instance's top-level `environment`. The probe and session adapter forward the instance environment to Pi. T3 rejects `--no-session` in user launch arguments and requires `--model` when `--provider` is specified. [T3 release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.11-nightly.20261117.4851) · [Instance schema](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/contracts/src/providerInstance.ts#L66-L83) · [Pi settings](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/provider-pi/src/settings.ts#L11-L37) · [Launch argument validation](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/provider-pi/src/server/mcpInjection.ts#L15-L33) · [Provider and model pairing](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/provider-pi/src/server/mcpInjection.ts#L103-L159) · [Session environment](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/provider-pi/src/server/adapter.ts#L4359-L4369)

Stage one `{ name: "PI_CODING_AGENT_DIR", value: "/absolute/disposable/profile", sensitive: false }` row on `pilot-pi`. Pi resolves `models.json` and the rest of its profile under that directory. Keep independent direct and staged fixture directories with the same model defaults. The plan preserves the binary, launch arguments, other environment rows, server and project defaults, and the other provider instances, including Antigravity's direct entry. Bypass selects the saved direct entry. Restoring the plan also restores the absence of a prior override. The environment flag is interpreted by the fixture selector. Live launcher integration remains open. [Pi agent directory](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/config.ts#L604-L634) · [Provider plan tests](../test/gomodel-provider-config.test.mjs)

**Discovery.** On stock Pi `v1.4.0` at `4a080252f06caf63a525d7873c5d94d3c23887e0`, the candidate from #244 adds zero GoModel models. `openai-models-list` comes from Oh My Pi's `models.yml` contract. Stock Pi's custom provider in `models.json` builds its catalog from the registered provider's models and explicit `models` entries. [#244](https://github.com/huntergdavis/t3shepherd/pull/244) · [Oh My Pi discovery schema](https://github.com/can1357/oh-my-pi/blob/eca5412f3231843dda153273dd894bb385117167/docs/models.md#L346-L350) · [Stock Pi schema](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/model-config.ts#L89-L124) · [Model composition](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/provider-composer.ts#L302-L343)

T3 starts its status probe with `--mode rpc`, `--no-session` and `--offline` and sends `get_state` and `get_available_models`. The disposable Pi RPC probe returned the staged marker and the direct model with and without `--offline`, with zero requests to the reachable mock catalog. The explicit-model control exposed both mock IDs under `gomodel/`. Bypass and restore returned the original inventory and default. [Probe launch](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/provider-pi/src/server/status.ts#L140-L198) · [RPC launch arguments](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/provider-pi/src/server/mcpInjection.ts#L274-L286) · [Stock Pi RPC](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L488-L491)

**Explicit models and rollback.** Keep the direct profile defaults and existing launch arguments. In a disposable profile, add a custom `gomodel` provider with `api: "openai-completions"`, the fixture's attributed loopback `baseUrl` ending in `/v1`, an environment reference such as `apiKey: "$T3SHEPHERD_PI_SHIM_TOKEN"`, and explicit `models` entries. Each entry's `id` is the exact name sent to GoModel. Use the canary thread's advertised T3 selection, such as `gomodel/shepherd/worker`. T3 sends Pi `provider: "gomodel"` and `modelId: "shepherd/worker"` as separate RPC fields. Pi's CLI model resolution can construct a model for an undeclared ID, so use the advertised RPC selection for the canary. [T3 model resolution](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/provider-pi/src/server/rpc.ts#L61-L87) · [Pi CLI model resolution](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/model-resolver.ts#L505-L527)

Record the thread's direct model selection with its direct profile. For bypass or restore, launch the direct profile with that selection, or with `default` if the baseline inherits Pi's default. The RPC probe accepts the explicit gateway model with the staged profile. After bypass or restore, Pi refuses that retained gateway selection and its active model stays direct. Verify the restored selection on a fresh direct canary before sending a turn. [T3 turn selection](https://github.com/pingdotgg/t3code/blob/b387e3a179d7495321019363c5ba11e847834cd0/packages/provider-pi/src/server/adapter.ts#L3120-L3177) · [Pi model selection RPC](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L470-L477)

**Pre-spawn bypass.** The disposable launcher calls `planPilotPiLaunch` with the saved direct instance, thread model and original T3 launch environment before staging. With `T3SHEPHERD_BYPASS_GOMODEL=1`, `prepareBypass` checks the current instance against the plan. It returns direct settings, the saved thread model and a launch environment that restores the original inherited `PI_CODING_AGENT_DIR` value or its absence and strips the shim token. Write the returned settings to the disposable T3 base before starting `t3 serve`, then apply the returned model with `thread.model-selection.set` before dispatching the next turn. The native status probe and session use the selected instance environment and original launch arguments. In the stock T3 control, setting the flag alone kept the staged profile and routed the turn through the shim. [Launch plan](../scripts/gomodel-provider-config.mjs) · [Stock T3 Pi probe](https://github.com/pingdotgg/t3code/blob/4b8199987cb63f82912b8f3dbe9de6a96cdb057b/packages/provider-pi/src/server/status.ts#L143-L165) · [Stock T3 Pi session spawn](https://github.com/pingdotgg/t3code/blob/4b8199987cb63f82912b8f3dbe9de6a96cdb057b/packages/provider-pi/src/server/adapter.ts#L543-L574)

**Managed key API access.** The expected GoModel `api_access` group list for each managed key is defined in one place: the `managedApiAccess` table in [the bootstrap script](../scripts/gomodel-bootstrap-keys.mjs). Today `claude-agent` holds `["standard", "passthrough"]` and every other key holds `["standard"]`. Issuance requests that list, and adoption and issuance accept a key row only when its canonical `api_access` holds exactly those entries, in any order. These are credential-correctness checks, not policy limits. A refusal names the key, its id, the actual list and the expected list, but never the key value. Granting or removing passthrough on a key is a deliberate owner change and a single edit to that table. The issuing POST can request only `standard` and `passthrough`, so any other entry needs a separate owner-approved change to issuance. A row without `api_access` is refused as a scope conflict because the pinned v0.2.11 always serializes the field. [Pinned schema](https://github.com/ENTERPILOT/GoModel/blob/afea6bd14ba1533746c333981cff54c1af3bb0e7/internal/authkeys/types.go)

**Offline shim wiring.** Start a disposable `startGoModelAttributionShim` listener with an explicit loopback `gomodelUrl` and a `pi` option. Supply the fixture `cwd`, `stateDbPath`, `registryDbPath` and `environmentId`, plus distinct `shimToken` and `gatewayToken` values. Put the returned `piBaseUrl` in the staged `models.json`. Use the same exact IDs in `enabledModels`, the profile's explicit catalog, and the private gateway key's allowed models. The synthetic gateway key uses dashboard and passthrough access disabled. The existing `gemini/` bootstrap scope denied both `shepherd/worker` and `opencode-go/fixture-model` in the stock GoModel probe. [Shim paths](../lib/gomodel-attribution-shim.mjs) · [Pi fixture](../test/gomodel-pi-shim.test.mjs) · [Bootstrap scope](../scripts/gomodel-bootstrap-keys.mjs)

The listener accepts only the attributed Chat Completions POST, derives billing stamps from the registered Pilot Pi lane, and validates a JSON upload of up to 1 MiB against the model list before forwarding. It streams the gateway response and propagates disconnects. Catalog, Responses, usage and admin requests are denied. Supply the ingress bearer only to the staged Pi launch. For bypass, select the saved direct profile and model before spawn. [#201](https://github.com/huntergdavis/t3shepherd/issues/201) tracks live launcher integration and qualification.

**Cold startup gate.** The shim resolves and pins its Pi route before opening the listener. Resolution requires exactly one current running `pilot-pi` lane for the configured working directory, Pi driver and environment-scoped role binding. In the offline replay, the staged Pi extension advertises the explicit model IDs during discovery and waits at the first inference call. The fixture checks the request against the stock T3 run projection and the registered lane by exact identity and working directory. It opens the existing shim and atomically publishes its scoped loopback URL for that request, thread, run and environment. Pi checks the receipt before starting its stock Chat Completions stream. [Pi route resolution](../lib/gomodel-pi-route.mjs) · [Current-run and registry lookup](../lib/t3-attribution-resolver.mjs) · [Cold-start fixture](../test/fixtures/gomodel-pi-cold-start.mjs)

### Reproduce the native Pi probe

Save the Pi 1.4.0 package archive at `../upstream/pi-coding-agent-1.4.0.tgz` next to the checkout or exact-head archive. The Linux probe runs Pi RPC and fresh loopback listeners in a private network namespace with synthetic credentials and a disposable home. T3 launch behavior is traced from source. [Pi package archive](https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-1.4.0.tgz)

```sh
set -eu
mkdir -p ../tmp
pi_fixture=$(mktemp -d ../upstream/pi-dist.XXXXXX)
printf '%s  %s\n' d155c16ef6fa00960fbf58b2911536e80b05f33700e0b14fbd08967ede0c7428 \
  ../upstream/pi-coding-agent-1.4.0.tgz | sha256sum -c -
tar -xzf ../upstream/pi-coding-agent-1.4.0.tgz -C "$pi_fixture" --strip-components=1
env -i PATH=/usr/bin:/bin TMPDIR="$(realpath ../tmp)" PI_FIXTURE_PACKAGE="$(realpath "$pi_fixture")" \
  unshare --user --map-root-user --net sh -eu -c '
    ip link set lo up
    exec node --test --test-concurrency=2 test/fixtures/gomodel-pi-discovery.mjs
  '
```

### Approval contract baseline at stable T3 v0.1.17

`scripts/check-t3-approval-contract.mjs` now compares against the 17 approval, authentication and dispatch source files at T3 v0.1.17, tag commit `7d83e0cad934e53da313b1e4e410695d9706669d`. The Linux x64 archive `t3-0.1.17-linux-x64.tar.gz` has SHA-256
`bf4f5fb427ccc44d980f67884252febc8f34f5902ac07734c1cac2b2b33f332e`,
matching both the release's `SHA256SUMS` and its asset digest.
All 17 files differ from the earlier nightly baseline. The `runtime-request.respond` command and the five approval decisions are unchanged, and the added fields are optional. The new project-scope `acceptAlways` check only adds a refusal, and Claude Agent SDK stays at 0.3.321. Session checks now reject extra token segments and test revocation before expiry, and WebSocket upgrade still leaves ticket reuse to the DPoP proof. This is a source review only. `lib/gomodel-claude-stage.mjs`, the Claude replay and site-CLI fixture archive pins, and the staging block below deliberately stay on `0.1.14-nightly.20261203.5664`: moving them changes what an offline replay stages and needs a rehearsed stage, which is tracked in [#592](https://github.com/huntergdavis/t3shepherd/issues/592). The offline replays have not been rerun against v0.1.17. Binary provenance, startup and approval delivery remain unverified for v0.1.17. [T3 release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.17) · [Tag compare](https://github.com/pingdotgg/t3code/compare/4b8199987cb63f82912b8f3dbe9de6a96cdb057b...7d83e0cad934e53da313b1e4e410695d9706669d)

### Replay stock T3, Pi and GoModel offline

Use Linux x86-64 with Node 22.19 or later, `unshare`, `ip`, `bwrap`, `flock` and `tcpdump`. Put an exact t3shepherd checkout or archive at `/home/hunter/workspace/t3shepherd-scratch/<lane>-<pin>/checkout`. Stage the three stock release archives in the sibling `upstream` directory. Stage Pi's prepared dependency tree at `upstream/node_modules`, including Pi AI 1.4.0. A tree from an earlier isolated replay works. With a populated offline npm cache, prepare it from the verified Pi archive in `upstream` with `npm install --offline --ignore-scripts --no-audit ./pi-coding-agent-1.4.0.tgz`. [T3 nightly release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.14-nightly.20261203.5664) · [Pi package archive](https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-1.4.0.tgz) · [Pinned GoModel release](https://github.com/ENTERPILOT/GoModel/releases/tag/v0.2.11), recorded in [lib/gomodel-release.mjs](../lib/gomodel-release.mjs)

```sh
set -eu
umask 077
checkout=$(pwd -P)
scratch=$(dirname "$checkout")
upstream="$scratch/upstream"
pi_package="$upstream/node_modules/@earendil-works/pi-coding-agent"
gateway_release=$(node lib/gomodel-release.mjs archive amd64)
gateway_archive_sha=$(node lib/gomodel-release.mjs archiveSha256 amd64)
mkdir -p "$upstream/t3" "$pi_package"
(
  cd "$upstream"
  sha256sum -c <<SUMS
2e0bd3d5528544d988bacb176ccd6571477e0b94dd2286ddb2dc88b5a8dd96ec  t3-0.1.14-nightly.20261203.5664-linux-x64.tar.gz
d155c16ef6fa00960fbf58b2911536e80b05f33700e0b14fbd08967ede0c7428  pi-coding-agent-1.4.0.tgz
$gateway_archive_sha  $gateway_release
SUMS
  tar -xzf t3-0.1.14-nightly.20261203.5664-linux-x64.tar.gz --strip-components=1 -C t3
  tar -xzf pi-coding-agent-1.4.0.tgz --strip-components=1 -C "$pi_package"
  tar -xzf "$gateway_release" gomodel
)
```

Run the replay from the same checkout. Both Pi runners copy the staged stock tree into a private directory for each invocation, verify the pinned entry files in that copy, and remove the copy on exit. Keep the staged inputs read-only during preparation. Each invocation still takes the shared Slot A lock before running the fixture. The sandbox mounts the checkout and stock tools read-only, uses a sibling temporary directory and a private loopback network, and passes synthetic credentials to a synthetic Chat Completions upstream. The focused command runs the shim, provider config, resolver and explicit Pi inventory checks under the same lock.

```sh
bash test/fixtures/run-gomodel-pi-replay.sh replay
bash test/fixtures/run-gomodel-pi-replay.sh focused
```

Record the t3shepherd SHA, release checksums and TAP. The replay writes `qualification-receipt.json` and `gateway-packet-receipt.json` beside the TAP. Idle and settled lanes refuse admission. The first turn validates readiness against the request, thread, run, environment and scoped URL. The synthetic upstream holds the final SSE frames until Pi observes a text delta. The completion ID from Pi then matches exactly one flushed native SQLite usage row with its gateway request ID, mapped provider and model, lane stamps and token counts.

The same replay refuses the stale receipt after a wrong-environment binding. Fresh bypass and restore each run the saved inherited direct profile, model and flags with the launch-only ingress absent. The shim counters and passive IPv4 gateway capture verify zero additional requests and zero gateway SYN or payload packets during both phases. The fixture checks that GoModel flushes, the observed Pi children exit, the owned listeners close and disposable state is removed. Live launcher qualification remains open. [#201](https://github.com/huntergdavis/t3shepherd/issues/201)

### Pilot Pi preflight and rollback evidence

Stock Pi RPC verified model selection and restoration in [#274](https://github.com/huntergdavis/t3shepherd/pull/274).
The scoped shim passed with stock GoModel and a synthetic upstream in [#276](https://github.com/huntergdavis/t3shepherd/pull/276).
The service deployed in [#197](https://github.com/huntergdavis/t3shepherd/issues/197) exposes Decisions and scoped
Desk usage. [#201](https://github.com/huntergdavis/t3shepherd/issues/201) tracks the launcher and private Chat
Completions route needed for the live Pilot Pi stage.

Review the approved scope, pinned source and sanitized operator records during read-only preflight. Use the
following checks to record evidence from a future authorized canary. Retain secret-bearing baselines and
credentials under operator custody.

1. **Scope and launch baseline.** Record the owner authorization, operator, expiry, approved model and target
   route, and the request budget for routed turns, denial probes and direct smokes in scope. Record the exact
   t3shepherd commit, T3, Pi and GoModel versions and artifact digests, and the canary thread, environment,
   working directory, project, role and `pilot-pi` instance. Save that instance's direct binary, launch
   arguments, environment, profile override or its absence, and thread model or inherited `default`. Record
   a baseline for the other entries and defaults. Include any temporary settings or credential changes and
   their reversal in the authorized scope.
2. **Credential custody and route.** Confirm a single registered Pilot Pi lane and the qualified pre-spawn
   launcher. Record the staged `PI_CODING_AGENT_DIR` and launch-only ingress bearer reference. Keep the distinct
   gateway bearer private to the shim and operator, with the backend reachable over the private loopback hop.
   Its managed key allows the same exact IDs as the shim and staged catalog, has dashboard and passthrough
   access disabled, and has no bound `user_path` so the shim stamps take effect. The `gemini/` bootstrap scope
   denied both fixture IDs. Record the evidence for the private route and key policy before any turn. For
   authorized denial probes, record the status and zero additional upstream attempts for a wrong bearer, lane
   or model and for disallowed catalog, Responses, usage and admin endpoints.
   [Credential boundary](gomodel-boundary.md#network-and-credential-boundaries) · [Attribution contract](gomodel-architecture.md)
3. **Advertised model and routed turn.** Read `get_available_models` and `get_state` from a fresh canary
   inventory. Record the explicit `gomodel/<id>` selection and zero HTTP catalog requests. Confirm `set_model`
   with `provider: "gomodel"` and the exact `modelId` before sending a turn. Match the request's `model` to the
   approved ID at `POST /attr/p/<project>/r/<role>/prov/pi/v1/chat/completions` and verify its configured
   upstream target through GoModel `POST /v1/chat/completions`. Record attempt counts, HTTP 200 with
   `text/event-stream`, a delta before completion, one `[DONE]`, clean EOF, completion ID and reported usage.
   `shepherd/decision` uses the Decisions API.
4. **Native accounting.** After GoModel flushes, use an operator-approved read-only view of the native `usage`
   rows. Match each completed turn to one successful row by the gateway `request_id` or the observed
   completion ID in `provider_id`. Verify `endpoint` is `/v1/chat/completions`, `provider_name` and `model`
   match the approved mapping, `user_path` is `/projects/<project>/roles/<role>`, and `labels` includes
   `project:<project>`, `role:<role>` and `provider:pi`. Compare native `input_tokens`, `output_tokens` and
   `total_tokens` with wire `prompt_tokens`, `completion_tokens` and `total_tokens`. Record missing or ambiguous
   evidence explicitly.
   [Pinned native usage schema](https://github.com/ENTERPILOT/GoModel/blob/afea6bd14ba1533746c333981cff54c1af3bb0e7/internal/usage/store_sql.go#L46-L84)
5. **Bypass and restore.** End or drain the routed canary. With `T3SHEPHERD_BYPASS_GOMODEL=1` evaluated before
   spawn, verify a fresh Pi launch uses the saved direct entry and thread model, including `default` if inherited.
   Read back the direct inventory and active model and confirm the launch-only ingress bearer is absent.
   Restore the saved instance entry, including the original profile override or its absence, and repeat the
   direct readback after restore. Reconcile a divergent entry before restoring. For each authorized direct smoke,
   confirm direct completion and a zero increase in shim requests and private gateway attempts while the shim
   remains observable. Compare the other provider entries and project and server defaults to the baseline,
   including Antigravity's direct entry.
6. **Teardown.** Record the first failure if one occurs. Verify the canary Pi and all pilot-owned shim, relay
   and disposable gateway processes exit and their temporary listeners close. Record the exit results and
   confirm no descendants remain in the canary's process group or service cgroup. Record the approved
   disposition of the temporary profile and credential access. Retain private evidence if teardown is unconfirmed.
   Publish only the sanitized receipt, without prompts, raw environments, credentials or response bodies.

## Claude cache canary evidence

The synthetic parity verifier checks exact Messages routes, protocol headers and JSON content against a loopback provider. The direct and gateway responses preserve buffered cache creation and read counts and an incremental SSE transcript with cache reads. After the pinned GoModel exits, the verifier matches three native rows to the three gateway responses by provider message ID and checks the endpoint, project and role scope, provider, model and labels. The fixture reports 24 base input, 9 output and 33 total tokens, with positive cache counts in separate metadata. A reported wire zero can be absent in native metadata. These fixture values establish transport and accounting behavior. Live cache use and billing still require live evidence. [Parity verifier](../scripts/verify-gomodel-parity.mjs) · [Claude wrapper tests](../test/gomodel-claude-wrapper.test.mjs)

### Replay stock T3, Claude and GoModel offline

Use Linux x86-64 with a merged `/usr`, Node 22.19 or later, `unshare`, `ip`, `bwrap` and `flock`. Put the exact t3shepherd checkout or archive in `/home/hunter/workspace/t3shepherd-scratch/<lane>-<pin>/checkout`. Stage these release files in the sibling `upstream` directory.

- `t3-0.1.14-nightly.20261203.5664-linux-x64.tar.gz` includes Claude Agent SDK 0.3.321. [T3 release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.14-nightly.20261203.5664) · [Lockfile](https://github.com/pingdotgg/t3code/blob/4b8199987cb63f82912b8f3dbe9de6a96cdb057b/pnpm-lock.yaml)
- `claude` is the glibc Linux x64 standalone binary from Claude Code 2.1.326. Stage the release file directly. The runner checks its SHA-256. [Pinned binary](https://downloads.claude.ai/claude-code-releases/2.1.326/linux-x64/claude) · [Release verification](https://code.claude.com/docs/en/setup#verify-the-manifest-signature)
- The GoModel Linux amd64 archive named by `node lib/gomodel-release.mjs archive amd64` is the pinned GoModel archive. The runner checks it and its executable against [lib/gomodel-release.mjs](../lib/gomodel-release.mjs). [GoModel release](https://github.com/ENTERPILOT/GoModel/releases/tag/v0.2.11)

Run the replay from the exact checkout.

```sh
bash test/fixtures/run-gomodel-claude-replay.sh
```

The runner takes the shared Slot A lock in the scratch root, verifies the archive and executable hashes, and unpacks fresh copies. It mounts the checkout and executables read-only, with a sibling temporary directory and a private loopback network. Startup uses disposable T3 settings, a synthetic Writer binding, and fixture bearers. The relay waits for the current native run before opening the scoped shim. Both Messages targets reject a missing bearer and a model outside the key scope with zero upstream calls. [Replay runner](../test/fixtures/run-gomodel-claude-replay.sh) · [Stock beta route](https://github.com/huntergdavis/t3shepherd/pull/285)

Record the t3shepherd SHA with `stock-checks.txt`, `test.tap` and `qualification-receipt.json` from the printed evidence directory. Each staged text delta arrives before the fixture releases the final SSE frames. After shutdown, the receipt joins the persisted T3 assistant item and run attempt to the Claude transcript UUID, upstream request and Messages IDs, and one flushed GoModel row in Writer scope. The first wire usage reports zero cache reads. The second omits the creation count. GoModel stores positive cache counts separately from its base totals. Its usage metadata omits the zero read count and the unreported creation count. The two restored turns use the saved direct instance in the same T3 environment and add zero relay connections, shim requests or GoModel requests. Fixture state is removed after the replay. Live qualification for #200 still requires #199 and stage-specific approval.

### Approved Claude stage

For a future approved Claude stage, retain a receipt for the selected thread, exact release pins, model, route, credential scopes, approved request budget and expiry. Keep prompts, launch environment and credentials under operator custody.

1. **Comparable calls.** Use a fresh non-sensitive cacheable prefix for the pair, with the same model, provider workspace, ordered tools, system and message blocks through the same breakpoint, TTL and cache-affecting settings. Check the model's cacheable minimum against the approved budget. Compare the actual emitted requests using a digest of the prefix and the effective Anthropic version and beta headers. Keep the suffix and output budget comparable. Send the reuse request only after creation and within its TTL measured from the first request's start. If the scope includes a direct comparison, use a separate comparable fresh prefix for that leg so it cannot warm the gateway pair. [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
2. **Request and stream.** Correlate each attributed `POST /attr/p/<project>/r/<role>/prov/claudeagent/v1/messages` with one gateway `POST /p/anthropic/v1/messages` and one upstream `POST /v1/messages`. Record the literal `?beta=true` at each hop when the stock client sends it. Record request and message IDs, HTTP 200 with `text/event-stream`, a text delta before completion, one `message_stop` and clean EOF. Record `message_start` usage and apply the final reported value for each cumulative counter in `message_delta`. Include base input, final output, cache creation and cache read, plus any available creation TTL counts. The first turn requires positive creation and the second requires positive read. Use unavailable for omitted counters and preserve reported zero. Compute the read percentage only when all input parts are known and their sum is positive. The denominator is base input plus cache creation plus cache read. [Anthropic streaming](https://platform.claude.com/docs/en/build-with-claude/streaming) · [Anthropic cache accounting](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance)
3. **Native accounting and denials.** Read back the gateway's usage independently after it flushes. Match the two accepted rows to their response IDs and verify the exact endpoint, provider, model, lane user path and labels. Compare native request, input, output and total counts and the separately reported cache parts against the wire evidence using the pinned version's accounting semantics. Keep gateway response-cache hits and provider prompt-cache reads distinct. For any authorized denial probes, record the wrong shim bearer or lane, the inference key's admin denial and the non-passthrough key's Messages denial as applicable. Record the rejected status with zero additional provider calls or accepted Messages rows. Keep raw responses and credentials out of the receipt. [Offline managed-key evidence](https://github.com/huntergdavis/t3shepherd/pull/250)
4. **Rollback.** On the first failed or uncertain check, stop new canary turns. Record the failure, the canary process and listener shutdown, readback of the saved direct profile, arguments and environment, and zero subsequent shim traffic for that lane. Compare other provider entries and defaults to the baseline. Record a direct smoke result only if that request is within the stage's scope.

#### One-use launcher supervisor

The isolated #199 PASS is recorded in [the VP receipt](https://github.com/huntergdavis/t3shepherd/issues/199#issuecomment-7403528037). The Claude stage requires its own approval. The supervisor entry point is `node scripts/gomodel-claude-stage.mjs --approved-stage APPROVAL_ID EPOCH PUSH_CI_RUN_ID`, from the approved clean checkout on cell. The operator verifies that the CI run is successful push CI for the exact revision before approving it.

The operator custody directory is `~/workspace/t3shepherd-scratch/vp200-launches`. It and `run-EPOCH` require mode 0700, and the plan and approval records require single-link mode 0600 files. Write `run-EPOCH/launch.json` with the fields checked by `validatePlan` and its release, absolute artifact, config and baseline paths, corresponding digests, and canonical UTC window. The operator records `approval-APPROVAL_ID.json` with `decision: approved`, `purpose: claude-stage`, `id`, `epoch`, `planSha256` (SHA-256 of the UTF-8 JSON.stringify of the parsed plan), and `custody` and `run` (device:inode of each directory). Use a fresh epoch and approval ID. Keep the spent markers even on failure. These rules rely on operator custody under the shared UID.

Set `upstream` to `{"provider":"anthropic","authMode":"api-key"}` or
`{"provider":"anthropic","authMode":"oauth"}` in the approved plan. Place only the
selected credential snapshot in the existing private provider credential file.
The relay never reads a Claude login profile or refreshes OAuth. The OAuth mode
uses the stock Messages beta route and OAuth beta marker. The staged Claude
process receives a separate loopback bearer for the shim. Use a fresh approved
plan when switching modes.

The worker copies the pinned `artifacts.t3Archive` into its private run directory, verifies that copy, and extracts the complete release. It checks the extracted `t3` executable against its own pin and mounts the release read-only at the parent of `artifacts.t3`. Keep that destination outside the checkout and the run, isolate and temporary directories. Adjacent dependencies such as `node_modules/undici` come from the archive, and the operator’s installed directory is never mounted. The supervisor removes its extracted copy after worker exit.

Claude uses its stock output settings. Direct settings retain their approved bytes. Qualification checks the approved launch window before spending the one-use approval. Once started, the lane waits for provider completion or explicit cancellation and verifies shutdown before restoring settings.


The checkout supplies the worker and supervisor. The VP supplies the separately reviewed `site-binding.mjs` in the custody directory, pinned by `adapterSha256`. It is a self-contained ES module with a named `bindWorker({ plan, config, signal })` export. The supervisor transfers its approved bytes over inherited IPC. The worker runs it inside a loopback-only network and PID namespace with a private filesystem view. The site binding is trusted operator code under the shared-UID custody model.

Place `configuration.json` and `credential-<provider handle>` under `run-EPOCH` as private single-link files. The provider credential stays in the outer supervisor. Use sibling `isolate-EPOCH` and `tmp-EPOCH` directories with mode 0700. The configuration binds the absolute `run`, `base`, `project`, `tmp`, `registry`, and `settings` paths to `run-EPOCH`, `isolate-EPOCH`, its `project` directory, `tmp-EPOCH`, `isolate-EPOCH/registry.sqlite`, and `isolate-EPOCH/userdata/settings.json`. Pin the registry digest as `registrySha256` and the device:inode of the registry and settings as `registryIdentity` and `settingsIdentity`. Keep the snapshot free of SQLite sidecars.

Complete native project and thread bootstrap before pinning the settings inode and saving the approved direct bytes in `isolate-EPOCH/settings.direct.json`. Initial settings must match those bytes. The worker inherits separate handles for the saved direct bytes and settings. It updates only the selected Claude instance for staging and restores the saved bytes after shutdown. After verifying direct selection and stopping the direct process tree, it restores the approved bytes a second time to undo any in-place changes made by native T3. Both restores require the same settings inode. The launcher budget permits no direct provider request.

The VP site binding supplies the following native handles for the approved T3 environment.

- `bridgeBearer` is a gateway-only bridge credential. `stagedProfile(origin)` returns the Claude profile that uses the scoped shim and gateway. The gateway targets the supplied loopback bridge origin for Messages. The shim and gateway inference credentials remain under site custody, distinct from the provider credential. Disable retries and route startup, discovery, and other endpoints away from the bridge.
- `startStage()` opens the selected T3 and GoModel instances. Its result supplies the native `environmentId`, `project()` for the selected thread projection, `processes()` for the local T3, Claude and gateway PIDs, and `reserve(body)` for the conservative input and output token charge. `exercise()` drives the approved pair and three fixed denials and returns observed turn and row joins with the exact held control ID as `controlRunId`. The worker resolves the active attempt against both the projection and the approved scope in the local registry. The supervisor maps each PID through its namespace and launch ancestry, requires Claude to descend from the selected T3 process, verifies all three executable digests, and correlates completed IPC streams to the upstream request IDs in the receipt.
- `cancel(runId)` on the stage handle interrupts that exact native run and awaits terminal readback. `stopStage()` shuts down native T3, GoModel and the shim and must tolerate a partial launch. Before restore the worker closes the bridge, requires terminal interruption of that exact control and checks that no selected run is active, and verifies that the namespace contains only its initial processes.
- `startDirect()` launches the saved Claude profile for a native process check and returns `environmentId`, `processes()` for T3 and Claude, `verify()` for the observed direct state, and `stop()` to interrupt the exact verified direct run, confirm its terminal interruption, and await closure. An early completion or failure refuses qualification while still shutting down the process tree and listeners. `traffic()` returns independently observed shim and gateway counters before and after direct launch. The worker checks those counters and the bridge request count, and the supervisor verifies the restored process digests and namespace exit.

The disposable worker tests use real Linux namespaces, inherited IPC, scoped SQLite rows, subprocesses and settings handles with synthetic native-control and accounting handles. The separate stock replay qualifies its disposable T3, Claude and GoModel path. VP must provision the actual disposable environment, registry, credentials, and native instrumentation for the authorized stage. Until reviewed and exercised together, those two sets of offline evidence qualify their respective paths only.

Keep unredacted profile, request, and rollback evidence in custody. The CLI prints the sanitized receipt on standard output and exits nonzero on any incomplete result.

##### Stock Claude site binding

The operator binding is `scripts/gomodel-claude-site-binding.mjs`. It is self-contained, uses only Node built-ins, and exports `bindWorker({plan, config, signal})`. After review and merge, only the VP copies those bytes to custody and pins their SHA-256 in the approved plan. The worker and binding do not install or activate anything outside the disposable stage.

The same approved configuration includes a `site` object with these fields.

| Field | Required input |
| --- | --- |
| `gatewayPort` | Free unprivileged IPv4 loopback port inside the worker namespace |
| `directThread` | A distinct prebootstrapped thread in the same environment with the approved Claude model and instance |
| `prompts` | Exactly two bounded approved texts for the cache create and reuse pair |
| `outsideModel` | A different Claude model for the scoped key denials |
| `inputTokenReserve` | Per-turn reservation covering at least the serialized request size plus framing headroom. The sum of both input and maximum output reservations must fit the approved total. |
| `directHoldPort` | The isolated sink port when the saved baseline explicitly uses an HTTP loopback probe. Omit for a saved remote HTTPS profile. |

T3 and Claude use their stock executables in the disposable base. The baseline must select the approved Claude binary. Put the stage registry snapshot and direct profile inside paths available to the worker. Start with both selected threads idle and use a fresh staged Claude profile so discovery and unrelated services cannot use the private gateway. The binding generates separate ephemeral ingress, managed inference, and bridge credentials. Only the outer supervisor can exercise the separately approved provider credential. GoModel and the binding's listeners are private to the worker namespace.

The binding compares native projection and transcript identity to the observed streaming request and flushed SQLite row. It interrupts the exact third control before forwarding it. The direct launch inspects the saved profile and the selected stock process, then cancels the held or isolated run. For a local probe the binding owns a non-forwarding sink. For a remote HTTPS baseline the worker has no network route to the provider. The actual SDK must remain alive long enough for process and profile readback. A missing process, early exit, or missing native evidence leaves the receipt incomplete.

Use `test/fixtures/run-gomodel-claude-site-cli.sh` from a clean exact-head checkout with sibling TMPDIR and the stock release artifacts in the sibling `upstream` directory. The fixture redirects the CLI's operator-home lookup and provider transport to disposable custody and a local TLS server. It executes the exact CLI, worker, approval and site binding bytes. The fixture does not establish the VP's live profile, cache availability or provider credentials.


## Offline stock Codex shared route

The synthetic fixture runs stock Codex 0.171.0 through `/shared/prov/codex/v1/responses` and the existing isolated relay and pinned GoModel worker. It uses only loopback, a synthetic OAuth snapshot, and disabled stand-ins for both production MCP definitions. The app-server has no trusted T3 projection in this fixture, so the shared shim must emit `/unattributed/roles/codex`. The downstream relay retains its own fixed-scope usage row. The receipt does not establish live project attribution.

From the checkout, use a sibling `TMPDIR` under external scratch and absolute paths to the pinned T3, Codex and GoModel executables. The fixture checks the T3 and Codex digests; the relay checks the GoModel digest.

```sh
env -i PATH=/usr/bin:/bin TMPDIR="$TMPDIR" \
  unshare --map-root-user --net --pid --mount-proc --fork --kill-child \
  bash -euc 'ip link set lo up; node "$@"' _ \
  test/fixtures/gomodel-codex-shared-route.mjs "$T3" "$CODEX" "$GOMODEL"
```

Look for the first app-server delta before completion, matching token usage across the app-server, Responses stream and GoModel row, both MCP arguments on the process, and zero added shared-route or upstream requests during bypass and restore. The fixture checks the direct settings and profile bytes and confirms app-server, relay and listener teardown. The previously qualified private #199 route is separate evidence. Live #204 ordering and one-use authorization still apply.

### Native T3 Codex binding

Run the same fixture with `--native` after the GoModel argument and the pinned T3 executable from `0.1.14-nightly.20261203.5664`. This synthetic run claims the existing one-use approval, including the exact native lane, staged settings, separate hashes for the saved direct settings and profile, and both MCP arguments. It starts stock T3 in the disposable namespace and registers the role against the environment and thread observed there. The shim authenticates the app-server bearer before waiting briefly for the read-only projection, then exchanges it for the separate private relay bearer. The relay requires the exact resolver-derived scope before spending its admission. Missing attribution is refused in this mode. Shared fallback remains available for the standalone fixture.

The fixture joins the pre-completion T3 delta to the completed native run, verifies matching Responses and GoModel usage, and checks that the T3-owned app-server exits. With approved staged settings on disk, the same pre-spawn selector starts stock T3 with either the staged entry or the saved direct entry. T3 launches the app-server in both cases. The fixture compares the observed arguments and profile. The bypass request reaches a separate loopback sink that returns no inference result, and adds no shared or relay traffic. A separate restore restarts native T3 and verifies the saved settings and profile bytes. The synthetic OAuth snapshot is supplied to the outer relay only. This mode uses shared-UID procedural custody and supplies no live launch entry point.

## Live gates and canary order

Keep #204 open for the live [#199 credential and relay gate](https://github.com/huntergdavis/t3shepherd/issues/199), [#200 protocol, cache, and key gates](https://github.com/huntergdavis/t3shepherd/issues/200), and [#201 wrapper and attribution gate](https://github.com/huntergdavis/t3shepherd/issues/201). The owner authorizes each bounded canary and the later default change. Record the selected instance, baseline launch and rollback target under operator custody. Put only non-secret results in receipts. Keep stock T3 and the direct provider profiles available.

Advance only after the current canary and its bypass check pass.

1. **Pilot Pi test thread.** Qualify the exact Chat Completions shim route, its scoped gateway authorization, and the launcher bypass before this canary. Once qualified and authorized, check the explicit catalog from an empty cache, then route an owner-selected model through the shim. Verify the approved inference aliases under `shepherd/` and `opencode-go` models under the canary's scoped credentials. Record the [Pilot Pi preflight and rollback evidence](#pilot-pi-preflight-and-rollback-evidence).
2. **Claude test thread.** After the live gates and stage-specific authorization, run the bounded create and reuse pair and record the [Claude cache canary evidence](#claude-cache-canary-evidence) using distinct shim and gateway credentials.
3. **Codex test thread.** Qualify an isolated app-server launch. Verify incremental Responses SSE, clean completion and usage, both MCP flags, and read-only correlation with the expected project and role or the documented shared or unattributed fallback. Confirm the OAuth bearer and account stay in the operator-owned relay. The [#199 one-shot canary](gomodel-codex-canary-runbook.md) has its own operator scope, expiry and restore procedure.
4. **Default change.** After the three receipts and the rollback checks, use a separate owner-authorized change to select the qualified default. Keep Antigravity direct.

On a failed check, stop new turns for the affected canary and drain or end that canary. Use `T3SHEPHERD_BYPASS_GOMODEL=1` on its next launch with the saved direct arguments, environment, and profile. The flag is evaluated at launch. For Codex, verify which threads share the process before any restart and keep the canary isolated from other lanes. Confirm the direct baseline works and the canary sends zero requests to the shim, then restore that provider's saved configuration and repeat the direct check. Retain the first failure and sanitized rollback evidence before advancing. [Routing and attribution contract](gomodel-architecture.md) · [Credential boundary](gomodel-boundary.md)

### Approval-bound Pilot Pi launcher

The disposable CLI entry point is `scripts/gomodel-pi-stage.mjs --approved-stage ROOT APPROVAL_ID EPOCH PUSH_CI`. It requires a clean release checkout, a private Linux namespace with loopback as its only network interface, a disposable home, and supervision that kills the namespace on exit. Use a mount sandbox exposing only the reviewed checkout, read-only stock releases, and disposable launch state. The CLI verifies the checkout commit and tree. The approval binds the CI run identifier supplied by the operator.

Provision mode-0700 `ROOT` and `ROOT/run-EPOCH`. Bind the release, host, execution UID and operator, exact Pilot Pi lane, artifact pins, configuration, baseline, site module, expiry, and finite budgets in `run-EPOCH/launch.json`. The four artifact roles are `t3`, `node`, `pi` (the Pi JavaScript entry point), and `gateway`. The owner approves the parsed plan digest in `approval-APPROVAL_ID.json` with purpose `pi-stage` and the two directory inode identities. Shared-UID custody is procedural. The launcher atomically spends approval and epoch before loading the site module. Keep both spent markers after a failure.

The approval-pinned `ROOT/site-binding.mjs` binds the site to the launcher. Its default export supplies `exercise` and idempotent `close` operations from the approved plan and abort signal. Bind the admission callback to the existing Pi shim after route, bearer, and body validation. The callback requires a fresh ready scope and current attempt, confirms the owned native process chain and checked executables, and reserves at most one turn. Stock Pi sets its process title to `pi`, replacing the kernel command-line view. The approved readiness extension reports its JavaScript entry point from Node's retained argv. The launcher checks that entry point's bytes and the interpreter executable. Entry-point reporting depends on the reviewed extension and private profile. The site closes admission before bypass, measures independent bypass/restore gateway packet deltas and stopped settings readback, and returns joined native usage and teardown evidence. A site module importing external dependencies must bind or verify those imports under the reviewed release. For each stopped direct phase, supply the observed full T3 settings document. The launcher compares all provider entries and approved server and project settings to the approved baseline. The pinned T3 may add `projectSettingsFolded: true` and `idleCompaction: "onReturn"` when omitted. Only these exact absent-field defaults are ignored. A qualified receipt hashes the serialized stopped observations, while the approval still binds the original baseline bytes. The stock site under `test/fixtures` is synthetic. It supplies no live operator configuration.

Run `test/fixtures/run-gomodel-pi-stage.sh` from a clean exact-head checkout in external scratch, with a sibling TMPDIR and the stock `upstream` directory from the replay procedure. The runner uses shared Slot A. On failure, the runner retains the last fixture phase and identifies environment discovery, RPC ticket and websocket deadlines separately from approval expiry. Its prepared decision, credentials and provider replies are synthetic. An incomplete approved Pi receipt includes the last reported stage step and bounded upstream HTTP status, media categories and failure class. `not-reached` means the relay observed no upstream attempt. `unknown` means the receipt lacks that observation. The last reported step identifies where the stage stopped making progress. For a routed-completion failure, the receipt also reports readiness publication, native terminal status, completion evidence readback, gateway status and clean EOF, usage-row observation, and outer relay milestones. Shim requests, gateway ingress events, and bridge requests are counted after the denial probes and capped at 255. Gateway ingress events count accepted TCP connections and inbound data events. A zero count requires a worker snapshot. A null value means the observation was unavailable. The worker snapshot is bounded and can arrive just after the outer relay snapshot. Live qualification and #201 remain open pending independent review and a separately authorized site binding.

#### Provision the stock Pilot Pi operator bundle

From a clean reviewed checkout, run `node scripts/gomodel-pi-provision.mjs ROOT SPEC_JSON` as the custody operator. Both paths are absolute. Use the private stage root containing the reviewed `site-binding.mjs`. The provisioner creates a fresh `run-EPOCH`, refuses an existing run, and prints the plan digest and custody/run directory identities for a separate decision. It neither creates an approval nor reads a provider credential. Retain this run in place because its absolute paths and directory identities are bound.

Supply a private, single-link mode-0600 JSON spec. Use the following fields.

| Field | Input |
| --- | --- |
| `release` | `revision`, `tree`, and `pushCi` as strings. Verify independently that the named push CI passed for the exact commit. The CLI checks the checkout and tree locally. |
| `stock`, `nodeSha256` | Absolute directory containing the prepared verified stock release files `t3/`, `node_modules/`, and `gomodel`. Verify the release archives before extraction as described above. Supply the expected digest of the Node executable running the CLI. The provisioner verifies the T3 and GoModel binaries, the Pi 1.4.0 JavaScript entry point from its manifest, and binds the complete copied tree to the plan. |
| `directSettings`, `directProfile`, `directSelection` | Absolute paths to a curated saved T3 settings document and disposable Pi profile containing private `settings.json` and optional `models.json`. Use the actual saved explicit selection as `{ "instanceId": "pilot-pi", "model": "provider/model" }`. The generated baseline preserves the snapshot except for replacing the Pi binary path with the pinned stock entry point in the worker. The direct profile preserves settings and models and adds the readback observer. Review any extension path against the worker mounts and checkout. Keep auth files, tokens, and sensitive environment rows out of the submitted snapshot. |
| `approvalId`, `epoch`, `window` | Fresh identifiers and canonical UTC `notBefore` and `deadline` values, within one hour of each other. |
| `project`, `role`, `thread`, `model` | Disposable lane identity and exact advertised `shepherd/…` or `opencode-go/…` model. The transport maps the approved alias to `opencode-go/deepseek-v4.1-flash` and sends only `POST https://opencode.ai/inference/go/v1/chat/completions`. |
| `directAuthHandle` | Separate opaque handle consisting of 32 lowercase hex characters. The plan binds it to the exact saved `opencode-go/…` selection and lane. |
| `credential`, `gatewayPort`, `prompt`, `directPrompt` | Opaque local credential handle (the suffix of the private file the VP supplies separately), unprivileged loopback port, and bounded approved prompts. |

The VP supplies a separate private, single-link mode-0600 `run-EPOCH/direct-credential-HANDLE` JSON record with `planSha256` and `credential` from the approved direct auth source. The supervisor reads it after spending approval and epoch. It delivers the credential over a temporary Unix socket to the pinned Pi entry point during bypass and restore, after stopping the routed server. The preloader sets `OPENCODE_API_KEY` inside Pi before model discovery. The stage refuses saved OpenCode Go auth overrides and a competing CLI API key. Other providers and non-auth model metadata are preserved. The socket closes at each phase boundary and during stage cleanup. The same-UID operator and pinned code remain inside the custody boundary.

The stock seed is initialized with a fresh environment ID inside a disposable mount and network namespace. The staged profile only advertises the selected alias and waits for a matching lane readiness receipt before routing. The outer approved-stage supervisor owns provider transport. The worker has only loopback. Provision a fresh plan and obtain a decision bound to its digest before launching. Plans pinned to the former endpoint fail validation before either approval marker is spent.

The stock worker verifies each saved direct launch before a provider request. It keeps the approved saved model configuration and starts a fresh T3 environment for each phase. A stock Pi input hook in the disposable profile records the exact model, thread, active run, process, profile and bypass state, then consumes the probe before inference. After stopping T3 and Pi, the worker reads the saved settings and checks for zero added shim, gateway or bridge traffic. This evidence covers launch identity and rollback settings only. Live direct inference remains a separate check.

### Persistent Pilot Pi single-lane binding

The offline integration surface is `createPilotPiLaneBinding` in
`scripts/gomodel-pi-lane-binding.mjs` and the companion Pi extension. A scoped
launch supervisor owns one binding for one dedicated Pi child. Retain the
binding across that child's turns. Use a fresh private mode-0700 profile when
replacing the child. The only supported alias is `shepherd/worker`. Verify
the actual dedicated gateway key has exactly that model and cannot use
admin or passthrough endpoints. Keep the Decisions unit and Antigravity direct
entry outside this path.

1. Bind the exact local environment, project ID, role, thread ID, working
   directory and read-only native projection/registry. Keep the approved direct
   settings, inherited profile and model selection. Prepare a private
   `scope.json` with `environmentId`, `threadId`, `stateDbPath`,
   `routePath` (`/attr/p/<project>/r/<role>/prov/pi/v1`) and the absolute
   `piAiCompat` module path from the pinned installed Pi release. Pin the
   package tree and extension under operator custody. Register only the
   reviewed extension in this dedicated profile.
2. Pass `prepareLaunch` settings to a scoped launcher for the approved child.
   Its `childEnv` overrides go to Pi only, excluding shared T3 settings and
   process-wide environment. Select the exact returned T3 model. Bind
   `verifyChild(request, selection)` to current supervisor-owned process
   identity (PID/start, actual executable, parent chain and approved profile),
   and the native projection's current matching run and model selection. A
   claimed PID or header alone does not verify ownership.
3. When the child publishes its private `waiting.json`, call
   `publishReadiness`. It checks the current native run and exact attribution
   before issuing a loopback receipt. The child derives a per-turn bearer from
   its private launch secret and the request identity. The listener rechecks
   the run and ownership before admission, accepts one streaming request for
   the run, and rejects an old turn's bearer. Call `finishTurn` after the
   native turn settles or is cancelled. Keep only one active turn per binding.
4. Fence admission and drain the owned turn before bypass. Call `bypass`
   with the saved settings and explicit `T3SHEPHERD_BYPASS_GOMODEL=1`.
   Launch only the returned direct profile, environment and model. A shared
   T3 restart is outside this procedure. A scoped supervisor still needs to
   supply the native child launcher, real process readback and gateway
   authorization before a separate activation decision. The module imports
   without launching anything or reading credentials.

### Private Claude Sonnet launch binding

`bindPrivateClaude` in `scripts/gomodel-claude-private-binding.mjs` prepares
one separate T3 base and Sonnet 4.6 launch for a registered t3shepherd lane.
The owner supplies the dedicated private base and project directory, native
environment/thread IDs, exact direct settings bytes and direct model, plus a
locally scoped gateway bearer. The operator gateway must admit only Sonnet
4.6 with Anthropic OAuth Messages, including the qualified beta path. Upstream
OAuth remains in the operator-owned outer relay. The private Claude child
gets a different ephemeral bearer through `CLAUDE_CODE_OAUTH_TOKEN`, with
the scoped base URL and a fresh private profile. Do not use the API-key
wrapper's auth mode here.

The isolated T3 supervisor supplies the current native run via `observeRun`,
and verifies exact child ownership, executable, profile and launch identity
through `verifyChild`. Use the native state projection and a private
`roles.sqlite` bound to this environment and thread. Materialize the returned
settings in that private T3 base and start only the designated thread with
the returned selection. The binding refuses fallback attribution and a
second admission for a run. The owner must verify the fixed model and
one scoped accounting row at the gateway before retaining the route.

For direct rollback call `revert(readStoppedSettings, stopOwned)`. It closes
admission, stops the isolated process, compares its persisted staged settings
and returns exact saved settings bytes and direct model for the next direct
start. Handle a settings mismatch as scoped reconciliation before overwrite.
The supervisor must provide stopped-byte readback and a dedicated matching
gateway and outer relay before activation. Keep the LookingGlassNX session,
the shared T3 instance and the existing one-use Claude qualification out of scope.

### Private Codex Responses launch binding

`bindPrivateCodex` in `scripts/gomodel-codex-private-binding.mjs` prepares
a single private t3shepherd T3 base, `gpt-6.2-sol` thread and Codex
app-server. Prepare a private `BASE/project`, standalone direct and routed
Codex homes, and a private attribution registry tied to the exact T3
environment and thread. The curated baseline contains only the selected
Codex entry and its saved direct arguments. Supply both approved MCP
definitions, which are added to the private routed entry; verify them on
the actual app-server invocation. The returned app-server-only environment
contains a different ingress bearer from the relay bearer. It contains no
upstream credential. Materialize the returned settings and routed profile
before starting the private T3 and app-server.

The supervisor must provide native run, owned app-server and effective
home/argv readback, and bind `confirmApply` to the outer relay's
reviewed apply/status readback. Supply the exact scope, epoch, explicit
loopback origin, model, a bounded UTC window and `relay.maxRequests` (1–16
total requests in that window). The shared Responses route accepts
sequential continuations for the current matching native run, one in
flight at a time, and rechecks run, app-server and fresh apply on each
request. An aborted request still consumes its admitted slot. The
Responses profile keeps request and stream retries at zero. The standalone relay owns OAuth and account
material and must enforce exact Responses endpoint/model and usage
accounting. A spent one-use #199 or #204 lease is ineligible. Use a
dedicated live relay and operator-approved window for any activation.

For rollback close the owned route and stop only the private app-server
and its T3 instance. `revert(readStopped, stopOwned)` performs that fence
before comparing the stopped staged settings and routed profile,
returning their saved direct equivalents and model selection. If bytes
diverge, reconcile the isolated settings before overwriting. The existing
shared app-server, desktop Codex daemon, and both one-use entry points
stay outside this scope.

#### One-turn private Codex operator entry

`runPrivateCodexOperator(plan, options)` in
`scripts/gomodel-codex-private-operator.mjs` composes the private binding,
stock T3 launcher, and an operator-owned relay lease. It accepts an
already provisioned, stopped private base with a single Codex entry,
saved native thread selection and exact environment and role binding.
Pin T3 and Codex executables, direct settings and direct config digests,
both MCP definitions, the relay origin and epoch, an exact UTC window,
a short smoke prompt and upload/output/total-token caps. The base, CWD,
userdata and direct home use mode 0700, and the saved settings, profile
and environment ID use mode 0600. Bootstrap stock T3 settings and
ensure the exact staged document survives native readback. The approved
plan digest covers the UTF-8 bytes of `JSON.stringify(plan)`. The
private `codex-operator` claim and fresh routed home are single-use.

The caller owns relay custody through preflight and claim creation. The
operator calls `acquireRelay(signal)` only after those checks and the fresh
usage baseline pass. Successful return transfers custody to the operator,
which closes the returned lease on every exit, including validation
refusal. If acquisition rejects, the caller remains responsible for
cleaning up any partial acquisition. After an attempted acquisition that
transfers no lease, `closeUnacquiredRelay()` must return `true` after verified
cleanup. A missing, thrown, or non-confirming callback produces only a
refusal receipt. A caller with preflight resources can also supply the
callback to close them if acquisition never starts. The returned lease supplies
`origin`, its scoped relay bearer,
`confirmApply(signal)`, `readReceipt(signal)` and `close()`.
`confirmApply` must independently read the actual scoped status and
return the exact plan digest, epoch, origin, scope, model, apply time,
budget and a ready one-request allowance. The relay enforces those caps
before forwarding, owns upstream auth and keeps a fresh
`BASE/relay-usage.sqlite` under custody. `readReceipt` supplies the
observed event-stream epoch, request/response IDs, first delta, clean EOF,
attempt and retry counts and token tuple. `close()` fences the lease and
returns true after revocation. Any live custody adapter and activation
require separate review and authorization. The checked-in inert test
uses the real operator entry, attribution shim and SQLite accounting
with a native RPC stub and synthetic loopback relay.

The operator dispatches one turn, joins the verified running native
identity to one completed native attempt and one scoped Responses row,
and then rolls back. Cancellation, expiry, or refusal take the same
rollback path. The rollback resets the saved selection, verifies the
owned T3 process group exited, compares the stopped staged settings
and routed profile, and restores the exact direct settings. It verifies
the direct profile and native selection by readback. Preserve the claim
and receipts. A `restore-refused.json` keeps the isolated base stopped
for reconciliation.

#### Inert Codex relay custody adapter

`prepareOfflineCodexRelay({base, readApplied, openFixtureStream})` in
`scripts/gomodel-codex-offline-relay.mjs` prepares a fresh loopback
listener and private usage database. Include its returned origin in the
exact #356 plan. Wire the operator's `acquireRelay(signal)` to
`prepared.acquireRelay(plan, planSha256, signal)`. The caller closes its
prepared resources if acquisition fails or preflight refuses before
acquisition. On successful return the operator owns the lease.

The readback supplier must return the exact current plan digest, origin,
epoch, lane scope, model, one-request allowance, budgets, ready flag and
apply time. The adapter reads it during acquisition and again before
spending the request. The injected fixture stream supplies an output
delta, a completed response with an ID and token counts, and a clean
terminal frame and EOF. The adapter matches one scoped request,
verifies its wire accounting, commits one scoped usage row, and publishes
the receipt before close. Close fences the loopback bearer, closes the
listener and waits for the accounted stream to settle.

This entry has no provider destination or credential reader. The
end-to-end test supplies an inert stream and a fresh applied record.
The fixed-body Codex canary keeps its own approval and receipt path.

#### Isolated Codex apply and revert

The VP runs one post-apply turn on an already provisioned, stopped private
T3 base with exactly one active project and thread. Use the #356 plan above
as mode-0600 `BASE/plan.json` and include
`purpose: "codex-isolated-operator"`, the exact `host` and numeric `uid`,
`baseIdentity` (`stat -c '%d:%i' "$base"`), and a `custody` object with
the canonical absolute Unix `socket` and its `identity` (device and inode).
Choose the exact unused IPv4 loopback `relayOrigin` before approving the
plan. The listener binds that port and refuses a collision. Pin the
approved digest of `JSON.stringify(JSON.parse(plan.json))`. The digest
verifies the selected plan bytes after parsing. The VP verifies the actual
approval before launch, and the custody producer authorizes that exact plan
before applying or forwarding.

From the reviewed checkout, with a private sibling TMPDIR and the approved
plan and base, start the dedicated operator unit. For early revert, stop
that same unit. Its main process handles SIGTERM and SIGINT through the
operator's normal rollback. A finished successful run already reverted.

```sh
unit="t3shepherd-codex-$plan_sha256"
systemd-run --user --unit="$unit" --collect --property=KillMode=mixed \
  --property=TimeoutStopSec=240s --working-directory="$checkout" \
  /usr/bin/env -i PATH=/usr/bin:/bin TMPDIR="$private_tmp" /usr/bin/node \
  "$checkout/scripts/gomodel-codex-isolated-operator.mjs" apply "$base" "$plan_sha256"
# Early revert while this exact unit is running
systemctl --user stop "$unit.service"
```

Check `BASE/codex-operator/accounting.json` and `restored.json`. The first
records the joined turn. The second records verified restore. An early
stop can produce a restore receipt alone. Retain the claim and receipts.
On a restore refusal or missing proof, keep that base stopped and reconcile
it against the saved settings and observed teardown. A unit exit alone
does not establish restore or revocation.

The account-side producer owns an owner-only mode-0600 socket in a canonical
mode-0700 directory. The consumer anchors it to that directory and checks
socket ownership, mode and the approved inode on each exchange. This uses
operator custody within the shared UID. The protocol provides no independent
same-UID caller authentication. The producer must authenticate the approved
operator invocation independently, such as by checking the kernel peer PID
and its registered process start and unit. The native T3 and app-server
processes must have no producer authority. The producer verifies this
binding and the exact target before applying, forwarding or reporting usage.

The consumer sends JSON over HTTP on the socket. Every POST carries `target`
with the full lane, host, UID, purpose, plan digest, loopback origin, epoch,
window, model, scope, budget, one-request limit, and fixed upstream method,
origin and path. Its upstream is `POST https://chatgpt.com/backend-api/codex/responses`.
The producer owns and validates TLS and the authorized account, strips
credential echoes, bounds the request independently, and makes at most one
attempt with zero retries. Only the producer sees the OAuth bearer and account.

| POST path | Required producer response |
| --- | --- |
| `/v1/codex/apply` | HTTP 204 after applying the exact target. |
| `/v1/codex/status` | HTTP 200 JSON `{target,state:"applied",appliedAt}`, or `{target,state:"revoked"}` after closure. The apply timestamp is canonical UTC and stable for this lease. |
| `/v1/codex/responses` | Also receives `requestId` and `body`. Return HTTP 200 Responses SSE with the admitted request's validated completion, usage and clean terminal EOF. |
| `/v1/codex/usage` | Also receives `requestId`. Return HTTP 204 until the real scoped usage record flushes, then HTTP 200 JSON `{target,requestId,responseId,tokens,attempts:1,retries:0,rows:1}` with `tokens` ordered input/output/total. |
| `/v1/codex/revoke` | HTTP 204 after fencing the exact target, including an uncertain or partial apply. Support idempotent revocation for that target. |

The consumer rereads applied status before forwarding. It joins the producer's
usage readback with the locally observed stream and the completed native run
before closing. On revert it closes local ingress and asks the producer to
revoke, then rereads the exact revoked status separately. A mismatched or
unavailable proof leaves restore unconfirmed. Use the same interface with an
inert socket producer for offline work. A live start requires a named,
reviewed provider/account-owner producer for this protocol, assigned OAuth
custody for the fixed destination and model, and the exact isolated operator
approval. This command has no credential reader, provider client or fallback
to either one-use canary.

#### Isolated Codex enrollment with native login

Use a fresh private base with one registered project and thread, the saved
direct selection and profile, and the pinned T3 and Codex executables.
Set the plan purpose to `codex-native-login-enrollment` and the credential
route to `native-login-pass-through`. Omit the prompt and custody fields.
Pin the base and `BASE/codex-home` directory identities, the exact unused
IPv4 loopback Responses origin, the activation epoch and window, and the
lane's direct baseline. Pin `pins.t3Companions` using the release-directory digest
of the T3 binary's adjacent `node_modules`, when present. Use a fresh
approval file with `{decision:"approved",purpose:"codex-native-login-enrollment",planSha256}`.
The run takes an exclusive claim in this base.

The VP and owner handle native Codex sign-in before enrollment. Use
`BASE/codex-home` as `CODEX_HOME` and choose file storage and ChatGPT login
in the approved stock login procedure. The mode-0700 HOME and its
single-link mode-0600 `auth.json` belong to the lane. Leave the routed
`config.toml` slot available for the operator. The operator checks the
credential file's metadata. Stock Codex reads and refreshes its own login.
[Official Codex authentication](https://learn.chatgpt.com/docs/auth#credential-storage)

The staged custom model provider uses `requires_openai_auth = true`,
`wire_api = "responses"`, and the private loopback base URL. Code and
approved artifacts are mounted read-only in a loopback-only network
namespace. The relay admits only the app-server's socket and the native
run for the submitted message. It forwards Authorization and the
accompanying account header in transit to `POST https://chatgpt.com/backend-api/codex/responses`
with verified TLS. The relay streams the native payload after checking
its model, storage and stream scope. The provider enforces request-size
and token limits. The dedicated SQLite ledger records usage for accounting.
[Custom model providers](https://learn.chatgpt.com/docs/config-file/config-advanced#custom-model-providers)

The loopback auth CONNECT listener permits only `auth.openai.com:443`, the
issuer and refresh destination in pinned Codex 0.171.0. It corroborates
that host with the TLS ClientHello and passes the TLS exchange through
opaque. Up to two connections can run at once, with 1 MiB in each
direction per connection. Tunnel connections close on disconnect or lane
shutdown. Processes sharing this lane namespace and UID rely on the
approved procedural trust model.
[Pinned issuer](https://github.com/openai/codex/blob/ccf9be8cc458bd6b8336fe84d68d8893f2691a5e/codex-rs/login/src/server.rs#L78)
· [Pinned refresh destination](https://github.com/openai/codex/blob/ccf9be8cc458bd6b8336fe84d68d8893f2691a5e/codex-rs/login/src/auth/manager.rs#L241)

Run on the reviewed release under operator supervision with a private
sibling TMPDIR. The approved activation window controls start. The CLI
reports startup phases while it waits for the native server and ticket
RPC. The enrolled lane stays idle until a manual request arrives and
remains enrolled until explicit stop or a failed check.

```sh
script="$checkout/scripts/gomodel-codex-native-enrollment.mjs"
unit="t3shepherd-codex-native-$plan_sha256"
/usr/bin/node "$script" target "$base" "$plan_sha256"
systemd-run --user --unit="$unit" --collect --property=KillMode=mixed \
  --property=TimeoutStopSec=infinity --working-directory="$checkout" \
  /usr/bin/env -i PATH=/usr/bin:/bin TMPDIR="$private_tmp" /usr/bin/node \
  "$script" start "$base" "$plan_sha256"
/usr/bin/node "$script" turn "$base" "$plan_sha256" "$turn" "$request_json"
systemctl --user stop "$unit.service"
```

Use the ordinal in `codex-operator/ordinary-ready.json` and a private
mode-0600 request JSON file containing `{"text":"..."}`. Each accepted
manual turn has one Responses attempt and zero retries. The receipt
joins the submitted message and completed native run with the request,
response and scoped usage. Intake reopens after the join. Treat a missing
receipt as unresolved and submit subsequent work only through the next
ready ordinal.

Request intake, run admission, upstream open, streaming and accounting
wait for progress without a lane deadline. Provider completion and
disconnect settle the stream. An explicit stop cancels an in-flight turn
and verifies transport revocation before the owned run is interrupted.

Stock T3 closes RPC sockets when their sessions expire. If a scoped
socket disconnects, the operator verifies the owned T3 process and uses
stock session issue and a fresh, short-lived, scoped CLI bearer RPC ticket
exchange for the same isolated environment and scopes. The ticket is
verified, not consumed, on the WebSocket upgrade; the DPoP proof `jti` is
the single-use replay guard (stock T3
`apps/server/src/auth/EnvironmentAuth.ts:1579-1635` and
`SessionStore.verifyWebSocketToken`). The operator can repeat a projection
read or resubmit the same native command ID against T3's command receipt.
The Responses ordinal stays spent and the native run keeps its original
message and accounting. The existing five-minute expiry for an unused T3
credential remains owner-pending.
[Pinned T3 socket invalidation](https://github.com/pingdotgg/t3code/blob/4b8199987cb63f82912b8f3dbe9de6a96cdb057b/apps/server/src/ws.ts#L4147-L4163)
· [Pinned command receipt](https://github.com/pingdotgg/t3code/blob/4b8199987cb63f82912b8f3dbe9de6a96cdb057b/apps/server/src/orchestration-v2/Orchestrator.ts#L17375-L17399)

Stock Codex 0.171.0 defaults to a 300,000 ms gap between SSE events and
uses a 45-second OAuth refresh timeout. The provider setting
`stream_idle_timeout_ms` accepts a duration in milliseconds without a
documented disabled value or supported maximum. Zero gives the stream an
immediate deadline. The stock values are tracked in
[#389](https://github.com/huntergdavis/t3shepherd/issues/389).
[Codex provider setting](https://github.com/openai/codex/blob/ccf9be8cc458bd6b8336fe84d68d8893f2691a5e/codex-rs/model-provider-info/src/lib.rs#L559-L563)
· [Pinned OAuth refresh](https://github.com/openai/codex/blob/ccf9be8cc458bd6b8336fe84d68d8893f2691a5e/codex-rs/login/src/auth/manager.rs#L1815-L1823)

An upstream 401 returns an empty, locally generated 401 and spends the
ordinal. Stock Codex reloads its login and can then refresh it through the
auth tunnel. The lane rejects each subsequent Responses request for that
ordinal locally with an empty 401, so recovery can advance without another
upstream Responses attempt. The rejected turn writes no usage or accounting.

After a claimed run fails, read the private `codex-operator/failure.json`.
It records the plan digest, failure stage and class, and the turn ordinal
when available. A `run-admission` failure includes the last specific
`admissionCheck` reached. A `response-stream` failure includes a fixed
`streamCheck` identifying the cancellation, transport, or validation
check. The optional `httpStatus` comes from the upstream Responses
connection. Use the restore receipt to verify recovery.

On stop, check `codex-operator/restored.json` for the exact plan and
baseline digests. The operator fences Responses and auth egress,
interrupts only an owned active run, checks process exit, restores the
direct settings and removes the routed profile. A refusal or absent
restore receipt leaves the lane stopped for reconciliation. Keep the
native login under the lane owner's custody and retain the operator claim
and receipts. The VP verifies the actual stock request and refreshed
login in the first authorized local enrollment.

### Dedicated Pilot Pi operator command

`scripts/gomodel-pi-operator.mjs` owns a separate native T3 base, one
`pilot-pi` thread, a private GoModel instance and an OpenCode Go relay.
It uses the single-lane binding above. It never points the shared T3 or
Decisions service at this gateway. It performs one joined post-apply
accounting turn before accepting ordinary work. Admission stays closed
after the smoke unless the approved plan includes `ordinaryWork`.

Create an owner-private mode-0700 root with a new mode-0700 `project`
directory, a curated `settings.direct.json`, and a separate disposable
`direct-profile/settings.json`. The settings file must contain a single
enabled `pilot-pi` entry with the approved Pi CLI path, no custom launch
args and at most the non-sensitive probe timeout override. Never copy a
shared provider settings file or operational profile. For `plan.json`, use
version 1, exact host and numeric UID, and private mode 0600:

- `lane` contains `project` and `role` slugs, a fresh `environment` and
  `thread` UUID, `cwd` equal to the root's isolated project directory and
  `model: "shepherd/worker"`. The prospective cell lane is a fresh
  `t3shepherd/vp-pi-persistent` in this root.
- `artifacts` contains canonical paths `t3`, `pi` (bundled CLI JS), `compat`
  (matching Pi AI compat JS) and `gateway`. `pins` contains their SHA-256
  values and the exact selected runtime `node`, the checkout-local
  `wrapper`, `extension` and `supervisor` hashes. Use the verified clean
  reviewed release and preserve T3/Pi package adjacency.
- `direct` is the saved `{instanceId, model}` selection. Pin the exact
  bytes as `baselineSha256` and `directProfileSha256`. The
  `candidateSha256` covers compact JSON of the baseline with only
  `providerInstances["pilot-pi"].config.binaryPath` changed to the
  absolute checkout-local `gomodel-pi-operator-child.mjs` and
  `launchArgs` set to `"--no-tools"`. The child-only generated ingress
  value stays in the private per-run child launch file and never appears
  in T3 settings.
- Set `gatewayPort` to a reserved, unused unprivileged loopback port. Pin
  `notBefore`, `deadline`, and the non-sensitive `prompt`. The approval
  window applies before enrollment. The accounting locator is
  `ROOT/run/gateway/usage.sqlite`. The single gateway key allows
  `shepherd/worker` mapped to `opencode-go/deepseek-v4.1-flash`, with
  admin and passthrough disabled.
- Optional `ordinaryWork: {maxAttempts}` authorizes that many attempts,
  including the first turn. The supervisor reserves one admitted stream
  at a time and requires the usage join before opening the next turn.
  It does not retry. A refused or unaccounted turn closes admission.

From the exact reviewed checkout, run the read-only plan command first:

```sh
/usr/bin/node scripts/gomodel-pi-operator.mjs plan ROOT
```

After the exact owner decision, record a private `approval.json` with
`purpose: "pi-persistent-operator"`, `decision: "approved"`, immutable
`ownerDecision`, and the reported `planSha256`. Within operator custody
provide a private `upstream.private.json` with the separately assigned
OpenCode Go credential under `credential`. The outer supervisor alone
loads it after plan, artifact, window and approval verification. It
creates a one-time `run` directory before opening egress. Preserve that
directory and its markers even after failure.

```sh
/usr/bin/node scripts/gomodel-pi-operator.mjs apply ROOT
/usr/bin/node scripts/gomodel-pi-operator.mjs rollback ROOT
```

The approved plan enrolls one native environment, one thread, and the one
`pilot-pi` instance in the private base. A fresh `apply` selects GoModel by
default for that scope. To choose direct before spawn, run
`T3SHEPHERD_BYPASS_GOMODEL=1 /usr/bin/node scripts/gomodel-pi-operator.mjs apply ROOT`
with a fresh approved root. The supervisor starts stock T3 with the saved
settings, profile and thread model, writes `run/bypassed.json`, and waits for
rollback or explicit cancellation. It dispatches no smoke or ordinary work and opens no
GoModel ingress or provider credential. For an already claimed routed root,
use `rollback ROOT`; keep that root and its receipts. Stock T3 has no
instance-level interpretation of this environment flag on its own.

Ordinary rollback sends SIGTERM to the owned GoModel child and waits for
verified exit. If the gateway ignores SIGTERM, explicitly run
`rollback ROOT --force` from another shell. Invoking `rollback ROOT --force`
as the first command requests escalation immediately after graceful stop
begins. The supervisor signals only that same child and verifies its exit
before restoring the saved settings. A forced gateway exit appears in
`run/restored.json` as `gatewayExit: "verified-unclean"` and
`gatewayForced: true`.

Run apply under operator supervision. The second command runs separately
and addresses only the supervisor owning this root. It requests rollback
and waits for `run/restored.json` or `run/restore-refused.json`. The request
uses the original private ownership record even if the launch artifacts
have drifted. Restore still checks the saved direct artifacts, stopped
configuration and owned shutdown. If a gateway crash is confirmed by
the owned subprocess exit, the supervisor can safely restore settings
and records the unclean gateway exit separately. Cancellation or a failed check
also fences the binding. The supervisor stops its owned child and
gateway, resets the scoped thread selection, verifies the original
candidate settings before restoring the exact saved bytes, and verifies
the saved direct profile. It does not dispatch a direct provider turn.
The smoke and restore results are `run/accounting.json` and
`run/restored.json`. Each accounting receipt joins a clean streamed
completion to exactly one new native usage row with matching completion
ID, attribution, mapped model and token totals. Prior rows must stay
intact before the supervisor rearms admission.

When `run/ordinary-ready.json` appears, submit one private mode-0600
JSON request file with `{"text":"..."}`.
The supervisor accepts one submission per published turn and dispatches
only on the approved lane. The command reports that the turn was queued
and gives the path to its `run/accounting-N.json` receipt. Wait for that
receipt and the next ready marker before submitting more work.

```sh
/usr/bin/node scripts/gomodel-pi-operator.mjs turn ROOT REQUEST_JSON
```

A mismatch closes admission and runs the existing scoped rollback. The
approved attempt count closes further intake when reached. The rollback
command still addresses the original claim and can fence work during
intake or an active turn.

#### Durable enrollment for the named Pilot Pi lane

Use a fresh private root and exact plan for the isolated
`t3shepherd/vp-pi-persistent` lane. Set `durableEnrollment: true` and omit
`notBefore`, `deadline`, `prompt` and `ordinaryWork`. Pin the same direct
baseline, artifacts, exact environment/thread IDs and
dedicated port as for bounded apply. The distinct approval purpose is
`pi-durable-enrollment`, with the exact plan digest and immutable owner
decision. A spent or bounded approval cannot enroll the lane.

Run `plan ROOT`, then `apply ROOT` under operator supervision from the
accepted release. The routed apply starts the private lane and publishes
`run/ordinary-ready.json` for turn 1 without dispatching an automatic
smoke. Submit the first actual work request using `turn ROOT REQUEST_JSON`.
Verify `run/accounting.json` binds the exact plan and native run to a single
new scoped gateway row with matching request/completion identity and token
totals. Continue using the next ready marker. Each accepted work turn has
one exclusive submission acknowledged by the live supervisor through a
private Unix socket, a fresh scoped native RPC session, one accounted
attempt and zero retries. The ready marker alone cannot acknowledge work.
The supervisor keeps durable request text in memory and a stale marker
after abrupt exit cannot accept or persist input. New
intake opens after the previous usage join. Subsequent receipts are named
`accounting-N.json`.

The enrollment stays active as long as its owned supervisor remains live,
until explicit `rollback ROOT`, operator shutdown, or a failed health or
accounting check. The supervisor fences admission and applies the existing
stopped-state restore checks. There is no automatic restart or claim reuse
after a supervisor crash. Preserve the claim and resolve any unverified
shutdown before starting anything in that private base. Explicit bypass at
initial apply uses the saved direct launch and dispatches no work. Shared
T3, other provider instances and Antigravity remain outside this operation.

The provider supplies its token limits. The stock GoModel binary still
enforces its global body limit and HTTP server deadlines. The application
does not add request-size or token limits to the Pi route. Stop or rollback
cancels active work and waits for owned process exit and stopped-state
verification before restoring settings.

### Private Claude operator command

Use the accepted release of `scripts/gomodel-claude-operator.mjs` on Linux
with bubblewrap and working unprivileged user, PID, network and mount
namespaces. Reserve the base for the entire claim, including rollback.
The host checks the lane for existing direct processes before launch,
staging, native startup and restoration. The plan is a 0600 JSON file directly inside the dedicated private T3 base.
Prepare directories `BASE`, `BASE/project` and `BASE/userdata` as 0700,
`BASE/userdata/settings.json` as the stopped 0600 direct baseline, and a
private state and registry with the exact existing thread and saved model
selection. Choose a fresh base for each claim. The operator refuses an
existing claim directory.

The plan carries `lane` with `base`, `cwd`, `project` (t3shepherd),
`role`, `threadId` and `environmentId`. It carries `artifacts` and `pins`
with `t3`, `claude` and `gateway` pathname and SHA-256 entries respectively,
`direct` with the saved model selection, `baselineSha256` with the exact
settings digest, and `gatewayPort` for the dedicated namespace. Set
`prompt` to the approved single acceptance message. The operator joins provider-reported
input, output, and cache usage for accounting. The legacy routed path
still traverses stock GoModel, whose ingress rejects request bodies over
10 MiB by default. [Gateway follow-up](https://github.com/huntergdavis/t3shepherd/issues/383)

Under operator custody, use the pinned executable and pass the approved
plan digest and a 0600 OAuth file descriptor to the outer relay:

```bash
node "$RELEASE/scripts/gomodel-claude-operator.mjs" apply "$PLAN" "$PLAN_SHA256" 3< "$OUTER_OAUTH_FILE"
```

Keep the OAuth file and outer relay records outside the worker's mounts.
The worker mounts release code, system runtime, pinned executables, the
plan and registry read-only. Its writable mounts are the lane project and
userdata plus its fresh claim and routed-profile directories. The outer
relay rejects OAuth files inside those mounts.

For a packaged T3 release with a sibling `node_modules` directory, set
`pins.t3Companions` to the SHA-256 of its canonical file manifest. Use
the canonical path of the verified executable for `T3_BIN`.

```bash
(cd "$(dirname "$T3_BIN")/node_modules" &&
  LC_ALL=C find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) | sha256sum
```

The operator checks the companion contents and mounts that directory
read-only. Standalone binaries without a companion directory omit the pin. The private PID and network
namespaces contain the loopback shim, T3, Claude, and dedicated GoModel.
The worker's only provider egress is one bounded OAuth Messages stream
over inherited IPC. GoModel usage is at
`BASE/claude-operator/tmp/claude-gateway/usage.sqlite`. The worker records
the effective sanitized candidate digest in `staged.json` and writes
`accounting.json` after the provider stream, native run, Claude transcript
and one new usage row agree. The unit remains under the approved deadline
after the one acceptance turn, with the outer relay slot spent.

Rollback sends cancellation to the exact claimed plan without needing
OAuth or revalidating launch prerequisites:

```bash
node "$RELEASE/scripts/gomodel-claude-operator.mjs" rollback "$PLAN" "$PLAN_SHA256"
```

Wait for `BASE/claude-operator/restored.json` and the apply process exit.
Explicit cancellation closes admission before interrupting any owned
active run and stopping the private processes. Restore requires the exact
staged settings, verified shutdown, pinned executable direct entry points
and native direct-selection readback. A `restore-refused.json` receipt
requires reconciliation of that private base before direct start. Restore
does not dispatch a direct provider turn.

#### Durable isolated Claude enrollment

The `vp-claude-persistent` lane accepts only an exact reviewed plan with
`credentialRoute: "native-login-pass-through"`. Other plans for this lane
hit the #370 fence. A fresh plan must pin the T3 and Claude executables
and companion manifest. Use the exact saved Sonnet 4.6 selection, the
native project ID `t3shepherd`, and its registered thread and role.

The VP completes native Claude sign-in with the private lane HOME
`BASE/claude-home` before enrollment. Keep that directory and its
`.claude` directory private with mode 0700. Claude owns the saved login
and refresh lifecycle. The operator uses its TLS pass-through route for
Messages, and no credential descriptor is supplied for this enrollment.
Use the pinned `enroll PLAN PLAN_SHA256` command with no FD 3 redirect.
The separate loopback CONNECT listener accepts only
`platform.claude.com:443`, and sends TLS through the lane's bind-mounted
Unix stream socket. It checks the TLS server name without terminating
TLS. Any process inside the lane namespace may use the auth relay under
the accepted shared-UID trust model.

Messages go only to the dedicated loopback route and its fixed
`api.anthropic.com` TLS upstream. The route forwards stock Claude's
Authorization and OAuth beta header transiently. It accounts one
manually admitted native turn at a time, publishes a receipt only after
joining the exact request and usage with the native transcript and
message ID, and reopens intake only after that join. The usage database
contains request ID, model, HTTP status, and usage counts. Auth logs
contain host, time, and bytes. The route does not use GoModel.
[Anthropic gateway requirements](https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways) ·
[OAuth network requirements](https://code.claude.com/docs/en/network-config#network-access-requirements)

The FD 3 example below applies to legacy enrollments outside this lane.
Preserve the historical restore evidence and use the existing strict
stop and restore readback for the new lane.

Use a fresh private base and a separately approved, digest-pinned plan
with `durableEnrollment: true` and no `prompt`. Enrollment lasts until
explicit stop or a failed verification. Each manually admitted turn uses
fresh context. The provider enforces request-size and token limits.
Keep the stock settings defaults in the stopped,
post-bootstrap baseline and verify the saved direct selection before
pinning the plan.

```bash
node "$RELEASE/scripts/gomodel-claude-operator.mjs" enroll "$PLAN" "$PLAN_SHA256" 3< "$OUTER_OAUTH_FILE"
node "$RELEASE/scripts/gomodel-claude-operator.mjs" turn "$PLAN" "$PLAN_SHA256" "$TURN_FILE"
node "$RELEASE/scripts/gomodel-claude-operator.mjs" stop "$PLAN" "$PLAN_SHA256"
```

Run `enroll` in the foreground under operator custody from a working
directory outside the entire lane base, including its project directory.
A request shape refusal identifies the failed check as `model` or
`stream`. Use a separate
shell for `turn` and `stop`. The first turn becomes available when
`ordinary-ready.json` appears in the private claim directory.
`TURN_FILE` is an absolute path to a private 0600 JSON file with a
non-empty `text` field. The intake reserves one turn
in memory and returns the corresponding `accounting-N.json` path.
Wait for that receipt and the next readiness marker before submitting
more work. Treat a missing accounting receipt as unverified and do not
automatically retry a submission. Use `stop` to fence admission,
interrupt any owned active turn, and wait for the direct restore receipt.
Also confirm the enrollment process has exited before a direct start.
Retain the claim and receipts after stop or refusal.

Activation requires separate approval for the exact isolated lane,
pinned runtime and companion manifest, baseline, enrollment scope, and credential route.
An operator-held OAuth source applies only to legacy FD 3 enrollment.
A restore refusal requires reconciliation of the private base before any direct start.

On a Messages refusal, inspect the worker's terminal receipt for
`messagesStage` and the outer `messages-refused.json` if present. A
joined-accounting refusal can include a fixed `accountingField` label.
The outer receipt records only a fixed `policyStage` and a numeric HTTP
status when observed. A host restore refusal may have a separate
`host-restore-refused.json` with the failed host check. A missing
receipt cannot establish that a request reached Anthropic, that the
credential was refused, or that the host was stopped.
