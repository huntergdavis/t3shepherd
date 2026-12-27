#!/bin/sh
# Rehearsal of scripts/t3-upgrade-0118.mjs (#594) against a THROWAWAY user unit: the real 0.1.17 and
# 0.1.18 binaries copied into a unique scratch directory, a throwaway unit, and a new loopback port.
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
umask 077
SCRATCH=$HOME/workspace/t3shepherd-scratch
mkdir -p "$SCRATCH" || exit 1
R=$(mktemp -d "$SCRATCH/upgrade-0118.XXXXXXXX") || exit 1
UNIT=t3-rehearsal-$(basename "$R").service
RT=$R/runtime
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])') || exit 1
URL=http://127.0.0.1:$PORT/.well-known/t3/environment
U=$R/home/userdata
upgrade() { nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal "$@"; }
child=''; holder=''; linked=''
cleanup() {
  if [ -n "$child" ]; then kill -KILL "$child" 2>/dev/null; wait "$child" 2>/dev/null; fi
  if [ -n "$holder" ]; then kill -KILL "$holder" 2>/dev/null; wait "$holder" 2>/dev/null; fi
  if [ -n "$linked" ]; then
    systemctl --user stop "$UNIT"
    systemctl --user disable --runtime "$UNIT"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
die() { echo "FAIL $*; evidence: $R" >&2; exit 1; }
mkdir -p "$R/home" "$R/bin" "$R/backups" "$R/desktop" "$R/desk" "$R/config" "$R/cache" || exit 1
for v in 0.1.17 0.1.18; do
  mkdir -p "$RT" && cp -a --reflink=auto "$HOME/.local/share/t3shepard/runtime/t3-$v-linux-x64" "$RT/" || exit 1
done
ln -s "$RT/t3-0.1.17-linux-x64/t3" "$R/bin/t3" || exit 1
cat > "$R/$UNIT" <<UNIT
[Unit]
Description=T3 0.1.18 upgrade rehearsal (#594): throwaway server, port $PORT
[Service]
ExecStart=$R/bin/t3 serve --host 127.0.0.1 --port $PORT --base-dir $R/home --no-browser
Environment=HOME=$R/home T3CODE_HOME=$R/home XDG_CONFIG_HOME=$R/config XDG_CACHE_HOME=$R/cache XDG_DATA_HOME=$R/home
# Case (g) deliberately leaves a fixture holder in the stopped unit's cgroup.
KillMode=process
Nice=10
UNIT
systemctl --user link --runtime "$R/$UNIT" || die 'cannot link throwaway unit'
linked=1
systemctl --user start "$UNIT" || die 'cannot start throwaway unit'
version() { curl -fsS -m 2 "$URL" 2>/dev/null | sed -n 's/.*"serverVersion":"\([^"]*\)".*/\1/p'; }
wait_version() { for i in $(seq 1 120); do [ "$(version)" = "$1" ] && return 0; sleep 0.25; done; return 1; }
wait_version 0.1.17 || die 'throwaway T3 did not start'
export T3U_RUNTIME_NEW=$RT/t3-0.1.18-linux-x64 T3U_OLD_TARGET=$RT/t3-0.1.17-linux-x64/t3 T3U_LINK=$R/bin/t3 T3U_HOME=$R/home \
  T3U_UNIT=$UNIT T3U_DESCRIPTOR=$URL T3U_BACKUP_ROOT=$R/backups T3U_DESKTOP=$R/desktop T3U_DESK_DATA=$R/desk T3U_PI=0 T3U_MIN_FREE=0 \
  T3U_RESERVE=0 T3U_IDLE_MS=0 T3U_STOP_MS=30000 T3U_ROLLBACK_START_MS=60000 T3U_UP_MS=60000
unset T3U_FAULT T3U_HANG T3U_RELEASE_DIR T3U_FAIL_OLD_START
printf 'Rehearsal scratch: %s\n' "$R"

passes=0 fails=0
check() { if eval "$2"; then echo "  PASS $1"; passes=$((passes + 1)); else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
run_case() {
  echo "== $1"
  upgrade --run > "$R/case-$2.log" 2>&1
  code=$?
  grep -E "ROLLBACK|working copy|checks:|rolled back|NOT proven|putting|VP message|originals renamed" "$R/case-$2.log" | sed 's/^/    /' | cut -c1-220
  echo "  exit=$code link=$(readlink "$R/bin/t3" | sed "s#$RT/##") version=$(version)"
}
backups() { find "$R/backups" -mindepth 1 -maxdepth 1 -type d | wc -l; }
latest_backup() { find "$R/backups" -mindepth 1 -maxdepth 1 -type d -name '*Z' | LC_ALL=C sort | tail -1; }
mainpid() { systemctl --user show "$UNIT" -p MainPID --value; }
wait_log() { # $1 exact text (or a unique substring), $2 file
  for _ in $(seq 1 450); do
    grep -Fq -- "$1" "$2" && return 0
    kill -0 "$child" 2>/dev/null || return 1
    sleep 0.2
  done
  return 1
}
fixture() { python3 "$here/t3-upgrade-0118-rehearsal-fixture.py" "$@"; }
recovery_line() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).recovery)' "$1/manifest.json"; }
fixture registry "$R/desk/roles.db" || die 'cannot create scratch Desk registry'

run_case "(a) success" a
check "exit 0" '[ $code = 0 ]'; check "link 0.1.18" 'readlink "$R/bin/t3" | grep -q 0.1.18'; check "0.1.18 answering" '[ "$(version)" = 0.1.18 ]'
A=$(latest_backup)
check "originals in the backup folder" '[ -f "$A/userdata/statev2.sqlite" ]'
check "working db in place" '[ -f "$R/home/userdata/statev2.sqlite" ]'
check 'actual migration 164 -> 185 and isolated MCP roundtrip' 'grep -q "DB migration 164 -> 185; threads .*; MCP ok" "$R/case-a.log"'
[ "$fails" = 0 ] || die 'base upgrade failed; cannot run recovery cases'

# A malformed recovery must refuse before touching the disposable 0.1.18 or its data.
malformed=0
bad_manifest() { # label, diagnostic, backup dir, optional alternate userdata home
  echo "== (manifest $1)"
  pid_before=$(mainpid)
  link_before=$(readlink "$R/bin/t3")
  bad_log=$R/bad-$1.log; diagnostic=$2
  T3U_HOME=${4:-$R/home} upgrade --recover "$3" > "$bad_log" 2>&1; rc=$?
  failed_before=$fails
  check 'exit 9 with expected refusal, no stop, start, move or relink' '[ "$rc" = 9 ] && grep -Fq "$diagnostic" "$bad_log" && grep -q "nothing was stopped or renamed" "$bad_log" && [ "$(mainpid)" = "$pid_before" ] && [ "$(readlink "$R/bin/t3")" = "$link_before" ] && ! grep -Eq "aside:|restored:" "$bad_log"'
  if [ "$fails" = "$failed_before" ]; then malformed=$((malformed + 1)); fi
}
cp "$A/manifest.json" "$R/manifest.a" || die 'no valid manifest after success case'
for mutation in missing-main duplicate traversal truncated stamp unit link oldTarget foreign-inode wrong-size; do
  cp "$R/manifest.a" "$A/manifest.json" && fixture corrupt "$mutation" "$A/manifest.json" || die "cannot build $mutation fixture"
  case $mutation in
    missing-main|duplicate|traversal) why='invalid originals list';;
    truncated) why=JSON;;
    foreign-inode|wrong-size) why='does not match the recorded original';;
    *) why='manifest does not belong';;
  esac
  bad_manifest "$mutation" "$why" "$A"
