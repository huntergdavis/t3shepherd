# Pi start gate (#599)

T3 0.1.17 starts Pilot Pi from `providerInstances.pilot-pi.config.binaryPath` and gives `new_session` 60 s. Under host load, Pi starts passed that limit in bursts, and failed starts stayed visible as `starting` for minutes. T3 is a compiled binary and is not patched. This gate runs outside it and affects new Pi sessions only.

## Conclusions first

- **The kill is a backstop cleanup, not a rescue.** T3 itself gives up at 60 s and stops Pi: `PiRpc.terminatePiProcess` in the 0.1.17 bundle sends SIGTERM, then SIGKILL 20 s later. The gate stops a fresh start whose readiness hook never fired 75 s after exec. That only matters if T3's own cleanup did not happen. It cannot make a slow start succeed.
- **The concurrency cap does not beat "no cap" on this host.** It is therefore off by default (`PI_START_GATE_SLOTS=0`). It is still configurable, for a host where Pi starts are most of the CPU load; see "Cap: measured and modelled" below.
- **The readiness log is the lasting value.** Every gated start's time to ready, and every kill, goes to `gate.log`. Start-time trends become visible without reading T3 traces.
- **Why runs 325/326 sat in `starting` for ~4m40 is not established.** Their traces had rotated, and current failed starts end at 60–77 s. Nothing here claims to fix that.

If the owner prefers, ship only the readiness log and the backstop kill: that is the default configuration.

## What it does

`scripts/pi-start-gate.sh`:

- **Gates only T3 provider-session starts:** `--mode rpc` with `--extension`/`-e` ending in `/pi-t3-mcp-extension.ts` **and** the same path in `T3_PI_MCP_EXTENSION_PATH`.
  - T3 0.1.17 `buildPiRpcLaunch` sets both: `[T3_PI_MCP_EXTENSION_PATH]: extensionPath`. The value is compared, never logged.
  - Everything else execs the real launcher at once, untouched, with no gate state: the owner's terminal `pi`, a human `pi --mode rpc` naming the same extension, `pi update`, `-p`, and T3's extension-less starts (prompt suggestions).
- **Requires a verified readiness hook.** `t3-start-ready.js` must be installed in the state directory, and `hook-verified` must hold the running Pi version (`~/.pi/agent/install/current-version`). `scripts/pi-start-gate-verify.sh` writes it after one real Pi start proves the hook fires.
  - A missing hook, an unverified one, or a hook verified for an older Pi version bypasses the gate entirely: no cap, no kill, a `bypass` log line.
  - A Pi upgrade therefore turns the gate off until the hook is re-verified.
- **Requires private directories.** The state and run directories must be owned by this user, mode 0700, and not a symlink. Otherwise the gate execs Pi ungated.
- **Optional cap** (`PI_START_GATE_SLOTS`, default 0 = off). A start waits for one of N `flock` slots, for up to 50 s from the gate's own start on the monotonic clock, inside T3's 60 s limit. Then it exits 75 with `start gate: no slot after Ns (exit 75)`. T3 reports that as `pi process exited with code 75`.
  - The gate takes the lock and hands it to the watchdog. It closes its own copy before exec, so Pi never holds it.
  - A `flock` error other than "busy" execs Pi ungated.
  - A gate killed while waiting holds nothing: the lock dies with it.
- **Execs Pi in the same process,** with `--extension <hook>` prepended, so it never lands after a bare `--`. T3 keeps its PID and Pi's own stdin, stdout and stderr; there is no proxy.
- **Double-forked watchdog,** so it is never a defunct child of Pi.
  - It logs `ready` when the hook claims readiness on Pi's first `session_start`.
  - For a fresh start that never became ready within the timeout (default 75 s from just before exec; `PI_START_GATE_READY_S` or the `ready-seconds` file; `0` = never), it sends SIGTERM, then SIGKILL after 5 s.
  - **Atomic decision:** the hook and the watchdog's timeout both `mkdir` the same claim directory, so exactly one wins. A late hook does nothing, and the watchdog acts only if it won.
  - **Lifetime-stable target:** every signal is preceded by checking that the PID still has the `/proc` start time recorded at launch, so a reused PID is never signalled.
  - Starts that open an existing session (`--session`, `--resume`, `--continue`, `--fork`) are never stopped, only capped.
