#!/bin/sh
# pi-start-gate (#599). T3's Pilot Pi binaryPath points here, either directly
# (preferred: a T3-only path) or through ~/.local/bin/pi. Every invocation
# that is not a T3 provider-session start execs the real Pi launcher at once,
# untouched. A T3 start is `--mode rpc` with `--extension <path>` ending in
# /pi-t3-mcp-extension.ts AND the same path in T3_PI_MCP_EXTENSION_PATH (T3
# 0.1.17 buildPiRpcLaunch sets both; the value is compared, never logged).
#
# For a T3 start, when the readiness hook is installed and verified for the
# running Pi version (otherwise the gate is bypassed entirely):
#  - optional cap (PI_START_GATE_SLOTS, default 0 = no cap): wait for one of
#    N flock slots up to PI_START_GATE_WAIT_S (50) seconds from the gate's
#    own start, inside T3's 60 s new_session limit; then exit 75 with
#    "start gate: no slot after Ns". The slot is held by the watchdog, never
#    by Pi, and released at ready, at Pi's exit or at the deadline;
#  - prepend `--extension <hook>` and exec the real Pi in this same process
#    (T3 keeps its PID and Pi's stdio; no proxy);
#  - a double-forked watchdog logs Pi's readiness time (the hook's first
#    session_start) and, for a fresh start (not --session/--resume/--continue/
#    --fork) that never became ready within the ready timeout, stops it:
#    SIGTERM, then SIGKILL. "Ready" and "timeout" claim the same directory
#    with mkdir, so exactly one wins; signals go only to the same process
#    (its /proc start time is checked before each signal). T3 itself gives
#    up at 60 s and stops Pi (SIGTERM, SIGKILL 20 s later), so this kill is
#    a backstop cleanup, not a rescue.
# Ready timeout: PI_START_GATE_READY_S, else the number in PI_START_GATE_CONF
# (default <state>/ready-seconds), else 75; 0 = never stop. Timers use the
# monotonic clock in milliseconds. Fail-open: any gate problem execs Pi.
real=${PI_START_GATE_REAL:-$HOME/.pi/agent/bin/pi}

rpc=0
t3arg=
resume=0
previous=
for argument in "$@"; do
  case $previous in
    --mode) [ "$argument" = rpc ] && rpc=1 ;;
    --extension|-e) case $argument in */pi-t3-mcp-extension.ts) t3arg=$argument ;; esac ;;
  esac
  case $argument in
    --mode=rpc) rpc=1 ;;
    --extension=*/pi-t3-mcp-extension.ts) t3arg=${argument#--extension=} ;;
    --session|--session=*|--resume|-r|--continue|-c|--fork|--fork=*) resume=1 ;;
  esac
  previous=$argument
done
if [ "$rpc" != 1 ] || [ -z "$t3arg" ] || [ "${T3_PI_MCP_EXTENSION_PATH:-}" != "$t3arg" ] ||
   [ "${PI_START_GATE:-on}" = off ]; then
  exec "$real" "$@"
fi

# Monotonic milliseconds from /proc/uptime, read by the shell (no fork).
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
number() { case $1 in ''|*[!0-9]*) echo "$2" ;; *) echo "$1" ;; esac; }

state=${PI_START_GATE_STATE:-$HOME/.local/share/t3shepard/pi-start-gate}
rundir=${PI_START_GATE_DIR:-${XDG_RUNTIME_DIR:-/tmp}/pi-start-gate-$(id -u)}
hook=$state/t3-start-ready.js
logfile=$state/gate.log
slots=$(number "${PI_START_GATE_SLOTS:-}" 0)
wait_s=$(number "${PI_START_GATE_WAIT_S:-}" 50)
grace_s=$(number "${PI_START_GATE_KILL_GRACE_S:-}" 5)
ready_s=${PI_START_GATE_READY_S:-}
conf=${PI_START_GATE_CONF:-$state/ready-seconds}
if [ -z "$ready_s" ] && [ -f "$conf" ]; then IFS= read -r ready_s < "$conf" 2>/dev/null; fi
ready_s=$(number "$ready_s" 75)

