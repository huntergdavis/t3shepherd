#!/bin/sh
# Disposable #594 rehearsal: copies of both binaries, synthetic DB/WAL/auth fixtures,
# real systemd stop/start on one scratch unit, no live unit, network provider or timer.
set -u
umask 077
here=$(cd "$(dirname "$0")" && pwd)
mode=${1:-}
case "$mode" in ''|--smoke) ;; *) echo "Usage: $0 [--smoke]" >&2; exit 2;; esac
base=$HOME/workspace/t3shepherd-scratch
mkdir -p "$base" || exit 1
R=$(mktemp -d "$base/upgrade-0118-links.XXXXXXXX") || exit 1
RT=$R/runtime
U=$R/home/userdata
OLD=$U.0117
NEW=$U.0118
UNIT=t3-rehearsal-$(basename "$R").service
EXPIRY=${UNIT%.service}-expiry
PORT=3796
URL=http://127.0.0.1:$PORT/.well-known/t3/environment
child='' holder='' linked='' cookie_file=''
passes=0 kills=0 terms=0 manual_signals=0 hashes=0 fails_injected=0 trial_cases=0
cleanup() {
    if [ -n "$cookie_file" ]; then rm -f -- "$cookie_file" "${cookie_file%.*}.identity"; fi
    if [ -n "$child" ]; then kill -KILL "$child" 2>/dev/null; wait "$child" 2>/dev/null; fi
    if [ -n "$holder" ]; then kill -KILL "$holder" 2>/dev/null; wait "$holder" 2>/dev/null; fi
    if [ -n "$linked" ]; then
        systemctl --user stop "$EXPIRY.timer" "$EXPIRY.service" 2>/dev/null
        systemctl --user stop "$UNIT"
        systemctl --user disable --runtime "$UNIT"
    fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
die() { printf 'FAIL %s; evidence: %s\n' "$*" "$R" >&2; exit 1; }
pass() { printf '  PASS %s\n' "$*"; passes=$((passes + 1)); }
fixture() { python3 "$here/t3-upgrade-0118-rehearsal-fixture.py" "$@"; }
upgrade() { nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal "$@"; }
python3 -c 'import socket;s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind(("127.0.0.1",3796))' || die 'port 3796 is already in use'
mkdir -p "$R/home" "$R/bin" "$R/backups" "$R/desktop" "$R/desk" "$R/config" "$R/cache" "$R/run" "$RT" || die 'scratch setup'
for v in 0.1.17 0.1.18; do
    cp -a --reflink=auto "$HOME/.local/share/t3shepard/runtime/t3-$v-linux-x64" "$RT/" || die 'copy release binary'
done
export T3U_RUNTIME_NEW=$RT/t3-0.1.18-linux-x64 T3U_OLD_TARGET=$RT/t3-0.1.17-linux-x64/t3 T3U_LINK=$R/bin/t3 T3U_HOME=$R/home \
    T3U_UNIT=$UNIT T3U_DESCRIPTOR=$URL T3U_BACKUP_ROOT=$R/backups T3U_DESKTOP=$R/desktop T3U_DESK_DATA=$R/desk T3U_PI=0 \
    T3U_MIN_FREE=0 T3U_RESERVE=0 T3U_IDLE_MS=0 T3U_STOP_MS=30000 T3U_ROLLBACK_START_MS=300000 T3U_UP_MS=300000 \
    T3U_BOOT_FILE=$R/run/boot-id.fixture
reset_boot() { python3 -c 'import uuid;print(uuid.uuid4())' > "$T3U_BOOT_FILE"; }
reset_boot
unset T3U_FAULT T3U_HANG T3U_RELEASE_DIR T3U_FAIL_OLD_START T3U_HEALTH_EXPECT T3U_COOKIE_FILE
fixture registry "$R/desk/roles.db" || die 'scratch Desk registry'
cat > "$R/$UNIT" <<UNIT
[Unit]
Description=T3 0.1.18 userdata link rehearsal (#594): throwaway server
[Service]
ExecCondition=/usr/bin/node "$here/t3-upgrade-0118.mjs" --rehearsal --guard-start
ExecStart=/usr/bin/python3 "$here/t3-upgrade-0118-rehearsal-fixture.py" serve "$R" --base-dir "$R/home" --host 127.0.0.1 --port $PORT
Environment=T3CODE_HOME=$R/home T3U_HOME=$R/home T3U_LINK=$R/bin/t3
Environment=T3U_UNIT=$UNIT T3U_DESCRIPTOR=$URL T3U_BACKUP_ROOT=$R/backups T3U_DESKTOP=$R/desktop T3U_PI=0 T3U_BOOT_FILE=$T3U_BOOT_FILE
Environment=T3U_OLD_TARGET=$T3U_OLD_TARGET T3U_RUNTIME_NEW=$T3U_RUNTIME_NEW
WorkingDirectory=$R/home
# Leave the deliberate fixture holder in the cgroup for the stop-proof regression.
KillMode=process
Nice=10
UNIT
systemctl --user link --runtime "$R/$UNIT" || die 'cannot link throwaway unit'
linked=1
printf 'Rehearsal scratch: %s\n' "$R"

version() { curl -fsS -m 2 "$URL" 2>/dev/null | jq -r .serverVersion 2>/dev/null; }
wait_version() { for _ in $(seq 1 1200); do [ "$(version)" = "$1" ] && return 0; sleep .25; done; return 1; }
pid() { systemctl --user show "$UNIT" -p MainPID --value; }
stop_unit() { systemctl --user stop "$UNIT" || die 'scratch stop'; [ "$(pid)" = 0 ] || die 'scratch PID not stopped'; }
start_old() {
    ln -s "$T3U_OLD_TARGET" "$T3U_LINK" || die 'old binary setup'
    systemctl --user start "$UNIT" && wait_version 0.1.17 || die 'scratch 0.1.17 did not start'
}
rows() {
    node --disable-warning=ExperimentalWarning -e 'const d=new (require("node:sqlite").DatabaseSync)(process.argv[1],{readOnly:true}); const r=d.prepare("SELECT COUNT(*) n, MAX(x) m FROM rehearsal_marker").get(); console.log(r.n+"/"+r.m);d.close()' "$1/statev2.sqlite"
}
start_old
cookie_file=$R/synthetic-cookie.private
fixture cookie "$R" "$cookie_file" pair || die 'synthetic 0.1.17 browser pairing failed'
export T3U_COOKIE_FILE=$cookie_file
stop_unit
mkdir -p "$U/providers/antigravity" "$U/secrets"
printf 'synthetic-old-profile\n' > "$U/providers/antigravity/session.fixture"
printf '[]\n' > "$U/secrets/cloud-agent-activity-pending-removals.bin"
# Initial template; seed each stopped trial again so rows 2..17 require the original WAL.
fixture seed "$U" || die 'initial WAL fixture'
cp -a --reflink=auto "$R/home" "$R/cold" || die 'copy cold template'
mv "$R/home" "$R/base-home"; mv "$R/bin" "$R/base-bin"

prepare() {
    D=$R/$1
    mkdir "$D" "$R/bin" || die 'case setup'
    cp -a --reflink=auto "$R/cold" "$R/home" || die 'reset cold fixture'
    L=$D/run.log; G=$D/gates; mkdir "$G" || die 'gate setup'
    start_old
}
finish() {
    stop_unit
    if systemctl --user is-active --quiet "$EXPIRY.timer"; then die 'trial timer still armed after case'; fi
    mv "$R/home" "$D/home"; mv "$R/bin" "$D/bin"; mv "$R/backups" "$D/journal"
    mkdir "$R/backups" || die 'reset scratch lock root'
}
wait_log() {
    for _ in $(seq 1 1800); do
        grep -Fq -- "$1" "$2" 2>/dev/null && return 0
        kill -0 "$child" 2>/dev/null || return 1
        sleep .2
    done
    return 1
}
pause() { wait_log "rehearsal: paused at $1 [gate]" "$2" || die "did not reach $1 (see $2)"; }
release() { touch "$G/$1" || die 'release gate'; }
spawn_run() {
    T3U_HANG=$1 T3U_RELEASE_DIR=$G T3U_FAULT=${fault:-} nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --run > "$L" 2>&1 &
    child=$!
}
spawn_recover() {
    T3U_HANG=$1 T3U_RELEASE_DIR=$G nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --recover > "$2" 2>&1 &
    child=$!
}
wait_child() { wait "$child" 2>/dev/null; rc=$?; child=''; }
seed_stopped() {
    pause stopped "$L"
    fixture seed "$U" && fixture fingerprint "$U" > "$D/original.json" || die 'stopped fingerprint'
    # This oracle must detect omission of the authentic WAL (Astra B).
    mkdir "$D/main-only" && cp "$U/statev2.sqlite" "$D/main-only/" || die 'WAL oracle setup'
    [ "$(rows "$D/main-only")" = 1/1 ] || die 'WAL oracle did not distinguish lost committed rows'
}
check_original() {
    source=$U; [ ! -d "$OLD" ] || source=$OLD
    fixture fingerprint "$source" > "$D/observed.json" && cmp -s "$D/original.json" "$D/observed.json" || die 'old userdata inode/hash/size/mtime mismatch'
    pass 'stopped original tree, WAL and inodes unchanged'
}
check_before_start() {
    pause rollback-binary-selected "$1"
    [ "$(pid)" = 0 ] || die '0.1.17 started before selectors were verified'
    check_original
    hashes=$((hashes + 1))
    release rollback-binary-selected
}
assert_old() {
    wait_version 0.1.17 && [ "$(readlink "$T3U_LINK")" = "$T3U_OLD_TARGET" ] && [ "$(rows "$U")" = 17/17 ] || die '0.1.17 did not answer on all original WAL rows'
    if [ -d "$OLD" ]; then [ "$(readlink "$U")" = userdata.0117 ] || die 'wrong original selector'; fi
    pass '0.1.17 answering on all 17/17 original rows'
}
again() {
    old_pid=$(pid)
    upgrade --recover > "$D/recover-again.log" 2>&1 && [ "$old_pid" = "$(pid)" ] && grep -q 'nothing stopped or switched' "$D/recover-again.log" || die 'second recovery was not a no-op'
    pass 'second recovery has no moves and preserves the serving PID'
}
recover_stopped() {
    rm -f "$G/rollback-binary-selected"
    spawn_recover rollback-binary-selected "$D/recover.log"
    check_before_start "$D/recover.log"
    wait_child
    [ "$rc" = 0 ] || die 'manual recovery failed'
    assert_old
    again
}

# Real trial and clean rollback, using the same scratch browser session at every stage.
prepare success
fault=''; spawn_run stopped,copied,trial
seed_stopped; release stopped
pause copied "$L"
[ ! -e "$NEW/statev2.sqlite-shm" ] && [ ! -e "$NEW/logs" ] && cmp -s "$OLD/statev2.sqlite-wal" "$NEW/statev2.sqlite-wal" || die 'working copy did not preserve WAL / exclude SHM and logs'
[ ! -e "$NEW/secrets/cloud-agent-activity-pending-removals.bin" ] &&
    [ -f "$OLD/secrets/cloud-agent-activity-pending-removals.bin" ] &&
    [ ! -L "$NEW/providers/antigravity" ] && jq -e '.providerInstances.antigravity.enabled == false' "$NEW/settings.json" >/dev/null ||
    die 'candidate Connect/Antigravity hold not applied to a private copy'
pass 'working copy contains WAL, excludes SHM/logs/cloud link files, and disables Antigravity'
release copied; pause trial "$L"
[ "$(version)" = 0.1.18 ] && [ "$(readlink "$U")" = userdata.0118 ] && [ "$(rows "$U")" = 17/17 ] || die 'candidate did not serve the staged copy'
grep -Eq 'DB migration 164 -> 185; threads .*; MCP ok' "$L" || die 'real 0.1.18 migration/MCP not demonstrated'
grep -Fq "verified logical userdata path: $U" "$L" &&
    grep -Fq "logical userdata path unchanged after start: $U" "$L" || die 'logical userdata binding changed'
pass 'effective T3 unit base/ExecStart and logical userdata path unchanged'
fixture cookie "$R" "$cookie_file" check || die '0.1.18 rejected the original synthetic browser session'
grep -Fq 'environment identity unchanged=True; signing key unchanged=True' "$L" &&
    grep -Fq 'same browser session accepted=True; protected API HTTP=200' "$L" &&
    grep -Fq 'T3 Connect linked: NO' "$L" || die 'script authorization/Connect hold not proved'
pass '0.1.18 accepted the original cookie/key and Connect stayed unlinked'
printf 'synthetic-private-profile\n' > "$U/providers/antigravity/session.fixture"
node --disable-warning=ExperimentalWarning -e 'const d=new (require("node:sqlite").DatabaseSync)(process.argv[1]); d.exec("INSERT INTO rehearsal_marker VALUES (18)"); d.close()' "$U/statev2.sqlite" || die 'candidate marker write'
release trial; wait_child; [ "$rc" = 0 ] || die 'healthy trial did not exit 0'
pass '0.1.18 migration 164 -> 185 and isolated team_directory MCP roundtrip'
recover_stopped
fixture cookie "$R" "$cookie_file" check || die 'rollback rejected the original synthetic browser session'
pass 'rollback accepted the same original browser cookie'
IFS= read -r profile < "$U/providers/antigravity/session.fixture"
[ "$profile" = synthetic-old-profile ] || die 'trial profile write touched the original'
pass 'candidate-only profile write and row 18 did not reach the original'
finish
if [ "$mode" = --smoke ]; then printf 'Rehearsal smoke: %s passed\n' "$passes"; exit 0; fi

forward='journaled stopped directory-renamed old-selected copy-start copy-entry copy-end copy-verified copied trial-armed data-selected binary-selected started version-checked threads-checked mcp-checked pi-checked checks-complete authorization-checked trial'
reverse='rollback rollback-stopped rollback-data-selected rollback-binary-selected rollback-started rolled-back'
for sig in KILL TERM; do
    for at in $forward $reverse; do
        echo "== interrupted run: $sig $at"
        prepare "run-$sig-$at"
        case " $reverse " in *" $at "*) fault=after-start;; *) fault='';; esac
        spawn_run "stopped,$at,rollback-binary-selected"
        if [ "$at" != journaled ]; then
            seed_stopped
            [ "$at" = stopped ] || release stopped
        fi
        already_checked=0
        case "$at" in rollback-started|rolled-back) check_before_start "$L"; already_checked=1;; esac
        pause "$at" "$L"
        kill -s "$sig" "$child" || die "send $sig"
        if [ "$sig" = KILL ]; then
            wait_child; [ "$rc" = 137 ] || die 'expected SIGKILL exit 137'
            kills=$((kills + 1))
            if [ "$at" = directory-renamed ]; then
                [ ! -e "$U" ] && [ -d "$OLD" ] || die 'did not exercise the inaccessible userdata rename gap'
                # Loss of the journal is not loss of the old directory selector.
                printf '{"phase":' > "$R/backups/userdata-0118/phase.json"
            fi
            if [ "$at" = journaled ] || [ "$already_checked" = 1 ]; then
                upgrade --recover > "$D/recover.log" 2>&1 || die 'manual recovery from pre-stop/post-start failed'
                assert_old; again
            else
                check_original; recover_stopped
            fi
        else
            wait_log 'received SIGTERM' "$L" || die 'SIGTERM not delivered'
            terms=$((terms + 1))
            case "$at" in
                trial)
                    wait_child; [ "$rc" = 0 ] || die 'signal after trial became healthy changed result'; recover_stopped;;
                journaled)
                    wait_child; [ "$rc" = 8 ] || die 'expected pre-stop cancellation'; assert_old; again;;
                *)
                    if [ -n "$fault" ] && [ "$at" != rollback-binary-selected ]; then release "$at"; fi
                    [ "$already_checked" = 1 ] || check_before_start "$L"
                    wait_child
                    [ "$rc" = 8 ] && [ "$(grep -c 'ROLLBACK:' "$L")" = 1 ] || die 'SIGTERM did not have a single successful rollback'
                    assert_old; again;;
            esac
        fi
        finish
    done
    for at in $reverse; do
        echo "== interrupted manual recovery: $sig $at"
        prepare "recover-$sig-$at"
        fault=''; spawn_run stopped,started
        seed_stopped; release stopped; pause started "$L"
        kill -KILL "$child" && wait_child; [ "$rc" = 137 ] || die 'could not seed interrupted upgrade'
        M=$D/manual.log
        spawn_recover "$at,rollback-binary-selected" "$M"
        already_checked=0
        case "$at" in rollback-started|rolled-back) check_before_start "$M"; already_checked=1;; esac
        pause "$at" "$M"
        kill -s "$sig" "$child" || die 'signal manual recovery'
        if [ "$sig" = KILL ]; then
            wait_child; [ "$rc" = 137 ] || die 'manual SIGKILL not delivered'
            if [ "$already_checked" = 1 ]; then upgrade --recover > "$D/recover.log" 2>&1 || die 'resume after old start'; assert_old; again
            else check_original; recover_stopped; fi
        else
            wait_log 'finishing recovery or alerting with' "$M" || die 'manual SIGTERM not handled'
            [ "$at" = rollback-binary-selected ] || release "$at"
            [ "$already_checked" = 1 ] || check_before_start "$M"
            wait_child; [ "$rc" = 0 ] || die 'interrupted manual recovery did not finish'
            assert_old; again
        fi
        manual_signals=$((manual_signals + 1))
        finish
    done
