#!/usr/bin/env bash
# The pin and its provenance live in lib/gomodel-release.mjs, beside this script.
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) arch=amd64 ;;
  Linux:aarch64) arch=arm64 ;;
  *) fail "GoModel installer supports Linux x86_64 and aarch64." ;;
esac
pin_module="$(dirname -- "$(realpath -e -- "${BASH_SOURCE[0]}")")/../lib/gomodel-release.mjs"
# Node comes from the caller's PATH, like bash, curl, tar and sha256sum below:
# the installer trusts its invoking user's environment and installs only into
# that user's own HOME. Under sudo, PATH is sudo's secure_path. A relative
# result (a relative PATH entry) is refused, and env -i runs the pin reader
# with no ambient NODE_OPTIONS, NODE_PATH or other runtime settings.
node_bin=$(command -v node) || fail "Node.js is required to read the GoModel pin."
[[ $node_bin == /* && -f $node_bin && -x $node_bin ]] ||
  fail "Node.js must resolve to an absolute executable path to read the GoModel pin."
pin() { env -i "$node_bin" -- "$pin_module" "$@" || fail "Cannot read the GoModel pin."; }
version=$(pin version)
tag=$(pin tag)
archive_size=$(pin archiveSize "$arch")
archive_hash=$(pin archiveSha256 "$arch")
binary_hash=$(pin binarySha256 "$arch")
asset=$(pin archive "$arch")
[[ $archive_size =~ ^[0-9]+$ && $archive_hash =~ ^[0-9a-f]{64}$ && $binary_hash =~ ^[0-9a-f]{64}$ &&
  $asset == "gomodel_${version}_linux_${arch}.tar.gz" ]] || fail "Malformed GoModel pin."

archive=""
if (($#)); then
  [[ $# == 2 && $1 == --archive && -n $2 ]] || fail "Usage: gomodel-install.sh [--archive PATH]"
  archive=$2
fi

# Owner controls the destination directories. Reject aliases and shared writers.
ensure_dir() {
  local path=$1 mode
  [[ ! -L $path ]] || fail "Refusing a linked install directory."
  if [[ ! -d $path ]]; then
    mkdir -m 700 -- "$path" || fail "Cannot create the install directory."
  fi
  [[ -d $path && -O $path && ! -L $path ]] || fail "Refusing an unowned install directory."
  mode=$(stat -c '%a' -- "$path")
  (( (8#$mode & 022) == 0 )) || fail "Refusing a writable shared install directory."
}

[[ ${HOME:-} == /* && $(realpath -e -- "$HOME") == "$HOME" ]] || fail "Home must be an existing canonical path."
ensure_dir "$HOME"
ensure_dir "$HOME/.local"
bin_dir="$HOME/.local/bin"
ensure_dir "$bin_dir"
dest="$bin_dir/gomodel"
# Use stdin for data but a separate descriptor for the expected digest.
matches() { sha256sum --check --status <(printf '%s  -\n' "$1") < "$2"; }

if [[ -e $dest || -L $dest ]]; then
  [[ -f $dest && ! -L $dest && -O $dest && -x $dest ]] &&
    [[ $(stat -c '%h' -- "$dest") == 1 ]] &&
    (( (8#$(stat -c '%a' -- "$dest") & 07022) == 0 )) &&
    matches "$binary_hash" "$dest" || fail "An incompatible GoModel executable already exists."
  printf '%s\n' "Pinned GoModel is already installed."
  exit 0
fi

stage=$(mktemp -d -- "$bin_dir/.gomodel-install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [[ -n $archive ]]; then
  [[ -f $archive && ! -L $archive && $(stat -c '%s' -- "$archive") == "$archive_size" ]] ||
    fail "Supplied archive must be a non-symlink regular file of the pinned size."
  cp -- "$archive" "$stage/release" || fail "Cannot stage the supplied archive."
else
  curl -q --proto '=https' --proto-redir '=https' --max-time 120 --max-filesize 25000000 \
    --fail --silent --show-error --location --output "$stage/release" \
    "https://github.com/ENTERPILOT/GoModel/releases/download/$tag/$asset" ||
    fail "Cannot download the pinned GoModel archive."
fi
[[ $(stat -c '%s' -- "$stage/release") == "$archive_size" ]] &&
  matches "$archive_hash" "$stage/release" || fail "GoModel archive hash mismatch."
tar -xOzf "$stage/release" -- gomodel > "$stage/gomodel"
matches "$binary_hash" "$stage/gomodel" || fail "GoModel executable hash mismatch."
chmod 700 -- "$stage/gomodel"
ln -T -- "$stage/gomodel" "$dest" || fail "GoModel destination was occupied during install."
printf '%s\n' "Pinned GoModel installed. No service was started."
