#!/usr/bin/env bash
# One-command deploy for the t3shepherd services. The caller is procedurally the VP:
# same-UID trust, no enforced identity.
#
#   scripts/deploy.sh <desk|watcher|wake> <merge-sha> [--dry-run] [--issue N] [--skip-status]
#   scripts/deploy.sh audit
#
# A host-wide lock is held from before the gates until the end, so deploys never overlap.
# Gates, in order. A gate that fails refuses the deploy and changes nothing:
#   1. merge-sha is a full commit that is already on origin/main;
#   2. every push run on main for merge-sha completed successfully;
#   3. the release currently running is an ancestor of merge-sha (no regression).
# Release folders are immutable. A new one is built from a clean `git archive` in a fresh
# .partial folder. An existing one must match a fresh archive of merge-sha exactly or it
# is refused. Verified releases are read-only.
# Switch: desk moves the t3shepard-current symlink; watcher and wake set WorkingDirectory
# in their enabled unit file. If the switch, the restart, any health check, or an
# INT/TERM arrives after the switch starts, the previous release is restored and restarted.
# Every outcome is logged.
# `audit` lists the release each service runs and flags t3shepherd processes that still
# run from the development checkout.
set -euo pipefail

REPO=${T3_DEPLOY_REPO:-/home/hunter/workspace/t3shepard}
RELEASES=${T3_DEPLOY_RELEASES:-/home/hunter/workspace/t3shepard-releases}
CURRENT=${T3_DEPLOY_CURRENT:-/home/hunter/workspace/t3shepard-current}
UNITS=${T3_DEPLOY_UNITS:-$HOME/.config/systemd/user}
LOG=${T3_DEPLOY_LOG:-$HOME/.local/share/t3shepard/deploy.log}
GH_REPO=${T3_DEPLOY_GH_REPO:-huntergdavis/t3shepherd}
HEALTH_TIMEOUT=${T3_DEPLOY_HEALTH_TIMEOUT:-150}
SETTLE=${T3_DEPLOY_SETTLE:-12}
LOCAL_URL=${T3_DEPLOY_LOCAL_URL:-http://127.0.0.1:3774/desk/}
LAN_URL=${T3_DEPLOY_LAN_URL:-http://192.168.0.209:3774/desk/}
TEAM_CHECK=${T3_DEPLOY_TEAM_CHECK:-1}
CALLER="$(id -un)@$(hostname) (claimed VP; procedural)"

say() { echo "deploy: $*"; }
refuse() { echo "deploy: REFUSED: $*" >&2; exit 2; }
log_line() { mkdir -p "$(dirname "$LOG")"; echo "$(date -Is) $*" >> "$LOG"; }

unit_for() {
  case "$1" in
    desk) echo t3shepherd.service ;;
    watcher) echo t3shepherd-approval-watcher.service ;;
    wake) echo t3shepherd-completion-wake.service ;;
    *) return 1 ;;
  esac
}

running_release() {
  case "$1" in
    desk) readlink -f "$CURRENT" 2>/dev/null || true ;;
    *) { sed -n 's/^WorkingDirectory=//p' "$UNITS/$(unit_for "$1")" 2>/dev/null || true; } | tail -1 ;;
  esac
}

release_sha() { # full SHA of a release folder: .source-sha, else its short-SHA folder name
  local dir=$1
  if [[ -f "$dir/.source-sha" ]]; then cat "$dir/.source-sha"; return; fi
  git -C "$REPO" rev-parse --verify --quiet "$(basename "$dir")^{commit}" 2>/dev/null || true
}

