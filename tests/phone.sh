#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
sim="$1"
xcodebuild -project apple/PaperAero.xcodeproj -scheme 'Paper Aero iOS' -destination "id=$sim" -derivedDataPath target/XcodePhone build >target/phone.log
xcrun simctl install "$sim" 'target/XcodePhone/Build/Products/Debug-iphonesimulator/Paper Aero.app'
swiftc apple/Sources/{Channel,Model,Host,FolderPicker}.swift tests/PhoneFixture.swift -o target/debug/phone-fixture
export PAPER_HOME="$(mktemp -d)/db" PAPER_TEST_ADDRESS=127.0.0.1
target/debug/phone-fixture "$sim" &
pid=$!
sleep 8
xcrun simctl io "$sim" screenshot target/connected.png
wait "$pid"
