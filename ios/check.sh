#!/bin/bash
# Builds the app, runs its tests, and has a conversation in the simulator with a real home on this Mac and a scripted model.
# Needs Xcode, Bun and a built web app (cd web && bun install && bun run build). Pictures end up in shots/ios.
# GPUI_CHAT=YES ./check.sh builds the GPUI Chat in as well, and only tries its switch. That needs rustup too.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd .. && pwd)
data=$(mktemp -d)
touch "$data/started"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true; rm -rf "$data"' EXIT

PORT=8799 bun "$root/e2e/provider.ts" >"$data/provider.log" 2>&1 & pids+=($!)

# A home nobody has talked to, in place of the one before.
new_home() {
  if [ -n "${home:-}" ]; then kill "$home" 2>/dev/null || true; wait "$home" 2>/dev/null || true; rm -rf "$data/home"; fi
  (cd "$root/standalone" && exec env PORT=8795 DATA="$data/home" WITHOUT_SIGN_IN=yes PHONES_AT=https://127.0.0.1:8796 \
    MODEL_URL=http://127.0.0.1:8799 MODEL_NAME=scripted bun src/main.ts) >>"$data/home.log" 2>&1 & home=$!; pids+=("$home")
  for _ in $(seq 50); do curl -fs http://localhost:8795/api/me >/dev/null && break; sleep 0.2; done
}

device=${SIMULATOR:-$(xcrun simctl list devices available -j | bun -e '
  const { devices } = await Bun.stdin.json();
  const phones = Object.entries(devices).filter(([os]) => os.includes("iOS")).sort(([a], [b]) => b.localeCompare(a, "en", { numeric: true })).flatMap(([, all]) => all);
  console.log(phones.find(({ name }) => name.startsWith("iPhone")).udid)')}
result="$data/result.xcresult"
xcode=(-project PaperAero.xcodeproj -scheme "Paper Aero" -destination "id=$device" CODE_SIGNING_ALLOWED=NO -quiet)
gpui=${GPUI_CHAT:-NO}
if [ "$gpui" = YES ]; then
  xcode+=(GPUI_CHAT=YES -only-testing:UITests/GPUIChatUITests)
else
  xcode+=(-skip-testing:UITests/GPUIChatUITests)
fi
xcodebuild build-for-testing "${xcode[@]}"
xcrun simctl bootstatus "$device" -b >/dev/null
# A new simulator covers the keys with a tip about sliding.
xcrun simctl spawn "$device" defaults write com.apple.keyboard.preferences DidShowContinuousPathIntroduction -bool true

summary() { xcrun xcresulttool get test-results summary --path "$result" --compact; }
what_the_app_wrote() {
  rm -rf "$data/diagnostics"
  xcrun xcresulttool export diagnostics --path "$result" --output-path "$data/diagnostics" > /dev/null || true
  find "$data/diagnostics" -type f -name 'StandardOutput*aero.paper.app*' -exec grep -avE '\[Default\]|XC_kAX|^ *[")(}]|CHHaptic|UIKBFeedback' {} \; | tail -c 20000 || true
}
run_tests() {
  new_home
  rm -rf "$result"
  # The first screen only shows where the app has never been.
  xcrun simctl uninstall "$device" aero.paper.app
  # A code lasts five minutes, and a first build can take longer.
  link=$(curl -fsS -X POST -H 'Origin: http://localhost:8795' -d '{}' http://localhost:8795/api/phones/new | bun -e 'console.log((await Bun.stdin.json()).link)')
  status=0
  TEST_RUNNER_LINK="$link" TEST_RUNNER_WRONG_LINK="${link%print=*}print=$(printf '0%.0s' $(seq 64))" \
    xcodebuild test-without-building "${xcode[@]}" -collect-test-diagnostics never -resultBundlePath "$result" || status=$?
}
run_tests
# A busy simulator sometimes stops taking taps and keys, or doesn't say what's on the screen in time.
# An app that hangs could look the same, so it's never silent.
# Any other failure counts at once.
if [ "$status" != 0 ] && summary | bun -e '
  const { testFailures = [] } = await Bun.stdin.json();
  const stalls = ["Timed out while synthesizing event", "Timed out while evaluating UI query"];
  process.exit(testFailures.length && testFailures.every(({ failureText }) => stalls.some((stall) => failureText.includes(stall))) ? 0 : 1)'; then
  echo "::warning title=iPhone check::The app didn't answer the test for a while. Trying once more after a restart; what it wrote is in the log."
  cat "$data"/*.log
  summary
  what_the_app_wrote
  xcrun simctl shutdown "$device"
  xcrun simctl bootstatus "$device" -b >/dev/null
  run_tests
fi
summary | bun -e '
  const { result, passedTests, failedTests } = await Bun.stdin.json();
  console.log(`${result}: ${passedTests} passed, ${failedTests} failed`)' || true
shots="$root/shots/ios"
rm -rf "$shots" && mkdir -p "$shots"
xcrun xcresulttool export attachments --path "$result" --output-path "$shots" >/dev/null || true
# Named as in the test: 1-first.png.
bun -e '
  import { renameSync } from "node:fs";
  const [dir] = process.argv.slice(1);
  for (const { attachments } of await Bun.file(`${dir}/manifest.json`).json())
    for (const { exportedFileName: file, suggestedHumanReadableName: name } of attachments)
      if (file.endsWith(".png")) renameSync(`${dir}/${file}`, `${dir}/${name.split("_")[0]}.png`)' "$shots" || true
if [ -e "$shots/tried-again.png" ]; then
  echo "::warning title=iPhone check::The app gave up on loading its page, and Try again was pressed. What it wrote is in the log."
  what_the_app_wrote
  # What it wrote is long, and only its end is shown.
  grep -rah "The page didn't load" "$data/diagnostics" || true
fi
if [ "$status" != 0 ]; then
  cat "$data"/*.log
  summary || true
  sleep 10
  # What the app wrote before it stopped, and how it ended.
  what_the_app_wrote
  xcrun simctl spawn "$device" log show --last 5m --style compact --predicate 'process == "SpringBoard" AND eventMessage CONTAINS "app<aero.paper.app>" AND eventMessage CONTAINS "exited"' | cut -c1-400 || true
fi
exit "$status"
