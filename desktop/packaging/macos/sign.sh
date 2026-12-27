#!/usr/bin/env bash
# Signs a Mac app that package.sh put together, and puts it in the output folder. It builds nothing, so a machine that
# holds the certificate needs to run none of the app's code or packages.
#
#   packaging/macos/sign.sh [--unsigned | --notarize] <app> <output folder>
#   packaging/macos/sign.sh --check [--unsigned | --notarize]   only says what's missing
#
# --notarize has Apple check it, so it opens on a Mac that got it from the internet, and makes a .zip of it. It needs
# either NOTARY_PROFILE, a sign-in kept with `xcrun notarytool store-credentials`, or an App Store Connect key:
# NOTARY_KEY (its file), NOTARY_KEY_ID and NOTARY_ISSUER.
#
# The keychain remembers "Always Allow" by an app's signature. Without a certificate every build is
# a new app to it, which asks again, so this stops when it finds none. SIGN_WITH names the
# certificate when there are several. --unsigned is for machines that never keep a sign-in, like CI.
set -euo pipefail

check=
unsigned=
notarize=
if [ "${1:-}" = --check ]; then check=yes; shift; fi
case ${1:-} in
  --unsigned) unsigned=yes; shift ;;
  --notarize) notarize=yes; shift ;;
esac
here=$(cd "$(dirname "$0")" && pwd)

if [ -n "$notarize" ]; then
  if [ -n "${NOTARY_KEY:-}" ]; then
    account=(--key "$NOTARY_KEY" --key-id "${NOTARY_KEY_ID:?names the key}" --issuer "${NOTARY_ISSUER:?says whose key it is}")
  else
    account=(--keychain-profile "${NOTARY_PROFILE:?names the sign-in for notarizing}")
  fi
fi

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
if [ -n "$check" ]; then exit; fi

app=$1
mkdir -p "$2"
output=$(cd "$2" && pwd)
contents=$app/Contents
id=$(plutil -extract CFBundleIdentifier raw "$contents/Info.plist")
version=$(plutil -extract CFBundleShortVersionString raw "$contents/Info.plist")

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
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  ditto -c -k --keepParent "$app" "$work/app.zip"
  # It succeeds for an app that Apple turned down too. Only an accepted one can be stapled.
  xcrun notarytool submit "$work/app.zip" "${account[@]}" --wait
  xcrun stapler staple "$app"
  spctl --assess --type execute --verbose "$app"
  ditto -c -k --keepParent "$app" "$output/Paper-Aero-$version-mac.zip"
fi

rm -rf "$output/$(basename "$app")"
ditto "$app" "$output/$(basename "$app")"
echo "$output/$(basename "$app")"
