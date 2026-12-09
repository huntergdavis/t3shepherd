#!/usr/bin/env bash
# Build the pinned, read-only GoModel dashboard embed artifact for the Desk
# Cost & ROI panel (#403). Usage:
#   build-gomodel-dashboard-embed.sh SOURCE_ARCHIVE WORK_DIR OUT_DIR
# SOURCE_ARCHIVE is the GoModel source tarball of the pinned commit
# (`node lib/gomodel-release.mjs commit`; GOMODEL_SOURCE_ARCHIVE_URL in that
# module) and must match its pinned sourceArchiveSha256. WORK_DIR and OUT_DIR must not exist and
# belong outside any repository checkout. npm installs exactly the upstream
# package-lock.json with install scripts disabled. The script prints the
# manifest SHA-256 to configure as GOMODEL_DASHBOARD_ARTIFACT_SHA256.
set -euo pipefail
umask 022

fail() { printf '%s\n' "$1" >&2; exit 1; }
base=/desk/gomodel
here=$(dirname -- "$(realpath -e -- "${BASH_SOURCE[0]}")")
# The release, commit and source digest come from the one pin, read like the
# installer does: the caller's absolute node, with no ambient runtime options.
node_bin=$(command -v node) || fail "Node.js is required to read the GoModel pin."
[[ $node_bin == /* && -f $node_bin && -x $node_bin ]] || fail "Node.js must resolve to an absolute executable path."
pin() { env -i "$node_bin" -- "$here/../lib/gomodel-release.mjs" "$@" || fail "Cannot read the GoModel pin."; }
tag=$(pin tag)
commit=$(pin commit)
archive_sha256=$(pin sourceArchiveSha256)
[[ $commit =~ ^[0-9a-f]{40}$ && $archive_sha256 =~ ^[0-9a-f]{64}$ && $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  fail "Malformed GoModel pin."

(($# == 3)) || fail "Usage: build-gomodel-dashboard-embed.sh SOURCE_ARCHIVE WORK_DIR OUT_DIR"
archive=$1 work=$2 out=$3
[[ $work == /* && $out == /* ]] || fail "WORK_DIR and OUT_DIR must be absolute."
[[ ! -e $work && ! -e $out ]] || fail "WORK_DIR and OUT_DIR must not exist."
patch_file="$here/../packaging/gomodel-dashboard-embed/embed.patch"
[[ -f $archive && ! -L $archive ]] || fail "Source archive must be a regular file."
sha256sum --check --status <(printf '%s  -\n' "$archive_sha256") < "$archive" ||
  fail "Source archive does not match the pinned sourceArchiveSha256."

mkdir -p -- "$work"
tar -xzf "$archive" -C "$work" --strip-components=1 "GoModel-$commit/web/dashboard"
cd -- "$work"
patch -p1 --forward --batch < "$patch_file" > /dev/null || fail "Embed patch does not apply."
cd web/dashboard
npm ci --ignore-scripts --no-audit --no-fund > "$work/npm-ci.log" 2>&1 || fail "npm ci failed; see $work/npm-ci.log."
VITE_GOMODEL_EMBED=1 GOMODEL_EMBED_ASSET_BASE="$base/admin/static/" GOMODEL_EMBED_OUT_DIR="$out" \
  node node_modules/vite/bin/vite.js build > "$work/vite-build.log" 2>&1 || fail "Dashboard build failed; see $work/vite-build.log."

# Runtime globals come from a static file, not an inline script, so the
# child page's CSP stays script-src 'self'.
printf 'window.GOMODEL_BASE_PATH=%s;window.GOMODEL_VERSION=%s;window.GOMODEL_DEMO_MODE=false;\n' \
  "\"$base\"" "\"${tag#v} (t3shepherd embed)\"" > "$out/embed-globals.js"
grep -q '<title>GoModel Dashboard</title>' "$out/index.html" || fail "Unexpected dashboard index.html."
sed -i "s#<title>GoModel Dashboard</title>#<title>GoModel Dashboard</title>\n    <script src=\"$base/admin/static/embed-globals.js\"></script>#" "$out/index.html"
if grep -Eq '<script>|gomodel_api_key' "$out/index.html" "$out"/assets/*.js; then
  fail "Embed artifact still contains an inline script or the API-key store."
fi

node --input-type=module - "$out" "$commit" "$tag" "$archive_sha256" "$(sha256sum < "$patch_file" | cut -d' ' -f1)" <<'EOF'
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [out, commit, tag, archiveSha256, patchSha256] = process.argv.slice(2);
const files = {};
const walk = rel => {
  for (const entry of readdirSync(join(out, rel), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const name = rel ? rel + "/" + entry.name : entry.name;
    if (entry.isDirectory()) walk(name);
    else if (entry.isFile()) files[name] = createHash("sha256").update(readFileSync(join(out, name))).digest("hex");
    else throw new Error("unexpected entry " + name);
  }
};
walk("");
const manifest = { format: "t3shepherd-gomodel-dashboard-embed/1",
  upstream: { repository: "https://github.com/ENTERPILOT/GoModel", tag, commit, sourceArchiveSha256: archiveSha256 },
  patchSha256, basePath: "/desk/gomodel", files };
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
EOF
printf 'GOMODEL_DASHBOARD_ARTIFACT_SHA256=%s\n' "$(sha256sum < "$out/manifest.json" | cut -d' ' -f1)"
