#!/bin/sh
# Rehearsal of scripts/t3-upgrade-0118.mjs (#594) against a THROWAWAY user unit: the real 0.1.17 and
# 0.1.18 binaries, an empty base directory on port 3796, no live unit, link, home, desktop or port.
# Cases, each with asserted exit code and end state:
#   (a) success                      exit 0, link 0.1.18, 0.1.18 answering, originals in the backup
#   (r) manifest recovery line       0.1.17 answering on the originals
#   (b) failing health check         exit 8, link 0.1.17, 0.1.17 answering, originals back, working set *.failed-0118
#   (c) failing working copy         exit 8, link 0.1.17, 0.1.17 answering, originals back
#   (d) unprovable stop (holder)     exit 8, nothing renamed, no new backup folder
#   (fault verify / fault link)     exit 8, injected failure after the swap rolls back, 0.1.17 answering
#   the recovery line refuses while a process holds the database
#   (g) non-dumpable holder inside the unit cgroup: exit 8, nothing touched
#   (h) non-dumpable holder outside the unit cgroup: accepted structurally (documented residual risk), exit 0
# The Pi turn is not rehearsed (no provider in an empty T3). Nothing is deleted.
set -u
here=$(cd "$(dirname "$0")" && pwd)
RT=$HOME/.local/share/t3shepard/runtime
R=$HOME/.local/share/t3shepard/rehearsal-0118-$(date -u +%Y%m%dT%H%M%SZ)
UNIT=t3-rehearsal-0118.service
PORT=3796
URL=http://127.0.0.1:$PORT/.well-known/t3/environment
if systemctl --user is-active --quiet $UNIT; then echo "$UNIT is already running (another rehearsal?); stop it first"; exit 1; fi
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
version() { curl -s -m 5 "$URL" | sed -n 's/.*"serverVersion":"\([^"]*\)".*/\1/p'; }
wait_version() { for i in $(seq 1 90); do [ "$(version)" = "$1" ] && return 0; sleep 2; done; return 1; }
wait_version 0.1.17 || { echo "throwaway T3 did not start"; exit 1; }
export T3U_RUNTIME_NEW=$RT/t3-0.1.18-linux-x64 T3U_OLD_TARGET=$RT/t3-0.1.17-linux-x64/t3 T3U_LINK=$R/bin/t3 T3U_HOME=$R/home \
  T3U_UNIT=$UNIT T3U_DESCRIPTOR=$URL T3U_BACKUP_ROOT=$R/backups T3U_DESKTOP=$R/desktop T3U_PI=0 T3U_MIN_FREE=20000000000