done
cp "$R/manifest.a" "$A/manifest.json" || die 'cannot restore original manifest fixture'
empty=$R/backups/20000101T000000.000Z
mkdir -p "$empty/userdata" "$R/empty-home/userdata" || die 'cannot create empty-homes fixture'
cp "$R/manifest.a" "$empty/manifest.json" && fixture corrupt retag "$empty/manifest.json" || die 'cannot retag empty manifest fixture'
cp "$empty/manifest.json" "$R/manifest.empty" || die 'cannot preserve empty manifest fixture'
fixture corrupt empty "$empty/manifest.json" || die 'cannot make empty originals list'
bad_manifest empty 'invalid originals list' "$empty"
cp "$R/manifest.empty" "$empty/manifest.json" || die 'cannot install valid empty-folder manifest fixture'
bad_manifest working-copy 'does not match the recorded original' "$empty"
bad_manifest missing-both 'does not match the recorded original' "$empty" "$R/empty-home"
mkdir "$R/empty-home/userdata/statev2.sqlite" || die 'cannot make directory DB fixture'
bad_manifest db-directory 'not a regular file' "$empty" "$R/empty-home"
T3U_HOME=$R/empty-home upgrade --preflight > "$R/bad-preflight.log" 2>&1; rc=$?
check 'preflight rejects a non-regular main DB (exit 8)' '[ "$rc" = 8 ] && grep -q "statev2.sqlite is not a regular file" "$R/bad-preflight.log"'
rmdir "$R/empty-home/userdata/statev2.sqlite"
ln -s "$U/statev2.sqlite" "$R/empty-home/userdata/statev2.sqlite"
bad_manifest db-symlink 'not a regular file' "$empty" "$R/empty-home"
mkdir -p "$R/sidecar-home/userdata" && ln "$A/userdata/statev2.sqlite" "$R/sidecar-home/userdata/statev2.sqlite" || die 'cannot build original-inode fixture'
printf 'unrecorded fixture WAL\n' > "$R/sidecar-home/userdata/statev2.sqlite-wal"
fixture corrupt main-only "$empty/manifest.json" || die 'cannot build main-only manifest fixture'
bad_manifest unrecorded-sidecar 'unrecorded SQLite sidecar' "$empty" "$R/sidecar-home"
rm "$empty/manifest.json"
bad_manifest missing 'manifest.json is missing' "$empty"
ln -s "$A" "$R/backups/20000101T000001.000Z"
bad_manifest symlink 'not a canonical backup run folder' "$R/backups/20000101T000001.000Z"
bad_manifest noncanonical 'not a canonical backup run folder' "$R/backups/../backups/$(basename "$A")"
printf 'Malformed manifest / state refusals: %s/19\n' "$malformed"

