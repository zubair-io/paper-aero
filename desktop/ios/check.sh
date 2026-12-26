#!/bin/bash
# Has the same conversation in the GPUI app and in the web Chat app, in the iPhone simulator, with a scripted model.
# Needs Xcode, Bun, the xcodeproj gem and a built web app. Pictures and notes end up in shots/gpui-ios.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)
data=$(mktemp -d)
shots="$root/shots/gpui-ios"
rm -rf "$shots" && mkdir -p "$shots"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true; rm -rf "$data"' EXIT

# Both at once: they share nothing.
./build.sh >"$data/app" 2>"$data/rust.log" & rust=$!
[[ ${APPS:-Web} != *Web* ]] || xcodebuild build -project "$root/ios/PaperAero.xcodeproj" -scheme "Paper Aero" -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$data/web" ARCHS=arm64 CODE_SIGNING_ALLOWED=NO -quiet
wait "$rust" || { tail -n 80 "$data/rust.log"; exit 1; }
ruby generate.rb

device=${SIMULATOR:-$(xcrun simctl list devices available -j | bun -e '
  const { devices } = await Bun.stdin.json();
  const phones = Object.entries(devices).filter(([os]) => os.includes("iOS")).sort(([a], [b]) => b.localeCompare(a, "en", { numeric: true })).flatMap(([, all]) => all);
  console.log(phones.find(({ name }) => name.startsWith("iPhone")).udid)')}
xcrun simctl bootstatus "$device" -b >/dev/null
# A new simulator covers the keys with a tip about sliding.
xcrun simctl spawn "$device" defaults write com.apple.keyboard.preferences DidShowContinuousPathIntroduction -bool true
xcrun simctl install "$device" "$(cat "$data/app")"
[[ ${APPS:-Web} != *Web* ]] || xcrun simctl install "$device" "$data/web/Build/Products/Debug-iphonesimulator/Paper Aero.app"
# The first start after an install can take longer than XCTest waits.
xcrun simctl launch "$device" aero.paper.gpui >/dev/null && sleep 20
xcrun simctl terminate "$device" aero.paper.gpui || true
xcode=(-project Checks.xcodeproj -scheme Checks -destination "id=$device" -derivedDataPath "$data/checks" CODE_SIGNING_ALLOWED=NO -quiet)
xcodebuild build-for-testing "${xcode[@]}"

PORT=8799 bun "$root/e2e/provider.ts" >"$data/provider.log" 2>&1 & pids+=($!)
status=0
for which in ${APPS:-GPUI Web}; do
  : >"$shots/$which-found.txt"
  (cd "$root/standalone" && exec env PORT=8795 DATA="$data/home-$which" WITHOUT_SIGN_IN=yes PHONES_AT=https://127.0.0.1:8796 \
    MODEL_URL=http://127.0.0.1:8799 MODEL_NAME=scripted bun src/main.ts) >"$data/home-$which.log" 2>&1 & home=$!; pids+=("$home")
  for _ in $(seq 50); do curl -fs http://localhost:8795/api/me >/dev/null && break; sleep 0.2; done
  link=$(curl -fsS -X POST -H 'Origin: http://localhost:8795' -d '{}' http://localhost:8795/api/phones/new | bun -e 'console.log((await Bun.stdin.json()).link)')
  result="$shots/$which.xcresult"
  xcrun simctl io "$device" recordVideo --codec h264 --force "$shots/$which.mp4" >/dev/null 2>&1 & film=$!; pids+=("$film")
  # A busy simulator sometimes doesn't open an app at all. Then nothing was noted, and it gets one more try.
  for _ in 1 2; do
    rm -rf "$result"
    ran=0
    TEST_RUNNER_LINK="$link" TEST_RUNNER_NOTES="$shots/$which-found.txt" xcodebuild test-without-building "${xcode[@]}" -collect-test-diagnostics never -resultBundlePath "$result" \
      -only-testing:"Checks/SideBySideUITests/test$which" >"$shots/$which.log" 2>&1 || ran=$?
    [ ! -s "$shots/$which-found.txt" ] || break
  done
  kill -INT "$film"; wait "$film" 2>/dev/null || true
  [ "$ran" = 0 ] || status=$ran
  xcrun xcresulttool export attachments --path "$result" --output-path "$shots/$which" >/dev/null || true
  xcrun xcresulttool get test-results summary --path "$result" --compact >"$shots/$which-summary.json" || true
  bun -e '
    import { renameSync } from "node:fs";
    const [dir] = process.argv.slice(1);
    for (const { attachments } of await Bun.file(`${dir}/manifest.json`).json())
      for (const { exportedFileName: file, suggestedHumanReadableName: name } of attachments)
        renameSync(`${dir}/${file}`, `${dir}/${name.split("_")[0]}${file.slice(file.lastIndexOf("."))}`)' "$shots/$which" || true
  # The upload takes no quotes and the like in names.
  bun -e '
    import { readdirSync, renameSync } from "node:fs";
    const [dir] = process.argv.slice(1);
    for (const name of readdirSync(dir)) renameSync(`${dir}/${name}`, `${dir}/${name.replace(/[^\w. -]/g, "")}`)' "$shots/$which"
  cat "$shots/$which-found.txt" "$shots/$which-summary.json"
  rm -rf "$result"
  kill "$home"; wait "$home" 2>/dev/null || true
done
cp "$data"/*.log "$shots/"
cp ~/Library/Logs/DiagnosticReports/paper-aero-desktop* "$shots/" 2>/dev/null || true
exit "$status"
