# Pi start gate (#599)

T3 0.1.17 starts Pilot Pi from the `binaryPath` in its settings (`providerInstances.pilot-pi.config.binaryPath = /home/hunter/.local/bin/pi`) and sends `new_session` with a 60 s limit. Under host load, Pi starts passed that limit in bursts. Failed starts stayed in `starting` for minutes, and many starts at once fed the load that caused them. T3 is a compiled binary and is not patched. This gate works entirely outside it, applies to new Pi sessions only, and needs no T3 restart.

## What it does

`scripts/pi-start-gate.sh` replaces what `~/.local/bin/pi` points to.

- **Only T3 session starts are gated.** A start is gated only when it has `--mode rpc` together with an `--extension` (or `-e`) whose path ends in `/pi-t3-mcp-extension.ts`, the extension T3 0.1.17 adds to every provider session (`buildPiRpcLaunch`). Everything else execs the real launcher `~/.pi/agent/bin/pi` at once, untouched, with no gate state:
  - the owner typing `pi` in a terminal, `pi update`, `--version`, `-p`;
  - other RPC clients;
  - T3's extension-less RPC starts (prompt suggestions with `--no-extensions`).
  The environment is never read for this, and never logged.
- **At most two concurrent starts.** A T3 start waits for one of two `flock` slots (`$XDG_RUNTIME_DIR/pi-start-gate-<uid>/slot.N`) for as long as T3's 60 s `new_session` limit allows, leaving a margin: up to **50 s from the gate's own start**, since the wait counts against T3's limit.
  - Only then does it exit **75**, with `start gate: no slot after <N>s (exit 75)` on stderr.
  - T3 0.1.17 reports this as `Pi RPC new_session failed: pi process exited with code 75.` (`describePiStdoutClosure` in its bundle). T3 logs only the stderr length, so the exit code is the key.
- **Readiness extension, same process.** With a slot, the gate puts `--extension <state>/t3-start-ready.js` *first* in the arguments, so it can never fall after a bare `--`, which Pi would read as messages. It then `exec`s the real Pi in the same process.
  - The explicit `-e` loads even under T3's `--no-extensions`: Pi docs say "Explicit `-e` paths still load". It is not installed among Pi's auto-discovered extensions.
  - T3 keeps the PID it started and talks to Pi's stdio directly: no proxy, nothing in the RPC path.
- **Watchdog.** The watchdog is double-forked: it is re-parented away from Pi and never lingers as a defunct child of Pi. The gate and the watchdog share the decision fifo through a read-write descriptor, so neither side's open or write can block. A gate killed while it waits for a slot never takes one: the watchdog checks the gate is alive on every poll, and releases at once a slot it took for a gate that is gone. The watchdog releases the slot when Pi reports ready or exits. **The deadline ends at ready:**
  - once the ready file appears, the watchdog logs `ready` and exits, and never acts on that Pi again;
  - long work after startup, including a long `switch_session` resume of an old session, is never touched;
  - a start that opens an existing session at launch (`--session`, `--resume`, `--continue`, `--fork`) is never stopped, because loading a large old session can legitimately take long. Those starts get the slot cap only, and their slot is released at the deadline if Pi is not ready;
  - timers use the monotonic clock (`/proc/uptime`, read without forking) in milliseconds, so a deadline of N s never acts before N s after exec.
  - It stops Pi (SIGTERM, then SIGKILL 5 s later) only when the ready file never appeared within the ready timeout, checked once more just before the kill. The default timeout is 75 s; see Settings.
  - T3's RPC request races Pi's stdout closing, so a stopped Pi fails the run at once.
  - Readiness has one channel, the file. Pi's stdout goes straight to T3, so the gate cannot see Pi's output; "no ready" means the ready file never appeared.
- **Readiness signal.** `extensions/t3-start-ready.js` creates the ready file on the first `session_start`. It removes `PI_START_GATE_READY_FILE` from Pi's environment at load, so tool and shell children never see it.
- **Log.** Every kill, every no-slot exit and every readiness time is written to `~/.local/share/t3shepard/pi-start-gate/gate.log`, rotated at 256 KiB to `gate.log.1`.
  - Line format: `<UTC time> <event> pid=<pid> age=<s>s`.
  - Never the environment or arguments.
