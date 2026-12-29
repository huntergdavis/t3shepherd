#!/bin/sh
# pi-start-gate-verify (#599): prove the readiness hook works with the Pi that
# will run, then record that Pi version in <state>/hook-verified. The gate
# bypasses itself (no cap, no kill) unless the recorded version equals the
# current one, so run this at install and after every Pi upgrade. It starts
# one real Pi in RPC mode (no session, offline, no other extensions, nice 10)
# with only the hook, waits up to 60 s for the hook's readiness claim, and
# stops that Pi. Prints the version and the time to ready; never the
# environment. Exit 0 verified, 1 not.
real=${PI_START_GATE_REAL:-$HOME/.pi/agent/bin/pi}
state=${PI_START_GATE_STATE:-$HOME/.local/share/t3shepard/pi-start-gate}
hook=$state/t3-start-ready.js
version=
IFS= read -r version < "${PI_START_GATE_PI_ROOT:-$HOME/.pi/agent/install}/current-version" 2>/dev/null
[ -n "$version" ] || { echo "pi-start-gate-verify: cannot read the current Pi version"; exit 1; }
[ -f "$hook" ] || { echo "pi-start-gate-verify: hook missing: $hook"; exit 1; }
work=$(mktemp -d) || exit 1
trap 'rm -rf "$work"' EXIT
claim=$work/claim
mkfifo "$work/in"
PI_START_GATE_READY_CLAIM=$claim nice -n 10 "$real" --mode rpc --no-session --offline --no-extensions --extension "$hook" \
  < "$work/in" > /dev/null 2>&1 &
pid=$!
exec 3> "$work/in"
waited=0
while [ "$waited" -lt 600 ] && [ ! -d "$claim" ] && kill -0 "$pid" 2>/dev/null; do sleep 0.1; waited=$((waited + 1)); done
exec 3>&-
kill "$pid" 2>/dev/null
wait "$pid" 2>/dev/null
if [ -d "$claim" ]; then
  (umask 077 && printf '%s\n' "$version" > "$state/hook-verified.tmp" && mv -f "$state/hook-verified.tmp" "$state/hook-verified")
  echo "pi-start-gate-verify: hook verified for Pi $version (ready after ~$((waited / 10)) s)"
  exit 0
fi
echo "pi-start-gate-verify: hook NOT verified for Pi $version (no readiness claim within 60 s); the gate stays bypassed"
exit 1
