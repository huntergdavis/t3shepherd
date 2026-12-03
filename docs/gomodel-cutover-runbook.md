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
| `pilot-pi` | Stage a disposable agent directory on the selected instance. Gateway routing remains blocked at the pinned releases. |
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

**Offline shim wiring.** Start a disposable `startGoModelAttributionShim` listener with an explicit loopback `gomodelUrl` and a `pi` option. Supply the fixture `cwd`, `stateDbPath`, `registryDbPath` and `environmentId`, plus distinct `shimToken` and `gatewayToken` values. Put the returned `piBaseUrl` in the staged `models.json`. Use the same exact IDs in `enabledModels`, the profile's explicit catalog, and the private gateway key's allowed models. The synthetic gateway key uses dashboard and passthrough access disabled. The existing `gemini/` bootstrap scope denied both `shepherd/worker` and `opencode-go/fixture-model` in the stock GoModel probe. [Shim paths](../lib/gomodel-attribution-shim.mjs) · [Pi fixture](../test/gomodel-pi-shim.test.mjs) · [Bootstrap scope](../scripts/gomodel-bootstrap-keys.mjs)

The listener accepts only the attributed Chat Completions POST, derives billing stamps from the registered Pilot Pi lane, and validates a JSON upload of up to 1 MiB against the model list before forwarding. It streams the gateway response and propagates disconnects. Catalog, Responses, usage and admin requests are denied. Supply the ingress bearer only to the staged Pi launch. For bypass, select the saved direct profile and model before spawn. [#201](https://github.com/huntergdavis/t3shepherd/issues/201) tracks live launcher integration and qualification.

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

## Live gates and canary order

Keep #204 open for the live [#199 credential and relay gate](https://github.com/huntergdavis/t3shepherd/issues/199), [#200 protocol, cache, and key gates](https://github.com/huntergdavis/t3shepherd/issues/200), and [#201 wrapper and attribution gate](https://github.com/huntergdavis/t3shepherd/issues/201). The owner authorizes each bounded canary and the later default change. Record the selected instance, baseline launch and rollback target under operator custody. Put only non-secret results in receipts. Keep stock T3 and the direct provider profiles available.

Advance only after the current canary and its bypass check pass.

1. **Pilot Pi test thread.** Qualify the exact Chat Completions shim route, its scoped gateway authorization, and the launcher bypass before this canary. Once qualified and authorized, check the explicit catalog from an empty cache, then route an owner-selected model through the shim. Verify the approved inference aliases under `shepherd/` and `opencode-go` models under the canary's scoped credentials. `shepherd/decision` uses the Decisions API. Check metadata against the canary's project and role.
2. **Claude test thread.** Send two equivalent cacheable Messages turns. Record cache creation and read input tokens and cache hit percentage using read tokens divided by all input tokens. Verify creation on the first turn and reuse on the second, plus the lane's attribution and distinct shim and gateway credentials.
3. **Codex test thread.** Qualify an isolated app-server launch. Verify incremental Responses SSE, clean completion and usage, both MCP flags, and read-only correlation with the expected project and role or the documented shared or unattributed fallback. Confirm the OAuth bearer and account stay in the operator-owned relay. The [#199 one-shot canary](gomodel-codex-canary-runbook.md) has its own operator scope, expiry and restore procedure.
4. **Default change.** After the three receipts and the rollback checks, use a separate owner-authorized change to select the qualified default. Keep Antigravity direct.

On a failed check, stop new turns for the affected canary and drain or end that canary. Use `T3SHEPHERD_BYPASS_GOMODEL=1` on its next launch with the saved direct arguments, environment, and profile. The flag is evaluated at launch. For Codex, verify which threads share the process before any restart and keep the canary isolated from other lanes. Confirm the direct baseline works and the canary sends zero requests to the shim, then restore that provider's saved configuration and repeat the direct check. Retain the first failure and sanitized rollback evidence before advancing. [Routing and attribution contract](gomodel-architecture.md) · [Credential boundary](gomodel-boundary.md)
