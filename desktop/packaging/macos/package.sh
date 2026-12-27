#!/usr/bin/env bash
# Makes the signed Mac app from a release build. Needs Bun, Xcode's command line tools and a
# Developer ID Application certificate in the keychain.
#
#   cargo build --release && packaging/macos/package.sh [--unsigned | --notarize] [output folder]
#
# --notarize has Apple check it, so it opens on a Mac that got it from the internet, and makes a .zip of it. It needs a
# sign-in kept with `xcrun notarytool store-credentials`, named in NOTARY_PROFILE.
#
# The keychain remembers "Always Allow" by an app's signature. Without a certificate every build is
# a new app to it, which asks again, so this stops when it finds none. SIGN_WITH names the
# certificate when there are several. --unsigned is for machines that never keep a sign-in, like CI.
set -euo pipefail

unsigned=
notarize=
case ${1:-} in
  --unsigned) unsigned=yes; shift ;;
  --notarize) notarize=yes; : "${NOTARY_PROFILE:?names the sign-in for notarizing}"; shift ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
desktop=$(cd "$here/../.." && pwd)
name=paper-aero-desktop
# The keychain knows the app by this and the certificate's team. Changing it makes everyone's Mac ask again.
id=aero.paper.desktop
binary=${CARGO_TARGET_DIR:-$desktop/target}/release/$name
output=${1:-$desktop/target/packages}

certificate() {
  if [ -n "${SIGN_WITH:-}" ]; then
    echo "$SIGN_WITH"
    return
  fi
  local found
  found=$(security find-identity -v -p codesigning | awk '/"Developer ID Application: / { print $2 }' | sort -u)
  case $(printf '%s' "$found" | grep -c .) in
    1) echo "$found" ;;
    0) echo "No Developer ID Application certificate in the keychain, so the app can't be signed." >&2; return 1 ;;
    *) echo "Several Developer ID Application certificates in the keychain: pick one with SIGN_WITH." >&2; return 1 ;;
  esac
}

if [ -n "$unsigned" ]; then
  identity=-
else
  identity=$(certificate)
fi
mkdir -p "$output"
output=$(cd "$output" && pwd)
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

# The programs inside go first: the app's signature covers them. The engine keeps the signature of its makers.
sign=(codesign --force --sign "$identity")
if [ -n "$notarize" ]; then sign+=(--timestamp); else sign+=(--timestamp=none); fi
# Without a certificate, this would keep the app from loading anything.
[ -n "$unsigned" ] || sign+=(--options runtime)
for program in computer server; do
  "${sign[@]}" --entitlements "$here/bun.entitlements" --identifier "$id.$program" "$contents/MacOS/paper-aero-$program"
done
"${sign[@]}" "$app"
codesign --verify --deep --strict "$app"
if [ -z "$unsigned" ] && ! codesign --display --requirements - "$app" 2>&1 | grep -F "identifier \"$id\"" | grep -qF 'certificate leaf'; then
  echo "The signature isn't tied to the certificate, so the keychain would ask again after each build." >&2
  exit 1
fi

if [ -n "$notarize" ]; then
  ditto -c -k --keepParent "$app" "$work/app.zip"
  # It succeeds for an app that Apple turned down too. Only an accepted one can be stapled.
  xcrun notarytool submit "$work/app.zip" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$app"
  spctl --assess --type execute --verbose "$app"
  ditto -c -k --keepParent "$app" "$output/Paper-Aero-$version-mac.zip"
fi

rm -rf "$output/Paper Aero Desktop.app"
ditto "$app" "$output/Paper Aero Desktop.app"
echo "$output/Paper Aero Desktop.app"
