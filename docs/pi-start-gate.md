# Pi start gate (#599)

T3 0.1.17 starts Pilot Pi from the `binaryPath` in its settings (`providerInstances.pilot-pi.config.binaryPath = /home/hunter/.local/bin/pi`) and sends `new_session` with a 60 s limit. Under host load, Pi starts passed that limit in bursts. Failed starts stayed in `starting` for minutes, and many starts at once fed the load that caused them. T3 is a compiled binary and is not patched. This gate works entirely outside it, applies to new Pi sessions only, and needs no T3 restart.

## What it does

`scripts/pi-start-gate.sh` replaces what `~/.local/bin/pi` points to.

- **Non-RPC runs.** Any run that is not `--mode rpc` (interactive `pi`, `pi update`, `--version`) execs the real launcher `~/.pi/agent/bin/pi` at once, unchanged.
- **At most two concurrent starts.** An RPC start waits for one of two `flock` slots (`$XDG_RUNTIME_DIR/pi-start-gate-<uid>/slot.N`), for at most 30 s. If no slot frees in that time, it exits 75 straight away. T3 then fails that start in seconds instead of timing out.
- **Same process, direct stdio.** With a slot, the gate `exec`s the real Pi in the same process. T3 keeps the PID it started and talks to Pi's stdio directly: no proxy, no extra node process, nothing in the RPC path.
- **Watchdog.** A small shell watchdog holds the slot. It releases the slot when Pi reports ready or exits.
  - If Pi is not ready 75 s after exec, it sends SIGTERM, then SIGKILL 5 s later.
  - T3's RPC request races Pi's stdout closing (`PiRpc.request` in the 0.1.17 bundle), so a dead Pi fails the run at once.
  - The kill also covers a Pi stuck in synchronous extension loading that cannot run its SIGTERM handler. Measured with defaults: stdout closed 81.7 s after start for a fake Pi that ignores SIGTERM.
- **Readiness signal.** `extensions/t3-start-ready.js` is auto-discovered from `~/.pi/agent/extensions`. It is a no-op unless the gate set `PI_START_GATE_READY_FILE`.
  - On the first `session_start` it creates that file. Pi emits that event after every extension has loaded, and also at RPC startup before any request: measured about 8 s on this host.
  - The extension removes the variable from Pi's environment at load, so tool and shell children never see it.
- **Fail-open.** In each of these cases the gate execs Pi normally and nothing is blocked or stopped:
  - no `flock`;
  - no usable private state directory, or no fifo;
  - the watchdog fails before answering;
  - `PI_START_GATE=off`.

  If the readiness extension is missing, the gate still limits concurrent starts but never stops Pi; the slot is held until the 75 s deadline.

Why a readiness file and not a stdio proxy? The first stdout line is not a readiness signal, because Pi can emit extension events before it is ready. A proxy would keep a second node process in every RPC message for the life of each Pi. `session_start` is Pi's own "everything loaded" point, and the wrapper only polls a file every 0.25 s.

Trade-off: time spent waiting for a slot counts against T3's 60 s `new_session` limit. That is why the wait is capped at 30 s and a busy gate fails fast.

## Settings

Environment variables; their defaults are in the script:

| Variable | Default | Meaning |
|---|---|---|
| `PI_START_GATE_SLOTS` | 2 | Concurrent RPC starts |
| `PI_START_GATE_WAIT_S` | 30 | Longest wait for a slot before exit 75 |
| `PI_START_GATE_READY_S` | 75 | Not ready this long after exec: SIGTERM |
| `PI_START_GATE_KILL_GRACE_S` | 5 | SIGTERM to SIGKILL |
| `PI_START_GATE` | on | `off` bypasses the gate |

## Install (VP, after review)

```sh
install -m 700 scripts/pi-start-gate.sh ~/.local/share/t3shepard/bin/pi-start-gate
install -m 600 extensions/t3-start-ready.js ~/.pi/agent/extensions/t3-start-ready.js
ln -sfn ../share/t3shepard/bin/pi-start-gate ~/.local/bin/pi
```

New Pi sessions use the gate from then on. Running sessions and T3 itself are untouched.

`pi update` survives this. `package-manager-cli.js` in Pi 1.11.0 rewrites only `install/current-version` and the release launcher's shebang. It never touches `~/.local/bin/pi` or `~/.pi/agent/bin/pi`, the targets the gate execs.

## Rollback

One line restores the old binaryPath target:

```sh
ln -sfn ../../.pi/agent/bin/pi ~/.local/bin/pi
```

Optionally also remove `~/.pi/agent/extensions/t3-start-ready.js`. Without the gate it does nothing.

## Retry of failed starts (#599 part 2): needs a T3 change

There is no safe way to retry a failed start from outside T3:

- The host has T3's `t3 thread send` CLI, but no CLI to run a scheduled task now or to retry a run.
- Re-sending the failed message would duplicate it in the thread. If the first start succeeded late, it would run twice, and a scheduled run's own state would stay failed.

The T3 change needed: in the turn-start service, when `loadFromProvider` fails with `PiRpcTimeoutError` or `PiRpcError` from the child's stdout closing on `new_session` or `switch_session`, retry the start once after about 30 s. This applies to runs from a scheduled task or a queued message. Record the attempt on the run; a second failure fails normally. An alternative is a `t3` CLI or MCP operation "retry run `<runId>`" that the existing local auth can call; a host watcher could then retry once per failed run with an idempotent ledger.

## Tests

`node --test --test-concurrency=1 test/pi-start-gate.test.mjs` runs offline with a fake Pi:

- non-RPC passthrough keeps arguments, exit code and PID;
- an RPC start keeps PID and stdio, and a ready Pi outlives the deadline;
- a never-ready start is stopped, and its stdout closes at the deadline;
- a SIGTERM-ignoring start is killed after the grace period;
- with three simultaneous starts and two slots, the third starts only after one reports ready;
- with no slot free in time, the start exits 75 fast;
- fail-open without a state directory, without the extension, and with `PI_START_GATE=off`;
- the extension signals only the first `session_start` and hides its variable.
