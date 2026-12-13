#!/bin/sh
set -eu
cd "$(dirname "$0")"
rustc --edition=2021 --target aarch64-unknown-linux-musl -C linker=rust-lld -O -C strip=symbols shim.rs -o host-shim
mkdir -p packages
container run --rm --dns 1.1.1.1 -v "$PWD/packages:/packages" alpine:3.22 apk fetch --no-cache -R -o /packages bash git ripgrep jq python3 cargo libstdc++ coreutils
container build -t paperaero:local .
