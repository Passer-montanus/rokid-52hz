// Controlled Vision fixture. The parent checks the public calibration PNG's
// digest before supplying it over stdin. Only test JPEGs are returned on stdout.
import Foundation
import ImageIO
import CoreGraphics

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let source = CGImageSourceCreateWithData(input as CFData, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
      image.width == 512, image.height == 512 else { exit(1) }

func emit(_ side: Int, offset: Int, gray: CGFloat) throws {
    let width = 960, height = 540
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { exit(2) }
    context.setFillColor(gray: gray, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.interpolationQuality = .high
    if side > 0 {
        let box = CGRect(x: (width - side) / 2 + offset, y: (height - side) / 2,
                         width: side, height: side)
        context.draw(image, in: box)
    }
    let data = NSMutableData()
    guard let frame = context.makeImage(),
          let dest = CGImageDestinationCreateWithData(data as CFMutableData, "public.jpeg" as CFString, 1, nil)
    else { exit(3) }
    CGImageDestinationAddImage(dest, frame, [kCGImageDestinationLossyCompressionQuality: 0.76] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { exit(4) }
    let header = [UInt32(side).bigEndian, UInt32(data.length).bigEndian]
    try FileHandle.standardOutput.write(contentsOf: header.withUnsafeBytes { Data($0) })
    try FileHandle.standardOutput.write(contentsOf: data as Data)
}

for side in [380, 300, 240, 210, 190, 170, 160, 150, 144, 140, 115, 85] {
    try emit(side, offset: 0, gray: 0.32)
}
for offset in [-150, 150] { try emit(240, offset: offset, gray: 0.32) }
for gray: CGFloat in [0, 0.35, 1] { try emit(0, offset: 0, gray: gray) }