done

for injected in journal-stopped directory-rename initial-data-link copy publish-copy activate-data activate-binary new-start after-start,rollback-data after-start,rollback-binary; do
    echo "== failed operation: $injected"
    prepare "fault-$injected"
    fault=$injected; need_resume=0
    case "$injected" in after-start,*) need_resume=1;; esac
    if [ "$injected" = journal-stopped ]; then
        spawn_run ''
        wait_child; [ "$rc" = 8 ] && grep -q 'journal write did not make valid progress' "$L" || die 'short journal did not fail safely'
        [ -d "$U" ] && [ ! -L "$U" ] && [ ! -e "$OLD" ] || die 'short stopped journal allowed directory rename'
        assert_old; again
    else
        spawn_run stopped,rollback-binary-selected
        seed_stopped; release stopped
        if [ "$need_resume" = 1 ]; then
            wait_child; [ "$rc" = 9 ] || die 'rollback fault did not fail closed'
            grep -q "Recovery:.*--recover" "$R/desktop/T3-DOWN-run-this-to-restore-0.1.17.txt" || die 'manual command missing from alert'
            check_original; recover_stopped
        else
            check_before_start "$L"
            wait_child; [ "$rc" = 8 ] || die 'failed forward operation did not roll back'
            assert_old; again
        fi
    fi
    fails_injected=$((fails_injected + 1))
    finish
