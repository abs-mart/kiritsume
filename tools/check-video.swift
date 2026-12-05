import AVFoundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
let args = CommandLine.arguments
let url = URL(fileURLWithPath: args[1])
let asset = AVURLAsset(url: url)
let sem = DispatchSemaphore(value: 0)
Task {
  let dur = try await asset.load(.duration).seconds
  let vt = try await asset.loadTracks(withMediaType: .video)[0]
  let ats = try await asset.loadTracks(withMediaType: .audio)
  let r = try AVAssetReader(asset: asset)
  let vo = AVAssetReaderTrackOutput(track: vt, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
  r.add(vo)
  var ao: AVAssetReaderTrackOutput?
  if let at = ats.first {
    ao = AVAssetReaderTrackOutput(track: at, outputSettings: [AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false])
    r.add(ao!)
  }
  r.startReading()
  var frames = 0
  while vo.copyNextSampleBuffer() != nil { frames += 1 }
  var peak: Int16 = 0, asamples = 0
  if let ao {
    while let sb = ao.copyNextSampleBuffer() {
      let bb = CMSampleBufferGetDataBuffer(sb)!
      let len = CMBlockBufferGetDataLength(bb)
      var data = [Int16](repeating: 0, count: len / 2)
      CMBlockBufferCopyDataBytes(bb, atOffset: 0, dataLength: len, destination: &data)
      asamples += len / 4
      for v in data { let a = v == Int16.min ? Int16.max : abs(v); if a > peak { peak = a } }
    }
  }
  let size = try await vt.load(.naturalSize), tf = try await vt.load(.preferredTransform)
  print(url.lastPathComponent, "長さ", String(format: "%.3f", dur), "映像コマ", frames, "音", String(format: "%.3f秒", Double(asamples) / 44100), "音の山", peak, "読み取り", r.status == .completed ? "正常" : "失敗 \(String(describing: r.error))", "size", size, "回転", tf.b != 0 ? "あり" : "なし")
  if args.count > 2 {
    let gen = AVAssetImageGenerator(asset: asset)
    gen.requestedTimeToleranceBefore = .zero; gen.requestedTimeToleranceAfter = .zero
    gen.appliesPreferredTrackTransform = true
    for t in args[2].split(separator: ",") {
      let img = try gen.copyCGImage(at: CMTime(seconds: Double(t)!, preferredTimescale: 600), actualTime: nil)
      let out = url.deletingPathExtension().path + "_\(t).png"
      let d = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, UTType.png.identifier as CFString, 1, nil)!
      CGImageDestinationAddImage(d, img, nil); CGImageDestinationFinalize(d)
    }
  }
  sem.signal()
}
sem.wait()
