#!/usr/bin/env bash
# One-command, VP-only deploy for the t3shepherd services.
#
#   scripts/deploy.sh <desk|watcher|wake> <merge-sha> [--dry-run] [--issue N]
#   scripts/deploy.sh audit
#
# Gates, in order. A gate that fails refuses the deploy and changes nothing:
#   1. merge-sha is a full commit that is already on origin/main;
#   2. post-merge CI for merge-sha completed and every run succeeded;
#   3. the release currently running is an ancestor of merge-sha (no regression).
# Then: stage the release from `git archive`, syntax-check its entry points, switch the
# service (desk: the t3shepard-current symlink; watcher and wake: the WorkingDirectory
# of their enabled unit file), restart it, and run health checks. If any health
# check fails, the previous release is restored and restarted, and the exit code is non-zero.
# A receipt is written to the release folder and appended to the deploy log.
# `audit` lists the release each service runs and flags any t3shepherd process
# that still runs from the development checkout instead of a deployed release.
set -euo pipefail

REPO=${T3_DEPLOY_REPO:-/home/hunter/workspace/t3shepard}
RELEASES=${T3_DEPLOY_RELEASES:-/home/hunter/workspace/t3shepard-releases}
CURRENT=${T3_DEPLOY_CURRENT:-/home/hunter/workspace/t3shepard-current}
UNITS=${T3_DEPLOY_UNITS:-$HOME/.config/systemd/user}
LOG=${T3_DEPLOY_LOG:-$HOME/.local/share/t3shepard/deploy.log}
GH_REPO=${T3_DEPLOY_GH_REPO:-huntergdavis/t3shepherd}
HEALTH_TIMEOUT=${T3_DEPLOY_HEALTH_TIMEOUT:-150}
LOCAL_URL=${T3_DEPLOY_LOCAL_URL:-http://127.0.0.1:3774/desk/}
LAN_URL=${T3_DEPLOY_LAN_URL:-http://192.168.0.209:3774/desk/}
TEAM_CHECK=${T3_DEPLOY_TEAM_CHECK:-1}

say() { echo "deploy: $*"; }
refuse() { echo "deploy: REFUSED: $*" >&2; exit 2; }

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
    desk) readlink -f "$CURRENT" ;;
    *) sed -n 's/^WorkingDirectory=//p' "$UNITS/$(unit_for "$1")" | tail -1 ;;
  esac
}

release_sha() { # full SHA of a release folder: .source-sha, else its short-SHA folder name
  local dir=$1
  if [[ -f "$dir/.source-sha" ]]; then cat "$dir/.source-sha"; return; fi
  git -C "$REPO" rev-parse --verify --quiet "$(basename "$dir")^{commit}" || true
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

[[ ${1:-} == audit ]] && { audit; exit $?; }

SERVICE=${1:-}; SHA=${2:-}; shift 2 || true
DRY=0; ISSUE=
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --issue) ISSUE=${2:?--issue needs a number}; shift ;;
    *) refuse "unknown argument $1" ;;
  esac
  shift
done
UNIT=$(unit_for "$SERVICE") || refuse "service must be desk, watcher or wake"
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || refuse "merge-sha must be a full 40-character commit SHA"

# Gate 1: merged on origin/main.
[[ ${T3_DEPLOY_NO_FETCH:-0} == 1 ]] || git -C "$REPO" fetch -q origin main
git -C "$REPO" cat-file -e "$SHA^{commit}" 2>/dev/null || refuse "$SHA is not a commit in $REPO"
git -C "$REPO" merge-base --is-ancestor "$SHA" origin/main || refuse "$SHA is not on origin/main"

# Gate 2: post-merge CI succeeded.
RUNS=$(gh run list -R "$GH_REPO" --commit "$SHA" --json databaseId,status,conclusion)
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

# Stage the release.
if [[ -d $DIR ]]; then
  if [[ -f $DIR/.source-sha && $(cat "$DIR/.source-sha") != "$SHA" ]]; then
    refuse "$DIR already holds a different commit"
  fi
else
  mkdir -p "$DIR.partial"
  git -C "$REPO" archive "$SHA" | tar -x -C "$DIR.partial"
  mv -T "$DIR.partial" "$DIR"
