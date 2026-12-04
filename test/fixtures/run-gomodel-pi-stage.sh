#!/usr/bin/env bash
set -euo pipefail
umask 077

checkout=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
lane=$(dirname -- "$checkout")
source "$checkout/test/fixtures/gomodel-pi-replay-stock.sh"
receipts=$(mktemp -d "$lane/pi-stage-evidence.XXXXXX")
work=$(mktemp -d "${TMPDIR:?Use a sibling TMPDIR}/pi-stage.XXXXXX")
scratch="$work/runtime"
cleanup() {
  for name in pi-stage-stock-evidence.json gateway-capture.txt gateway-packets.txt stage-error.log fixture-phases.jsonl admission-observed.json process-observed.json; do
    if [[ -f "$scratch/$name" ]]; then cp -- "$scratch/$name" "$receipts/"; fi
  done
  remove_pi_replay_work "$work"
}
trap cleanup EXIT
mkdir -- "$scratch"
upstream="$work/stock"
prepare_pi_replay_stock "$lane/upstream" "$upstream" | tee "$receipts/stock-checks.txt"
printf 'Evidence directory %s\n' "$receipts"
printf 'root:x:0:0:fixture:/scratch:/bin/sh\n' > "$scratch/passwd"
printf 'root:x:0:\n' > "$scratch/group"

flock -w 55 -E 75 "$lane/../review258-259-slot-a.lock" \
  env -i PATH=/usr/bin:/bin CHECKOUT="$checkout" UPSTREAM="$upstream" SCRATCH="$scratch" \
  unshare --user --map-root-user --net --pid --fork --mount-proc --kill-child bash -euc '
    ip link set lo up
    filter="ip and tcp and dst port 21120 and (tcp[13] & 2 != 0 or (ip[2:2] - (ip[0] & 15) * 4 - (tcp[12] & 240) / 4 > 0))"
    tcpdump -i lo -nn -tt -l -Q in -p -q -s 80 --immediate-mode -Z root "$filter" \
      > "$SCRATCH/gateway-packets.txt" 2> "$SCRATCH/gateway-capture.txt" &
    capture=$!
    # The nested mount sandbox has no permission to signal the capture.
    # The outer supervisor owns the exact capture child and accepts a
    # single shutdown marker from the disposable fixture.
    (
      while [[ ! -f "$SCRATCH/stop-capture" ]]; do
        kill -0 "$capture"
        sleep .05
      done
      kill -TERM "$capture"
    ) &
    capture_control=$!
    trap "kill -TERM $capture_control $capture 2>/dev/null || true; wait $capture_control $capture || true" EXIT
    bwrap --die-with-parent --unshare-ipc --ro-bind /usr /usr \
      --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
      --proc /proc --dev /dev --dir /run --dir /etc \
      --ro-bind "$SCRATCH/passwd" /etc/passwd --ro-bind "$SCRATCH/group" /etc/group \
      --ro-bind "$CHECKOUT" /replay --ro-bind "$UPSTREAM" /stock --bind "$SCRATCH" /scratch \
      --clearenv --setenv PATH /usr/bin:/bin --setenv HOME /scratch --setenv TMPDIR /scratch \
      --setenv PI_FIXTURE_T3 /stock/t3/t3 --setenv PI_FIXTURE_GATEWAY /stock/gomodel \
      --setenv PI_FIXTURE_GATEWAY_PORT 21120 \
      --setenv PI_FIXTURE_PACKAGE /stock/node_modules/@earendil-works/pi-coding-agent \
      --chdir /replay bash -euc "
        node test/fixtures/prepare-gomodel-pi-stage.mjs
        node scripts/gomodel-pi-stage.mjs --approved-stage /scratch/approval synthetic-approval synthetic-epoch 47295451987
        test -f /scratch/approval/spent-approval-synthetic-approval
        test -f /scratch/approval/spent-epoch-synthetic-epoch
        mkdir -p /scratch/synthetic/project
        if node scripts/gomodel-pi-stage.mjs --approved-stage /scratch/approval synthetic-approval synthetic-epoch 47295451987; then
          exit 1
        fi
      "
  ' | tee "$receipts/cli.log"