echo "== (r) the manifest's recovery line"
RECOVER=$(recovery_line "$A") || die 'cannot read recovery command'
sleep 600 3< "$R/home/userdata/statev2.sqlite" &
holder=$!
out=$(T3U_STOP_MS=1500 sh -c "$RECOVER" 2>&1); rc=$?
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null; holder=
echo "  with a holder: rc=$rc: $out" | cut -c1-200
check "recovery refuses while a process holds the database" '[ $rc = 9 ] && echo "$out" | grep -qi "stop could not be proven"'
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
T3U_HEALTH_EXPECT=0.1.99 T3U_UP_MS=5000 T3U_FAULT=sidecar run_case "(b) failing health check (expects 0.1.99 within 1 min), a leftover -wal at rollback" b
check "exit 8" '[ $code = 8 ]'; check "link 0.1.17" 'readlink "$R/bin/t3" | grep -q 0.1.17'; check "0.1.17 answering" '[ "$(version)" = 0.1.17 ]'
B=$(latest_backup)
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
T3U_STOP_MS=1500 run_case "(d) unprovable stop (another process holds statev2.sqlite)" d
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null; holder=
check "exit 8" '[ $code = 8 ]'; check "only the pre-stop intent was written, nothing moved" '[ $(backups) = $((n + 1)) ] && [ -z "$(ls "$(latest_backup)/userdata")" ]'; check "link 0.1.17" 'readlink "$R/bin/t3" | grep -q 0.1.17'
check "0.1.17 answering" 'wait_version 0.1.17'; check "stop not proven per log" 'grep -q "stop NOT proven" "$R/case-d.log"'

# (R3) Exercise every journaled forward and rollback boundary, including each individual
# original rename, working copy, quarantine and restore. Hash originals independently with the
# server stopped, before any rename and again just before 0.1.17 starts. A normal start may write.
entries=$(fixture entries) || die 'cannot enumerate fixtures'
forward='journaled stopped sealed swapping'
reverse=rollback
for name in $entries; do forward="$forward rename-$name"; done
forward="$forward swapped space-verified"
for name in $entries; do
  [ "$name" = statev2.sqlite-shm ] || forward="$forward copy-$name"
