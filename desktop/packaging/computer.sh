#!/usr/bin/env bash
# Builds the program that lends this computer to a home, for the packages to hold. Needs Bun.
#
#   packaging/computer.sh <output file>
set -euo pipefail

mkdir -p "$(dirname "$1")"
output=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$(dirname "$0")/../.."
(cd core && bun install --frozen-lockfile)
cd standalone
bun build --compile src/computer.ts --outfile "$output"
