# T3 MCP bearer child-environment filter

`extensions/t3-mcp-child-env.js` is a prospective Pi 1.11.0 profile extension. It removes exactly `T3_MCP_BEARER_TOKEN` from the environment copy used for supported shell-command children. It does not delete or change the Pi parent variable, alter MCP headers, inspect a token value, match broader names, or provide a sandbox.

## Path matrix

| Path | Result | Evidence |
|---|---|---|
| Built-in `bash` tool | Filtered | Actual Pi 1.11.0 `createBashTool` execution with `spawnHook`; child and descendant lacked the synthetic name while another variable and a command-local override survived. |
| Bash reached through `codemode` | Filtered by the same registered tool | Static execution-path proof: Pi codemode calls registered tools through `ctx.executeTool`; this extension replaces the registered `bash` tool. The bash tool itself has actual execution proof. A separate end-to-end model-dispatched codemode run is **OPEN**. |
| User `!` / `!!` shell | Filtered | Actual Pi 1.11.0 `createLocalBashOperations` execution through the same operations object returned by the documented `user_bash` hook. Interactive key dispatch itself is static inference from Pi's `emitUserBash` path. |
| Repository-owned project extensions | N/A | Inventory found only `extensions/openrouter-free-coordinator.js`. Its `DatabaseSync.exec` calls execute SQLite statements, not child processes or shells; it has no `node:child_process`, `pi.exec`, spawn, or executable launch site. |
| Other extensions using direct `node:child_process` or `pi.exec` | **OPEN / not protected** | Pi 1.11.0 exposes no process-wide extension spawn hook. A disposable isolated extension-like child-process fixture proves that such a child still inherits the synthetic sentinel. No global monkey patch is used. |

The filter preserves the command, cwd, timeout, abort signal, output callback, Pi session variables, and every non-target environment entry supplied by Pi. Shell syntax can still create a command-local variable with the same name; that is intentional because this is inherited-environment accident prevention, not a command policy.

Pi and every same-user process retain their parent environment. Same-user processes could read a parent's `/proc` environment where host policy permits; this limitation is stated without reading it. Broader process isolation belongs outside this extension.

## Proposed activation

No installation is performed by this change. After both security reviews, the VP can stage exactly these tracked files under the Pilot Pi profile:

```text
~/.pi/agent/extensions/t3-mcp-child-env.js
~/.pi/agent/lib/t3-mcp-child-env.mjs
```

Keep their relative layout unchanged and owner-only. Activation occurs on the next Pi start (or an explicitly approved reload). The VP first enables one disposable test thread using fake credentials and a loopback fake MCP server. Broad rollout follows only after that canary and review.

Rollback is removal of those two copied files followed by the next Pi start. No launcher, service, MCP setting, installed Pi file, T3 runtime, or global parent environment is changed.

## Focused verification

Tests launch the Pi shell backend only after constructing a minimal clean environment with a private unique directory under `/home/hunter/workspace/t3shepherd-scratch/`, synthetic absolute `HOME`, `TMPDIR`, and `PI_CODING_AGENT_DIR`, and a made-up sentinel. They assert booleans and selected non-secret fixture values rather than dumping environments or headers. A stock Pi MCP client authenticates only to a loopback fake server with the made-up bearer, proving the parent remains usable for T3-style MCP authentication.
