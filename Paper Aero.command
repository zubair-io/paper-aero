#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
container system status >/dev/null 2>&1 || container system start --disable-kernel-install
if [[ ! -x target/debug/paperaerod ]]; then
  (cd web && npm ci && npm run build)
  cargo build --locked
fi
if [[ ! -x target/debug/paper-apple || runtime/AppleModel.swift -nt target/debug/paper-apple ]]; then
  xcrun swiftc -parse-as-library runtime/AppleModel.swift -o target/debug/paper-apple
fi
export PAPER_OPEN=1
exec ./target/debug/paperaerod
