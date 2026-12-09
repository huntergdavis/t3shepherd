# Sourced by the disposable Pi runners. The destination is inside a fresh,
# mode-0700 workspace owned and cleaned up by the caller.
pi_replay_pin_module="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../lib" && pwd -P)/gomodel-release.mjs"
prepare_pi_replay_stock() (
  set -euo pipefail
  local source=$1 stock=$2 gateway_sha
  gateway_sha=$(env -i PATH=/usr/bin:/bin node -- "$pi_replay_pin_module" binarySha256 amd64) || return
  mkdir -- "$stock" || return
  # A reflink has its own inode. Fall back to a regular copy if unavailable.
  cp -R --preserve=mode --reflink=auto -- \
    "$source/t3" "$source/node_modules" "$source/gomodel" "$stock/" || return
  cd -- "$stock" || return
  # Relative package links must resolve inside the copy, including when it
  # is mounted at /stock. Absolute links cannot survive that relocation.
  find . -type l -exec bash -euc '
    for link do
      target=$(readlink -- "$link")
      resolved=$(realpath -e -- "$link") || resolved=
      if [[ "$target" == /* || "$resolved" != "$PWD/"* ]]; then
        printf "Non-local stock link: %s\n" "$link" >&2
        exit 1
      fi
    done
  ' bash {} + || return
  sha256sum -c <<SUMS
8c2326d938f3bb9d13853a2e66a385f78eb556c27e1224d77a994e678efd9095  t3/t3
e79626f2dd6f94aa45d30f3fa63cd84319a6eefcd150b353cfaf274366926774  node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js
$gateway_sha  gomodel
SUMS
)

remove_pi_replay_work() {
  local work=$1
  if [[ -d "$work/stock" ]]; then
    # Visit parents first so even a partially copied read-only tree can be
    # traversed and removed. Never follow copied symlinks into the source.
    find -P "$work/stock" -type d -exec chmod u+rwx -- {} \;
  fi
  rm -rf -- "$work"
}