- **Fail-open.** In each of these cases the gate execs Pi normally and nothing is blocked or stopped:
  - no `flock`;
  - no usable private run directory, or no fifo;
  - the watchdog fails before answering;
  - `PI_START_GATE=off`.

  If the extension file is missing, the gate still limits concurrent starts but never stops Pi; the slot is released at the timeout.

### Readiness proof (real Pi 1.11.0, nice 10, no T3)

- **Real agent directory**, with T3's `--extension .../pi-t3-mcp-extension.ts`, the readiness extension and a probe extension, at 2026-12-26T01:37:43Z with load about 12:
  - `session_start` fired at startup, before any request: `startup@9.5s`;
  - the ready file appeared at 9.6 s;
  - `new_session` succeeded at 13.8 s (`new@13.6s`), and so did a second one (`new@15.9s`);
  - `switch_session` to the first session file succeeded at 20.0 s (`resume@19.8s`).
- **Through the gate itself** (test state directory, real launcher, `--no-session --offline --no-extensions` plus an explicit readiness extension), at 01:40:41Z: `ready pid=… age=11s`, and `new_session` succeeded at 11.4 s.

Every T3 RPC start passes the startup `session_start`, so readiness does not depend on which lifecycle request T3 sends first.

### What T3 already does

In 0.1.17 the bundle's `PiRpc.terminatePiProcess` sends SIGTERM, then SIGKILL after 20 s. T3 therefore already stops a Pi it timed out. The gate adds two things:
- a kill independent of T3's timer, for a start T3 is still waiting on;
- the concurrency cap.

Runs 325/326 sat in `starting` for 4m40. That cause is not established: those traces have rotated, and current failed starts end at 60–77 s.

Why a readiness file and not a stdio proxy? The first stdout line is not a readiness signal, because Pi can emit extension events before it is ready. A proxy would keep a second node process in every RPC message for the life of each Pi.

### Boundary and load evidence

- **Default 75 s deadline, fake Pi ready 74 s or 76 s after exec** (sleep-based, measured from `/proc` exec time), at 2026-12-26T01:56:18Z:
  - the 74 s Pi logged `ready … age=73s` and was still running at 95 s;
  - the 76 s Pi was stopped at 75.5 s (`kill: not ready, SIGTERM … age=75s`).
- **`scripts/pi-start-gate-harness.mjs`:** five simultaneous fake starts, each burning a fixed amount of CPU before ready. All five are pinned to one core at nice 19 to emulate contention cheaply. Success means ready within 60 s.

  | CPU per start | Without gate | With gate (2 slots, 50 s wait) |
  |---|---|---|
  | 10 s (2026-12-26T01:48:26Z) | 5/5 (all at ~53 s) | 5/5 (20, 20, 41, 41, 51 s) |
  | 14 s (01:50:20Z) | **0/5** (all time out together) | **2/5** (50, 50 s; then two timeouts and one `no slot after 50s`) |

  Without the gate, every start shares the CPU and all of them finish late together. With the gate, the first starts finish early. The gate never did worse in these runs and did better under overload.

Trade-off: slot waiting counts against T3's 60 s limit, so waits end at 50 s from the gate's start. A start that waited long has less time left to start.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `PI_START_GATE_READY_S`, else the number in `~/.local/share/t3shepard/pi-start-gate/ready-seconds` (`PI_START_GATE_CONF`) | 75 | Stop a Pi whose ready file never appeared after this many seconds; `0` never stops (slot cap only). Edit the file to change it; no code change or restart. |
| `PI_START_GATE_SLOTS` | 2 | Concurrent RPC starts |
| `PI_START_GATE_WAIT_S` | 50 | Longest wait for a slot, counted from the gate's start, before exit 75 |
| `PI_START_GATE_KILL_GRACE_S` | 5 | SIGTERM to SIGKILL |
| `PI_START_GATE` | on | `off` bypasses the gate |

## Install (VP, only after the first review passes)

```sh
install -d -m 700 ~/.local/share/t3shepard/pi-start-gate
install -m 600 extensions/t3-start-ready.js ~/.local/share/t3shepard/pi-start-gate/t3-start-ready.js
install -m 700 scripts/pi-start-gate.sh ~/.local/share/t3shepard/bin/pi-start-gate
ln -sfn ../share/t3shepard/bin/pi-start-gate ~/.local/bin/pi
```

