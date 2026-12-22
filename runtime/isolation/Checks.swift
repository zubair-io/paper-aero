import AppKit

func require(_ ok: Bool, _ label: String) {
  if !ok {
    print("Independent check failed", label)
    exit(1)
  }
}
func dimensions(_ data: Data, _ label: String = "malformed input") throws -> String {
  let jpeg: Data
  do {
    jpeg = try TIFFPreviewLocator.extract(from: data).jpeg
  } catch {
    if label != "malformed input" { print("Extraction failed for", label, error) }
    throw error
  }
  guard let rep = NSBitmapImageRep(data: jpeg), rep.bitmapData != nil else {
    print("JPEG decode failed for", label, "with", jpeg.count, "bytes from", data.count, "bytes")
    exit(2)
  }
  return "\(rep.pixelsWide)x\(rep.pixelsHigh)"
}
func checks() throws {
  let url = URL(fileURLWithPath: "iss030e122639.NEF")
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
  require(try dimensions(raw, "reference NEF") == "4256x2832", "REAL_DECODE")
  require(try dimensions(two, "two previews in chained IFDs") == "4256x2832", "LARGEST_AREA")
  require(try dimensions(empty + comment, "JPEG comment containing marker bytes") == "4256x2832", "COMMENT_MARKER")
  require((try? dimensions(empty)) == nil, "EMPTY_TIFF")
  require((try? dimensions(Data([73, 73, 42]))) == nil, "TRUNCATED")
  let img = CGImageSourceCreateImageAtIndex(
    CGImageSourceCreateWithData(big as CFData, nil)!, 0, nil)!
  let crop = img.cropping(to: CGRect(x: 1200, y: 750, width: 300, height: 180))!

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
  let original = bytes(crop)
  let w = crop.width
  let h = crop.height
  for i in 1...8 {
    let rotated = applyEXIFOrientation(crop, orientation: i)
    require(
      rotated.width == (i < 5 ? w : h) && rotated.height == (i < 5 ? h : w),
      "extent orientation \(i)")
    let actual = bytes(rotated)
    var error = 0
    for y in 0..<h {
      for x in 0..<w {
        let (a, b) = [
          (x, y), (w - 1 - x, y), (w - 1 - x, h - 1 - y), (x, h - 1 - y),
          (y, x), (h - 1 - y, x), (h - 1 - y, w - 1 - x), (y, w - 1 - x),
        ][i - 1]
        for c in 0..<3 {
          error += abs(
            Int(original[(y * w + x) * 4 + c]) - Int(actual[(b * rotated.width + a) * 4 + c]))
        }
      }
    }
    require(
      error < w * h * 3, "ROTATION_\(i) use Core Graphics. Core Image rendering is unavailable.")
  }
}
do {
  try checks()
  print("operator-ok")
} catch {
  print("Extraction failed", error)
  exit(1)
}
