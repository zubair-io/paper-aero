#!/bin/bash
# Builds the GPUI app for the iPhone simulator. It has its own name and id, so it sits beside the real iPhone app.
# Needs Xcode and rustup target add aarch64-apple-ios-sim. Prints where the app is.
set -euo pipefail
cd "$(dirname "$0")/.."
IPHONEOS_DEPLOYMENT_TARGET=17.4 cargo build --locked --release --target aarch64-apple-ios-sim >&2
app=target/ios/AeroGPUI.app
rm -rf "$app" && mkdir -p "$app"
cp target/aarch64-apple-ios-sim/release/paper-aero-desktop ios/Info.plist "$app/"
codesign --force --sign - "$app" >&2
echo "$PWD/$app"
