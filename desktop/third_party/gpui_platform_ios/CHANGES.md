# What is different here

`gpui_platform_ios` 0.3.0 from crates.io (Apache-2.0), with two additions for the GPUI Chat on iPhone, marked "Paper Aero" in the code:

- **Accessibility.** GPUI's accessibility tree goes to UIKit through `accesskit_ios`, as it already does on macOS through `accesskit_macos`.
- **Selecting text.** The hidden text input view lies over the focused text and has a `UITextInteraction`, which gives the caret, the selection handles, the loupe and the menu with Copy, Cut, Paste, Select and Select All.

Its examples and tests are left out.
