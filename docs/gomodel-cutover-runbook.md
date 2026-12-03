# GoModel provider cutover and rollback

This slice rehearses configuration and rollback with disposable data. The fixture computes in-memory changes and starts no processes or network connections. Its snapshot shape combines a T3-style `providerInstances` map with synthetic launch arguments, environment variables, and Pi model settings. Keep the proposed output in the fixture. [#204](https://github.com/huntergdavis/t3shepherd/issues/204) · [#210](https://github.com/huntergdavis/t3shepherd/issues/210)

## Offline rehearsal

From a checkout or exact-head archive in `/home/hunter/workspace/t3shepherd-scratch/<lane>-<pin>/checkout`, use a sibling temporary directory.

```sh
mkdir -p ../tmp
TMPDIR="$(cd ../tmp && pwd -P)" node --test --test-concurrency=2 test/gomodel-provider-config.test.mjs
```

1. Prepare a plan from a direct fixture snapshot for one provider. Apply it twice with the same plan. The second apply is a no-op. Check the selected entry and compare all other entries and defaults to the baseline.
2. With the plan still staged, select a launch with `T3SHEPHERD_BYPASS_GOMODEL=1`. Compare the returned entry, including argv, environment, and Pi model settings, to the original. Bypass selects the saved baseline without editing the staged snapshot.
3. Restore the selected entry using the same plan. Check the baseline again, including a later unrelated settings edit. Restoration is idempotent and refuses to overwrite a divergent selected entry. Recover its original direct launch from the retained plan and reconcile the entry before restoring.

| Provider | Intended configuration from the fixture |
| --- | --- |
| `pilot-pi` | Add one `gomodel` custom provider with `openai-models-list` discovery and the attributed `/attr/p/<project>/r/<role>/prov/pi/v1` base. Keep existing Pi providers and model defaults. |
| `claudeAgent` | Resolve the CWD lane and use `/attr/p/<project>/r/<role>/prov/claudeagent` as `ANTHROPIC_BASE_URL`. The launcher supplies the shim bearer as `ANTHROPIC_AUTH_TOKEN`. The pinned shim forwards exact `POST /v1/messages` under that base to gateway `/p/anthropic/v1/messages`, using a separate scoped gateway bearer for `claude-agent.key`. |
| `codex` | Select `model_provider=gomodel` with the `/shared/prov/codex/v1` base and the Responses wire API. Resolve the scoped `codex.key` via a launch-only environment reference. Preserve the existing `sheep-recall` and `t3shepard-team` MCP arguments. |
| Antigravity (`agy`) | Keep the existing direct launch and native quota. Use Gemini through `pilot-pi` when gateway routing for Gemini is qualified. |

The credential fields in the fixture are references. The Claude case follows the existing synthetic listener's separate bearer contract. The Codex case follows the existing shared Responses path. Pi discovery is a candidate shape. Confirm the selected Pi build's discovery format and the shim's Pi route before its first canary. [Claude fixture](../test/gomodel-claude-wrapper.test.mjs) · [Shared Codex fixture](../test/gomodel-attribution-shim.test.mjs) · [Pi model configuration](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md) · [Discovery mode reference](https://github.com/can1357/oh-my-pi/blob/main/docs/models.md) · [Codex provider configuration](https://learn.chatgpt.com/docs/config-file/config-reference)

## Live gates and canary order

Keep #204 open for the live [#199 credential and relay gate](https://github.com/huntergdavis/t3shepherd/issues/199), [#200 protocol, cache, and key gates](https://github.com/huntergdavis/t3shepherd/issues/200), and [#201 wrapper and attribution gate](https://github.com/huntergdavis/t3shepherd/issues/201). The owner authorizes each bounded canary and the later default change. Record the selected instance, baseline launch and rollback target under operator custody. Put only non-secret results in receipts. Keep stock T3 and the direct provider profiles available.

Advance only after the current canary and its bypass check pass.

1. **Pilot Pi test thread.** Check `GET /models` under the attributed `/v1` base with an empty catalog cache, then route an owner-selected model through the shim. Verify the approved inference aliases under `shepherd/` and `opencode-go` models before default use. `shepherd/decision` uses the Decisions API. Check metadata against the canary's project and role.
2. **Claude test thread.** Send two equivalent cacheable Messages turns. Record cache creation and read input tokens and cache hit percentage using read tokens divided by all input tokens. Verify creation on the first turn and reuse on the second, plus the lane's attribution and distinct shim and gateway credentials.
3. **Codex test thread.** Qualify an isolated app-server launch. Verify incremental Responses SSE, clean completion and usage, both MCP flags, and read-only correlation with the expected project and role or the documented shared or unattributed fallback. Confirm the OAuth bearer and account stay in the operator-owned relay.
4. **Default change.** After the three receipts and the rollback checks, use a separate owner-authorized change to select the qualified default. Keep Antigravity direct.

On a failed check, stop new turns for the affected canary and drain or end that canary. Use `T3SHEPHERD_BYPASS_GOMODEL=1` on its next launch with the saved direct arguments, environment, and profile. The flag is evaluated at launch. For Codex, verify which threads share the process before any restart and keep the canary isolated from other lanes. Confirm the direct baseline works and the canary sends zero requests to the shim, then restore that provider's saved configuration and repeat the direct check. Retain the first failure and sanitized rollback evidence before advancing. [Routing and attribution contract](gomodel-architecture.md) · [Credential boundary](gomodel-boundary.md)