fails=0
check() { if eval "$2"; then echo "  PASS $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
run_case() {
  echo "== $1"
  nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --run > "$R/case-$2.log" 2>&1
  code=$?
  grep -E "ROLLBACK|working copy|checks:|rolled back|NOT proven|putting|VP message|originals renamed" "$R/case-$2.log" | sed 's/^/    /' | cut -c1-220
  echo "  exit=$code link=$(readlink "$R/bin/t3" | sed "s#$RT/##") version=$(version)"
}
backups() { ls "$R/backups" | wc -l; }

run_case "(a) success" a
check "exit 0" '[ $code = 0 ]'; check "link 0.1.18" 'readlink "$R/bin/t3" | grep -q 0.1.18'; check "0.1.18 answering" '[ "$(version)" = 0.1.18 ]'
A=$(ls -d "$R"/backups/*/ | tail -1)
check "originals in the backup folder" '[ -f "$A/userdata/statev2.sqlite" ]'
check "working db in place" '[ -f "$R/home/userdata/statev2.sqlite" ]'

echo "== (r) the manifest's recovery line"
RECOVER=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1]+"manifest.json","utf8")).recovery)' "$A")
sleep 600 3< "$R/home/userdata/statev2.sqlite" &
holder=$!
out=$(sh -c "$RECOVER" 2>&1); rc=$?
kill $holder 2>/dev/null
echo "  with a holder: rc=$rc: $out" | cut -c1-200
check "recovery refuses while a process holds the database" '[ $rc != 0 ] && echo "$out" | grep -qi "refused"'
check "nothing renamed by the refused recovery" '[ -f "$A/userdata/statev2.sqlite" ]'
sh -c "$RECOVER" > "$R/recover.log" 2>&1; rc=$?
check "recovery exit 0" '[ $rc = 0 ]'
check "unit active after recovery" 'systemctl --user is-active --quiet $UNIT'
check "0.1.17 answering after recovery" 'wait_version 0.1.17'; check "link 0.1.17" 'readlink "$R/bin/t3" | grep -q 0.1.17'
check "0.1.18 working set kept aside" 'ls "$R/home/userdata" | grep -q "statev2.sqlite.failed-0118"'

n=$(backups)
# The original gets a marker table with rows 1..17 (committed; possibly still in the original's WAL, which is renamed as is).
rows() { node -e 'const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(process.argv[1], { readOnly: true }); const r = d.prepare("SELECT COUNT(*) n, MAX(x) m FROM rehearsal_marker").get(); console.log(r.n + "/" + r.m)' "$1" 2>/dev/null; }
marker() { node -e 'const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(process.argv[1]); d.exec("PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS rehearsal_marker(x); DELETE FROM rehearsal_marker"); for (let i = 1; i <= 17; i++) d.exec("INSERT INTO rehearsal_marker VALUES (" + i + ")"); d.close()' "$R/home/userdata/statev2.sqlite"; }
marker
T3U_HEALTH_EXPECT=0.1.99 T3U_UP_MS=60000 T3U_FAULT=sidecar run_case "(b) failing health check (expects 0.1.99 within 1 min), a leftover -wal at rollback" b
check "exit 8" '[ $code = 8 ]'; check "link 0.1.17" 'readlink "$R/bin/t3" | grep -q 0.1.17'; check "0.1.17 answering" '[ "$(version)" = 0.1.17 ]'
B=$(ls -d "$R"/backups/*/ | tail -1)
check "originals moved back (backup folder emptied of the db)" '[ ! -e "$B/userdata/statev2.sqlite" ] && [ $(backups) = $((n + 1)) ]'
check "rolled back per log" 'grep -q "phase rolled-back" "$R/case-b.log"'
check "the new server's sidecars were set aside, not left next to the restored DB" 'grep -q "aside: statev2.sqlite-wal.failed-0118" "$R/case-b.log"'
check "a real working -wal (row 18, no checkpoint) existed at rollback" 'grep -q "left by a killed writer: [1-9]" "$R/case-b.log"'
check "restored original reads ONLY rows 1..17 (row 18 not replayed)" '[ "$(rows "$R/home/userdata/statev2.sqlite")" = 17/17 ]'

mkdir -p "$R/home/userdata/secrets" && echo x > "$R/home/userdata/secrets/unreadable-fixture" && chmod 000 "$R/home/userdata/secrets/unreadable-fixture"
run_case "(c) failing working copy (unreadable file in secrets)" c
chmod 600 "$R/home/userdata/secrets/unreadable-fixture" 2>/dev/null
check "exit 8" '[ $code = 8 ]'; check "link 0.1.17" 'readlink "$R/bin/t3" | grep -q 0.1.17'; check "0.1.17 answering" 'wait_version 0.1.17'
check "originals back (secrets fixture in place)" '[ -e "$R/home/userdata/secrets/unreadable-fixture" ]'

n=$(backups)
sleep 600 3< "$R/home/userdata/statev2.sqlite" &
holder=$!
T3U_STOP_MS=20000 run_case "(d) unprovable stop (another process holds statev2.sqlite)" d
kill $holder 2>/dev/null
check "exit 8" '[ $code = 8 ]'; check "no new backup folder" '[ $(backups) = $n ]'; check "link 0.1.17" 'readlink "$R/bin/t3" | grep -q 0.1.17'
check "0.1.17 answering" 'wait_version 0.1.17'; check "stop not proven per log" 'grep -q "stop NOT proven" "$R/case-d.log"'

# (R3) SIGKILL of the script right after the swap (before the link / after the start), then the manual line.
for at in first-rename swapped linked; do
  echo "== (R3 kill at $at) SIGKILL of the script, then the manual recovery line"
  marker
  n=$(backups)
  T3U_HANG=$at nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --run > "$R/case-kill-$at.log" 2>&1 &
  pid=$!
  for i in $(seq 1 150); do grep -q "hanging at phase $at" "$R/case-kill-$at.log" && break; sleep 2; done
  kill -9 $pid; wait $pid 2>/dev/null
  K=$R/backups/$(ls "$R/backups" | tail -1)
  check "script was SIGKILLed at $at, after the first rename" 'grep -q "hanging at phase $at" "$R/case-kill-$at.log" && [ $(backups) = $((n + 1)) ] && [ -f "$K/userdata/statev2.sqlite" ]'
  RECOVER=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).recovery)' "$K/manifest.json")
  env -u T3U_FAULT sh -c "$RECOVER" > "$R/recover-kill-$at.log" 2>&1; rc=$?
  check "manual line exit 0" '[ $rc = 0 ]'
  check "0.1.17 answering, link 0.1.17" 'wait_version 0.1.17 && readlink "$R/bin/t3" | grep -q 0.1.17'
  check "original DB in place (rows 1..17), backup folder emptied of it" '[ "$(rows "$R/home/userdata/statev2.sqlite")" = 17/17 ] && [ ! -e "$K/userdata/statev2.sqlite" ]'
  check "working set aside" 'ls "$R/home/userdata" | grep -q "statev2.sqlite.failed-0118"'
  env -u T3U_FAULT sh -c "$RECOVER" > "$R/recover-kill-$at-again.log" 2>&1; rc=$?
  check "second manual run is a no-op (exit 0, nothing stopped or set aside), 0.1.17 answering, original 17/17" '[ $rc = 0 ] && grep -q "already in place; nothing stopped" "$R/recover-kill-$at-again.log" && ! grep -q "aside:" "$R/recover-kill-$at-again.log" && wait_version 0.1.17 && [ "$(rows "$R/home/userdata/statev2.sqlite")" = 17/17 ]'
