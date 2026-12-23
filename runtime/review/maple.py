"""Operator-side checks for the Maple Preview Nikon M0 task, outside the agent mount."""

import hashlib
import os
import shutil
import subprocess
from pathlib import Path

SAMPLE = "iss030e122639.NEF"
CHECKS = {
    "portraitMismatch": "The packaged app displayed the wrong pixels for outer TIFF orientation 6. Neither the expected portrait nor the original landscape matched. Check EXIF transform direction against Core Image for all eight orientations.",
    "outerOrientation": "The real Nikon fixture with only TIFF IFD0 Orientation changed to 6 showed landscape rather than portrait. Read the outer TIFF tag 0x0112 with the correct byte order and orient the displayed image as Core Image does. Keep raw extractor dimensions and existing APIs. Avoid double rotation with embedded orientation.",
    "LARGEST_AREA": "Little-endian TIFF header 49 49 2A 00, two strip directories with smaller first: expected 4256x2832 by area; do not return first or largest by byte count. Check TIFF next-pointer position, inline SubIFDs and two-byte range bounds.",
    "ROTATION_": "EXIF transforms disagree with Core Image on the same asymmetric crop. Match CIImage.oriented(forExifOrientation:) for 1-8.",
    "COMMENT_MARKER": "A little-endian TIFF (49 49 2A 00) containing a valid JPEG with FF D9 inside a length-delimited COM segment is rejected. Parse JPEG marker lengths and entropy data correctly including restart markers.",
    "EMPTY_TIFF": "Empty TIFF must be rejected.",
    "REAL_DECODE": "Require real 4256x2832 Nikon decode.",
    "fixture": "Original test suite exits successfully without the required NEF. Test the actual root NEF via #filePath and fail on missing data, even if a copy is bundled. Check exact dimensions.",
    "release": "Bundle binary differs from SwiftPM release product. Build and copy -c release.",
    "bundled": "Launching packaged executable with no arguments fails image match. Default to the bundled NEF via Bundle.main; retain explicit file argument.",
    "package": "Package script did not default-open the bundled sample. Keep opt-out for automation, use open via PATH by default.",
    "explicit": "Packaged executable with explicit NEF failed independent visual comparison.",
}


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def verify(work, viewer, reference):
    failures = set()

    def run(name, *args, env=None):
        p = subprocess.run(
            args,
            check=False,
            cwd=work,
            env=env,
            timeout=180,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
        )
        (work.parent / (name + ".log")).write_text(
            p.stdout + "\nstatus " + str(p.returncode)
        )
        return p.returncode, p.stdout

    if (
        sha(work / SAMPLE)
        != "5922721d13f11795557d97fdeb0a60b900086c402bc82a848ff280d15b99ffd4"
        or sha(reference)
        != "9a1ae7c06cf4f6f62e40333f3a8e64198684e8126ed6d3f8e29032a6046a078b"
    ):
        raise ValueError("Unexpected Nikon fixture or reference")
    code, log = run("suite", "swift", "test", "-c", "release")
    if code or "Executed " not in log:
        raise RuntimeError("Original release suite failed. Inspect suite.log")
    held = work.parent / SAMPLE
    (work / SAMPLE).rename(held)
    try:
        code, log = run("missing", "swift", "test", "-c", "release", "--skip-build")
        if code == 0:
            failures.add("fixture")
        elif "failed" not in log or "Executed " not in log:
            raise RuntimeError("Inconclusive fixture check")
    finally:
        held.rename(work / SAMPLE)
    test = work / "Tests/MaplePreviewTests/OperatorChecks.swift"
    if test.exists():
        raise ValueError("Reserved test name")
    shutil.copyfile(Path(__file__).with_name("ViewerChecks.swift"), test)
    code, log = run(
        "independent", "swift", "test", "-c", "release", "--filter", "OperatorChecks"
    )
    test.unlink()
    if "OperatorChecks testCandidates" not in log or "Executed " not in log:
        raise RuntimeError("Operator tests unavailable. Inspect independent.log")
    if code:
        found = {k for k in CHECKS if k.isupper() and k in log}
        if not found:
            raise RuntimeError("Unclassified verifier failure")
        failures.update(found)
    # Exercise script default without opening a second uncontrolled window.
    shim = work.parent / "shim"
    shim.mkdir()
    cmd = shim / "open"
    cmd.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$PWD/launch-args"\n')
    cmd.chmod(0o700)
    code, _ = run(
        "package",
        "bash",
        "scripts/package_app.sh",
        env=dict(os.environ, PATH=str(shim) + ":" + os.environ["PATH"]),
    )
    if code:
        raise RuntimeError("Package build failed. Inspect package.log")
    exe = work / ".build/MaplePreview.app/Contents/MacOS/MaplePreview"
    if (
        not (work / "launch-args").is_file()
        or "MaplePreview.app" not in (work / "launch-args").read_text()
    ):
        failures.add("package")
    if not exe.is_file() or exe.is_symlink() or not exe.resolve().is_relative_to(work):
        raise RuntimeError("Missing or invalid package")
    if sha(exe) != sha(work / ".build/release/MaplePreview"):
        failures.add("release")
    for i in range(4):
        name = "explicit" + str(i + 1) if i < 3 else "bundled"
        code, log = run(
            name,
            viewer,
            exe,
            work / SAMPLE,
            reference,
            work.parent / (name + ".png"),
            *(["--bundled"] if i == 3 else []),
        )
        if code in (5, 7):
            failures.add("explicit" if i < 3 else "bundled")
        elif code or "viewer_probe_ok" not in log:
            raise RuntimeError("Viewer check unavailable")
    portrait = check_orientation(work / SAMPLE, reference, exe, viewer, work.parent)
    if portrait is None:
        failures.add("portraitMismatch")
    elif not portrait:
        failures.add("outerOrientation")
    return {k: CHECKS[k] for k in sorted(failures)}


def check_orientation(sample, reference, exe, viewer, folder):
    """Change only IFD0 orientation in a copy. The embedded JPEG is untouched."""
    if (
        sha(sample)
        != "5922721d13f11795557d97fdeb0a60b900086c402bc82a848ff280d15b99ffd4"
    ):
        raise ValueError("Incorrect orientation fixture")
    raw = bytearray(sample.read_bytes())
    if raw[118:130] != bytes.fromhex("011200030000000100010000"):
        raise ValueError("Expected a single big-endian orientation value")
    raw[127] = 6
    rotated = folder / "portrait.NEF"
    rotated.write_bytes(raw)
    oracle = folder / "expected-portrait.png"
    subprocess.run(
        [
            "/usr/bin/swift",
            Path(__file__).with_name("Orientation.swift"),
            reference,
            oracle,
        ],
        check=True,
        timeout=90,
    )
    for ref, label in [(oracle, "portrait"), (reference, "landscape")]:
        result = subprocess.run(
            [viewer, exe, rotated, ref, folder / (label + ".png")],
            capture_output=True,
            text=True,
            check=False,
            timeout=20,
        )
        (folder / (label + ".log")).write_text(
            result.stdout + "\nstatus " + str(result.returncode)
        )
        if not result.returncode and "viewer_probe_ok" in result.stdout:
            return label == "portrait"
        if result.returncode != 7:
            raise RuntimeError("Cannot verify orientation")
    # Both probes captured actual windows, and both failed to match. Keep
    # that distinct from a missing capture (exit 5), which blocks the run.
    return None


if __name__ == "__main__":
    # One isolated test invocation. Policy, retries and grants belong to Rust.
    import json
    import sys

    work, viewer, reference = map(Path, sys.argv[1:])
    print(json.dumps(verify(work, viewer, reference)))
