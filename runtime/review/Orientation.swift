// Generate a local test oracle from the unmodified embedded JPEG.
import CoreImage
import Foundation
let source = URL(fileURLWithPath: CommandLine.arguments[1])
let destination = URL(fileURLWithPath: CommandLine.arguments[2])
guard let input = CIImage(contentsOf: source) else { exit(1) }
try CIContext().writePNGRepresentation(of: input.oriented(forExifOrientation: 6),
    to: destination, format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