done
forward="$forward copy-verified copied linked started version-checked threads-checked mcp-checked pi-checked checks-complete upgraded quick-checked"
reverse="$reverse rollback-stopped"
for name in $entries statev2.sqlite-journal; do reverse="$reverse aside-$name"; done
for name in $entries; do reverse="$reverse restored-$name"; done
reverse="$reverse restore-verified restore-linked restore-started rolled-back"
kill_cases=0 term_cases=0 hash_cases=0
require() { check "$1" "$2"; [ "$fails" = "$before_checks" ] || die "$1"; }
paused() { wait_log "rehearsal: paused at $1 [gate]" "$2" || die "did not reach $1 in $2"; }
spawn_run() { # call nice directly so $! is the Node PID, never an intermediate shell PID
  T3U_HANG=$1 T3U_RELEASE_DIR=$gate T3U_FAULT=$fault nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --run > "$L" 2>&1 &
  child=$!
}
wait_child() { wait "$child" 2>/dev/null; rc=$?; child=; }
compare_hash() {
  fixture fingerprint "$U" "$K/userdata" > "$gate/observed.sha256" && cmp -s "$gate/original.sha256" "$gate/observed.sha256"
}

read_only_cases=0
for sig in KILL TERM; do
  for at in preflight-checked idle-checked old-version-checked inventory-checked; do
    before_checks=$fails
    echo "== (R3 read-only $sig $at)"
    gate=$R/$sig-$at; mkdir "$gate" || die 'cannot create gate directory'
    L=$gate/run.log; fault=; old_pid=$(mainpid); n=$(backups)
    spawn_run "$at"
    paused "$at" "$L"
    kill -s "$sig" "$child" || die "cannot deliver $sig"
    wait_child
    if [ "$sig" = KILL ]; then expected=137; else expected=143; fi
    require 'interrupted read-only step did not stop, relink or create a run folder' '[ "$rc" = "$expected" ] && [ "$(mainpid)" = "$old_pid" ] && [ "$(backups)" = "$n" ] && [ "$(readlink "$R/bin/t3")" = "$T3U_OLD_TARGET" ]'
    upgrade --preflight > "$gate/preflight-again.log" 2>&1; rc=$?
    require 'rerun preflight succeeds; original 0.1.17 still answering with 17 rows' '[ "$rc" = 0 ] && wait_version 0.1.17 && [ "$(rows "$U/statev2.sqlite")" = 17/17 ]'
    read_only_cases=$((read_only_cases + 1))
  done
  for at in $forward $reverse; do
    before_checks=$fails
    echo "== (R3 $sig $at)"
    gate=$R/$sig-$at; mkdir "$gate" || die 'cannot create gate directory'
    L=$gate/run.log; L2=$gate/recover.log; L3=$gate/recover-again.log
    n=$(backups); old_pid=$(mainpid)
    case " $reverse " in *" $at "*) fault=rollback-matrix;; *) fault=;; esac
    # Pause at copied for a direct SHM check, even if scheduled to kill later. At every
    # later rollback boundary, also observe the immediate pre-start hash if it is reached.
    spawn_run "$at,stopped,copied,restore-verified"
    if [ "$at" != journaled ]; then
      paused stopped "$L"
      fixture seed "$U" || die 'could not seed complete original set'
      fixture fingerprint "$U" > "$gate/original.sha256" || die 'cannot fingerprint stopped originals'
      if [ "$at" != stopped ]; then touch "$gate/stopped"; fi
    fi
    case "$at" in
      copied|linked|started|version-checked|threads-checked|mcp-checked|pi-checked|checks-complete|upgraded|quick-checked) check_copied=1;;
      *) if [ -n "$fault" ]; then check_copied=1; else check_copied=0; fi;;
    esac
    if [ "$check_copied" = 1 ]; then
      paused copied "$L"
      K=$(latest_backup)
      require 'original SHM is in backup but was never copied; the WAL was copied' '[ -f "$K/userdata/statev2.sqlite-shm" ] && [ ! -e "$U/statev2.sqlite-shm" ] && cmp -s "$K/userdata/statev2.sqlite-wal" "$U/statev2.sqlite-wal"'
      if [ "$at" != copied ]; then touch "$gate/copied"; fi
    fi
    K=$(latest_backup)
    verified_before_start=0
    case "$at" in
      restore-linked|restore-started|rolled-back)
        paused restore-verified "$L"
        require 'pre-start originals match the baseline hashes' 'compare_hash'
        verified_before_start=1
        touch "$gate/restore-verified";;
    esac
    paused "$at" "$L"
    require 'durable recovery command exists' '[ $(backups) = $((n + 1)) ] && RECOVER=$(recovery_line "$K") && [ -n "$RECOVER" ]'
    if [ "$sig" = KILL ] || [ "$at" = quick-checked ]; then
      kill -s "$sig" "$child" || die "cannot send $sig"
      wait_child
      if [ "$sig" = KILL ]; then
        require 'script exited by SIGKILL (137)' '[ "$rc" = 137 ]'
        kill_cases=$((kill_cases + 1))
      else
        require 'script exited by SIGTERM (143) after committed upgrade' '[ "$rc" = 143 ]'
        term_cases=$((term_cases + 1))
      fi
      if [ "$at" != journaled ] && [ "$verified_before_start" = 0 ]; then
        require 'original hashes unchanged immediately after kill' 'compare_hash'
        # Release the pre-start pause only after independently checking the restored files.
        rm -f "$gate/restore-verified"
        T3U_HANG=restore-verified T3U_RELEASE_DIR=$gate nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --recover "$K" > "$L2" 2>&1 &
        child=$!
        paused restore-verified "$L2"
        require 'all originals back and byte-identical before 0.1.17 starts' '[ -z "$(ls -A "$K/userdata")" ] && compare_hash'
        verified_before_start=1
        touch "$gate/restore-verified"
        wait_child
      else
        sh -c "$RECOVER" > "$L2" 2>&1; rc=$?
      fi
      require 'recovery entrypoint exited 0' '[ "$rc" = 0 ]'
    else
      kill -TERM "$child" || die 'cannot send SIGTERM'
      wait_log 'received SIGTERM' "$L" || die 'signal was not delivered to the script'
      # An in-progress rollback must finish, not cancel. Leave the hash gate paused until read.
      if [ -n "$fault" ] && [ "$at" != restore-verified ]; then touch "$gate/$at"; fi
      if [ "$at" != journaled ] && [ "$verified_before_start" = 0 ]; then
        paused restore-verified "$L"
        require 'all originals back and byte-identical before 0.1.17 starts' '[ -z "$(ls -A "$K/userdata")" ] && compare_hash'
        verified_before_start=1
        touch "$gate/restore-verified"
      fi
      wait_child
      require 'exactly one rollback; exit 8, no forward link switch/start after signal' '[ "$rc" = 8 ] && [ "$(grep -c "ROLLBACK:" "$L")" = 1 ] && ! sed -n "/received SIGTERM/,\$p" "$L" | grep -Eq "phase (linked|started)"'
      term_cases=$((term_cases + 1))
    fi
    if [ "$verified_before_start" = 1 ]; then hash_cases=$((hash_cases + 1)); fi
    require 'original DB restored (17 rows, max 17), 0.1.17 answering and linked' '[ "$(readlink "$R/bin/t3")" = "$T3U_OLD_TARGET" ] && wait_version 0.1.17 && [ "$(rows "$U/statev2.sqlite")" = 17/17 ] && [ -z "$(ls -A "$K/userdata")" ]'
    if [ "$check_copied" = 1 ]; then
      # The main working DB may already have been set aside before SIGKILL.
      require 'working DB quarantined in this run' 'grep -q "aside: statev2.sqlite.failed-0118" "$L" || { [ -f "$L2" ] && grep -q "aside: statev2.sqlite.failed-0118" "$L2"; }'
    fi
    restored_pid=$(mainpid)
    sh -c "$RECOVER" > "$L3" 2>&1; rc=$?
    require 'second recovery is a no-op; original DB and server PID unchanged' '[ "$rc" = 0 ] && [ "$restored_pid" = "$(mainpid)" ] && grep -q "already in place; nothing stopped" "$L3" && ! grep -q "aside:" "$L3" && [ "$(rows "$U/statev2.sqlite")" = 17/17 ]'
    if [ "$at" = journaled ]; then require 'pre-stop recovery never restarted 0.1.17' '[ "$old_pid" = "$restored_pid" ]'; fi
  done
