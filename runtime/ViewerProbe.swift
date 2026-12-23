// ViewerProbe.swift — macOS 15+ independent native viewer verification.
// Usage: ViewerProbe <abs-executable> <sample.nef> <reference.jpg> <evidence.png> [--bundled]
// --bundled (release QA only): launch the child with no arguments so it uses its
// embedded sample (default double-click behavior).
// Prints metrics only on success; exits nonzero on failure. No shell, no screen-wide capture.
import Foundation
import ImageIO
import AppKit
import CoreGraphics
import ScreenCaptureKit

@available(macOS 15.0, *)
@main
@MainActor
struct ViewerProbe {
    struct Pix { let w: Int; let h: Int; let px: [UInt8] } // RGB, w*h*3

    static func main() async {
        // Do not exit() while the child is alive: run() terminates it via defer
        // on every return, so exiting with its result here is safe.
        let code = await run()
        exit(code)
    }

    static func run() async -> Int32 {
        let args = CommandLine.arguments
        let bundled: Bool
        if args.count == 5 { bundled = false }
        else if args.count == 6, args[5] == "--bundled" { bundled = true }
        else { return 2 }
        let exe = args[1], sample = args[2], refPath = args[3], outPath = args[4]
        // Fix intermittent CGS_REQUIRE_INIT crash: initialize AppKit on the main
        // thread before any ImageIO decoding or ScreenCaptureKit access.
        _ = NSApplication.shared
        guard let ref = decodeImage(refPath), let refPix = resize(ref, 32, 24) else { return 3 }
        // Prewarm screen access so the capture loop does not hit cold-start failures.
        guard let _ = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else { return 9 }

        // Launch child directly (no shell), sample argument only (or none for
        // --bundled); terminate only this child.
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: exe)
        proc.arguments = bundled ? [] : [sample]
        let isolation = ProcessInfo.processInfo.environment["PAPER_VIEWER_PROFILE"]
        if let profile = isolation {
            guard let root = ProcessInfo.processInfo.environment["PAPER_VIEWER_ROOT"], !root.isEmpty else { return 4 }
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/sandbox-exec")
            proc.arguments = ["-D", "WORK="+root, "-D", "EXEC="+exe, "-f", profile, exe] + (bundled ? [] : [sample])
            proc.environment = ["HOME":root, "TMPDIR":root+"/", "PATH":"/usr/bin:/bin:/usr/sbin:/sbin"]
            proc.currentDirectoryURL = URL(fileURLWithPath:root)
            proc.standardInput = FileHandle.nullDevice
        }
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        let t0 = DispatchTime.now().uptimeNanoseconds // monotonic
        do { try proc.run() } catch { return 4 }
        defer { if proc.isRunning { if isolation != nil { kill(proc.processIdentifier, SIGKILL) } else { proc.terminate() } } }

        // Poll SCShareableContent for a regular window owned by our child PID.
        // Match each candidate against the reference inside the loop; save and
        // return 0 only on a match, retrying blank/wrong frames until the deadline.
        let pid = proc.processIdentifier

