#!/bin/sh
# Xcode Cloud runs this before it builds: the team to sign for isn't in git.
set -eu
echo "DEVELOPMENT_TEAM = ${CI_TEAM_ID:?}" > "$(dirname "$0")/../Signing.local.xcconfig"
