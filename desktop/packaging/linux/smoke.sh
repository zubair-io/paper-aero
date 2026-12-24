#!/usr/bin/env bash
# Starts the app on an X11 display and checks that its window opens and it stays up. Needs xdotool, xprop and, for the picture, ImageMagick.
#
#   xvfb-run -a -s '-screen 0 1280x900x24' packaging/linux/smoke.sh <command> [screenshot.png]
set -euo pipefail

command=$1
shot=${2:-}
log=$(mktemp)
# GPUI picks Wayland when it finds it, and Wayland needs a seat, which a test machine doesn't have.
env -u WAYLAND_DISPLAY "$command" >"$log" 2>&1 &
app=$!
trap 'kill "$app" 2>/dev/null || true; rm -f "$log"' EXIT

fail() {
  echo "$1" >&2
  cat "$log" >&2
  exit 1
}

window=
for _ in $(seq 60); do
  kill -0 "$app" 2>/dev/null || fail "the app stopped before it opened a window"
  window=$(xdotool search --onlyvisible --name '^Paper Aero$' | head -1 || true)
  [ -n "$window" ] && break
  sleep 0.5
done
[ -n "$window" ] || fail "no window named Paper Aero after 30 seconds"
class=$(xprop -id "$window" WM_CLASS)
[[ $class == *'"aero.paper.app"'* ]] || fail "the window's class is $class, so the desktop can't match it to its icon"

sleep 10
kill -0 "$app" 2>/dev/null || fail "the app stopped within 10 seconds of opening its window"
xdotool search --onlyvisible --name '^Paper Aero$' >/dev/null || fail "the window closed by itself"
[ -z "$shot" ] || import -window root "$shot"
echo "Paper Aero opened its window and stayed up"
cat "$log"
