#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
name="crewlink-companion-$(node -p "require('./package.json').version")"
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
root="$staging/$name"
mkdir -p "$root/companion/web" "$root/packages/runtime" "$root/build" dist
cp companion/main.mjs "$root/companion/"
cp companion/web/{index.html,app.mjs,sw.js,styles.css,manifest.webmanifest} "$root/companion/web/"
cp packages/runtime/companion-protocol.mjs "$root/packages/runtime/"
cp build/icon.png build/icon.svg "$root/build/"
cp LICENSE "$root/"
cp docs/M4-COMPANION.md "$root/README.md"
COPYFILE_DISABLE=1 tar -C "$staging" -czf "dist/$name.tgz" "$name"
echo "dist/$name.tgz"
