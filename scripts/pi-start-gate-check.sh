#!/bin/sh
# pi-start-gate-check (#599): one line saying whether T3's Pilot Pi binaryPath
# (~/.local/bin/pi) still points at the installed start gate and its readiness
# extension is present. A Pi *installer* run can re-point ~/.local/bin/pi;
# `pi update` does not. Exit 0 OK, 1 ALERT. Reads only paths, never the
# environment. Run it from the hourly check.
link=${PI_START_GATE_LINK:-$HOME/.local/bin/pi}
expected=${PI_START_GATE_TARGET:-$HOME/.local/share/t3shepard/bin/pi-start-gate}
extension=${PI_START_GATE_EXTENSION:-$HOME/.local/share/t3shepard/pi-start-gate/t3-start-ready.js}
target=$(readlink -f "$link" 2>/dev/null)
want=$(readlink -f "$expected" 2>/dev/null)
if [ -n "$target" ] && [ "$target" = "$want" ] && [ -f "$extension" ]; then
  printf 'pi-start-gate: OK %s -> %s\n' "$link" "$(readlink "$link")"
  exit 0
fi
printf 'pi-start-gate: ALERT %s -> %s (expected %s; readiness extension %s)\n' "$link" "$(readlink "$link" 2>/dev/null || echo missing)" \
  "$expected" "$([ -f "$extension" ] && echo present || echo missing)"
exit 1