done

# A SIGTERM during a manual restore whose old start actually fails: not a silent exit.
prepare manual-term-failed-start
fault=''; spawn_run stopped,started
seed_stopped; release stopped; pause started "$L"
kill -KILL "$child" && wait_child; [ "$rc" = 137 ] || die 'seed interrupted activation'
M=$D/manual.log
T3U_FAIL_OLD_START=1 T3U_HANG=rollback-binary-selected T3U_RELEASE_DIR=$G nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --recover > "$M" 2>&1 &
child=$!
pause rollback-binary-selected "$M"
kill -TERM "$child" && wait_log 'finishing recovery or alerting with' "$M" || die 'manual TERM not delivered'
check_before_start "$M"; wait_child
[ "$rc" = 9 ] && [ "$(pid)" = 0 ] && grep -q '0.1.17 start.*Recovery:.*--recover' "$R/desktop/T3-DOWN-run-this-to-restore-0.1.17.txt" || die 'manual interruption missing actionable alert'
pass 'failed old start after manual SIGTERM keeps exact recovery command'
recover_stopped; finish

prepare unexpected-candidate
mkdir "$NEW"
upgrade --run > "$L" 2>&1; rc=$?
[ "$rc" = 8 ] && [ ! -L "$U" ] || die 'unexpected candidate path was not refused'
assert_old; finish
prepare nested-link
ln -s statev2.sqlite "$U/refused-link"
upgrade --run > "$L" 2>&1; rc=$?
[ "$rc" = 8 ] && grep -q 'symlink inside copied userdata' "$L" || die 'nested link was not refused'
assert_old; finish