audit() {
  local status=0 service dir
  for service in desk watcher wake; do
    dir=$(running_release "$service")
    printf '%-8s %-38s %-9s %s %s\n' "$service" "$(unit_for "$service")" \
      "$(systemctl --user is-active "$(unit_for "$service")" 2>/dev/null || true)" \
      "${dir:-?}" "$(release_sha "${dir:-/nonexistent}" | cut -c1-12)"
  done
  while read -r pid args; do
    case "$args" in
      *"$REPO/scripts/"*|*"$REPO/server.mjs"*|*"$REPO/lib/"*)
        echo "STALE pid=$pid runs from the development checkout: $args"; status=3 ;;
    esac
  done < <(ps -eo pid=,args= | grep -E '(^|[ /])node ' || true)
  return $status
}

if [[ ${1:-} == audit ]]; then audit; exit $?; fi

SERVICE=${1:-}; SHA=${2:-}; shift 2 || true
DRY=0; ISSUE=''; SKIP_STATUS=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --issue) ISSUE=${2:-}; [[ $ISSUE =~ ^[1-9][0-9]{0,6}$ ]] || refuse "--issue needs an issue number"; shift ;;
    --skip-status) SKIP_STATUS=1 ;;
    *) refuse "unknown argument $1" ;;
  esac
  shift
done
UNIT=$(unit_for "$SERVICE") || refuse "service must be desk, watcher or wake"
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || refuse "merge-sha must be a full 40-character commit SHA"

# Self-check (#542): before any release side effects, resolve the requested target to an
# immutable commit and require the executing deploy.sh to match its copy there byte-for-byte.
# Fail closed on a missing/unreadable/different copy. No override bypasses this.
_SELF_SCRIPT=$(readlink -f "${BASH_SOURCE[0]:-$0}" 2>/dev/null || true)
[[ -n $_SELF_SCRIPT && -r $_SELF_SCRIPT ]] || refuse "cannot resolve the running deploy.sh path; run a readable copy of scripts/deploy.sh"
git -C "$REPO" cat-file -e "$SHA^{commit}" 2>/dev/null || refuse "$SHA is not a commit in $REPO"
git -C "$REPO" cat-file -e "$SHA:scripts/deploy.sh" 2>/dev/null || \
  refuse "target commit ${SHA:0:12} has no scripts/deploy.sh; use the reviewed target script (git -C $REPO show $SHA:scripts/deploy.sh) and re-run from a matching copy"
_SELF_TARGET=$(mktemp 2>/dev/null) || refuse "cannot create a temp file for the deploy.sh self-check"
trap 'rm -f "$_SELF_TARGET" 2>/dev/null' EXIT
if ! git -C "$REPO" show "$SHA:scripts/deploy.sh" > "$_SELF_TARGET" 2>/dev/null; then
  rm -f "$_SELF_TARGET"; refuse "target commit ${SHA:0:12} scripts/deploy.sh is unreadable; use the reviewed target script and re-run from a matching copy"
fi
[[ -s $_SELF_TARGET ]] || { rm -f "$_SELF_TARGET"; refuse "target commit ${SHA:0:12} scripts/deploy.sh is empty; use the reviewed target script and re-run from a matching copy"; }
if ! cmp -s "$_SELF_TARGET" "$_SELF_SCRIPT"; then
  rm -f "$_SELF_TARGET"; refuse "executing deploy.sh differs from $SHA:scripts/deploy.sh; run the matching reviewed copy (git -C $REPO show $SHA:scripts/deploy.sh) instead of overriding or a stale script"
fi
rm -f "$_SELF_TARGET"
trap - EXIT

# One deploy at a time, host-wide, from before the gates until the end.
mkdir -p "$RELEASES"
exec 9>"$RELEASES/.deploy.lock"
flock -n 9 || refuse "another deploy is running"

# Gate 1: merged on origin/main.
if [[ ${T3_DEPLOY_NO_FETCH:-0} != 1 ]]; then git -C "$REPO" fetch -q origin main; fi
git -C "$REPO" cat-file -e "$SHA^{commit}" 2>/dev/null || refuse "$SHA is not a commit in $REPO"
git -C "$REPO" merge-base --is-ancestor "$SHA" origin/main || refuse "$SHA is not on origin/main"

