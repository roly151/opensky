// One frame per invocation. There is no screen capture, file path, prompt,
// network client or desktop input capability in this helper.
import Foundation
import ImageIO
import Vision

struct Line: Encodable {
    let text: String
    let confidence: Float
    let x, y, w, h: Double
}

func lines(_ request: VNRecognizeTextRequest) throws -> [Line] {
    guard let results = request.results, results.count <= 400 else { throw Failure.invalid }
    return try results.map { observation in
        guard let best = observation.topCandidates(1).first, best.string.utf8.count <= 1024
        else { throw Failure.invalid }
        let box = observation.boundingBox
        // Vision uses the lower left. The captured JPEG uses the upper left.
        return Line(text: best.string, confidence: best.confidence,
                    x: box.minX, y: 1 - box.maxY, w: box.width, h: box.height)
    }
}

enum Failure: Error { case invalid }

func recognize(_ data: Data) throws -> Data {
    guard data.count <= 6_000_000,
          let source = CGImageSourceCreateWithData(data as CFData, nil),
          CGImageSourceGetCount(source) == 1,
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let w = props[kCGImagePropertyPixelWidth] as? Int,
          let h = props[kCGImagePropertyPixelHeight] as? Int,
          (1...4096).contains(w), (1...4096).contains(h), w * h <= 4_000_000,
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw Failure.invalid }
    let requests = [VNRequestTextRecognitionLevel.accurate, .fast].map { mode in
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = mode
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        return request
    }
    try VNImageRequestHandler(cgImage: image, options: [:]).perform(requests)
    return try JSONEncoder().encode(requests.map(lines))
}

do {
    let bytes = FileHandle.standardInput.readDataToEndOfFile()
    try FileHandle.standardOutput.write(contentsOf: recognize(bytes))
} catch {
    // No recognized text or framework errors in logs.
    exit(1)
}
