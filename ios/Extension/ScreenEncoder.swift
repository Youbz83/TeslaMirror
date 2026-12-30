import Foundation
import VideoToolbox
import CoreMedia
import CoreVideo
import CoreGraphics
import ReplayKit

protocol ScreenEncoderDelegate: AnyObject {
  /// Nouveau segment d'initialisation fMP4 (ftyp+moov) prêt à être publié aux spectateurs.
  func encoderDidUpdateFormat(init initBytes: [UInt8], mime: String, width: Int, height: Int)
  /// Fragment moof+mdat prêt à être envoyé au spectateur connecté.
  func encoderDidPushFragment(_ fragment: [UInt8], sequence: Int64, keyframe: Bool)
  /// Erreur d'encodage (journalisée, sans effet sur la diffusion).
  func encoderDidFail(_ message: String)
}

/// Encodage H.264 de l'écran ReplayKit via VideoToolbox (SPEC §6.3, §6.8), équivalent iOS
/// de ScreenEncoder.java :
///   - l'image source (BGRA, plein écran, avec son orientation ReplayKit) est redimensionnée
///     et remise droite par CoreGraphics vers une image BGRA à la taille du profil ;
///   - VTCompressionSession : temps réel, sans réordonnancement, Main AutoLevel,
///     GOP 1 s, débit moyen + DataRateLimits, forçage d'image clé sur demande ;
///   - la timeline MSE repart de 0 (tfdt = 0, première image clé) au démarrage, à chaque
///     nouveau spectateur (requestStreamRestart) et à chaque changement de profil/format.
///
/// Fil d'exécution : `queue` (série) possède l'encodeur, le pool d'images, le muxeur et
/// l'état de timeline. Les méthodes de contrôle (requestStreamRestart, setProfile,
/// requestKeyframe) ne prennent qu'un verrou court : la session peut les appeler sans
/// risque d'interblocage, et les callbacks délégués sont toujours hors verrou.
final class ScreenEncoder {
  weak var delegate: ScreenEncoderDelegate?

  private let queue = DispatchQueue(label: "com.teslamirror.ios.encoder")
  private let stateLock = NSLock()
  private let colorSpace = CGColorSpaceCreateDeviceRGB()

  // Réglages (stateLock)
  private var profileName = "balanced"
  private var restartRequested = true
  private var forceKeyRequested = true

  // État possédé par `queue`
  private var activeSpec: Profiles.Spec?
  private var muxer = Fmp4Muxer()
  private var vt: VTCompressionSession?
  private var pool: CVPixelBufferPool?
  private var generation: Int = 0
  private var awaitingKeyframe = true
  private var ptsBaseUs: Int64 = -1
  private var sequence: Int64 = 0
  private var pendingKey = true
  private var transferSession: VTPixelTransferSession?
  private var lastFailure = ""
  private var firstPtsLogged = false

  /* ================================================================ */
  /* Contrôle (appelable depuis n'importe quel fil)                   */
  /* ================================================================ */

  func setProfile(_ name: String) {
    guard ControlProtocol.isProfile(name) else { return }
    stateLock.lock()
    profileName = name
    restartRequested = true
    forceKeyRequested = true
    stateLock.unlock()
  }

  /// Repart d'une timeline neuve à la prochaine image clé (nouveau spectateur, reprise).
  func requestStreamRestart() {
    stateLock.lock()
    restartRequested = true
    forceKeyRequested = true
    stateLock.unlock()
  }

  func requestKeyframe() {
    stateLock.lock()
    forceKeyRequested = true
    stateLock.unlock()
  }

  private func snapshotProfile() -> String {
    stateLock.lock()
    defer { stateLock.unlock() }
    return profileName
  }