# Gate 2: post-merge CI on main succeeded.
RUNS=$(gh run list -R "$GH_REPO" --commit "$SHA" --branch main --event push --json databaseId,status,conclusion)
CI=$(node -e '
  const runs = JSON.parse(process.argv[1]);
  if (!runs.length) { console.log("none"); process.exit(0); }
  const bad = runs.filter(r => r.status !== "completed" || r.conclusion !== "success");
  console.log(bad.length ? "not-green:" + bad.map(r => r.databaseId + "=" + (r.conclusion || r.status)).join(",")
    : "green:" + runs.map(r => r.databaseId).join(","));' "$RUNS")
[[ $CI == green:* ]] || refuse "post-merge CI for $SHA is $CI"

# Gate 3: no regression from what is running now.
PREV=$(running_release "$SERVICE")
[[ -n $PREV && -d $PREV ]] || refuse "cannot find the running release for $SERVICE"
PREV_SHA=$(release_sha "$PREV")
[[ -n $PREV_SHA ]] || refuse "cannot resolve the commit of the running release $PREV"
if [[ $PREV_SHA != "$SHA" ]]; then
  git -C "$REPO" merge-base --is-ancestor "$PREV_SHA" "$SHA" ||
    refuse "running release ${PREV_SHA:0:12} is not an ancestor of $SHA (would regress)"
fi

DIR="$RELEASES/${SHA:0:7}"
say "plan: $SERVICE ($UNIT) ${PREV_SHA:0:12} -> ${SHA:0:12}; release $DIR; CI ${CI#green:}"
if [[ $DRY == 1 ]]; then say "dry run: gates passed, nothing changed"; exit 0; fi

# Stage or verify the release (immutable).
VERIFY=$(mktemp -d "$RELEASES/.verify-XXXXXX")
trap 'chmod -R u+w "$VERIFY" 2>/dev/null; rm -rf "$VERIFY"' EXIT
git -C "$REPO" archive "$SHA" | tar -x -C "$VERIFY"
if [[ -d $DIR ]]; then
  if [[ -f $DIR/.source-sha && $(cat "$DIR/.source-sha") != "$SHA" ]]; then refuse "$DIR records a different commit"; fi
  diff -rq --no-dereference --exclude=.source-sha --exclude=.vp-deploy-receipt "$VERIFY" "$DIR" >/dev/null ||
    refuse "$DIR does not match a fresh archive of ${SHA:0:12}; remove or rename it, then retry"
  if [[ ! -f $DIR/.source-sha ]]; then chmod u+w "$DIR"; echo "$SHA" > "$DIR/.source-sha"; fi
else
  chmod -R u+w "$DIR.partial" 2>/dev/null || true
  rm -rf "$DIR.partial"
  mv -T "$VERIFY" "$DIR.partial"
  echo "$SHA" > "$DIR.partial/.source-sha"
  mv -T "$DIR.partial" "$DIR"
  VERIFY=$(mktemp -d "$RELEASES/.verify-XXXXXX")
fi
for entry in server.mjs scripts/approval-broker.mjs scripts/completion-wake.mjs scripts/team-mcp.mjs; do
  if [[ -f $DIR/$entry ]]; then node --check "$DIR/$entry" || refuse "$entry fails node --check"; fi
done
chmod -R a-w "$DIR"

INVOCATION=''
switch_to() { # switch the service to release $1 and restart it; returns non-zero on any failure
  local target=$1 file tmp
  if [[ $SERVICE == desk ]]; then
    ln -sfn "$target" "$CURRENT.new" && mv -T "$CURRENT.new" "$CURRENT" || return 1
  else
    file="$UNITS/$UNIT"
    tmp=$(mktemp "$file.XXXXXX") || return 1
    sed "s#^WorkingDirectory=.*#WorkingDirectory=$target#" "$file" > "$tmp" && mv "$tmp" "$file" || { rm -f "$tmp"; return 1; }
    systemctl --user daemon-reload || return 1
    [[ $(systemctl --user show "$UNIT" -p WorkingDirectory --value) == "$target" ]] ||
      { echo "switch: $UNIT effective WorkingDirectory is not $target (drop-in override?)"; return 1; }
  fi
  systemctl --user restart "$UNIT" || return 1
  INVOCATION=$(systemctl --user show "$UNIT" -p InvocationID --value 2>/dev/null || true)
}

within() { # within SECONDS COMMAND...: poll once a second until the command succeeds
  local deadline=$((SECONDS + $1)); shift
  until "$@"; do (( SECONDS < deadline )) || return 1; sleep 1; done
}
active() { [[ $(systemctl --user is-active "$UNIT" 2>/dev/null) == active ]]; }
http_ok() { [[ $(curl -s -o /dev/null -m 5 -w '%{http_code}' "$1") == 200 ]]; }
logged() { # a line from THIS invocation of the unit only; without an InvocationID there is no proof
  [[ $INVOCATION =~ ^[0-9a-f]{32}$ ]] || return 1
  journalctl --user -u "$UNIT" "_SYSTEMD_INVOCATION_ID=$INVOCATION" --no-pager 2>/dev/null | grep -qE "$1"
}
team_ok() {
  printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"team_directory","arguments":{"project":"t3shepherd","role":"VP"}}}' |
    timeout 20 node "$CURRENT/scripts/team-mcp.mjs" 2>/dev/null | grep -q 'approvalAuthority'
}
cwd_ok() { # the running process really works in the target release
  local pid
  pid=$(systemctl --user show "$UNIT" -p MainPID --value 2>/dev/null || echo 0)
  [[ $pid =~ ^[0-9]+$ && $pid -gt 0 && -e /proc/$pid/cwd ]] || return 0
  [[ $(readlink -f "/proc/$pid/cwd") == "$(readlink -f "$1")" ]]
}

