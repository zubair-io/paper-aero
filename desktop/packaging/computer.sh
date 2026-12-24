#!/usr/bin/env bash
# Builds the program that lends this computer to a home, for the packages to hold. Needs Bun.
#
#   packaging/computer.sh <output file>
set -euo pipefail

output=$(realpath -m "$1")
cd "$(dirname "$0")/../.."
(cd core && bun install --frozen-lockfile)
cd standalone
bun build --compile src/computer.ts --outfile "$output"
