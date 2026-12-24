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
desktop="$(cd "$(dirname "$0")/../desktop" && pwd)"
{
  echo "// Copied from Maple $commit by scripts/pull-transit.sh. Do not edit."
  sed '/^#\[cfg(test)\]/,$d; /^\/\/!/d' "$maple/src/raw-pipeline/raw-core/src/transit_tokens.rs" | sed '1{/^$/d}'
} > "$desktop/src/transit_tokens.rs"
mkdir -p "$desktop/assets/fonts"
for font in Lato-Regular.ttf Lato-Light.ttf Lato-Bold.ttf LATO-OFL.txt; do
  cp "$maple/src/apple/Maple/Resources/Fonts/$font" "$desktop/assets/fonts/$font"
done
cp "$maple/src/desktop/assets/fonts/"{JetBrainsMono-Regular.ttf,JETBRAINS-MONO-OFL.txt} "$desktop/assets/fonts/"
echo "Transit from Maple $commit"