healthy() { # healthy TARGET
  within "$HEALTH_TIMEOUT" active || { echo "health: $UNIT not active"; return 1; }
  cwd_ok "$1" || { echo "health: $UNIT is not running from $1"; return 1; }
  local restarts
  restarts=$(systemctl --user show "$UNIT" -p NRestarts --value)
  case $SERVICE in
    desk)
      within "$HEALTH_TIMEOUT" http_ok "$LOCAL_URL" || { echo "health: $LOCAL_URL not 200"; return 1; }
      within "$HEALTH_TIMEOUT" http_ok "$LAN_URL" || { echo "health: $LAN_URL not 200"; return 1; }
      # Issue #508: every module in the desk static ES import graph must be served.
      if [[ -f "$1/public/app.js" ]]; then
        local modules
        modules=$(node - "$1" <<'NODE'
const fs = require("fs");
const path = require("path");
const root = process.argv[2];
const publicDir = path.join(root, "public");
const seen = new Set();
const stack = ["app.js"];
while (stack.length) {
  const rel = stack.pop();
  if (seen.has(rel)) continue;
  seen.add(rel);
  const full = path.join(publicDir, rel);
  if (!fs.existsSync(full)) { process.stderr.write("health: missing public file: " + rel + "\n"); process.exit(2); }
  const source = fs.readFileSync(full, "utf8");
  const specs = new Set();
  const patterns = [
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"'"'"\n]*?\s+from\s+)?['"]([^'"\n]+)['"]/g,
    /(?:^|\n)\s*import\s+['"]([^'"\n]+)['"]/g,
  ];
  for (const pattern of patterns) { let m; while ((m = pattern.exec(source))) specs.add(m[1]); }
  for (const spec of specs) {
    if (!spec.startsWith(".")) continue;
    const resolved = path.normalize(path.join(path.dirname(rel), spec));
    if (!resolved || resolved.startsWith("..")) continue;
    if (!seen.has(resolved)) stack.push(resolved);
  }
}
process.stdout.write([...seen].join("\n"));
NODE
) || { echo "health: could not enumerate desk import graph"; return 1; }
        for rel in $modules; do
          within "$HEALTH_TIMEOUT" http_ok "${LOCAL_URL}${rel}" || { echo "health: ${LOCAL_URL}${rel} not 200"; return 1; }
        done
      fi
      if [[ $TEAM_CHECK == 1 ]]; then
        within "$HEALTH_TIMEOUT" team_ok || { echo "health: team_directory VP lookup failed"; return 1; }
      fi ;;
    watcher) within "$HEALTH_TIMEOUT" logged 'Approval broker ready' || { echo "health: watcher never ready"; return 1; } ;;
    wake) within "$HEALTH_TIMEOUT" logged 'Completion wake sweep .*"interrupted":false' || { echo "health: no complete wake sweep"; return 1; } ;;
  esac
  sleep "$SETTLE"
  active && [[ $(systemctl --user show "$UNIT" -p NRestarts --value) == "$restarts" ]] ||
    { echo "health: $UNIT restarted or stopped while settling"; return 1; }
}