# Real transient timers on the throwaway manager, never the live timers. Scale only
# the rehearsal's durations; production uses exactly 45 minutes. Unit tests also
# check the literal minute-44/minute-45 policy using a synthetic clock.
wait_phase() {
    for _ in $(seq 1 700); do
        [ "$(jq -r '.phase // empty' "$R/backups/userdata-0118/phase.json" 2>/dev/null)" != "$1" ] || return 0
        sleep .25
    done
    die "timed out waiting for phase $1"
}
start_trial() {
    fault=''; T3U_TRIAL_MS=$1 spawn_run stopped,trial
    seed_stopped; release stopped; pause trial "$L"
    systemctl --user is-active --quiet "$EXPIRY.timer" || die 'deadline missing during a live trial'
}
let_trial_run() { release trial; wait_child; [ "$rc" = 0 ] || die 'trial unhealthy'; }
assert_forward_only() {
    upgrade --recover > "$D/refused-recover.log" 2>&1; rc=$?
    [ "$rc" = 2 ] && grep -q 'forward-only commit' "$D/refused-recover.log" || die 'post-fence recovery was not refused'
    pass 'forward-only fence refuses --recover'
}
assert_committed() {
    [ "$(jq -r .phase "$R/backups/userdata-0118/phase.json")" = committed ] && wait_version 0.1.18 || die 'committed 0.1.18 is not serving'
    [ -f "$NEW/secrets/cloud-agent-activity-pending-removals.bin" ] && cmp -s "$OLD/secrets/cloud-agent-activity-pending-removals.bin" "$NEW/secrets/cloud-agent-activity-pending-removals.bin" || die 'held Connect bytes not restored'
    [ "$(stat -c '%A' "$OLD" | cut -c3)" = '-' ] || die 'old slot not read-only'
    assert_forward_only
    pass 'COMMIT restored exact Connect files and left original read-only'
}

