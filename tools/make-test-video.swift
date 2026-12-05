import AVFoundation
import CoreGraphics
import CoreText
import VideoToolbox

let args = CommandLine.arguments
let url = URL(fileURLWithPath: args[1])
let seconds = Int(args[2])!
let rotate = args.count > 3 && args[3] == "rot"
try? FileManager.default.removeItem(at: url)
let W = 640, H = 360, fps: Int32 = 30
let writer = try! AVAssetWriter(outputURL: url, fileType: url.pathExtension == "mov" ? .mov : .mp4)
let vIn = AVAssetWriterInput(mediaType: .video, outputSettings: [
  AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: W, AVVideoHeightKey: H,
  AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 1_500_000, AVVideoMaxKeyFrameIntervalKey: 60,
    AVVideoAllowFrameReorderingKey: true, AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel]])
if rotate { vIn.transform = CGAffineTransform(rotationAngle: .pi / 2) }
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: vIn, sourcePixelBufferAttributes: [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: W, kCVPixelBufferHeightKey as String: H])
let aIn = AVAssetWriterInput(mediaType: .audio, outputSettings: [
  AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 44100, AVNumberOfChannelsKey: 2, AVEncoderBitRateKey: 128000])
writer.add(vIn); writer.add(aIn)
writer.startWriting(); writer.startSession(atSourceTime: .zero)

// 音: 1秒ごとに高さが変わる音（秒が進むほど高い）
var fmt = AudioStreamBasicDescription(mSampleRate: 44100, mFormatID: kAudioFormatLinearPCM,
  mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked, mBytesPerPacket: 4, mFramesPerPacket: 1,
  mBytesPerFrame: 4, mChannelsPerFrame: 2, mBitsPerChannel: 16, mReserved: 0)
var fd: CMAudioFormatDescription?
CMAudioFormatDescriptionCreate(allocator: nil, asbd: &fmt, layoutSize: 0, layout: nil, magicCookieSize: 0, magicCookie: nil, extensions: nil, formatDescriptionOut: &fd)
let chunk = 4410
var n = 0
func pumpAudio(_ upTo: Int, block: Bool = false) {
 while n < upTo {
  if !aIn.isReadyForMoreMediaData { if block { usleep(2000); continue } else { return } }
  var data = [Int16](repeating: 0, count: chunk * 2)
  for j in 0..<chunk {
    let t = Double(n + j) / 44100
    let f = 220.0 + 40.0 * Double(Int(t))
    let v = Int16(sin(2 * .pi * f * t) * 6000)
    data[j * 2] = v; data[j * 2 + 1] = v
  }
  var bb: CMBlockBuffer?
  CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: chunk * 4, blockAllocator: nil, customBlockSource: nil, offsetToData: 0, dataLength: chunk * 4, flags: 0, blockBufferOut: &bb)
  data.withUnsafeBytes { _ = CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: bb!, offsetIntoDestination: 0, dataLength: chunk * 4) }
  var sb: CMSampleBuffer?
  CMAudioSampleBufferCreateReadyWithPacketDescriptions(allocator: nil, dataBuffer: bb!, formatDescription: fd!, sampleCount: chunk, presentationTimeStamp: CMTime(value: CMTimeValue(n), timescale: 44100), packetDescriptions: nil, sampleBufferOut: &sb)
  aIn.append(sb!)
  n += chunk
}
}

let total = seconds * Int(fps)
for i in 0..<total {
  pumpAudio(min(seconds * 44100, (i + 15) * 1470))
  while !vIn.isReadyForMoreMediaData { pumpAudio(seconds * 44100); usleep(2000) }
  var pb: CVPixelBuffer?
  CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &pb)
  CVPixelBufferLockBaseAddress(pb!, [])
  let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pb!), width: W, height: H, bitsPerComponent: 8,
    bytesPerRow: CVPixelBufferGetBytesPerRow(pb!), space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
  let sec = i / Int(fps)
  let hue = CGFloat(sec % 12) / 12
  ctx.setFillColor(NSColorLike(h: hue)); ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
  ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  ctx.fill(CGRect(x: CGFloat(i % Int(fps)) * 20, y: 20, width: 30, height: 30))
  let str = NSAttributedString(string: String(format: "%02d:%02d  f%04d", sec / 60, sec % 60, i), attributes: [
    kCTFontAttributeName as NSAttributedString.Key: CTFontCreateWithName("Helvetica-Bold" as CFString, 64, nil),
    kCTForegroundColorAttributeName as NSAttributedString.Key: CGColor(red: 1, green: 1, blue: 1, alpha: 1)])
  ctx.textPosition = CGPoint(x: 60, y: 150)
  CTLineDraw(CTLineCreateWithAttributedString(str), ctx)
  CVPixelBufferUnlockBaseAddress(pb!, [])
  adaptor.append(pb!, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: fps))
}
vIn.markAsFinished()
pumpAudio(seconds * 44100)

func NSColorLike(h: CGFloat) -> CGColor {
  let x = h * 6, c: CGFloat = 0.55, m: CGFloat = 0.1
  let k = c * (1 - abs(x.truncatingRemainder(dividingBy: 2) - 1))
  let (r, g, b): (CGFloat, CGFloat, CGFloat) = x < 1 ? (c, k, 0) : x < 2 ? (k, c, 0) : x < 3 ? (0, c, k) : x < 4 ? (0, k, c) : x < 5 ? (k, 0, c) : (c, 0, k)
  return CGColor(red: r + m, green: g + m, blue: b + m, alpha: 1)
}

aIn.markAsFinished()
let sem = DispatchSemaphore(value: 0)
writer.finishWriting { sem.signal() }
sem.wait()
print(writer.status == .completed ? "ok" : "fail \(String(describing: writer.error))")
