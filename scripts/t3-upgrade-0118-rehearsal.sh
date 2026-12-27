#!/bin/sh
# Rehearsal of scripts/t3-upgrade-0118.mjs (#594) against a THROWAWAY user unit: the real 0.1.17 and
# 0.1.18 binaries, an empty base directory on port 3796, no live unit, link, home or port. Runs three
# cases and prints the end state of each: (a) success, (b) a failing health check (expected version
# 0.1.99) that must roll back, (c) a failing backup (an unreadable file in secrets) that must start
# 0.1.17 again. The Pi smoke is not rehearsed (no provider in an empty T3). Nothing is deleted;
# the rehearsal directory is left for inspection.
#   sh scripts/t3-upgrade-0118-rehearsal.sh
set -u
here=$(cd "$(dirname "$0")" && pwd)
RT=$HOME/.local/share/t3shepard/runtime
R=$HOME/.local/share/t3shepard/rehearsal-0118-$(date -u +%Y%m%dT%H%M%SZ)
UNIT=t3-rehearsal-0118.service
PORT=3796
mkdir -p "$R/home" "$R/bin" "$R/backups" "$R/desktop" ~/.config/systemd/user
ln -sfn "$RT/t3-0.1.17-linux-x64/t3" "$R/bin/t3"
cat > ~/.config/systemd/user/$UNIT <<UNIT
[Unit]
Description=T3 0.1.18 upgrade rehearsal (#594): throwaway server, empty base dir, port $PORT
[Service]
ExecStart=$R/bin/t3 serve --host 127.0.0.1 --port $PORT --base-dir $R/home --no-browser
Environment=T3CODE_HOME=$R/home
Nice=10
UNIT
systemctl --user daemon-reload
systemctl --user start $UNIT
for i in $(seq 1 60); do curl -sf http://127.0.0.1:$PORT/.well-known/t3/environment >/dev/null && break; sleep 2; done
export T3U_RUNTIME_NEW=$RT/t3-0.1.18-linux-x64 T3U_OLD_TARGET=$RT/t3-0.1.17-linux-x64/t3 T3U_LINK=$R/bin/t3 T3U_HOME=$R/home \
  T3U_UNIT=$UNIT T3U_DESCRIPTOR=http://127.0.0.1:$PORT/.well-known/t3/environment T3U_BACKUP_ROOT=$R/backups \
  T3U_DESKTOP=$R/desktop T3U_PI=0 T3U_MIN_FREE=20000000000
state() {
  echo "  exit=$1 link=$(readlink "$R/bin/t3" | sed "s#$RT/##") unit=$(systemctl --user is-active $UNIT)" \
    "version=$(curl -s http://127.0.0.1:$PORT/.well-known/t3/environment | sed -n 's/.*"serverVersion":"\([^"]*\)".*/\1/p')"
  echo "  userdata: $(ls "$R/home/userdata" | tr '\n' ' ')"
  echo "  backups: $(ls "$R/backups" | tr '\n' ' ')"
}
run_case() {
  echo "== $1"
  nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --run > "$R/case-$2.log" 2>&1
  code=$?
  grep -E "ROLLBACK|backup (ok|failed)|checks:|rolled back|starting 0.1.17|VP message" "$R/case-$2.log" | sed 's/^/    /' | cut -c1-240
  state $code
}
run_case "(a) success" a
# Back to 0.1.17 with the manifest's own restore command (also rehearses the manual restore line).
latest=$(ls -d "$R"/backups/*/ | tail -1)
sh -c "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1]+"manifest.json","utf8")).recovery)' "$latest")"
for i in $(seq 1 60); do curl -s http://127.0.0.1:$PORT/.well-known/t3/environment | grep -q 0.1.17 && break; sleep 2; done
echo "== restored to 0.1.17 with the manifest's recovery command"; state 0
T3U_HEALTH_EXPECT=0.1.99 T3U_UP_LIMIT_MS=120000 run_case "(b) failing health check (expects 0.1.99 within 2 min)" b
mkdir -p "$R/home/userdata/secrets" && echo x > "$R/home/userdata/secrets/unreadable-fixture" && chmod 000 "$R/home/userdata/secrets/unreadable-fixture"
run_case "(c) failing backup (unreadable file in secrets)" c
chmod 600 "$R/home/userdata/secrets/unreadable-fixture"
systemctl --user stop $UNIT
echo "== done; throwaway unit stopped. Logs: $R/case-*.log and $R/backups/*/upgrade.log. Remove later: ~/.config/systemd/user/$UNIT and $R"