New Pi sessions use the gate from then on. Running sessions and T3 itself are untouched; no restart is needed.

`pi update` survives this. I re-verified this read-only against Pi 1.11.0 `dist/package-manager-cli.js`. `runManagedSelfUpdate` writes only under the managed root `~/.pi/agent/install`: `staging/`, `releases/<version>` and `current-version`, plus the release launcher's shebang. It never writes `~/.local/bin/pi` or `~/.pi/agent/bin/pi`. The gate execs `~/.pi/agent/bin/pi` by absolute path, and that launcher follows `current-version`, so an update changes only which Pi release runs.

Check after any `pi update` or Pi reinstall: a fresh *installer* run could recreate the symlink. Add this one-line check to the hourly check:

```sh
sh ~/workspace/t3shepard/scripts/pi-start-gate-check.sh   # "pi-start-gate: OK …" (exit 0) or "ALERT …" (exit 1)
```

It reports `ALERT` when `~/.local/bin/pi` no longer resolves to the gate, or when the readiness extension is missing. It reads only paths.

## Rollback

One line restores the old binaryPath target:

```sh
ln -sfn ../../.pi/agent/bin/pi ~/.local/bin/pi
```

To keep the gate but stop all kills, write `0` to `ready-seconds`.

## Retry of failed starts (#599 part 2)

Existing paths, checked before inventing anything:

- **`t3` CLI (0.1.17).** It has `thread list/start/send/show/configure`, `workflow`, `trace`, `mcp` and others. There is no command to run a scheduled task now or to retry a run. `t3 thread send` would add a duplicate message, and the run could execute twice if the first start succeeded late.
- **T3 MCP tools** (`run_scheduled_task_now`, `t3_thread_send`). Agents in T3 threads already hold the authority to call them. A host-side watcher would need its own MCP connection, i.e. a new credential. That is not created here.
- **"Registered lane run failed" events.** Coordinators already receive them.

The available path that needs no credential is procedural. When a coordinator receives a lane- or scheduled-run failure whose error is `Pi RPC new_session failed: timed out after 60000ms` or `pi process exited with code 75` (the gate's no-slot exit), it retries once:
- `run_scheduled_task_now` for a scheduled task;
- re-dispatch for a lane job;
- the run id is recorded, so there is at most one retry per run, and never a retry of a retry.

For an automatic retry, T3 must change. In the turn-start service, when `loadFromProvider` fails with `PiRpcTimeoutError`, or with `PiRpcError` from the child's stdout closing, on `new_session` or `switch_session`, it should retry the start once after about 30 s for runs from a scheduled task or a queued message, and record the attempt on the run; a second failure fails normally. An alternative is a CLI operation "retry run `<runId>`" under T3's existing local auth.

## Tests

`nice -n 10 node --test --test-concurrency=1 test/pi-start-gate.test.mjs` runs offline with a fake Pi (14 tests):

- non-RPC passthrough keeps arguments, exit code and PID;
- an RPC start keeps PID and stdio, and a ready Pi outlives the deadline;
- a never-ready start is stopped, and its stdout closes at the deadline;
- a SIGTERM-ignoring start is killed after the grace period;
- with three simultaneous starts and two slots, the third starts only after one reports ready;
- with no slot free in time, the start exits 75 with `start gate: no slot after Ns`;
- the deadline ends at ready: a Pi ready before the deadline is never stopped and frees its slot, and one not ready is stopped (scaled to 10 s);
- only T3 session starts are gated (the discriminator); a terminal `pi`, bare RPC, suggestion starts and look-alike paths run untouched;
- a `--session` start is never stopped, only slot-capped;
- a gate killed while waiting for a slot never holds one;
- the watchdog leaves no defunct child under Pi;
- `pi-start-gate-check.sh` reports OK or ALERT;
- the ready timeout comes from the conf file, and `0` never stops Pi;
- fail-open without a run directory, without the extension, and with `PI_START_GATE=off`;
- every kill, no-slot exit and readiness time is logged;
- the extension signals only the first `session_start` and hides its variable.
