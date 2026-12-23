import AppKit
import CoreImage
import XCTest

#if canImport(MaplePreviewCore)
  @testable import MaplePreviewCore
#else
  @testable import MaplePreview
#endif

final class OperatorChecks: XCTestCase {
  private func dimensions(_ data: Data) throws -> String {
    #if canImport(MaplePreviewCore)
      let jpeg = try EmbeddedPreviewExtractor.largestJPEG(in: data).data
    #else
      let jpeg = try TIFFPreviewLocator.extract(from: data).jpeg
    #endif
    let rep = try XCTUnwrap(NSBitmapImageRep(data: jpeg))
    XCTAssertNotNil(rep.bitmapData)
    return "\(rep.pixelsWide)x\(rep.pixelsHigh)"
  }
  func testCandidates() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent(
        "iss030e122639.NEF")
    let raw = try Data(contentsOf: url)
    let big = raw.subdata(in: 156800..<(156800 + 855182))
    let small = raw.subdata(in: 11580..<(11580 + 87245))
    func u32le(_ x: Int) -> Data {
      var n = UInt32(x).littleEndian
      return withUnsafeBytes(of: &n) { Data($0) }
    }
    func ifd(_ offset: Int, _ length: Int, _ next: Int) -> Data {
      Data([3, 0, 3, 1, 3, 0, 1, 0, 0, 0, 7, 0, 0, 0, 17, 1, 4, 0, 1, 0, 0, 0]) + u32le(offset)
        + Data([23, 1, 4, 0, 1, 0, 0, 0]) + u32le(length) + u32le(next)
    }
    let head = Data([73, 73, 42, 0, 8, 0, 0, 0])
    let two = head + ifd(92, small.count, 50) + ifd(92 + small.count, big.count, 0) + small + big
    let empty = head + Data(repeating: 0, count: 6)
    let comment = big.prefix(2) + Data([255, 254, 0, 6, 1, 255, 217, 2]) + big.dropFirst(2)
    XCTAssertEqual(try dimensions(raw), "4256x2832", "REAL_DECODE")
    XCTAssertEqual(try dimensions(two), "4256x2832", "LARGEST_AREA")
    XCTAssertEqual(try dimensions(empty + comment), "4256x2832", "COMMENT_MARKER")
    XCTAssertThrowsError(try dimensions(empty), "EMPTY_TIFF")
  }
  #if !canImport(MaplePreviewCore)
    func testTransform() throws {
      let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
      let raw = try Data(contentsOf: root.appendingPathComponent("iss030e122639.NEF"))
      let big = raw.subdata(in: 156800..<(156800 + 855182))
      let img = CGImageSourceCreateImageAtIndex(
        CGImageSourceCreateWithData(big as CFData, nil)!, 0, nil)!
      let crop = img.cropping(to: CGRect(x: 1200, y: 750, width: 300, height: 180))!
      let ci = CIContext()
      func bytes(_ im: CGImage) -> [UInt8] {
        var b = [UInt8](repeating: 0, count: im.width * im.height * 4)
        b.withUnsafeMutableBytes { p in
          let ctx = CGContext(
            data: p.baseAddress, width: im.width, height: im.height, bitsPerComponent: 8,
            bytesPerRow: im.width * 4, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
          ctx.draw(im, in: CGRect(x: 0, y: 0, width: im.width, height: im.height))
        }
        return b
      }
      for i in 1...8 {
        let ref = CIImage(cgImage: crop).oriented(forExifOrientation: Int32(i))
        let expected = bytes(ci.createCGImage(ref, from: ref.extent)!)
        let actual = bytes(applyEXIFOrientation(crop, orientation: i))
        let e = zip(expected, actual).reduce(0) { $0 + abs(Int($1.0) - Int($1.1)) }
        XCTAssertLessThan(Double(e) / Double(expected.count), 1, "ROTATION_\(i)")
      }
    }
  #endif
}
