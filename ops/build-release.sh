#!/usr/bin/env bash
# Installed root-owned. Only snoojote-build.service runs this script.
set -Eeuo pipefail
umask 027
export PATH=/usr/bin:/bin
bun=/usr/local/lib/snoojote/bun
exchange=/var/lib/snoojote-build
input=$exchange/input
output=$exchange/output
request=$(cat "$input/request")
[[ "$request" =~ ^([0-9a-f]{40})\ snoojote-release\.[a-zA-Z0-9]{8}$ ]]
sha=${BASH_REMATCH[1]}
[[ "$(git get-tar-commit-id < "$input/source.tar")" == "$sha" ]]

# PrivateTmp and an empty HOME keep packages and build caches per invocation.
export HOME
HOME=$(mktemp -d)
mkdir "$HOME/release"
cd "$HOME/release"
# GNU tar on Ubuntu 26.04 requires openat2, which RestrictSUIDSGID filters.
# Use Python's data filter inside the same sandbox, with no site customizations.
/usr/bin/python3 -IS -c '
import sys, tarfile
with tarfile.open(sys.argv[1], "r:") as archive:
    archive.extractall(filter="data")
' "$input/source.tar"
[[ ! -e node_modules && ! -L node_modules ]]
"$bun" install --frozen-lockfile --ignore-scripts
[[ -d node_modules && ! -L node_modules && ! -L node_modules/canvas ]]
# Use the distro toolchain and local headers. Never run prebuild-install.
(
    cd node_modules/canvas
    /usr/bin/node-gyp configure --nodedir=/usr
    # Ubuntu adds -lnode to add-ons. Bun supplies N-API itself. Loading a
    # second runtime here crashes Bun during Canvas initialization.
    sed -i 's/-lnode\b//g' build/*.target.mk
    /usr/bin/node-gyp build --nodedir=/usr --jobs=1
)
[[ -s node_modules/canvas/build/Release/canvas.node ]]
FONTCONFIG_FILE="$PWD/test/fixtures/empty-fontconfig.conf" "$bun" test ./test/captchaRendering.test.ts

# Publish only regular dependency content. Remove node-gyp's temporary link
# to the build host's Python, and reject links that would escape on relocation.
rm -rf -- node_modules/canvas/build/node_gyp_bins
find node_modules -type l -print0 > "$HOME/links"
while IFS= read -r -d '' link; do
    [[ "$(readlink "$link")" != /* && "$(realpath -e "$link")" == "$PWD/node_modules/"* ]]
done < "$HOME/links"
rm -rf -- "$output/node_modules" "$output/ready"
cp -RP -- node_modules "$output/node_modules"
chmod -R g+rX,go-w,o-rwx "$output/node_modules"
printf '%s\n' "$request" > "$output/ready"