fi
echo "$SHA" > "$DIR/.source-sha"
for entry in server.mjs scripts/approval-broker.mjs scripts/completion-wake.mjs scripts/team-mcp.mjs; do
  if [[ -f $DIR/$entry ]]; then node --check "$DIR/$entry"; fi
done

switch_to() { # switch the service to release $1 and restart it
  local target=$1
  if [[ $SERVICE == desk ]]; then
    ln -sfn "$target" "$CURRENT.new" && mv -T "$CURRENT.new" "$CURRENT"
  else
    local file="$UNITS/$UNIT" tmp
    tmp=$(mktemp "$file.XXXXXX")
    sed "s#^WorkingDirectory=.*#WorkingDirectory=$target#" "$file" > "$tmp" && mv "$tmp" "$file"
    systemctl --user daemon-reload
  fi
  SINCE=$(date '+%Y-%m-%d %H:%M:%S')
  systemctl --user restart "$UNIT"
}

within() { # within SECONDS COMMAND...: poll once a second until the command succeeds
  local deadline=$((SECONDS + $1)); shift
  until "$@"; do (( SECONDS < deadline )) || return 1; sleep 1; done
}
active() { [[ $(systemctl --user is-active "$UNIT" 2>/dev/null) == active ]]; }
http_ok() { [[ $(curl -s -o /dev/null -m 5 -w '%{http_code}' "$1") == 200 ]]; }
logged() { journalctl --user -u "$UNIT" --since "$SINCE" --no-pager 2>/dev/null | grep -qE "$1"; }
team_ok() {
  printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"team_directory","arguments":{"project":"t3shepherd","role":"VP"}}}' |
    timeout 20 node "$CURRENT/scripts/team-mcp.mjs" 2>/dev/null | grep -q 'approvalAuthority'
}

healthy() {
  within "$HEALTH_TIMEOUT" active || { echo "health: $UNIT not active"; return 1; }
  local restarts
  restarts=$(systemctl --user show "$UNIT" -p NRestarts --value)
  case $SERVICE in
    desk)
      within "$HEALTH_TIMEOUT" http_ok "$LOCAL_URL" || { echo "health: $LOCAL_URL not 200"; return 1; }
      within "$HEALTH_TIMEOUT" http_ok "$LAN_URL" || { echo "health: $LAN_URL not 200"; return 1; }
      if [[ $TEAM_CHECK == 1 ]]; then team_ok || { echo "health: team_directory VP lookup failed"; return 1; }; fi ;;
    watcher) within "$HEALTH_TIMEOUT" logged 'Approval broker ready' || { echo "health: watcher never ready"; return 1; } ;;
    wake) within "$HEALTH_TIMEOUT" logged 'Completion wake sweep .*"interrupted":false' || { echo "health: no complete wake sweep"; return 1; } ;;
  esac
  sleep "${T3_DEPLOY_SETTLE:-5}"
  active && [[ $(systemctl --user show "$UNIT" -p NRestarts --value) == "$restarts" ]] ||
    { echo "health: $UNIT restarted or stopped while settling"; return 1; }
}

switch_to "$DIR"
if ! healthy; then
  say "health check failed; rolling back to $PREV"
  switch_to "$PREV"
  if healthy; then RESULT="rolled-back"; else RESULT="rollback-unhealthy"; fi
else
  RESULT="deployed"
fi

STAMP=$(date -Is)
LINE="$STAMP $RESULT $SERVICE ${SHA:0:12} prev=${PREV_SHA:0:12} ci=${CI#green:} release=$DIR"
mkdir -p "$(dirname "$LOG")"
echo "$LINE" >> "$LOG"
if [[ $RESULT == deployed ]]; then
  printf 'deployed %s to %s at %s by VP; post-merge CI %s; previous release (rollback target): %s\n' \
    "${SHA:0:7}" "$UNIT" "$STAMP" "${CI#green:}" "$PREV" > "$DIR/.vp-deploy-receipt"
  if [[ -n $ISSUE ]]; then
    gh issue comment "$ISSUE" -R "$GH_REPO" -b "Deployed by VP with scripts/deploy.sh: $LINE" >/dev/null
  fi
fi
say "$LINE"
[[ $RESULT == deployed ]]
