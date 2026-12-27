#!/bin/sh
# Operator only: arm requires the VP's separate written GO. Never starts T3 itself.
set -u
normal=t3shepherd-planned-t3-restart.timer
upgrade=t3shepherd-upgrade-0118.timer
normal_service=t3shepherd-planned-t3-restart.service
window='2026-12-28 23:00:00'
mode=${1:-}
if [ "$#" != 1 ] || { [ "$mode" != --arm ] && [ "$mode" != --undo ]; }; then
    echo "Usage: $0 --arm|--undo (arm only after written GO)" >&2
    exit 2
fi
umask 077
lock=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/t3-upgrade-0118.lock
[ ! -L "$lock" ] || { echo 'Refused: restart lock is a symlink' >&2; exit 2; }
exec 9>>"$lock" || exit 2
/usr/bin/flock -n 9 || { echo 'Refused: planned restart or upgrade lock held' >&2; exit 2; }
ctl() { systemctl --user "$@"; }
next() { ctl --timestamp=unix show "$1" -p NextElapseUSecRealtime --value; }
epoch() {
    case "$1" in ''|n/a|0) return 1;; esac
    date -d "$1" +%s
}
active() { [ "$(ctl is-active "$1")" = active ]; }
enabled() { [ "$(ctl is-enabled "$1")" = enabled ]; }
print_states() {
    for timer in "$normal" "$upgrade"; do
        e=$(ctl is-enabled "$timer"); a=$(ctl is-active "$timer"); n=$(next "$timer")
        printf '%s: %s/%s next=%s\n' "$timer" "${e:-unknown}" "${a:-unknown}" "${n:-none}"
    done
}
future() {
    raw=$(next "$1") && n=$(epoch "$raw") && [ "$n" -gt "$(date +%s)" ]
}
off() {
    e=$(ctl is-enabled "$1"); a=$(ctl is-active "$1"); n=$(next "$1") || return 1
    [ "$e" = disabled ] && [ "$a" = inactive ] || return 1
    case "$n" in ''|0|n/a) return 0;; *) return 1;; esac
}
normal_ready() { enabled "$normal" && active "$normal" && future "$normal"; }
normal_idle() {
    state=$(ctl show "$normal_service" -p ActiveState --value) && job=$(ctl show "$normal_service" -p Job --value) || return 1
    case "$state" in inactive|failed) ;; *) return 1;; esac
    case "$job" in ''|0|'0 /'|n/a) return 0;; *) return 1;; esac
}
restore_normal() {
    # Never disarm the last timer before the replacement is verified. A failed
    # enable leaves the old selection intact so the fallback can retry safely.
    ctl enable --now "$normal" && normal_ready || return 1
    ctl disable --now "$upgrade" && off "$upgrade"
}
failed() {
    trap '' HUP INT TERM
    echo "Timer change failed ($1); restoring the normal restart and disabling the upgrade." >&2
    if ! restore_normal; then
        echo "URGENT: could not verify safe timer state. Restore manually: systemctl --user enable --now $normal; systemctl --user disable --now $upgrade" >&2
    fi
    print_states
    exit 1
}
trap 'failed interrupted' HUP INT TERM
if [ "$mode" = --undo ]; then
    restore_normal || failed undo
else
    target=$(TZ=America/Los_Angeles date -d "$window" +%s) && [ "$target" -gt "$(date +%s)" ] || failed 'upgrade window is not in the future'
    normal_idle || failed 'normal restart is active or queued'
    ctl enable --now "$upgrade" && enabled "$upgrade" && active "$upgrade" || failed 'could not arm the upgrade'
    raw=$(next "$upgrade") && actual=$(epoch "$raw") && [ "$actual" = "$target" ] || failed 'wrong or absent upgrade elapse'
    ctl disable --now "$normal" && off "$normal" && normal_idle || failed 'normal timer or service did not quiesce'
fi
print_states