done

# (F4) a fatal signal while the forward path awaits: exactly one rollback, 0.1.18 never linked/started after the signal.
f4() { # $1 name, $2 log line to wait for
  marker
  echo "== (F4 $1) SIGTERM while the forward path awaits"
  nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --run > "$R/case-f4-$1.log" 2>&1 &
  pid=$!
  for i in $(seq 1 150); do grep -q "$2" "$R/case-f4-$1.log" && break; sleep 2; done
  sleep 3; kill -TERM $pid; wait $pid; code=$?
  L=$R/case-f4-$1.log
  check "exit 8 (rolled back)" '[ $code = 8 ]'
  check "exactly one rollback" '[ $(grep -c "ROLLBACK:" "$L") = 1 ]'
  check "no link switch or start after the signal" '! sed -n "/received SIGTERM/,\$p" "$L" | grep -qE "phase (linked|started)"'
  check "link 0.1.17, 0.1.17 answering, original 17/17" 'readlink "$R/bin/t3" | grep -q 0.1.17 && wait_version 0.1.17 && [ "$(rows "$R/home/userdata/statev2.sqlite")" = 17/17 ]'
}
T3U_FAULT=slow-verify f4 verify "rehearsal: slow verify"
T3U_HEALTH_EXPECT=0.1.99 T3U_UP_MS=120000 f4 upcheck "phase started"
unset T3U_FAULT T3U_HEALTH_EXPECT T3U_UP_MS 2>/dev/null

# (F1) resumable restore: the rollback fails on a LATER small-file restore, or after the DB trio returned; the manual line resumes.
for f in restore-small restore-after-db; do
  marker
  T3U_HEALTH_EXPECT=0.1.99 T3U_UP_MS=60000 T3U_FAULT=$f run_case "(F1 $f) rollback interrupted, then the manual line resumes it" $f
  unset T3U_FAULT T3U_HEALTH_EXPECT T3U_UP_MS 2>/dev/null
  K=$R/backups/$(ls "$R/backups" | tail -1)
  check "rollback stopped (exit 9), T3 NOT started on a partial set" '[ $code = 9 ] && ! systemctl --user is-active --quiet $UNIT'
  RECOVER=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).recovery)' "$K/manifest.json")
  env -u T3U_FAULT sh -c "$RECOVER" > "$R/recover-$f.log" 2>&1; rc=$?
  check "manual line completes: exit 0, 0.1.17 answering, link 0.1.17" '[ $rc = 0 ] && wait_version 0.1.17 && readlink "$R/bin/t3" | grep -q 0.1.17'
  check "original 17/17 in place, backup folder empty of originals" '[ "$(rows "$R/home/userdata/statev2.sqlite")" = 17/17 ] && [ -z "$(ls "$K/userdata")" ]'
done

for fault in verify link; do
  T3U_FAULT=$fault run_case "(fault $fault) injected failure after the swap" $fault
  check "exit 8" '[ $code = 8 ]'; check "link 0.1.17" 'readlink "$R/bin/t3" | grep -q 0.1.17'; check "0.1.17 answering" 'wait_version 0.1.17'
  check "rolled back per log" 'grep -q "phase rolled-back" "$R/case-$fault.log"'
done
# Structural stop proof with a NON-DUMPABLE holder (fds unreadable), holding statev2.sqlite on stdin.
holder_py='import ctypes, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); ctypes.CDLL(None).prctl(4, 0, 0, 0, 0); time.sleep(900)'
n=$(backups)
python3 -c "$holder_py" < "$R/home/userdata/statev2.sqlite" &
holder=$!
sleep 1
cg=$(systemctl --user show $UNIT -p ControlGroup --value)
echo $holder > "/sys/fs/cgroup$cg/cgroup.procs"
T3U_STOP_MS=20000 run_case "(g) non-dumpable holder INSIDE the T3 unit cgroup" g
kill -9 $holder 2>/dev/null
check "exit 8" '[ $code = 8 ]'; check "no new backup folder" '[ $(backups) = $n ]'; check "stop not proven per log" 'grep -q "stop NOT proven" "$R/case-g.log"'
check "0.1.17 answering" 'wait_version 0.1.17'
python3 -c "$holder_py" < "$R/home/userdata/statev2.sqlite" &
holder=$!
sleep 1
run_case "(h) non-dumpable holder OUTSIDE the T3 cgroup (residual risk, accepted structurally)" h
kill -9 $holder 2>/dev/null
check "exit 0 (proof accepts it: outside the unit cgroup, not a T3 descendant)" '[ $code = 0 ]'
check "0.1.18 answering" '[ "$(version)" = 0.1.18 ]'
systemctl --user stop $UNIT
echo "== $( [ $fails = 0 ] && echo ALL PASS || echo "$fails FAILED" ); throwaway unit stopped. Logs: $R/case-*.log, $R/backups/*/upgrade.log"
echo "   Remove later (rehearsal only): ~/.config/systemd/user/$UNIT and $R"
[ $fails = 0 ]
