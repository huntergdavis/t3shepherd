#!/usr/bin/env bash
set -euo pipefail
umask 077

checkout=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
lane=$(dirname -- "$checkout")
upstream="$lane/upstream"
pin() { env -i PATH=/usr/bin:/bin node -- "$checkout/lib/gomodel-release.mjs" "$@"; }
gateway_release=$(pin archive amd64)
gateway_archive_sha=$(pin archiveSha256 amd64)
home=$(mktemp -d "${TMPDIR:?Use a sibling TMPDIR}/claude-site.XXXXXX")
evidence=$(mktemp -d "$lane/claude-site-evidence.XXXXXX")
trap 'rm -rf -- "$home"' EXIT
printf 'Evidence directory %s\n' "$evidence"
stock="$home/stock"
mkdir -p "$stock/t3"

exec 9>>"$lane/../review258-259-slot-a.lock"
flock -w 55 -E 75 9
(
  cd "$upstream"
  sha256sum -c <<SUMS
2e0bd3d5528544d988bacb176ccd6571477e0b94dd2286ddb2dc88b5a8dd96ec  t3-0.1.14-nightly.20261203.5664-linux-x64.tar.gz
$gateway_archive_sha  $gateway_release
b6b3647d981130dc44fc670846ae97b6cde531ffb667cf9c4d17cfcafb38cb37  claude
SUMS
  cp t3-0.1.14-nightly.20261203.5664-linux-x64.tar.gz "$stock/t3.tar.gz"
  cp -- "$gateway_release" "$stock/gateway.tar.gz"
  tar -xzf "$stock/t3.tar.gz" --strip-components=1 -C "$stock/t3"
  tar -xzf "$stock/gateway.tar.gz" -C "$stock" gomodel
  install -m 0700 claude "$stock/claude"
) | tee "$evidence/artifact-checks.txt"

fixture="$checkout/test/fixtures/gomodel-claude-site-cli.mjs"
envVars=(PATH=/usr/bin:/bin HOME="$home" TMPDIR="$home" LANG=C.UTF-8
  CLAUDE_SITE_FIXTURE_HOME="$home" CLAUDE_SITE_FIXTURE_STOCK="$stock" CLAUDE_SITE_FIXTURE_EVIDENCE="$evidence")
cd "$checkout"
env -i "${envVars[@]}" unshare --user --map-root-user --net --pid --fork --mount-proc --kill-child \
  bash -euc 'ip link set lo up; exec node "$1" seed' fixture "$fixture"
env -i "${envVars[@]}" node "$fixture"