rollback() { # restore PREV and report; always records the outcome
  local why=$1
  say "$why; rolling back to $PREV"
  if switch_to "$PREV" && healthy "$PREV"; then RESULT="rolled-back"; else RESULT="rollback-unhealthy"; fi
  log_line "$RESULT $SERVICE ${SHA:0:12} prev=${PREV_SHA:0:12} reason=\"$why\" by $CALLER"
  say "$RESULT ($why)"
  exit 1
}

trap 'rollback "interrupted"' INT TERM
if ! switch_to "$DIR"; then rollback "switch or restart failed"; fi
if ! healthy "$DIR"; then rollback "health check failed"; fi
trap - INT TERM

LINE="deployed $SERVICE ${SHA:0:12} prev=${PREV_SHA:0:12} ci=${CI#green:} release=$DIR by $CALLER"
log_line "$LINE"
mkdir -p "$RELEASES/.receipts"
printf 'deployed %s to %s at %s by %s; post-merge CI %s; previous release (rollback target): %s\n' \
  "${SHA:0:7}" "$UNIT" "$(date -Is)" "$CALLER" "${CI#green:}" "$PREV" \
  > "$RELEASES/.receipts/${SHA:0:7}-$SERVICE-$(date +%Y%m%dT%H%M%S).txt"
if [[ -n $ISSUE && $SKIP_STATUS != 1 ]]; then
  gh issue comment "$ISSUE" -R "$GH_REPO" -b "Deployed with scripts/deploy.sh: $LINE" >/dev/null ||
    say "warning: the deploy succeeded but commenting on issue #$ISSUE failed"
fi
# Status labels (#130): best effort; a hook failure never undoes a verified deploy.
# The hook only knows the canonical t3shepherd project, so it runs only for that repository.
# --skip-status defers deployment reporting and issue closure (e.g. until functional
# qualification of a feature that needs post-deploy setup). Run the hook manually after.
if [[ $SKIP_STATUS == 1 ]]; then
  say "note: status labels skipped (--skip-status); after qualification run: node scripts/status-label.mjs deployed --project t3shepherd --sha $SHA${ISSUE:+ --issue $ISSUE}"
elif [[ -f $DIR/scripts/status-label.mjs ]]; then
  if [[ $GH_REPO != huntergdavis/t3shepherd ]]; then
    say "note: status labels skipped because T3_DEPLOY_GH_REPO=$GH_REPO is not huntergdavis/t3shepherd"
  else
    node --no-warnings "$DIR/scripts/status-label.mjs" deployed --project t3shepherd --sha "$SHA" ${ISSUE:+--issue "$ISSUE"} >/dev/null ||
      say "warning: the deploy succeeded but the status labels were not updated; rerun: node scripts/status-label.mjs deployed --project t3shepherd --sha $SHA${ISSUE:+ --issue $ISSUE}"
  fi
fi
say "$LINE"
