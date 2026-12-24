#!/bin/bash
# Read-only "is the Switch attached?" probe for the planned T3 restart (#594).
#   exit 0  detached: every configured condition is false
#   exit 1  attached: ANY configured condition is true
#   exit 2  unknown: no condition is configured, or some condition errored and none is true.
#           One short reason goes to stderr; the planned restart reports it as
#           "Switch state unknown: <reason>" and does not let it hold the restart back.
# Conditions (each ignored when its setting is unset; settings come from the unit's environment file,
# never from this public repository):
#   T3_RESTART_SWITCH_IP                  an established TCP connection from this PC to this IPv4 address,
#                                         any port (`ss -tnH state established dst <IP>`)
#   T3_RESTART_SWITCH_RUN_PATTERN         a live process whose command line matches this extended regex
#                                         (`pgrep -af`), ignoring this probe and its caller
#   T3_RESTART_SWITCH_RUN_DIR_GLOB        a glob of run directories; with it, any regular file in a matched
#                                         directory or its own subfolders (find -maxdepth 2) modified within the
#                                         last T3_RESTART_SWITCH_RUN_RECENT_MINUTES (default 20) minutes. This
#                                         covers the gaps of several minutes between runs. Only file times are
#                                         read, never contents; the search stops at the first hit and is cut off
#                                         after 10 seconds (a timeout counts as an error for this condition).
# It only runs ss, pgrep, find and timeout.
set -u
PATH=/usr/bin:/bin:/usr/sbin:/sbin
ip=${T3_RESTART_SWITCH_IP-}
pattern=${T3_RESTART_SWITCH_RUN_PATTERN-}
glob=${T3_RESTART_SWITCH_RUN_DIR_GLOB-}
minutes=${T3_RESTART_SWITCH_RUN_RECENT_MINUTES:-20}
octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
configured=0
errors=()

if [ -n "$ip" ]; then
  configured=1
  if [[ $ip =~ ^$octet\.$octet\.$octet\.$octet$ ]]; then
    if connections=$(ss -tnH state established dst "$ip" 2>/dev/null); then
      [ -z "$connections" ] || exit 1
    else
      errors+=("ss failed")
    fi
  else
    errors+=("Switch address malformed")
  fi
fi

if [ -n "$pattern" ]; then
  configured=1
  pids=$(pgrep -af -- "$pattern" 2>/dev/null)
  case $? in
    # Ignore this probe and its caller, whose command lines must not count as a run.
    0) others=$(printf '%s\n' "$pids" | awk -v a="$$" -v b="$PPID" '$1 != a && $1 != b'); [ -z "$others" ] || exit 1 ;;
    1) ;;
    *) errors+=("pgrep failed") ;;
  esac
fi

if [ -n "$glob" ]; then
  configured=1
  if [[ $minutes =~ ^[0-9]+$ ]] && [ "$minutes" -ge 1 ] && [ "$minutes" -le 100000 ]; then
    shopt -s nullglob
    # shellcheck disable=SC2206
    candidates=( $glob )
    dirs=()
    for candidate in "${candidates[@]}"; do [ -d "$candidate" ] && dirs+=("$candidate"); done
    if [ "${#dirs[@]}" -gt 0 ]; then
      recent=$(timeout 10 find "${dirs[@]}" -maxdepth 2 -type f -mmin "-$minutes" -print -quit 2>/dev/null)
      status=$?
      if [ -n "$recent" ]; then exit 1
      elif [ "$status" -eq 124 ]; then errors+=("recent-file search timed out")
      elif [ "$status" -ne 0 ]; then errors+=("recent-file search failed")
      fi
    fi
  else
    errors+=("recent-file minutes invalid")
  fi
fi

if [ "$configured" -eq 0 ]; then
  echo "no Switch condition configured" >&2
  exit 2
fi
if [ "${#errors[@]}" -gt 0 ]; then
  ( IFS=';'; echo "${errors[*]}" | sed 's/;/; /g' >&2 )
  exit 2
fi
exit 0
