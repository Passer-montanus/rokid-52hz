// Local Vision worker. One length-prefixed encoded image in, normalized geometry out.
// No image files, camera access, network access or persistent identity.
import Foundation
import Vision
import ImageIO
import CoreVideo
import CoreText

struct FrameError: Error {}
let input = FileHandle.standardInput
let output = FileHandle.standardOutput
func readBytes(_ count: Int) throws -> Data {
    var data = Data()
    while data.count < count {
        guard let next = try input.read(upToCount: count - data.count), !next.isEmpty else { throw FrameError() }
        data.append(next)
    }
    return data
}
func pct(_ n: CGFloat) -> Double { (Double(n) * 10000).rounded() / 10000 }
// Vision's full-body proposal may extend past an image edge. Clip to the
// visible area and quantize edges together so x + width never rounds past 1.
func rect(_ box: CGRect) -> [Double]? {
    guard box.origin.x.isFinite, box.origin.y.isFinite, box.width.isFinite, box.height.isFinite,
          box.width > 0, box.height > 0 else { return nil }
    let visible = box.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
    guard !visible.isNull, !visible.isEmpty else { return nil }
    let left = pct(visible.minX), top = pct(1 - visible.maxY)
    let right = pct(visible.maxX), bottom = pct(1 - visible.minY)
    guard right > left, bottom > top else { return nil }
    return [left, top, pct(CGFloat(right - left)), pct(CGFloat(bottom - top))]
}
let joints: [VNHumanBodyPoseObservation.JointName] = [
    .neck, .leftShoulder, .rightShoulder, .leftElbow, .rightElbow, .leftWrist, .rightWrist,
    .root, .leftHip, .rightHip, .leftKnee, .rightKnee, .leftAnkle, .rightAnkle, .nose
]
let detector = VNDetectHumanRectanglesRequest()
detector.upperBodyOnly = false
let upperBody = VNDetectHumanRectanglesRequest()
upperBody.upperBodyOnly = true
let posture = VNDetectHumanBodyPoseRequest()
let faces = VNDetectFaceLandmarksRequest()
let segment = VNGeneratePersonSegmentationRequest()
segment.qualityLevel = .balanced
segment.outputPixelFormat = kCVPixelFormatType_OneComponent8