# Private directories only: owned by this user, mode 0700, not a symlink.
private() { [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%u %a' "$1" 2>/dev/null)" = "$(id -u) 700" ]; }
private "$state" || exec "$real" "$@"
(umask 077 && mkdir -p "$rundir") 2>/dev/null
private "$rundir" || exec "$real" "$@"

log() {
  (
    umask 077
    size=$(wc -c < "$logfile" 2>/dev/null || echo 0)
    [ "$size" -lt 262144 ] || mv -f "$logfile" "$logfile.1"
    printf '%s %s pid=%s age=%ss\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$pi_pid" "$2" >> "$logfile"
  ) 2>/dev/null
}
age() { echo $(( ($(now_ms) - $1) / 1000 )); }
pi_pid=$$

# The hook must be installed and verified (scripts/pi-start-gate-verify.sh)
# for the Pi version that will run; otherwise bypass: no cap, no kill.
pi_version=
IFS= read -r pi_version < "${PI_START_GATE_PI_ROOT:-$HOME/.pi/agent/install}/current-version" 2>/dev/null
verified=
IFS= read -r verified < "$state/hook-verified" 2>/dev/null
if [ ! -f "$hook" ] || [ -z "$pi_version" ] || [ "$verified" != "$pi_version" ]; then
  log "bypass: readiness hook not verified for this Pi version" 0
  exec "$real" "$@"
fi

# Optional cap. The slot lock is taken here and handed to the watchdog; this
# process closes it before exec, so Pi never holds it.
if [ "$slots" -gt 0 ]; then
  command -v flock >/dev/null 2>&1 || exec "$real" "$@"
  end=$(( gate_start + wait_s * 1000 ))
  acquired=
  while :; do
    slot=1
    while [ "$slot" -le "$slots" ]; do
      { exec 9>>"$rundir/slot.$slot"; } 2>/dev/null || exec "$real" "$@"
      flock -n 9
      status=$?
      if [ "$status" = 0 ]; then acquired=$slot; break 2; fi
      exec 9>&-
      if [ "$status" != 1 ]; then log "bypass: flock failed ($status)" "$(age "$gate_start")"; exec "$real" "$@"; fi
      slot=$((slot + 1))
    done
    [ "$(now_ms)" -ge "$end" ] && break
    sleep 0.2
  done
  if [ -z "$acquired" ]; then
    log "no-slot exit=75" "$(age "$gate_start")"
    printf 'start gate: no slot after %ss (exit 75)\n' "$(age "$gate_start")" >&2
    exit 75
  fi
fi

claim=$rundir/ready.$$
rmdir "$claim" 2>/dev/null
kill_armed=1
[ "$ready_s" -gt 0 ] || kill_armed=0
[ "$resume" = 0 ] || kill_armed=0
hold=$ready_s
[ "$hold" -gt 0 ] || hold=75

# /proc start time of a pid (field 22): stable for a process's whole life,
# so a reused pid never matches.
starttime() {
  read -r line < "/proc/$1/stat" 2>/dev/null || return 1
  rest=${line##*) }
  set -- $rest
  echo "${20}"
}
born=$(starttime "$pi_pid")
[ -n "$born" ] || exec "$real" "$@"

# Double fork: the intermediate subshell exits at once, so the watchdog is
# re-parented away from Pi and is never a defunct child of it.
( (
  same() { [ "$(starttime "$pi_pid")" = "$born" ]; }
  start=$(now_ms)
  hold_ms=$(( hold * 1000 ))
  while same; do
    if [ -d "$claim" ]; then log ready "$(age "$start")"; rmdir "$claim" 2>/dev/null; exit 0; fi
    if [ $(( $(now_ms) - start )) -ge "$hold_ms" ]; then
      if [ "$kill_armed" = 1 ] && mkdir "$claim" 2>/dev/null; then
        # The timeout won the claim: the hook can no longer report ready.
        if same; then log "kill: not ready, SIGTERM" "$(age "$start")"; kill -TERM "$pi_pid" 2>/dev/null; fi
        waited=0
        while [ "$waited" -lt "$grace_s" ] && same; do sleep 1; waited=$((waited + 1)); done
        if same; then log "kill: still running, SIGKILL" "$(age "$start")"; kill -KILL "$pi_pid" 2>/dev/null; fi
      elif [ -d "$claim" ]; then
        log ready "$(age "$start")"
      else
        log "not ready at the deadline (not stopped)" "$(age "$start")"
      fi
      rmdir "$claim" 2>/dev/null
      exit 0
    fi
    sleep 0.25
  done
  rmdir "$claim" 2>/dev/null
) </dev/null >/dev/null 2>&1 & )

exec 9>&-
PI_START_GATE_READY_CLAIM=$claim
export PI_START_GATE_READY_CLAIM
exec "$real" --extension "$hook" "$@"