done
printf 'Crash matrix: SIGKILL=%s SIGTERM=%s pre-start-hash=%s read-only=%s\n' "$kill_cases" "$term_cases" "$hash_cases" "$read_only_cases"

# (F4) a fatal signal while the forward path awaits: exactly one rollback, 0.1.18 never linked/started after the signal.
f4() { # case, log line, expected exit
  marker
  echo "== (F4 $1) SIGTERM while the forward path awaits"
  L=$R/case-f4-$1.log; expected=$3
  nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --run > "$L" 2>&1 &
  child=$!
  wait_log "$2" "$L" || die "did not reach F4 $1"
  kill -TERM "$child" || die 'cannot deliver F4 SIGTERM'
  wait_child
  check "expected exit ($expected)" '[ "$rc" = "$expected" ]'
  check "exactly one rollback after receiving SIGTERM" 'grep -q "received SIGTERM" "$L" && [ $(grep -c "ROLLBACK:" "$L") = 1 ]'
  check "no link switch or start after the signal" '! sed -n "/received SIGTERM/,\$p" "$L" | grep -qE "phase (linked|started)"'
  if [ "$3" = 9 ]; then
    K=$(latest_backup)
    recorded_inode=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).identities["statev2.sqlite"].ino)' "$K/manifest.json")
    check 'failed old start leaves unit stopped, with original inode restored and old link' '[ "$(mainpid)" = 0 ] && [ "$(readlink "$R/bin/t3")" = "$T3U_OLD_TARGET" ] && [ -z "$(ls -A "$K/userdata")" ] && grep -q "injected rehearsal fault: 0.1.17 start" "$R/desktop/T3-DOWN-run-this-to-restore-0.1.17.txt" && [ "$(stat -c %i "$U/statev2.sqlite")" = "$recorded_inode" ]'
    T3U_FAIL_OLD_START=0 upgrade --recover "$K" > "$R/recover-failed-old-start.log" 2>&1; rc=$?
    check 'manual recovery after failed old start exited 0' '[ "$rc" = 0 ]'
  fi
  check "link 0.1.17, 0.1.17 answering, original 17/17" 'readlink "$R/bin/t3" | grep -q 0.1.17 && wait_version 0.1.17 && [ "$(rows "$U/statev2.sqlite")" = 17/17 ]'
}
T3U_FAULT=slow-verify f4 verify "rehearsal: slow verify" 8
T3U_HEALTH_EXPECT=0.1.99 f4 upcheck "phase started" 8
T3U_FAULT=slow-verify T3U_FAIL_OLD_START=1 f4 failed-old-start "rehearsal: slow verify" 9

