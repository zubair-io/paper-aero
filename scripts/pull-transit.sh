#!/usr/bin/env bash
# Copies the generated Transit tokens and Lato fonts from a Maple checkout. Never edit the copies.
set -euo pipefail
maple="${1:?Usage: scripts/pull-transit.sh <path to a maple checkout>}"
app="$(cd "$(dirname "$0")/../web/projects/standalone" && pwd)"
libs="$maple/src/web/projects"
commit="$(git -C "$maple" rev-parse --short HEAD)"
{
  echo "// Copied from Maple $commit by scripts/pull-transit.sh. Do not edit."
  cat "$libs/maple-ui/src/lib/generated/_transit-tokens.scss"
} > "$app/src/styles/_transit-tokens.scss"
mkdir -p "$app/public/fonts"
for font in Lato-Light.woff2 Lato-Regular.woff2 Lato-Bold.woff2 LATO-OFL.txt; do
  cp "$libs/maple-editor/src/assets/fonts/$font" "$app/public/fonts/$font"
done
echo "Transit from Maple $commit"