prepare trial-no-commit
start_trial 45000; let_trial_run
wait_phase rolled-back
assert_old; again
pass 'real dead-man timer rolled back a healthy trial without COMMIT'
trial_cases=$((trial_cases + 1)); finish

prepare trial-killed-run
start_trial 45000
kill -KILL "$child" && wait_child; [ "$rc" = 137 ] || die 'main trial process was not killed'
check_original
wait_phase rolled-back
assert_old; again
pass 'real independent timer restored 0.1.17 after SIGKILL of the trial process'
trial_cases=$((trial_cases + 1)); finish

prepare trial-reboot
start_trial 120000; let_trial_run
stop_unit
systemctl --user stop "$EXPIRY.timer" || die 'simulate loss of transient timer on reboot'
reset_boot
systemctl --user start "$UNIT"
[ "$(pid)" = 0 ] || die 'boot guard started an expired trial after boot change'
check_original; recover_stopped
pass 'simulated reboot denied candidate startup; one --recover restored the original'
trial_cases=$((trial_cases + 1)); finish

prepare trial-commit-race
start_trial 60000; let_trial_run
M=$D/commit.log
T3U_HANG=commit-files-restored T3U_RELEASE_DIR=$G nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --commit > "$M" 2>&1 &
child=$!
pause commit-files-restored "$M"
for _ in $(seq 1 700); do
    state=$(systemctl --user show "$EXPIRY.service" -p ActiveState --value)
    [ "$state" != activating ] || break
    sleep .25
 done
