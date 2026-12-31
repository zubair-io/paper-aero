#!/bin/bash
# Xcode runs this before it compiles the app. With GPUI_CHAT=YES it builds the desktop app in desktop/ as a library to
# link and adds the switch to the app's page in Settings. Without it, it only makes sure there is no switch.
# Needs rustup, its own or Homebrew's.
set -euo pipefail
switch="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/Settings.bundle"
rm -rf "$switch"
[ "$GPUI_CHAT" = YES ] || exit 0

case "$PLATFORM_NAME" in
  iphoneos) target=aarch64-apple-ios ;;
  iphonesimulator) target=aarch64-apple-ios-sim ;;
esac
cd "$SRCROOT/../desktop"
out="$PWD/target/$target/release"
mkdir -p "$out"
# Xcode's own settings would also reach what Cargo builds for this Mac.
rust() {
  env -i HOME="$HOME" DEVELOPER_DIR="$DEVELOPER_DIR" IPHONEOS_DEPLOYMENT_TARGET="$IPHONEOS_DEPLOYMENT_TARGET" \
    PATH="$HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$@"
}
rust rustup target add "$target"
rust cargo rustc --locked --release --lib --crate-type staticlib --target "$target" -- --print "native-static-libs=$out/needs"
echo "\"$out/libpaper_aero_desktop.a\" $(cat "$out/needs")" > "$out/link"

mkdir -p "$switch"
cp "$SRCROOT/Settings.plist" "$switch/Root.plist"