        // Independent compositor-visibility probe: polls CGWindowListCopyWindowInfo
        // (on-screen, excluding desktop elements) every 5ms until the child's first
        // regular window is visible, 2 seconds, or cancellation. Matches only the
        // child's own kCGWindowOwnerPID at layer 0 with width >= 300; no titles,
        // owners, or contents of other windows are read or recorded.
        // IMPORTANT: window_visible_ms only proves the window backing is composited
        // on screen. It is NEVER certified as pixel evidence; pixel match comes
        // solely from the SCScreenshotManager comparison (mae/stddev) below.
        let visibleTask: Task<Double?, Never> = Task.detached(priority: .utility) {
            let deadlineNs = DispatchTime.now().uptimeNanoseconds + 2 * NSEC_PER_SEC
            while !Task.isCancelled {
                if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                         kCGNullWindowID) as? [[String: Any]],
                   list.contains(where: {
                       ($0[kCGWindowOwnerPID as String] as? Int32) == pid &&
                       ($0[kCGWindowLayer as String] as? Int) == 0 &&
                       ((($0[kCGWindowBounds as String] as? [String: Any])?["Width"] as? Int) ?? 0) >= 300
                   }) {
                    return Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
                }
                if DispatchTime.now().uptimeNanoseconds >= deadlineNs { return nil }
                try? await Task.sleep(nanoseconds: 5_000_000)
            }
            return nil
        }
        defer { visibleTask.cancel() }

        let refStd = spatialStddev(refPix)
        var shot: CGImage?
        var bestMae = Double.greatestFiniteMagnitude
        var bestObsStd = 0.0
        var captureCostMs = -1.0
        let deadline = DispatchTime.now().uptimeNanoseconds + 6 * NSEC_PER_SEC
        var matched = false
        while DispatchTime.now().uptimeNanoseconds < deadline {
            if let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: isolation == nil),
               let win = content.windows.first(where: {
                   $0.owningApplication?.processID == pid && $0.windowLayer == 0 &&
                   $0.frame.width >= 300 && $0.frame.height >= 240
               }) {
                let filter = SCContentFilter(desktopIndependentWindow: win)
                let cfg = SCStreamConfiguration()
                cfg.width = Int(win.frame.width)
                cfg.height = Int(win.frame.height)
                cfg.ignoreShadowsSingleWindow = true
                cfg.showsCursor = false
                let capStart = DispatchTime.now().uptimeNanoseconds
                if let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) {
                    captureCostMs = Double(DispatchTime.now().uptimeNanoseconds - capStart) / 1e6
                    shot = img
                    // Match this candidate both untrimmed and with the titlebar
                    // trimmed (28px from top), keeping whichever fits better.
                    var maeBest = Double.greatestFiniteMagnitude
                    var stdBest = 0.0
                    for variant in [img, trimTop(img, 28)] {
                        guard let v = variant else { continue }
                        let crop = centerCropFit(v, aspect: Double(ref.width) / Double(ref.height))
                        guard let obs = resize(crop, 32, 24) else { continue }
                        let mae = meanAbsError(refPix, obs)
                        let obsStd = spatialStddev(obs)
                        if mae < maeBest { maeBest = mae; stdBest = obsStd }
                    }
                    if refStd > 8, stdBest > 8, maeBest <= 20 { // match: keep this frame
                        shot = img; bestMae = maeBest; bestObsStd = stdBest
                        matched = true
                        break
                    }
                    // Blank or wrong frame: retry until deadline.
                }
            }
            try? await Task.sleep(nanoseconds: 8_000_000)
        }
        guard let shot else { return 5 }; guard matched else { return 7 } // no capture vs mismatch
        let latencyUpperBoundMs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
        let windowVisibleMs = (await visibleTask.value) ?? -1 // -1: not visible / probe unavailable

        guard savePNG(shot, outPath) else { return 8 }
        // window_visible_ms is compositor visibility only (see note above); pixel
        // certification is the mae/stddev match on the captured frame.
        print(String(format: "viewer_probe_ok ref_stddev=%.2f observed_stddev=%.2f mae=%.2f capture=%dx%d latency_upper_bound_ms=%.1f window_visible_ms=%.1f capture_cost_ms=%.1f",
                     refStd, bestObsStd, bestMae, shot.width, shot.height, latencyUpperBoundMs,
                     windowVisibleMs, captureCostMs))
        return 0
    }

    // MARK: - Image helpers

    static func decodeImage(_ path: String) -> CGImage? {
        guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
              let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return nil }
        return img
    }

    static func trimTop(_ img: CGImage, _ pixels: Int) -> CGImage? {
        guard img.height > pixels else { return nil }
        let rect = CGRect(x: 0, y: 0, width: img.width, height: img.height - pixels)
        return img.cropping(to: rect)
    }

    static func centerCropFit(_ img: CGImage, aspect: Double) -> CGImage {
        // Largest box of `aspect` ratio centered in img (aspect-fit against reference box).
        var w = CGFloat(img.width), h = CGFloat(img.height)
        if Double(w) / Double(h) > aspect { w = h * CGFloat(aspect) } else { h = w / CGFloat(aspect) }
        let rect = CGRect(x: (CGFloat(img.width) - w) / 2, y: (CGFloat(img.height) - h) / 2, width: w, height: h)
        return img.cropping(to: rect.integral) ?? img
    }

    static func resize(_ img: CGImage, _ w: Int, _ h: Int) -> Pix? {
        guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                  space: cs, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        ctx.interpolationQuality = .medium
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
        guard let ptr = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
        let stride = w * 4 // RGBA (noneSkipLast), one pixel per 4 bytes
        var out = [UInt8](repeating: 0, count: w * h * 3)
        for y in 0..<h { for x in 0..<w {
            let s = y * stride + x * 4
            out[(y * w + x) * 3] = ptr[s]
            out[(y * w + x) * 3 + 1] = ptr[s + 1]
            out[(y * w + x) * 3 + 2] = ptr[s + 2]
        } }
        return Pix(w: w, h: h, px: out)
    }

    // Spatial stddev of the red channel across pixels (Double accumulator,
    // no UInt8 overflow; a solid-colored window yields ~0 and fails the check).
    static func spatialStddev(_ p: Pix) -> Double {
        let n = p.px.count / 3
        guard n > 0 else { return 0 }
        var sum = 0.0
        var i = 0
        while i < p.px.count { sum += Double(p.px[i]); i += 3 }
        let mean = sum / Double(n)
        var varSum = 0.0
        i = 0
        while i < p.px.count { let d = Double(p.px[i]) - mean; varSum += d * d; i += 3 }
        return (varSum / Double(n)).squareRoot()
    }

    static func meanAbsError(_ a: Pix, _ b: Pix) -> Double {
        guard a.px.count == b.px.count, !a.px.isEmpty else { return 255 }
        var sum = 0.0
        for i in 0..<a.px.count { sum += Double(abs(Int(a.px[i]) - Int(b.px[i]))) }
        return sum / Double(a.px.count)
    }

    static func savePNG(_ img: CGImage, _ path: String) -> Bool {
        let url = URL(fileURLWithPath: path) as CFURL
        guard let dst = CGImageDestinationCreateWithURL(url, "public.png" as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(dst, img, nil)
        return CGImageDestinationFinalize(dst)
    }
}
