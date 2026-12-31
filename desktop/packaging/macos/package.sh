#!/usr/bin/env bash
# Makes the signed Mac app from a release build. Needs Bun, Xcode's command line tools and a
# Developer ID Application certificate in the keychain. sign.sh does the signing, and says what it needs.
#
#   cargo build --release && packaging/macos/package.sh [--unsigned | --notarize] [output folder]
#
# --unsigned is for machines that never keep a sign-in, like CI.
set -euo pipefail

how=()
case ${1:-} in
  --unsigned | --notarize) how=("$1"); shift ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
# Building takes minutes, so what signing lacks is said first.
"$here/sign.sh" --check ${how[@]+"${how[@]}"}
desktop=$(cd "$here/../.." && pwd)
name=paper-aero-desktop
# The keychain knows the app by this and the certificate's team. Changing it makes everyone's Mac ask again.
id=aero.paper.desktop
binary=${CARGO_TARGET_DIR:-$desktop/target}/release/$name
output=${1:-$desktop/target/packages}
version=$("$binary" --version | cut -d' ' -f2)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/Paper Aero Desktop.app"
contents=$app/Contents
mkdir -p "$contents/MacOS" "$contents/Resources"
install -m755 "$binary" "$contents/MacOS/$name"
"$here/../computer.sh" "$contents/MacOS/paper-aero-computer"
"$here/../server.sh" "$contents/MacOS" "$contents/Resources"
cp "$desktop"/assets/fonts/*-OFL.txt "$contents/Resources/"

iconset=$work/icon.iconset
mkdir "$iconset"
for size in 16 32 128 256; do
  sips -z $size $size "$desktop/assets/icon/icon-512.png" --out "$iconset/icon_${size}x$size.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) "$desktop/assets/icon/icon-512.png" --out "$iconset/icon_${size}x$size@2x.png" >/dev/null
done
iconutil --convert icns --output "$contents/Resources/icon.icns" "$iconset"

cat >"$contents/Info.plist" <<END
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>$name</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundleIdentifier</key><string>$id</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Paper Aero Desktop</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
END
plutil -lint -s "$contents/Info.plist"

"$here/sign.sh" ${how[@]+"${how[@]}"} "$app" "$output"
