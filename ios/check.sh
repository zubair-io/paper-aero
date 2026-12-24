#!/bin/bash
# Builds the app, runs its tests, and has a conversation in the simulator with a real home on this Mac and a scripted model.
# Needs Xcode, Bun and a built web app (cd web && bun install && bun run build). Pictures end up in shots/ios.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd .. && pwd)
data=$(mktemp -d)
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true; rm -rf "$data"' EXIT

PORT=8799 bun "$root/e2e/provider.ts" >"$data/provider.log" 2>&1 & pids+=($!)
(cd "$root/standalone" && exec env PORT=8795 DATA="$data/home" WITHOUT_SIGN_IN=yes PHONES_AT=https://127.0.0.1:8796 \
  MODEL_URL=http://127.0.0.1:8799 MODEL_NAME=scripted bun src/main.ts) >"$data/home.log" 2>&1 & pids+=($!)
for _ in $(seq 50); do curl -fs http://localhost:8795/api/me >/dev/null && break; sleep 0.2; done
link=$(curl -fsS -X POST -H 'Origin: http://localhost:8795' -d '{}' http://localhost:8795/api/phones/new | bun -e 'console.log((await Bun.stdin.json()).link)')

device=${SIMULATOR:-$(xcrun simctl list devices available -j | bun -e '
  const { devices } = await Bun.stdin.json();
  const phones = Object.entries(devices).filter(([os]) => os.includes("iOS")).sort(([a], [b]) => b.localeCompare(a, "en", { numeric: true })).flatMap(([, all]) => all);
  console.log(phones.find(({ name }) => name.startsWith("iPhone")).udid)')}
# The first screen only shows where the app has never been.
xcrun simctl bootstatus "$device" -b >/dev/null
xcrun simctl uninstall "$device" aero.paper.app
result="$data/result.xcresult"
status=0
TEST_RUNNER_LINK="$link" TEST_RUNNER_WRONG_LINK="${link%print=*}print=$(printf '0%.0s' $(seq 64))" \
  xcodebuild test -project PaperAero.xcodeproj -scheme "Paper Aero" -destination "id=$device" \
  -resultBundlePath "$result" CODE_SIGNING_ALLOWED=NO -collect-test-diagnostics never -quiet || status=$?
xcrun xcresulttool get test-results summary --path "$result" --compact | bun -e '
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
[ "$status" = 0 ] || cat "$data"/*.log
exit "$status"
