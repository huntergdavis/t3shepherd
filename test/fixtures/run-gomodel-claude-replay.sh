#!/usr/bin/env bash
set -euo pipefail
umask 077

checkout=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
lane=$(dirname -- "$checkout")
upstream="$lane/upstream"
t3_release=t3-0.1.14-nightly.20261203.5664-linux-x64.tar.gz
pin() { env -i PATH=/usr/bin:/bin node -- "$checkout/lib/gomodel-release.mjs" "$@"; }
gateway_release=$(pin archive amd64)
gateway_archive_sha=$(pin archiveSha256 amd64)
gateway_sha=$(pin binarySha256 amd64)

exec 9>>"$lane/../review258-259-slot-a.lock"
flock -w 45 -E 75 9

receipts=$(mktemp -d "$lane/claude-replay.XXXXXX")
scratch=$(mktemp -d "$lane/tmp.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
printf 'Evidence directory %s\n' "$receipts"

stock="$scratch/stock"
mkdir -p -- "$stock/t3" "$scratch/runtime"
(
  cd -- "$upstream"
  sha256sum -c <<SUMS
2e0bd3d5528544d988bacb176ccd6571477e0b94dd2286ddb2dc88b5a8dd96ec  $t3_release
$gateway_archive_sha  $gateway_release
SUMS
  tar -xzf "$t3_release" --strip-components=1 -C "$stock/t3"
  tar -xzf "$gateway_release" -C "$stock" gomodel
  install -m 0700 claude "$stock/claude"
  cd -- "$stock"
  sha256sum -c <<SUMS
8c2326d938f3bb9d13853a2e66a385f78eb556c27e1224d77a994e678efd9095  t3/t3
b6b3647d981130dc44fc670846ae97b6cde531ffb667cf9c4d17cfcafb38cb37  claude
$gateway_sha  gomodel
SUMS
) > "$receipts/stock-checks.txt"
cat -- "$receipts/stock-checks.txt"

env -i PATH=/usr/bin:/bin LC_ALL=C CHECKOUT="$checkout" STOCK="$stock" TMPDIR="$scratch/runtime" \
  unshare --user --map-root-user --net --pid --fork --mount-proc --kill-child bash -euo pipefail -c '
    ip link set lo up
    exec bwrap --unshare-ipc --die-with-parent \
      --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
      --proc /proc --dev /dev --dir /run --dir /etc \
      --ro-bind "$CHECKOUT" /replay --ro-bind "$STOCK" /stock --bind "$TMPDIR" /scratch \
      --clearenv --setenv PATH /usr/bin:/bin --setenv HOME /scratch --setenv TMPDIR /scratch \
      --chdir /replay node --test --test-concurrency=2 test/fixtures/gomodel-claude-replay.mjs
  ' | tee "$receipts/test.tap"

mv -- "$scratch/runtime/qualification-receipt.json" "$receipts/"
