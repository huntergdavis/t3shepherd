#!/usr/bin/env bash
# Pin and manifest: https://github.com/ENTERPILOT/GoModel/releases/tag/v0.2.8
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
version=0.2.8
case "$(uname -s):$(uname -m)" in
  Linux:x86_64)
    arch=amd64
    archive_size=19956298
    archive_hash=038606b704e1d58a9cdd46e73eae03b9eeafb21742282c5c673addf75d1d2a5c
    binary_hash=2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c
    ;;
  Linux:aarch64)
    arch=arm64
    archive_size=18123024
    archive_hash=7a2fb0698d24c714b1c88e1d1565423e95e6e15ec672224d1019f77d5b978c10
    binary_hash=a348bb4e98d64308a523e3a2adb25c20c5835af672a8c22e49d836f6d7074322
    ;;
  *) fail "GoModel installer supports Linux x86_64 and aarch64." ;;
esac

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
  asset="gomodel_${version}_linux_${arch}.tar.gz"
  curl -q --proto '=https' --proto-redir '=https' --max-time 120 --max-filesize 25000000 \
    --fail --silent --show-error --location --output "$stage/release" \
    "https://github.com/ENTERPILOT/GoModel/releases/download/v$version/$asset" ||
    fail "Cannot download the pinned GoModel archive."
fi
[[ $(stat -c '%s' -- "$stage/release") == "$archive_size" ]] &&
  matches "$archive_hash" "$stage/release" || fail "GoModel archive hash mismatch."
tar -xOzf "$stage/release" -- gomodel > "$stage/gomodel"
matches "$binary_hash" "$stage/gomodel" || fail "GoModel executable hash mismatch."
chmod 700 -- "$stage/gomodel"
ln -T -- "$stage/gomodel" "$dest" || fail "GoModel destination was occupied during install."
printf '%s\n' "Pinned GoModel installed. No service was started."