# (F1) resumable restore: the rollback fails on a LATER small-file restore, or after the DB trio returned; the manual line resumes.
for f in restore-small restore-after-db; do
  marker
  T3U_HEALTH_EXPECT=0.1.99 T3U_UP_MS=5000 T3U_FAULT=$f run_case "(F1 $f) rollback interrupted, then the manual line resumes it" "$f"
  K=$(latest_backup)
  check "rollback stopped (exit 9), T3 NOT started on a partial set" '[ $code = 9 ] && ! systemctl --user is-active --quiet $UNIT'
  RECOVER=$(recovery_line "$K") || die 'cannot read recovery command'
  sh -c "$RECOVER" > "$R/recover-$f.log" 2>&1; rc=$?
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
[ -n "$cg" ] && [ "$(basename "$cg")" = "$UNIT" ] || die 'wrong throwaway cgroup'
echo "$holder" > "/sys/fs/cgroup$cg/cgroup.procs" || die 'cannot move fixture holder into throwaway cgroup'
T3U_STOP_MS=2000 run_case "(g) non-dumpable holder INSIDE the T3 unit cgroup" g
kill -KILL "$holder" 2>/dev/null; wait "$holder" 2>/dev/null; holder=
check "exit 8" '[ $code = 8 ]'; check "only pre-stop intent, nothing moved" '[ $(backups) = $((n + 1)) ] && [ -z "$(ls "$(latest_backup)/userdata")" ]'; check "stop not proven per log" 'grep -q "stop NOT proven" "$R/case-g.log"'
check "0.1.17 answering" 'wait_version 0.1.17'
python3 -c "$holder_py" < "$R/home/userdata/statev2.sqlite" &
holder=$!
sleep 1
run_case "(h) non-dumpable holder OUTSIDE the T3 cgroup (residual risk, accepted structurally)" h
kill -KILL "$holder" 2>/dev/null; wait "$holder" 2>/dev/null; holder=
check "exit 0 (proof accepts it: outside the unit cgroup, not a T3 descendant)" '[ $code = 0 ]'
check "0.1.18 answering" '[ "$(version)" = 0.1.18 ]'
printf 'Rehearsal assertions: %s passed, %s failed\nLogs: %s\n' "$passes" "$fails" "$R"
[ "$fails" = 0 ]