[ "$state" = activating ] || die 'did not see the expiry service contend with COMMIT'
release commit-files-restored
wait_child; [ "$rc" = 0 ] || die 'winning COMMIT did not complete'
assert_committed
pass 'real deadline service contended with COMMIT; only COMMIT won'
trial_cases=$((trial_cases + 1)); finish

prepare trial-killed-commit
start_trial 120000; let_trial_run
M=$D/commit.log
T3U_HANG=commit-files-restored T3U_RELEASE_DIR=$G nice -n 10 node "$here/t3-upgrade-0118.mjs" --rehearsal --commit > "$M" 2>&1 &
child=$!
pause commit-files-restored "$M"
kill -KILL "$child" && wait_child; [ "$rc" = 137 ] || die 'could not kill COMMIT before restart'
assert_forward_only
systemctl --user start "$UNIT"
[ "$(pid)" = 0 ] || die 'startup guard allowed incomplete COMMIT'
upgrade --commit > "$D/commit-resume.log" 2>&1 || die 'could not resume interrupted COMMIT'
assert_committed
pass 'SIGKILL after Connect restoration required exactly one forward continuation: --commit'
trial_cases=$((trial_cases + 1)); finish

# Original stop-proof invariants: a readable holder outside and an unreadable one
# inside must prevent the only original-directory rename. The documented unreadable
# foreign-holder residual risk remains accepted by policy.
holder_py='import ctypes, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); ctypes.CDLL(None).prctl(4, 0, 0, 0, 0); time.sleep(900)'
for where in readable inside outside; do
    prepare "holder-$where"
    if [ "$where" = readable ]; then sleep 900 3< "$U/statev2.sqlite" & holder=$!
    else python3 -c "$holder_py" < "$U/statev2.sqlite" & holder=$!; sleep 1; fi
    if [ "$where" = inside ]; then
        cg=$(systemctl --user show "$UNIT" -p ControlGroup --value)
        [ "$(basename "$cg")" = "$UNIT" ] && echo "$holder" > "/sys/fs/cgroup$cg/cgroup.procs" || die 'fixture cgroup move'
    fi
    T3U_STOP_MS=2000 upgrade --run > "$L" 2>&1; rc=$?
    kill -KILL "$holder" 2>/dev/null; wait "$holder" 2>/dev/null; holder=''
    if [ "$where" = outside ]; then
        [ "$rc" = 0 ] && wait_version 0.1.18 || die 'outside non-dumpable residual case changed'
        pass 'outside non-dumpable residual risk accepted as documented'
        upgrade --recover > "$D/recover.log" 2>&1 || die 'recover outside-holder trial'
        assert_old
    else
        [ "$rc" = 8 ] && [ ! -e "$OLD" ] && grep -q 'stop NOT proven' "$L" || die 'unproved stop moved userdata'
        assert_old
    fi
    finish
done
printf 'Crash matrix: SIGKILL=%s SIGTERM=%s manual-interruptions=%s pre-start-hash=%s failed-ops=%s trial-cases=%s\n' "$kills" "$terms" "$manual_signals" "$hashes" "$fails_injected" "$trial_cases"
printf 'Rehearsal assertions: %s passed, 0 failed\nLogs: %s\n' "$passes" "$R"