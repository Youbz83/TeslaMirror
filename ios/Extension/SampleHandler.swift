import Foundation
import ReplayKit
import CoreMedia

/// Point d'entrée de l'extension de diffusion ReplayKit (Broadcast Upload Extension).
/// ReplayKit appelle ces méthodes dans le processus de l'extension, lancé par le
/// sélecteur système (`RPSystemBroadcastPickerView`) ou le Centre de contrôle.
final class SampleHandler: RPBroadcastSampleHandler {
  private let engine = MirrorEngine()

  override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
    if let error = engine.start() {
      finishBroadcastWithError(NSError(domain: "com.teslamirror.ios.broadcast",
                                       code: 1,
                                       userInfo: [NSLocalizedDescriptionKey: error]))
    }
  }

  override func broadcastPaused() {
    engine.setPaused(true)
  }

  override func broadcastResumed() {
    engine.setPaused(false)
  }

  override func broadcastFinished() {
    engine.stop()
  }

  override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
    guard sampleBufferType == .video else { return } // audio ignoré (SPEC : pas d'audio)
    engine.pushVideo(sampleBuffer)
  }
}
