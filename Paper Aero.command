#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
container system status >/dev/null 2>&1 || container system start --disable-kernel-install
if [[ ! -x target/debug/paperaerod ]]; then
  (cd web && npm ci && npm run build)
  cargo build --locked
fi
export PAPER_OPEN=1
exec ./target/debug/paperaerod