// Sparse scanlines keep the live contour visible in an ADB mirror even without camera passthrough.
func silhouettes(_ mask: CVPixelBuffer, region: CGRect? = nil) -> [[Int]] {
    CVPixelBufferLockBaseAddress(mask, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(mask, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(mask) else { return [] }
    let w = CVPixelBufferGetWidth(mask), h = CVPixelBufferGetHeight(mask)
    let stride = CVPixelBufferGetBytesPerRow(mask)
    var result = [[Int]]()
    let cols = 192, rows = 108
    // A local detection is always projected onto the original full-frame
    // grid. Never enlarge its coordinates or fill a gap from a prior frame.
    func pixel(_ index: Int, _ cells: Int, _ length: Int, _ offset: CGFloat, _ extent: CGFloat) -> Int {
        Int(floor(((CGFloat(index) + 0.5) / CGFloat(cells) - offset) / extent * CGFloat(length)))
    }
    let indices = (0..<cols).map { x in
        region.map { pixel(x, cols, w, $0.minX, $0.width) } ?? (x * w / cols)
    }
    for y in 0..<rows {
        let iy = region.map { pixel(y, rows, h, $0.minY, $0.height) } ?? (y * h / rows)
        guard iy >= 0, iy < h else { result.append([]); continue }
        let pixels = base.advanced(by: iy * stride).assumingMemoryBound(to: UInt8.self)
        var spans = [Int]()
        var start = -1
        for x in 0...cols {
            let on = x < cols && indices[x] >= 0 && indices[x] < w && pixels[indices[x]] >= 108
            if on && start < 0 { start = x }
            if !on && start >= 0 {
                if x - start >= 2 { spans.append(start); spans.append(x) }
                start = -1
            }
        }
        result.append(spans)
    }
    return result
}
// Instance labels disambiguate two people standing shoulder to shoulder.
@available(macOS 14.0, *)
func instanceRows(_ mask: CVPixelBuffer) -> [[Int]] {
    CVPixelBufferLockBaseAddress(mask,.readOnly)
    defer { CVPixelBufferUnlockBaseAddress(mask,.readOnly) }
    guard let base=CVPixelBufferGetBaseAddress(mask) else {return []}
    let width=CVPixelBufferGetWidth(mask), height=CVPixelBufferGetHeight(mask)
    let stride=CVPixelBufferGetBytesPerRow(mask)
    let fmt=CVPixelBufferGetPixelFormatType(mask)
    guard fmt==kCVPixelFormatType_OneComponent8 || fmt==kCVPixelFormatType_OneComponent32Float else {return []}
    let cols=192,rows=108
    var spans=[[Int]]()
    for y in 0..<rows {
        let ptr=base.advanced(by:(y*height/rows)*stride)
        var row=[Int]()
        var begin=0, previous=0
        for x in 0...cols {
            let offset=x*width/cols
            var value=0
            if x<cols {
                if fmt==kCVPixelFormatType_OneComponent8 {value=Int(ptr.assumingMemoryBound(to:UInt8.self)[offset])}
                else {value=Int(ptr.assumingMemoryBound(to:Float.self)[offset])}
            }
            if value != previous {
                if previous != 0 && x-begin >= 1 {row += [begin,x,previous]}
                previous=value;begin=x
            }
        }
        spans.append(row)
    }
    return spans
}

// A wide-angle frame can contain a single, well-defined upper body while
// Vision's full-frame pass misses its face. Retry one region from that same
// image. Coordinates and the pixel-size gate stay in the original frame.
func bodyRegion(_ image: CGImage, boxes: [[Double]], poses: [[[Double]]], head: Bool) -> CGRect? {
    guard poses.count <= 1, boxes.count <= 1 else { return nil }
    let w = Double(image.width), h = Double(image.height)
    let cx: Double, cy: Double, side: Double
    if let pose = poses.first, let l = pose.first(where: { $0[0] == 1 }),
       let r = pose.first(where: { $0[0] == 2 }) {
        let span = hypot((l[1] - r[1]) * w, (l[2] - r[2]) * h)
        guard span >= 24 else { return nil }
        cx = (l[1] + r[1]) * w / 2
        cy = (l[2] + r[2]) * h / 2 - (head ? 0.37 : 0) * span
        side = max(128, 2.25 * span)
    } else if let b = boxes.first, b[4] >= 0.55 {
        cx = (b[0] + b[2] / 2) * w
        cy = (b[1] + b[3] * (head ? 0.25 : 0.48)) * h
        side = max(128, 1.42 * b[2] * w, head ? 0 : 1.08 * b[3] * h)
    } else { return nil }
    let crop = CGRect(x: cx - side / 2, y: cy - side / 2, width: side, height: side)
        .integral.intersection(CGRect(x: 0, y: 0, width: w, height: h))
    return !crop.isNull && crop.width * crop.height < 0.8 * w * h ? crop : nil
}

func fullBounds(_ b: CGRect, in crop: CGRect, image: CGImage) -> [Double]? {
    let w = Double(image.width), h = Double(image.height)
    return rect(CGRect(x: (crop.minX + b.minX * crop.width) / w,
                       y: (h - crop.maxY + b.minY * crop.height) / h,
                       width: b.width * crop.width / w, height: b.height * crop.height / h))
}

func focusedFace(_ image: CGImage, boxes: [[Double]], poses: [[[Double]]]) -> [String: Any]? {
    guard let crop = bodyRegion(image, boxes: boxes, poses: poses, head: true),
          let area = image.cropping(to: crop) else { return nil }
    let local = VNDetectFaceLandmarksRequest()
    do { try VNImageRequestHandler(cgImage: area, orientation: .up).perform([local]) }
    catch { return nil }
    guard let found = local.results, found.count == 1, let face = found.first,
          face.confidence >= 0.48, let marks = face.landmarks,
          marks.leftEye != nil, marks.rightEye != nil else { return nil }
    let w = Double(image.width), h = Double(image.height)
    guard let bounds = fullBounds(face.boundingBox, in: crop, image: image),
          bounds[2] >= 0.022, bounds[3] >= 0.03 else { return nil }
    return ["rect": bounds, "confidence": Double(face.confidence),
            "pixels": Int(min(bounds[2] * w, bounds[3] * h))]
}

// Only re-segment an empty result, using a body observed in this frame.
// The returned silhouette must still pass the matcher's foreground checks.
func focusedMask(_ image: CGImage, boxes: [[Double]], poses: [[[Double]]], tracking: Bool) -> [[Int]]? {
    let crop: CGRect
    if let region = bodyRegion(image, boxes: boxes, poses: poses, head: false) {
        crop = region
    } else if tracking && boxes.isEmpty {
        // Geometry-only updates have no joints. Check the centre of this
        // frame once, then require a fresh human box and normal continuity.
        let side = min(image.width, image.height) / 2
        crop = CGRect(x: (image.width-side)/2, y: (image.height-side)/2, width: side, height: side)
    } else { return nil }
    guard let area = image.cropping(to: crop) else { return nil }
    let local = VNGeneratePersonSegmentationRequest()
    local.qualityLevel = .balanced
    local.outputPixelFormat = kCVPixelFormatType_OneComponent8
    do { try VNImageRequestHandler(cgImage: area, orientation: .up).perform([local]) }
    catch { return nil }
    guard let buffer = local.results?.first?.pixelBuffer else { return nil }
    let w = CGFloat(image.width), h = CGFloat(image.height)
    let region = CGRect(x: crop.minX / w, y: crop.minY / h, width: crop.width / w, height: crop.height / h)
    return silhouettes(buffer, region: region)
}

// Some off-centre subjects have a valid foreground but no full-frame box.
// Only a fresh rectangle detected by Vision can support the next track step.
func focusedBox(_ image: CGImage, rows: [[Int]]) -> [Double]? {
    let visible = rows.indices.filter { !rows[$0].isEmpty }
    guard let top = visible.first, let bottom = visible.last,
          let left = rows.compactMap({ $0.first }).min(), let right = rows.compactMap({ $0.last }).max(),
          bottom - top >= 9, right - left >= 5 else { return nil }
    let w = Double(image.width), h = Double(image.height)
    let subject = CGRect(x: Double(left) * w / 192, y: Double(top) * h / 108,
                         width: Double(right-left) * w / 192, height: Double(bottom-top+1) * h / 108)
    let crop = subject.insetBy(dx: -subject.width * 0.28, dy: -subject.height * 0.12)
        .integral.intersection(CGRect(x: 0, y: 0, width: w, height: h))
    guard !crop.isNull, crop.width * crop.height < 0.8 * w * h,
          let area = image.cropping(to: crop) else { return nil }
    let local = VNDetectHumanRectanglesRequest()
    local.upperBodyOnly = true
    do { try VNImageRequestHandler(cgImage: area, orientation: .up).perform([local]) }
    catch { return nil }
    guard let found = local.results, found.count == 1, let person = found.first, person.confidence >= 0.55,
          let bounds = fullBounds(person.boundingBox, in: crop, image: image) else { return nil }
    return bounds + [Double(person.confidence)]
}

// Explicit LAN diagnostic only. The caller gets one coarse hint, never image
// samples, an identifier, or extra geometry. This cannot create a match.
func emptyFrameHint(_ image: CGImage, hasSubject: Bool) -> String {
    let width = 48, height = 32
    if let gray = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
       let data = gray.data {
        gray.interpolationQuality = .medium
        gray.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let p = data.assumingMemoryBound(to: UInt8.self)
        var histogram = [Int](repeating: 0, count: 256)
        for i in 0..<(width * height) { histogram[Int(p[i])] += 1 }
        let cut = width * height / 40
        var lo = 0, hi = 255
        var left = histogram[lo], right = histogram[hi]
        while lo < 255 && left <= cut { lo += 1; left += histogram[lo] }
        while hi > 0 && right <= cut { hi -= 1; right += histogram[hi] }
        if hi < 26 { return "too_dark" }
        if lo > 233 { return "too_bright" }
        if hi - lo < 18 { return "low_contrast" }
    }
    if min(image.width, image.height) < 300 { return "low_resolution" }
    for orientation: CGImagePropertyOrientation in [.up, .left, .right, .down] {
        let check = VNDetectFaceRectanglesRequest()
        do {
            try VNImageRequestHandler(cgImage: image, orientation: orientation).perform([check])
        } catch { continue }
        if let face = check.results?.first(where: { $0.confidence >= 0.55 }) {
            if orientation != .up { return "check_rotation" }
            let b = face.boundingBox
            return min(b.width * CGFloat(image.width), b.height * CGFloat(image.height)) < 30
                ? "move_closer" : "check_detail"
        }
    }
    return hasSubject ? "check_face_angle" : "check_framing"
}

// Vision compiles the detector and recognizer separately. A blank frame
// exercises only the detector, so prime recognition with local text as well.
func textProbe() throws -> CGImage {
    guard let canvas = CGContext(data: nil, width: 960, height: 400, bitsPerComponent: 8,
        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw FrameError() }
    canvas.setFillColor(gray: 1, alpha: 1)
    canvas.fill(CGRect(x: 0, y: 0, width: 960, height: 400))
    let font = CTFontCreateWithName("PingFangSC-Regular" as CFString, 82, nil)
    let label = NSAttributedString(string: "鲸遇 52 Hz 2026", attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font
    ])
    canvas.textPosition = CGPoint(x: 90, y: 172)
    CTLineDraw(CTLineCreateWithAttributedString(label), canvas)
    guard let result = canvas.makeImage() else { throw FrameError() }
    return result
}

func recognize(_ image: CGImage) throws -> [String: Any] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image, orientation: .up).perform([request])
    let lines = (request.results ?? []).prefix(48).compactMap { line -> String? in
        guard let best = line.topCandidates(1).first, best.confidence >= 0.25 else { return nil }
        return String(best.string.prefix(240))
    }
    return ["w": image.width, "h": image.height, "boxes": [], "lines": lines]
}