- **Log:** `~/.local/share/t3shepard/pi-start-gate/gate.log`, rotated at 256 KiB to `.1`. Each line is `<UTC time> <event> pid=<pid> age=<s>s`. Never the environment or arguments.

## Evidence

Real Pi 1.11.0, nice 10, no T3 involved.

- **Readiness fires early on every T3 launch form.** With the real agent dir, T3's `pi-t3-mcp-extension.ts` and the hook, at 2026-12-26T01:37:43Z:
  - `session_start` at startup, `startup@9.5s`, before any request;
  - then `new_session` (`new@13.6s`), another `new_session` (`new@15.9s`) and `switch_session` (`resume@19.8s`) all succeeded.
- **Worst real cold resume.** `--session` with a copy of the largest local session (90 MiB), plus T3's extension, at 02:36:20Z with load about 16: `startup@6.7s`, `get_state` answered at 7.0 s. That is far under the 75 s limit, and `--session` starts are exempt from the kill anyway.
- **Hook verification.** `pi-start-gate-verify.sh` against Pi 1.11.0 at 02:35:53Z: "hook verified for Pi 1.11.0 (ready after ~2 s)".
- **Defaults, fake Pi.**
  - Sleep-based fake ready 74 s vs 76 s after exec, at 01:56:18Z: the 74 s Pi kept running past 95 s; the 76 s Pi was stopped at 75.5 s.
  - A SIGTERM-deaf fake was SIGKILLed at 81.7 s.
  - These were measured with an earlier head. The timer is now monotonic and the decision atomic; the test suite covers the same boundary scaled to 10 s.

## Cap: measured and modelled

`scripts/pi-start-gate-harness.mjs` uses real CPU: 5 simultaneous fakes pinned to one core, ready within 60 s:

| CPU per start | No cap | Cap 2 |
|---|---|---|
| 10 s | 5/5 | 5/5 |
| 14 s | 0/5 | 2/5 |

`scripts/pi-start-gate-sim.mjs` is pure arithmetic, so it costs no CPU. It counts ready within 60 s; waiters give up at 50 s. "share" is processor sharing on 8 cores with background load; "additive" is review Sol's model.

