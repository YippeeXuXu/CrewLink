#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
version=$(node -p "require('./package.json').version")
name="crewlink-server-$version"
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
mkdir -p "$staging/$name/web"
cp package.json .dockerignore .env.example Dockerfile Caddyfile compose.yaml README.md \
  main.mjs client.mjs probe.mjs admin.mjs database.mjs store.mjs validation.mjs publications.mjs \
  install.sh ops.sh LICENSE ../NOTICE "$staging/$name/"
cp web/app.js web/index.html web/styles.css "$staging/$name/web/"
chmod 755 "$staging/$name/"*.sh
COPYFILE_DISABLE=1 tar -C "$staging" -czf "$name.tgz" "$name"
echo "$name.tgz"
