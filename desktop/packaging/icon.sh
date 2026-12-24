#!/usr/bin/env bash
# Refreshes the desktop icons from the web app's. Needs ImageMagick.
set -euo pipefail
desktop=$(cd "$(dirname "$0")/.." && pwd)
web=$desktop/../web/projects/standalone/public
cp "$web/icon-192.png" "$web/icon-512.png" "$desktop/assets/icon/"
convert "$web/icon-512.png" -strip -define icon:auto-resize=256,128,64,48,32,24,16 "$desktop/assets/icon/paper-aero.ico"