| Scenario | No cap | Cap 2 | Cap 3 | Cap 4 |
|---|---|---|---|---|
| share: 5 starts, 8 s CPU, bg 4 (low) | 5/5 | 5/5 | 5/5 | 5/5 |
| share: 5 starts, 8 s CPU, bg 20 (today's load) | 5/5 | 4/5 | 5/5 | 5/5 |
| share: 10 starts, 8 s CPU, bg 30 (burst) | 10/10 | 2/10 | 3/10 | 4/10 |
| share: 10 starts, 25 s CPU, bg 20 (old bundle) | 0/10 | 0/10 | 0/10 | 0/10 |
| share: 5 starts, 14 s CPU, 1 core, bg 0 (harness) | 0/5 | 4/5 | 3/5 | 4/5 |
| additive: 5 starts, 23 s + 4 s (Sol) | 5/5 | 4/5 | 5/5 | 5/5 |
| additive: 5 starts, 10 s + 4 s | 5/5 | 5/5 | 5/5 | 5/5 |
| additive: 10 starts, 23 s + 4 s | 10/10 | 4/10 | 6/10 | 7/10 |

A cap only helps when Pi starts are most of the CPU demand: the one-core harness. On this 8-core host with a background load of 15–30, Pi starts are a small share of the CPU. Capping them barely speeds the admitted starts, while queued starts lose their 60 s. Hence the default is no cap. The real fix for start time was making each start cheaper, through the prebuilt pi-antigravity bundle.

## Install (VP, only after review)

Preferred is a **T3-only path**, so the owner's shared `pi` launcher stays untouched. Set `providerInstances.pilot-pi.config.binaryPath` to `/home/hunter/.local/share/t3shepard/bin/pi-start-gate`.
- Whether T3 0.1.17 picks a changed `binaryPath` up for new sessions without a restart is not established. Read-only evidence is that it streams provider settings (`streamSettings`, `haveProviderSnapshotSettingsChanged`), but use the planned restart to be sure.
- The discriminator also makes the shared-launcher route safe: point `~/.local/bin/pi` at the gate instead. Human invocations still pass straight through.

```sh
install -d -m 700 ~/.local/share/t3shepard/pi-start-gate
install -m 600 extensions/t3-start-ready.js ~/.local/share/t3shepard/pi-start-gate/t3-start-ready.js
install -m 700 scripts/pi-start-gate.sh ~/.local/share/t3shepard/bin/pi-start-gate
sh scripts/pi-start-gate-verify.sh          # one real Pi start; writes hook-verified
# then EITHER set binaryPath to ~/.local/share/t3shepard/bin/pi-start-gate (preferred)
# OR: ln -sfn ../share/t3shepard/bin/pi-start-gate ~/.local/bin/pi
```

**Pi upgrades.** Managed `pi update` stages and activates a release inside `~/.pi/agent/install` only: `staging/`, `releases/<version>`, `current-version`. `~/.pi/agent/bin/pi` reads `current-version`. Neither that launcher nor `~/.local/bin/pi` is rewritten. Because the hook is verified per Pi version, the gate bypasses itself after an upgrade until `pi-start-gate-verify.sh` is run again. A Pi *installer* run could re-point `~/.local/bin/pi`.

**Hourly check line:**

```sh
sh ~/workspace/t3shepard/scripts/pi-start-gate-check.sh   # "OK …" (exit 0) or "ALERT …" (exit 1)
```

It reports ALERT when the link no longer resolves to the gate, the hook is missing, or the hook is not verified for the running Pi version. It reads only paths and version files.

## Rollback

One command restores the old target:
- if `binaryPath` was changed: set it back to `/home/hunter/.local/bin/pi`;
- if the shared link was changed: `ln -sfn ../../.pi/agent/bin/pi ~/.local/bin/pi`.

To keep the gate but disable kills, write `0` to `ready-seconds`.

## Retry of failed starts (#599 part 2)

Accepted by the VP as "gate alone". The coordinator files the T3 issue: retry a start once after `new_session` times out or the child exits, for scheduled and queued runs. A host watcher would need a new credential, and none is created.

## Tests

`nice -n 10 node --test --test-concurrency=1 test/pi-start-gate.test.mjs` runs offline. It uses a fake Pi (explicit `.cjs` behind a sh shim) in fresh `os.tmpdir()` directories, so the repo's `"type": "module"` never applies. 12 tests:

- **Discriminator:**
  - human RPC, environment and argument mismatch, suggestion starts and look-alike paths stay untouched;
  - the `-e` and `=` forms are gated;
  - the hook is prepended.
- **Gated start:**
  - PID, stdin, stdout and stderr are kept, and readiness is logged;
  - a ready Pi is never stopped;
  - with the hook missing, unverified or verified for another Pi version, the gate is bypassed: no cap, no kill.
- **Kill and deadline:**
  - a never-ready start is stopped at its deadline, and a SIGTERM-deaf one gets SIGKILL;
  - the scaled ready boundary (ready at 9 s survives a 10 s deadline, ready at 11 s is stopped);
  - ready at the deadline: exactly one of "ready" and "kill" for each Pi, and a killed Pi never won the claim;
  - resume starts are never stopped.
- **Settings:** the conf file timeout, `0` never stops, and non-numeric settings fall back to defaults.
- **Optional cap:** with three starts and two slots, the third waits for a ready slot; no slot ends in exit 75 with the message.
- **Fail-open:** a `flock` error, a 0755 state directory, a symlinked run directory, and `PI_START_GATE=off`.
- **Cleanup:**
  - a gate killed mid-wait, or a crash before exec, leaves no slot, helper or stale claim;
  - the watchdog is not Pi's child.
- **Hook unit:** claims once, atomically, and hides its variable.
- **Check script:** OK, a Pi upgrade gives ALERT, and a moved link gives ALERT.

Timing assertions run from the configured limit − 1 s to the limit + 5 s, on the monotonic clock.