  private func consumeForceKey() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    let v = forceKeyRequested
    forceKeyRequested = false
    return v
  }

  /// Applique une demande de redémarrage de timeline (queue uniquement).
  private func applyPendingRestart() {
    stateLock.lock()
    let r = restartRequested
    restartRequested = false
    if r { forceKeyRequested = true }
    stateLock.unlock()
    guard r else { return }
    awaitingKeyframe = true
    ptsBaseUs = -1
    pendingKey = true
    sequence = 0
    muxer.resetTimeline()
  }

  /* ================================================================ */
  /* Arrêt                                                            */
  /* ================================================================ */

  func stop() {
    queue.sync {
      generation += 1
      teardownVT()
      pool = nil
      activeSpec = nil
      muxer.reset()
      awaitingKeyframe = true
      ptsBaseUs = -1
      sequence = 0
      pendingKey = true
      transferSession = nil
    }
  }

  private func teardownVT() {
    if let s = vt {
      _ = VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: .invalid)
      VTCompressionSessionInvalidate(s)
    }
    vt = nil
  }

  /* ================================================================ */
  /* Entrée : échantillon ReplayKit                                   */
  /* ================================================================ */

  /// Appelé sur le fil ReplayKit pour chaque échantillon vidéo (synchrone : régule la cadence).
  func push(_ sampleBuffer: CMSampleBuffer) {
    guard CMSampleBufferIsValid(sampleBuffer), let src = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    guard CVPixelBufferGetWidth(src) > 0, CVPixelBufferGetHeight(src) > 0 else { return }
    let orientation = ScreenEncoder.normalizedOrientation(ScreenEncoder.orientation(of: sampleBuffer))
    let seconds = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    let ptsUs: Int64
    if seconds.isFinite && seconds > 0 {
      ptsUs = Int64((seconds * 1_000_000.0).rounded())
    } else {
      ptsUs = -1 // horodatage synthétisé dans process()
    }
    queue.sync {
      self.process(src, orientation: orientation, ptsUs: ptsUs)
    }
  }

  private func process(_ src: CVPixelBuffer, orientation: Int, ptsUs inputPtsUs: Int64) {
    applyPendingRestart()
    let srcW = CVPixelBufferGetWidth(src)
    let srcH = CVPixelBufferGetHeight(src)
    let swap = orientation == 6 || orientation == 8
    let orientedW = swap ? srcH : srcW
    let orientedH = swap ? srcW : srcH
    let spec = Profiles.forProfile(snapshotProfile(), screenW: orientedW, screenH: orientedH)
    if vt == nil || activeSpec != spec {
      rebuild(spec: spec)
    }
    guard vt != nil else { return }
    guard let dst = scale(src, orientation: orientation, width: spec.width, height: spec.height) else { return }
    var ptsUs = inputPtsUs
    if ptsUs < 0 { ptsUs = Session.nowMs() * 1000 }
    if !firstPtsLogged {
      firstPtsLogged = true
      NSLog("TeslaMirror encoder: %dx%d@%d -> %dx%d@%d (%d bit/s), orientation %d",
            srcW, srcH, spec.fps, spec.width, spec.height, spec.fps, spec.bitrateBps, orientation)
    }
    encode(dst, ptsUs: ptsUs, forceKey: consumeForceKey())
  }

  private func rebuild(spec: Profiles.Spec) {
    generation += 1
    teardownVT()
    pool = nil
    activeSpec = spec
    muxer.reset()
    muxer.setNominalFps(spec.fps)
    muxer.setDimensions(spec.width, spec.height)
    awaitingKeyframe = true
    ptsBaseUs = -1
    sequence = 0
    pendingKey = true
    requestKeyframe()
    pool = ScreenEncoder.makePool(width: spec.width, height: spec.height)
    if pool == nil {
      reportFailure("Pool d'images indisponible (\(spec.width)x\(spec.height))")
    }
    vt = ScreenEncoder.makeSession(width: spec.width, height: spec.height, fps: spec.fps,
                                   bitrate: spec.bitrateBps, target: self)
    if vt == nil {
      reportFailure("VTCompressionSessionCreate a échoué (\(spec.width)x\(spec.height)@\(spec.fps))")
    }
  }

  private func encode(_ image: CVPixelBuffer, ptsUs: Int64, forceKey: Bool) {
    guard let session = vt else { return }
    let props: CFDictionary? = forceKey
      ? ([kVTEncodeFrameOptionKey_ForceKeyFrame as String: NSNumber(value: true)] as CFDictionary)
      : nil
    // La génération voyage dans sourceFrameRefcon : les images d'une session précédente
    // encore en vol après un changement de format sont ignorées à la sortie.
    var refcon: UnsafeMutableRawPointer? = nil
    if generation > 0 { refcon = UnsafeMutableRawPointer(bitPattern: generation) }
    var flags = VTEncodeInfoFlags()
    let status = VTCompressionSessionEncodeFrame(
      session,
      imageBuffer: image,
      presentationTimeStamp: CMTime(value: ptsUs, timescale: 1_000_000),
      duration: .invalid,
      frameProperties: props,
      sourceFrameRefcon: refcon,
      infoFlagsOut: &flags)
    if status != noErr {
      if status == kVTInvalidSessionErr || status == kVTVideoEncoderMalfunctionErr {
        // Session invalidée par le système (interruption, pression mémoire) : reconstruction.
        requestKeyframe()
        vt = nil
      }
      reportFailure("Encodage H.264 : erreur \(status)")
    }
  }

  private func reportFailure(_ message: String) {
    if message == lastFailure { return }
    lastFailure = message
    NSLog("TeslaMirror encoder: %@", message)
    delegate?.encoderDidFail(message)
  }

  /* ================================================================ */
  /* Sortie VideoToolbox                                              */
  /* ================================================================ */

  fileprivate func receiveEncoded(_ sb: CMSampleBuffer, generation refcon: UnsafeMutableRawPointer?) {
    let gen = UInt(bitPattern: refcon)
    queue.async { [weak self] in
      self?.handleEncoded(sb, gen: gen)
    }
  }

  private func handleEncoded(_ sb: CMSampleBuffer, gen: UInt) {
    guard gen == UInt(generation) else { return } // image d'une session précédente
    guard CMSampleBufferDataIsReady(sb) else { return }
    applyPendingRestart()
    guard let spec = activeSpec, let fd = CMSampleBufferGetFormatDescription(sb) else { return }

    // SPS/PPS : publiés une seule fois par configuration (muxer.reset() les oublie au changement).
    if muxer.initSegment() == nil {
      let sets = ScreenEncoder.parameterSets(fd)
      if sets.count >= 2 {
        let sc: [UInt8] = [0, 0, 0, 1]
        if muxer.setCodecConfig([sc + sets[0], sc + sets[1]]), let initSeg = muxer.initSegment() {
          delegate?.encoderDidUpdateFormat(init: initSeg, mime: muxer.mimeType,
                                           width: spec.width, height: spec.height)
        }
      }
    }
    guard muxer.initSegment() != nil else { return }

    guard let dataBuffer = CMSampleBufferGetDataBuffer(sb) else { return }
    let length = CMBlockBufferGetDataLength(dataBuffer)
    if length <= 0 { return }
    var data = [UInt8](repeating: 0, count: length)
    let rc: OSStatus = data.withUnsafeMutableBytes { raw -> OSStatus in
      guard let base = raw.baseAddress else { return -1 }
      return CMBlockBufferCopyDataBytes(dataBuffer, atOffset: 0, dataLength: length, destination: base)
    }
    guard rc == noErr else { return }

    let seconds = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb))
    guard seconds.isFinite else { return }
    let ptsUs = Int64((seconds * 1_000_000.0).rounded())
    let key = ScreenEncoder.isKeyframe(sb)

    if awaitingKeyframe {
      if !key { return }
      awaitingKeyframe = false
      ptsBaseUs = ptsUs
      muxer.resetTimeline()
      sequence = 0
    }
    if ptsBaseUs < 0 { ptsBaseUs = ptsUs }
    let rebased = max(0, ptsUs - ptsBaseUs)
    let keyOfPrevious = pendingKey
    pendingKey = key
    if let fragment = muxer.writeSample(data, ptsUs: rebased, keyframe: key) {
      sequence += 1
      delegate?.encoderDidPushFragment(fragment, sequence: sequence, keyframe: keyOfPrevious)
    }
  }

  /* ================================================================ */
  /* VideoToolbox : session, pool                                     */
  /* ================================================================ */

  private static func makeSession(width: Int, height: Int, fps: Int, bitrate: Int,
                                  target: ScreenEncoder) -> VTCompressionSession? {
    var created: VTCompressionSession?
    let status = VTCompressionSessionCreate(
      allocator: kCFAllocatorDefault,
      width: Int32(width),
      height: Int32(height),
      codecType: kCMVideoCodecType_H264,
      encoderSpecification: nil,
      imageBufferAttributes: nil,
      compressedDataAllocator: nil,
      outputCallback: { refcon, sourceRefcon, cbStatus, _, sampleBuffer in
        guard cbStatus == noErr, let refcon = refcon, let sb = sampleBuffer else { return }
        let encoder = Unmanaged<ScreenEncoder>.fromOpaque(refcon).takeUnretainedValue()
        encoder.receiveEncoded(sb, generation: sourceRefcon)
      },
      refcon: Unmanaged.passUnretained(target).toOpaque(),
      compressionSessionOut: &created)
    guard status == noErr, let session = created else { return nil }
    _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel,
                             value: kVTProfileLevel_H264_Main_AutoLevel)
    _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
    _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: fps))
    _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
                             value: NSNumber(value: 1.0))
    _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate,
                             value: NSNumber(value: bitrate))
    let limits: [NSNumber] = [NSNumber(value: bitrate / 8), NSNumber(value: 1.0)]
    _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits,
                             value: (limits as NSArray) as CFArray)
    _ = VTCompressionSessionPrepareToEncodeFrames(session)
    return session
  }

  private static func makePool(width: Int, height: Int) -> CVPixelBufferPool? {
    let attrs: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
      kCVPixelBufferWidthKey as String: width,
      kCVPixelBufferHeightKey as String: height,
      kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ]
    // Au plus 2 images vivantes à la fois (une dans l'encodeur, une en préparation) :
    // borne la mémoire de l'extension, sous la limite système (~50 Mo).
    let poolAttrs: [String: Any] = [kCVPixelBufferPoolAllocationThresholdKey as String: 2]
    var p: CVPixelBufferPool?
    let rc = CVPixelBufferPoolCreate(kCFAllocatorDefault, poolAttrs as CFDictionary, attrs as CFDictionary, &p)
    return rc == kCVReturnSuccess ? p : nil
  }

  /* ================================================================ */
  /* Mise à l'échelle et orientation (CoreGraphics uniquement)        */
  /* ================================================================ */

  /// Ramène l'orientation ReplayKit (CGImagePropertyOrientation) à 1, 3, 6 ou 8.
  static func normalizedOrientation(_ raw: Int) -> Int {
    switch raw {
    case 3, 4: return 3
    case 5, 6: return 6
    case 7, 8: return 8
    default: return 1
    }
  }

  private static func orientation(of sb: CMSampleBuffer) -> Int {
    // ReplayKit pose RPVideoSampleOrientationKey comme attachement du CMSampleBuffer
    // (CMGetAttachment), et non dans le tableau d'attachements par échantillon.
    guard let num = CMGetAttachment(sb, key: RPVideoSampleOrientationKey as CFString,
                                    attachmentModeOut: nil) as? NSNumber else { return 1 }
    return num.intValue
  }

  /// Redimensionne (et pivote selon l'orientation) l'image source vers une image BGRA du pool.
  private func scale(_ src: CVPixelBuffer, orientation: Int, width dw: Int, height dh: Int) -> CVPixelBuffer? {
    let srcBGRA: CVPixelBuffer
    if CVPixelBufferGetPixelFormatType(src) == kCVPixelFormatType_32BGRA {
      srcBGRA = src
    } else if let converted = convertToBGRA(src) {
      srcBGRA = converted
    } else {
      reportFailure("Format d'image source non converti")
      return nil
    }
    guard let pool = pool else { return nil }
    var out: CVPixelBuffer?
    let rc = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &out)
    guard rc == kCVReturnSuccess, let dst = out else {
      return nil // pool saturé (2 images en vol) : on saute cette image
    }

    CVPixelBufferLockBaseAddress(srcBGRA, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(srcBGRA, .readOnly) }
    guard let srcBase = CVPixelBufferGetBaseAddress(srcBGRA) else { return nil }
    let sw = CVPixelBufferGetWidth(srcBGRA)
    let sh = CVPixelBufferGetHeight(srcBGRA)
    let sRow = CVPixelBufferGetBytesPerRow(srcBGRA)
    if sw <= 0 || sh <= 0 || sRow < sw * 4 { return nil }

    // CGImage qui référence directement la mémoire de la source (aucune copie).
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
    let size = sRow * sh
    guard let provider = CGDataProvider(dataInfo: nil, data: srcBase, size: size, releaseData: { _, _, _ in }),
          let image = CGImage(width: sw, height: sh, bitsPerComponent: 8, bitsPerPixel: 32,
                              bytesPerRow: sRow, space: colorSpace, bitmapInfo: CGBitmapInfo(rawValue: bitmapInfo),
                              provider: provider, decode: nil, shouldInterpolate: true,
                              intent: .defaultIntent) else { return nil }

    CVPixelBufferLockBaseAddress(dst, [])
    defer { CVPixelBufferUnlockBaseAddress(dst, []) }
    guard let dstBase = CVPixelBufferGetBaseAddress(dst) else { return nil }
    let realW = CVPixelBufferGetWidth(dst)
    let realH = CVPixelBufferGetHeight(dst)
    let dRow = CVPixelBufferGetBytesPerRow(dst)
    guard let ctx = CGContext(data: dstBase, width: realW, height: realH, bitsPerComponent: 8,
                              bytesPerRow: dRow, space: colorSpace, bitmapInfo: bitmapInfo) else { return nil }
    ctx.interpolationQuality = .medium
    ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: realW, height: realH))

    let swap = orientation == 6 || orientation == 8
    let rotW = swap ? sh : sw
    let rotH = swap ? sw : sh
    let fit = min(CGFloat(realW) / CGFloat(rotW), CGFloat(realH) / CGFloat(rotH))

    // Contexte Quartz en y croissant : une rotation horaire visuelle est un angle négatif.
    ctx.translateBy(x: CGFloat(realW) / 2.0, y: CGFloat(realH) / 2.0)
    switch orientation {
    case 6: ctx.rotate(by: -CGFloat.pi / 2.0)
    case 8: ctx.rotate(by: CGFloat.pi / 2.0)
    case 3: ctx.rotate(by: CGFloat.pi)
    default: break
    }
    ctx.scaleBy(x: fit, y: fit)
    ctx.draw(image, in: CGRect(x: -CGFloat(sw) / 2.0, y: -CGFloat(sh) / 2.0,
                               width: CGFloat(sw), height: CGFloat(sh)))
    return dst
  }

  /// Conversion de format (secours si ReplayKit ne fournit pas du BGRA).
  private func convertToBGRA(_ src: CVPixelBuffer) -> CVPixelBuffer? {
    let w = CVPixelBufferGetWidth(src)
    let h = CVPixelBufferGetHeight(src)
    if transferSession == nil {
      var s: VTPixelTransferSession?
      if VTPixelTransferSessionCreate(allocator: kCFAllocatorDefault, pixelTransferSessionOut: &s) == noErr {
        transferSession = s
      }
    }
    guard let ts = transferSession else { return nil }
    var pb: CVPixelBuffer?
    guard CVPixelBufferCreate(kCFAllocatorDefault, w, h, kCVPixelFormatType_32BGRA, nil, &pb) == kCVReturnSuccess,
          let dst = pb else { return nil }
    let rc = VTPixelTransferSessionTransferImage(ts, from: src, to: dst)
    return rc == noErr ? dst : nil
  }

  /* ================================================================ */
  /* Lecture des paramètres H.264                                     */
  /* ================================================================ */

  /// SPS puis PPS (unités NAL sans code de départ) depuis la description de format.
  private static func parameterSets(_ fd: CMFormatDescription) -> [[UInt8]] {
    var count = 0
    var nalLength: Int32 = 0
    let first = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
      fd, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil,
      parameterSetCountOut: &count, nalUnitHeaderLengthOut: &nalLength)
    guard first == noErr, count >= 1 else { return [] }
    var out: [[UInt8]] = []
    for i in 0..<min(count, 2) {
      var ptr: UnsafePointer<UInt8>?
      var size = 0
      var c = 0
      let rc = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        fd, parameterSetIndex: i, parameterSetPointerOut: &ptr, parameterSetSizeOut: &size,
        parameterSetCountOut: &c, nalUnitHeaderLengthOut: nil)
      if rc == noErr, let p = ptr, size > 0 {
        out.append(Array(UnsafeBufferPointer(start: p, count: size)))
      }
    }
    return out
  }

  private static func isKeyframe(_ sb: CMSampleBuffer) -> Bool {
    guard let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false),
          CFArrayGetCount(arr) > 0,
          let raw = CFArrayGetValueAtIndex(arr, 0) else { return true }
    let dict = unsafeBitCast(raw, to: NSDictionary.self)
    guard let value = dict[kCMSampleAttachmentKey_NotSync as String] else { return true }
    if let n = value as? NSNumber { return !n.boolValue }
    if let b = value as? Bool { return !b }
    return true
  }
}
