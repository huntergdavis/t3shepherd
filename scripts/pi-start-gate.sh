#!/bin/sh
# pi-start-gate (#599): T3's Pilot Pi binaryPath points here. Every Pi
# invocation that is not a T3 session start execs the real Pi launcher at
# once, ungated.
# For a T3 session start (see below) it:
#  - waits for one of PI_START_GATE_SLOTS flock slots, so at most that many
#    Pi sessions start at the same time, for up to PI_START_GATE_WAIT_S (50)
#    seconds from its own start, inside T3's 60 s new_session limit; only
#    then it exits 75 ("start gate: no slot after Ns"), which T3 reports as
#    "pi process exited with code 75";
#  - adds `--extension <t3-start-ready.js>` (explicit, so it loads even with
#    T3's --no-extensions) and execs the real Pi in this same process (T3
#    keeps its PID and talks to Pi's stdio directly; no proxy);
#  - leaves a watchdog that releases the slot when that extension reports
#    Pi's first session_start (startup, before any RPC request), or Pi exits,
#    and that stops a Pi whose ready file never appeared within the ready
#    timeout (after ready the watchdog exits and never acts again) (SIGTERM, then SIGKILL), so T3 sees Pi's stdout close and fails
#    the run promptly. Every kill, slot refusal and readiness time is logged
#    (UTC time, pid, age; never the environment or arguments).
# Timers use the monotonic clock in milliseconds, so a deadline of N seconds
# acts between N and N+0.25 seconds after exec, never before.
# The ready timeout is PI_START_GATE_READY_S, else the number in the
# PI_START_GATE_CONF file, else 75; 0 disables stopping (slot cap only).
# Fail-open: if the gate cannot work (no flock, no state directory, no fifo,
# no readiness extension), it execs Pi normally.
real=${PI_START_GATE_REAL:-$HOME/.pi/agent/bin/pi}

# Only T3's own session starts are gated: `--mode rpc` together with the
# extension T3 adds to every provider session (`--extension
# .../pi-t3-mcp-extension.ts`). Anything else, including the owner typing
# `pi` in a terminal, execs the real Pi untouched.
rpc=0
t3=0
resume=0
previous=
for argument in "$@"; do
  case $previous in
    --mode) [ "$argument" = rpc ] && rpc=1 ;;
    --extension|-e) case $argument in */pi-t3-mcp-extension.ts) t3=1 ;; esac ;;
  esac
  case $argument in
    --mode=rpc) rpc=1 ;;
    --extension=*/pi-t3-mcp-extension.ts) t3=1 ;;
    --session|--session=*|--resume|-r|--continue|-c|--fork|--fork=*) resume=1 ;;
  esac
  previous=$argument
