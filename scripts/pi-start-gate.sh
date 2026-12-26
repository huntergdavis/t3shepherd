#!/bin/sh
# pi-start-gate (#599): T3's Pilot Pi binaryPath points here. Every Pi
# invocation that is not `--mode rpc` execs the real Pi launcher at once.
# For an RPC start (one per T3 provider session) it:
#  - waits up to PI_START_GATE_WAIT_S for one of PI_START_GATE_SLOTS flock
#    slots, so at most that many Pi sessions start at the same time; with no
#    free slot it exits 75 at once, so T3 fails the start fast;
#  - execs the real Pi in this same process (T3 keeps its PID and talks to
#    Pi's stdio directly; no proxy);
#  - leaves a watchdog that releases the slot when the t3-start-ready Pi
#    extension reports session_start, or Pi exits, and that stops a Pi still
#    not ready PI_START_GATE_READY_S after exec (SIGTERM, then SIGKILL), so
#    T3 sees Pi's stdout close and fails the run promptly.
# Fail-open: if the gate cannot work (no flock, no state directory, no fifo,
# no readiness extension), it execs Pi normally. It never reads, prints or
# stores the environment or any credential.
real=${PI_START_GATE_REAL:-$HOME/.pi/agent/bin/pi}

rpc=0
previous=
for argument in "$@"; do
  if [ "$previous" = "--mode" ] && [ "$argument" = "rpc" ]; then rpc=1; fi
  if [ "$argument" = "--mode=rpc" ]; then rpc=1; fi
  previous=$argument
done
if [ "$rpc" != 1 ] || [ "${PI_START_GATE:-on}" = off ]; then exec "$real" "$@"; fi

slots=${PI_START_GATE_SLOTS:-2}
wait_s=${PI_START_GATE_WAIT_S:-30}
ready_s=${PI_START_GATE_READY_S:-75}
grace_s=${PI_START_GATE_KILL_GRACE_S:-5}
dir=${PI_START_GATE_DIR:-${XDG_RUNTIME_DIR:-/tmp}/pi-start-gate-$(id -u)}
extension=${PI_START_GATE_EXTENSION:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/t3-start-ready.js}

command -v flock >/dev/null 2>&1 || exec "$real" "$@"
(umask 077 && mkdir -p "$dir") 2>/dev/null
[ -d "$dir" ] && [ -w "$dir" ] && [ ! -L "$dir" ] || exec "$real" "$@"
fifo=$dir/fifo.$$
ready=$dir/ready.$$
rm -f "$fifo" "$ready"
mkfifo -m 600 "$fifo" 2>/dev/null || exec "$real" "$@"
# Without the readiness extension Pi can never report ready: hold the slot
# until the deadline but never stop Pi.
watch=1
[ -f "$extension" ] || watch=0

log() { printf '%s pid=%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$pi_pid" "$1" >> "$dir/gate.log" 2>/dev/null; }
now() { date +%s; }
pi_pid=$$

(
  answered=0
  answer() { [ "$answered" = 1 ] || { answered=1; printf '%s\n' "$1" > "$fifo"; }; }
  trap 'answer error' EXIT
  acquired=
  end=$(( $(now) + wait_s ))
  while :; do
    slot=1
    while [ "$slot" -le "$slots" ]; do
      if exec 9>>"$dir/slot.$slot" && flock -n 9; then acquired=$slot; break 2; fi
      exec 9>&-
      slot=$((slot + 1))
    done
    [ "$(now)" -ge "$end" ] && break
    sleep 0.2
  done
  if [ -z "$acquired" ]; then log "busy: no start slot within ${wait_s}s"; answer busy; exit 0; fi
  answer go
  start=$(now)
  while kill -0 "$pi_pid" 2>/dev/null; do
    if [ -e "$ready" ]; then rm -f "$ready"; exit 0; fi
    if [ $(( $(now) - start )) -ge "$ready_s" ]; then
      if [ "$watch" = 1 ]; then
        log "not ready after ${ready_s}s: stopping"
        kill -TERM "$pi_pid" 2>/dev/null
        waited=0
        while [ "$waited" -lt "$grace_s" ] && kill -0 "$pi_pid" 2>/dev/null; do sleep 1; waited=$((waited + 1)); done
        kill -0 "$pi_pid" 2>/dev/null && { log "still running after SIGTERM: SIGKILL"; kill -KILL "$pi_pid" 2>/dev/null; }
      fi
      rm -f "$ready"
      exit 0
    fi
    sleep 0.25
  done
  rm -f "$ready"
) </dev/null >/dev/null 2>&1 &

IFS= read -r decision < "$fifo"
rm -f "$fifo"
case $decision in
  go)
    PI_START_GATE_READY_FILE=$ready
    export PI_START_GATE_READY_FILE
    exec "$real" "$@" ;;
  busy)
    printf 'pi-start-gate: no Pi start slot free within %ss; failing this start.\n' "$wait_s" >&2
    exit 75 ;;
  *) exec "$real" "$@" ;;
esac
