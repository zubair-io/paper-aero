#!/usr/bin/env bash
# Builds the Paper Aero that runs inside the app, for the Mac package to hold: its server, its pages for a browser, and
# Ollama's engine. Needs Bun and curl.
#
#   packaging/server.sh <folder for programs> <folder for resources>
set -euo pipefail

# Ollama's own build for the Mac, signed by them. A new version needs its new sum.
release=v0.40.25
sum=156f23311c9c6fe4c103f9f8dcbb9333856993d670991ab77205cfe23eadd988
archive=${OLLAMA_ARCHIVE:-}

mkdir -p "$1" "$2/engine"
programs=$(cd "$1" && pwd)
resources=$(cd "$2" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$(dirname "$0")/../.."

(cd core && bun install --frozen-lockfile)
(cd standalone && bun install --frozen-lockfile && bun build --compile src/inside.ts --outfile "$programs/paper-aero-server")
(cd web && bun install --frozen-lockfile && bun run build)
cp -R web/dist/standalone/browser "$resources/web"

if [ -z "$archive" ]; then
  archive=$work/engine.tgz
  curl -fsSL --retry 3 -o "$archive" "https://github.com/ollama/ollama/releases/download/$release/ollama-darwin.tgz"
fi
echo "$sum  $archive" | shasum -a 256 --check --quiet
# What a Mac notes next to files on other disks isn't part of it, and would spoil the app's signature.
tar -xzf "$archive" -C "$resources/engine" --exclude '._*'
cp desktop/packaging/macos/OLLAMA_LICENSE "$resources/engine/"
test -x "$resources/engine/ollama"
