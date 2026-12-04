#!/usr/bin/env bash
set -euo pipefail
umask 077

mode=${1:-replay}
if [[ "$mode" != replay && "$mode" != focused ]]; then
  printf 'Usage: %s [replay|focused]\n' "$0" >&2
  exit 2
fi

checkout=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
lane=$(dirname -- "$checkout")
upstream="$lane/upstream"
(
  cd -- "$upstream"
  sha256sum -c <<'SUMS'
8c2326d938f3bb9d13853a2e66a385f78eb556c27e1224d77a994e678efd9095  t3/t3
e79626f2dd6f94aa45d30f3fa63cd84319a6eefcd150b353cfaf274366926774  node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js
2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c  gomodel
SUMS
)

receipts=$(mktemp -d "$lane/pi-$mode.XXXXXX")
scratch=$(mktemp -d "$lane/tmp.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
printf 'Evidence directory %s\n' "$receipts"

flock -w 45 -E 75 /home/hunter/workspace/t3shepherd-scratch/review258-259-slot-a.lock \
  env -i PATH=/usr/bin:/bin LC_ALL=C CHECKOUT="$checkout" UPSTREAM="$upstream" RECEIPTS="$receipts" \
  TMPDIR="$scratch" MODE="$mode" GATEWAY_PORT=21120 \
  unshare --user --map-root-user --net --pid --fork --mount-proc --kill-child bash -euo pipefail -c '
    ip link set lo up

    run_node() {
      bwrap --unshare-ipc --die-with-parent \
        --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
        --proc /proc --dev /dev --dir /run --dir /etc \
        --ro-bind "$CHECKOUT" /replay --ro-bind "$UPSTREAM" /stock --bind "$TMPDIR" /scratch \
        --clearenv --setenv PATH /usr/bin:/bin --setenv HOME /scratch --setenv TMPDIR /scratch \
        --setenv PI_FIXTURE_T3 /stock/t3/t3 --setenv PI_FIXTURE_GATEWAY /stock/gomodel \
        --setenv PI_FIXTURE_GATEWAY_PORT "$GATEWAY_PORT" \
        --setenv PI_FIXTURE_PACKAGE /stock/node_modules/@earendil-works/pi-coding-agent \
        --chdir /replay node --test --test-concurrency=2 "$@"
    }

    if [[ "$MODE" == focused ]]; then
      run_node test/gomodel-pi-shim.test.mjs test/gomodel-attribution-shim.test.mjs \
        test/t3-attribution-resolver.test.mjs test/gomodel-provider-config.test.mjs test/fixtures/gomodel-pi-discovery.mjs
      exit
    fi

    # Header metadata for inbound SYNs and payload-bearing packets, including on reused connections.
    filter="ip and tcp and dst port $GATEWAY_PORT and (tcp[13] & 2 != 0 or (ip[2:2] - (ip[0] & 15) * 4 - (tcp[12] & 240) / 4 > 0))"
    tcpdump -i lo -nn -tt -l -Q in -p -q -s 80 --immediate-mode -Z root "$filter" \
      > "$RECEIPTS/gateway-packets.txt" 2> "$RECEIPTS/gateway-capture.txt" &
    capture=$!
    trap "kill -TERM $capture 2>/dev/null || true; wait $capture || true" EXIT
    for attempt in {1..40}; do
      if grep -q "^listening on lo" "$RECEIPTS/gateway-capture.txt"; then break; fi
      kill -0 "$capture"
      sleep .05
    done
    grep -q "^listening on lo" "$RECEIPTS/gateway-capture.txt"
    run_node test/fixtures/gomodel-pi-cold-start.mjs
    kill -TERM "$capture"
    wait "$capture"
    trap - EXIT
  ' | tee "$receipts/test.tap"

if [[ "$mode" == replay ]]; then
  mv -- "$scratch/qualification-receipt.json" "$receipts/"
  # A successful run has removed its disposable home and databases.
  rmdir -- "$scratch"
  env -i PATH=/usr/bin:/bin node "$checkout/test/fixtures/gomodel-pi-replay-packets.mjs" "$receipts"
fi
