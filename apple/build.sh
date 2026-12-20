#!/bin/bash
set -eu
cd "$SRCROOT/.."
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null; then
 for d in "$HOME"/.nvm/versions/node/*/bin; do export PATH="$d:$PATH"; done
fi
(cd web && npm run build)
dest="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/Web"
mkdir -p "$dest"
/usr/bin/ditto web/dist "$dest"
if [[ "$PLATFORM_NAME" == macosx ]]; then
 helper="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/Visual"
 mkdir -p "$helper"
 review="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/Review"
 mkdir -p "$review"
 cp runtime/review/{maple.py,supervise.py,ViewerChecks.swift,Orientation.swift} "$review/"
 cp runtime/visual.cjs runtime/inspect.cjs "$helper/"
 /usr/bin/ditto web/node_modules/playwright-core "$helper/playwright-core"
 cargo build --locked
 out="$TARGET_BUILD_DIR/$EXECUTABLE_FOLDER_PATH/paperaerod"
 mkdir -p "$(dirname "$out")"
 cp target/debug/paperaerod "$out"
 codesign --force --sign "${EXPANDED_CODE_SIGN_IDENTITY:--}" "$out"
fi
if [[ "$PLATFORM_NAME" == macosx ]]; then
 apple="$TARGET_BUILD_DIR/$EXECUTABLE_FOLDER_PATH/paper-apple"
 xcrun --sdk macosx swiftc -parse-as-library runtime/AppleModel.swift -o "$apple"
 codesign --force --sign "${EXPANDED_CODE_SIGN_IDENTITY:--}" "$apple"
fi
if [[ "$PLATFORM_NAME" == macosx ]]; then
 probe="$TARGET_BUILD_DIR/$EXECUTABLE_FOLDER_PATH/paper-viewer"
 xcrun --sdk macosx swiftc -parse-as-library runtime/ViewerProbe.swift -o "$probe"
 codesign --force --sign "${EXPANDED_CODE_SIGN_IDENTITY:--}" "$probe"
fi
