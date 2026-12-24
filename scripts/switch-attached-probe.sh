#!/bin/bash
# Read-only "is the Switch attached?" probe for the planned T3 restart (#594).
#   exit 0  detached: no established TCP connection to the Switch and no run-driver process
#   exit 1  attached: an established TCP connection from this PC to the Switch (any port),
#           or a live run-driver process matching the configured pattern
#   exit 2  unknown: bad configuration or a failing tool. The caller never treats this as detached.
# Settings come from the environment (the unit's environment file), never from this public repo:
#   T3_RESTART_SWITCH_IP           required, the Switch IPv4 address
#   T3_RESTART_SWITCH_RUN_PATTERN  optional, an extended regex for `pgrep -f` that matches the
#                                  run-driver's command line. Unset or empty skips that check.
# It only runs `ss` and `pgrep`; it never touches the Switch, a file or the environment dump.
set -u
PATH=/usr/bin:/bin:/usr/sbin:/sbin
ip=${T3_RESTART_SWITCH_IP-}
pattern=${T3_RESTART_SWITCH_RUN_PATTERN-}
octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
[[ $ip =~ ^$octet\.$octet\.$octet\.$octet$ ]] || exit 2
connections=$(ss -tnH state established dst "$ip" 2>/dev/null) || exit 2
[ -z "$connections" ] || exit 1
if [ -n "$pattern" ]; then
  pids=$(pgrep -f -- "$pattern" 2>/dev/null)
  case $? in
    # Ignore this probe and its caller, whose command lines must not count as the run-driver.
    0) others=$(printf '%s\n' "$pids" | grep -vxE "$$|$PPID"); [ -z "$others" ] || exit 1 ;;
    1) ;;
    *) exit 2 ;;
  esac
fi
exit 0