func detect(_ data: Data, _ mode: UInt8) throws -> [String: Any] {
    if mode == 33 { return try recognize(textProbe()) }
    let start = Date()
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let w = props[kCGImagePropertyPixelWidth] as? Int,
          let h = props[kCGImagePropertyPixelHeight] as? Int, w > 8, h > 8,
          w <= 12000, h <= 12000, w * h <= 36_000_000 else { throw FrameError() }
    let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: mode == 32 ? 2560 : 1120,
        kCGImageSourceShouldCacheImmediately: true
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { throw FrameError() }
    // A separate, on-demand pass over the retained hit, without a camera
    // or another body detection. Keep punctuation and numbers intact.
    if mode == 32 { return try recognize(image) }
    let handler = VNImageRequestHandler(cgImage: image, orientation: .up)
    var requests: [VNRequest] = [detector]
    if (mode & 1) != 0 { requests.append(posture) }
    if (mode & 2) != 0 { requests.append(segment) }
    if (mode & 4) != 0 { requests.append(faces) }
    do { try handler.perform(requests) }
    catch {
        // Rectangle-only fallback on machines with unavailable optional Vision models.
        try VNImageRequestHandler(cgImage: image, orientation: .up).perform([detector])
        requests = [detector]
    }
    var boxes = [[Double]]()
    for person in (detector.results ?? []).prefix(20) {
        guard let bounds = rect(person.boundingBox) else { continue }
        boxes.append(bounds + [Double(person.confidence)])
    }
    if boxes.isEmpty && requests.contains(segment) {
        do {
            try VNImageRequestHandler(cgImage: image, orientation: .up).perform([upperBody])
            for person in (upperBody.results ?? []).prefix(20) {
                guard let bounds = rect(person.boundingBox) else { continue }
                boxes.append(bounds + [Double(person.confidence)])
            }
        } catch { /* Keep the original, empty observation. */ }
    }
    var poses = [[[Double]]]()
    if requests.contains(posture) {
        for person in (posture.results ?? []).prefix(20) {
            var pose = [[Double]]()
            for (i, joint) in joints.enumerated() {
                guard let point = try? person.recognizedPoint(joint), (0.25...1).contains(point.confidence),
                      (0...1).contains(point.location.x), (0...1).contains(point.location.y) else { continue }
                pose.append([Double(i), pct(point.location.x), pct(1-point.location.y), Double(point.confidence)])
            }
            if pose.count >= 3 { poses.append(pose) }
        }
    }
    var result: [String: Any] = ["w":image.width, "h":image.height, "boxes": boxes, "poses":poses]
    if requests.contains(faces) {
        var contours = [[String: Any]]()
        for face in (faces.results ?? []).prefix(24) {
            let b = face.boundingBox
            guard let bounds = rect(b), bounds[2] >= 0.022, bounds[3] >= 0.03 else { continue }
            // Distill only coarse proportions. No face crop or landmark array exits this process.
            let width = b.width * CGFloat(image.width), height = b.height * CGFloat(image.height)
            let visibleSize = min(bounds[2] * Double(image.width), bounds[3] * Double(image.height))
            var geometry: [String: Any] = ["rect":bounds,"confidence":Double(face.confidence),"pixels":Int(visibleSize)]
            if let contour = face.landmarks?.faceContour?.normalizedPoints, contour.count > 8 {
                let points = contour.map { CGPoint(x:$0.x*width,y:$0.y*height) }
                let dist: (CGPoint,CGPoint)->Double = { a,b in Double(hypot(a.x-b.x,a.y-b.y)) }
                let n = points.count - 1
                let cheek = dist(points[1],points[n-1])
                let temple = CGPoint(x:(points[1].x+points[n-1].x)*0.5,y:(points[1].y+points[n-1].y)*0.5)
                let lower = dist(points[n/4],points[n-n/4])
                if cheek > 1 {
                    geometry["length"] = dist(temple,points[n/2])/cheek
                    geometry["jaw"] = lower/cheek
                }
            }
            if let yaw = face.yaw { geometry["yaw"] = abs(yaw.doubleValue) }
            contours.append(geometry)
        }
        if contours.isEmpty, faces.results?.isEmpty == true,
           let face = focusedFace(image, boxes: boxes, poses: poses) {
            contours.append(face)
        }
        result["faces"] = contours
        if (mode & 16) != 0 && contours.isEmpty {
            result["captureHint"] = emptyFrameHint(image, hasSubject: !poses.isEmpty || !boxes.isEmpty)
        }
    }
    if requests.contains(segment), let mask = segment.results?.first?.pixelBuffer {
        var rows = silhouettes(mask)
        if rows.allSatisfy({ $0.isEmpty }), let detail = focusedMask(image, boxes: boxes, poses: poses, tracking: mode == 2) {
            rows = detail
        }
        if boxes.isEmpty, poses.count <= 1, let box = focusedBox(image, rows: rows) {
            result["boxes"] = [box]
        }
        result["mask"] = rows
    }
    if #available(macOS 14.0,*), (mode & 8) != 0 {
        let instances=VNGeneratePersonInstanceMaskRequest()
        do {
            try VNImageRequestHandler(cgImage:image,orientation:.up).perform([instances])
            if let labels=instances.results?.first {
                result["instances"]=instanceRows(labels.instanceMask)
            }
        } catch { /* Retain ordinary segmentation when instance masks aren't available. */ }
    }
    result["ms"] = Int(Date().timeIntervalSince(start) * 1000)
    return result
}
while true {
    do {
        let header = [UInt8](try readBytes(5))
        let length = header.prefix(4).reduce(0) { ($0 << 8) | Int($1) }
        if length > 8_388_608 || length < 1 { break }
        let payload = try readBytes(length)
        let answer: Data = autoreleasepool {
            do {
                let geometry = try detect(payload, header[4])
                return try JSONSerialization.data(withJSONObject: geometry)
            } catch { return Data("{\"error\":\"frame_unavailable\"}".utf8) }
        }
        try output.write(contentsOf: answer)
        try output.write(contentsOf: Data([10]))
    } catch { break }
}