done
if [ "$rpc" != 1 ] || [ "$t3" != 1 ] || [ "${PI_START_GATE:-on}" = off ]; then exec "$real" "$@"; fi
# Milliseconds on the monotonic clock, read from /proc/uptime by the shell
# itself (10 ms resolution, no fork, immune to wall-clock steps); GNU date
# milliseconds only where /proc is missing.
now_ms() {
  if read -r up _ < /proc/uptime 2>/dev/null; then
    whole=${up%.*}
    frac=${up#*.}
    frac=${frac#0}
    echo $(( whole * 1000 + ${frac:-0} * 10 ))
  else
    date +%s%3N
  fi
}
gate_start=$(now_ms)

slots=${PI_START_GATE_SLOTS:-2}
wait_s=${PI_START_GATE_WAIT_S:-50}
grace_s=${PI_START_GATE_KILL_GRACE_S:-5}
state=${PI_START_GATE_STATE:-$HOME/.local/share/t3shepard/pi-start-gate}
conf=${PI_START_GATE_CONF:-$state/ready-seconds}
logfile=${PI_START_GATE_LOG:-$state/gate.log}
dir=${PI_START_GATE_DIR:-${XDG_RUNTIME_DIR:-/tmp}/pi-start-gate-$(id -u)}
extension=${PI_START_GATE_EXTENSION:-$state/t3-start-ready.js}
ready_s=${PI_START_GATE_READY_S:-}
if [ -z "$ready_s" ] && [ -f "$conf" ]; then IFS= read -r ready_s < "$conf" 2>/dev/null; fi
case $ready_s in ''|*[!0-9]*) ready_s=75 ;; esac

command -v flock >/dev/null 2>&1 || exec "$real" "$@"
(umask 077 && mkdir -p "$dir") 2>/dev/null
[ -d "$dir" ] && [ -w "$dir" ] && [ ! -L "$dir" ] || exec "$real" "$@"
fifo=$dir/fifo.$$
ready=$dir/ready.$$
rm -f "$fifo" "$ready"
mkfifo -m 600 "$fifo" 2>/dev/null || exec "$real" "$@"
# Hold the fifo open read-write: neither side's open or write can block, and
# the decision survives either side exiting first.
exec 7<>"$fifo" || exec "$real" "$@"
# Without the readiness extension Pi can never report ready: hold the slot
# until the timeout but never stop Pi. A timeout of 0 never stops Pi either,
# and neither does a start that opens an existing session (`--session`,
# `--resume`, `--continue`, `--fork`): loading a large old session can
# legitimately take long, so those starts get the slot cap only.
# The extension goes first, so it can never land after a bare `--`.
watch=1
if [ -f "$extension" ]; then set -- --extension "$extension" "$@"; else watch=0; fi
[ "$ready_s" -gt 0 ] || watch=0
[ "$resume" = 0 ] || watch=0

# One line per event, rotated at 256 KiB to one previous file.
log() {
  (
    umask 077
    mkdir -p "${logfile%/*}" || exit 0
    size=$(wc -c < "$logfile" 2>/dev/null || echo 0)
    [ "$size" -lt 262144 ] || mv -f "$logfile" "$logfile.1"
    printf '%s %s pid=%s age=%ss\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$pi_pid" "$2" >> "$logfile"
  ) 2>/dev/null
}
age() { echo $(( ($(now_ms) - $1) / 1000 )); }
pi_pid=$$

# The watchdog is double-forked: the intermediate subshell exits at once, so
# the watchdog is re-parented away from Pi and never lingers as a defunct
# child of it.
( (
  answered=0
  answer() { [ "$answered" = 1 ] || { answered=1; printf '%s\n' "$1" >&7; exec 7>&-; }; }
  trap 'answer error' EXIT
  acquired=
  # The slot wait counts against T3's 60 s new_session limit, which starts
  # with this process: wait at most wait_s from the gate's own start.
  end=$(( gate_start + wait_s * 1000 ))
  while :; do
    slot=1
    while [ "$slot" -le "$slots" ]; do
      if exec 9>>"$dir/slot.$slot" && flock -n 9; then acquired=$slot; break 2; fi
      exec 9>&-
      slot=$((slot + 1))
    done
    [ "$(now_ms)" -ge "$end" ] && break
    # A gate killed while waiting never takes a slot.
    kill -0 "$pi_pid" 2>/dev/null || exit 0
    sleep 0.2
  done
  if [ -z "$acquired" ]; then log "no-slot exit=75" "$(age "$gate_start")"; answer busy; exit 0; fi
  answer go
  start=$(now_ms)
  hold=$ready_s
  [ "$hold" -gt 0 ] || hold=75
  hold_ms=$(( hold * 1000 ))
  while kill -0 "$pi_pid" 2>/dev/null; do
    if [ -e "$ready" ]; then rm -f "$ready"; log ready "$(age "$start")"; exit 0; fi
    if [ $(( $(now_ms) - start )) -ge "$hold_ms" ]; then
      # Stop only a Pi whose ready file never appeared (checked once more here).
      if [ "$watch" = 1 ] && [ ! -e "$ready" ]; then
        log "kill: not ready, SIGTERM" "$(age "$start")"
        kill -TERM "$pi_pid" 2>/dev/null
        waited=0
        while [ "$waited" -lt "$grace_s" ] && kill -0 "$pi_pid" 2>/dev/null; do sleep 1; waited=$((waited + 1)); done
        if kill -0 "$pi_pid" 2>/dev/null; then
          log "kill: still running, SIGKILL" "$(age "$start")"
          kill -KILL "$pi_pid" 2>/dev/null
        fi
      else
        log "slot released at timeout without readiness (not stopped)" "$(age "$start")"
      fi
      rm -f "$ready"
      exit 0
    fi
    sleep 0.25
  done
  rm -f "$ready"
) </dev/null >/dev/null 2>&1 & )

IFS= read -r decision <&7
exec 7<&-
rm -f "$fifo"
case $decision in
  go)
    PI_START_GATE_READY_FILE=$ready
    export PI_START_GATE_READY_FILE
    exec "$real" "$@" ;;
  busy)
    printf 'start gate: no slot after %ss (exit 75)\n' "$(age "$gate_start")" >&2
    exit 75 ;;
  *) exec "$real" "$@" ;;
esac
