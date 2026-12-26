#!/bin/sh
# pi-start-gate (#599): T3's Pilot Pi binaryPath points here. Every Pi
# invocation that is not `--mode rpc` execs the real Pi launcher at once.
# For an RPC start (one per T3 provider session) it:
#  - waits up to PI_START_GATE_WAIT_S for one of PI_START_GATE_SLOTS flock
#    slots, so at most that many Pi sessions start at the same time; with no
#    free slot it exits 75 at once ("start gate: no slot"), which T3 reports
#    as "pi process exited with code 75";
#  - adds `--extension <t3-start-ready.js>` (explicit, so it loads even with
#    T3's --no-extensions) and execs the real Pi in this same process (T3
#    keeps its PID and talks to Pi's stdio directly; no proxy);
#  - leaves a watchdog that releases the slot when that extension reports
#    Pi's first session_start (startup, before any RPC request), or Pi exits,
#    and that stops a Pi whose ready file never appeared within the ready
#    timeout (SIGTERM, then SIGKILL), so T3 sees Pi's stdout close and fails
#    the run promptly. Every kill, slot refusal and readiness time is logged
#    (UTC time, pid, age; never the environment or arguments).
# The ready timeout is PI_START_GATE_READY_S, else the number in the
# PI_START_GATE_CONF file, else 75; 0 disables stopping (slot cap only).
# Fail-open: if the gate cannot work (no flock, no state directory, no fifo,
# no readiness extension), it execs Pi normally.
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
# Without the readiness extension Pi can never report ready: hold the slot
# until the timeout but never stop Pi. A timeout of 0 never stops Pi either.
watch=1
if [ -f "$extension" ]; then set -- "$@" --extension "$extension"; else watch=0; fi
[ "$ready_s" -gt 0 ] || watch=0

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
now() { date +%s; }
pi_pid=$$

(
  answered=0
  answer() { [ "$answered" = 1 ] || { answered=1; printf '%s\n' "$1" > "$fifo"; }; }
  trap 'answer error' EXIT
  acquired=
  queued=$(now)
  end=$(( queued + wait_s ))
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
  if [ -z "$acquired" ]; then log "no-slot wait=${wait_s}s exit=75" "$(( $(now) - queued ))"; answer busy; exit 0; fi
  answer go
  start=$(now)
  hold=$ready_s
  [ "$hold" -gt 0 ] || hold=75
  while kill -0 "$pi_pid" 2>/dev/null; do
    if [ -e "$ready" ]; then rm -f "$ready"; log ready "$(( $(now) - start ))"; exit 0; fi
    if [ $(( $(now) - start )) -ge "$hold" ]; then
      # Stop only a Pi whose ready file never appeared (checked once more here).
      if [ "$watch" = 1 ] && [ ! -e "$ready" ]; then
        log "kill: not ready, SIGTERM" "$(( $(now) - start ))"
        kill -TERM "$pi_pid" 2>/dev/null
        waited=0
        while [ "$waited" -lt "$grace_s" ] && kill -0 "$pi_pid" 2>/dev/null; do sleep 1; waited=$((waited + 1)); done
        if kill -0 "$pi_pid" 2>/dev/null; then
          log "kill: still running, SIGKILL" "$(( $(now) - start ))"
          kill -KILL "$pi_pid" 2>/dev/null
        fi
      else
        log "slot released at timeout without readiness (not stopped)" "$(( $(now) - start ))"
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
    printf 'start gate: no slot free within %ss (exit 75)\n' "$wait_s" >&2
    exit 75 ;;
  *) exec "$real" "$@" ;;
esac
