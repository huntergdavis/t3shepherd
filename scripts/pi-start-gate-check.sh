#!/bin/sh
# pi-start-gate-check (#599): one line for the hourly check. OK when the Pilot
# Pi binaryPath link (default ~/.local/bin/pi) resolves to the installed gate
# and the readiness hook is verified for the current Pi version; ALERT
# otherwise (a Pi installer run can re-point ~/.local/bin/pi; a Pi upgrade
# needs scripts/pi-start-gate-verify.sh, and until then the gate bypasses
# itself). Reads only paths and version files, never the environment.
# Exit 0 OK, 1 ALERT.
link=${PI_START_GATE_LINK:-$HOME/.local/bin/pi}
expected=${PI_START_GATE_TARGET:-$HOME/.local/share/t3shepard/bin/pi-start-gate}
state=${PI_START_GATE_STATE:-$HOME/.local/share/t3shepard/pi-start-gate}
target=$(readlink -f "$link" 2>/dev/null)
want=$(readlink -f "$expected" 2>/dev/null)
version=
IFS= read -r version < "${PI_START_GATE_PI_ROOT:-$HOME/.pi/agent/install}/current-version" 2>/dev/null
verified=
IFS= read -r verified < "$state/hook-verified" 2>/dev/null
problems=
[ -n "$target" ] && [ "$target" = "$want" ] || problems="$problems; $link -> $(readlink "$link" 2>/dev/null || echo missing), expected $expected"
[ -f "$state/t3-start-ready.js" ] || problems="$problems; readiness hook missing"
[ -n "$version" ] && [ "$verified" = "$version" ] || problems="$problems; hook verified for Pi '${verified:-none}', running Pi '${version:-unknown}' (gate bypassed; run pi-start-gate-verify.sh)"
if [ -z "$problems" ]; then
  printf 'pi-start-gate: OK %s -> %s, hook verified for Pi %s\n' "$link" "$(readlink "$link")" "$version"
  exit 0
fi
printf 'pi-start-gate: ALERT%s\n' "$problems" | sed 's/ALERT; /ALERT /'
exit 1
