import Foundation
import CoreMedia

/// Chef d'orchestre de l'extension : session (miroir seul), serveur HTTP/WS, encodeur vidéo.
final class MirrorEngine: SessionActions, ScreenEncoderDelegate {
  private let session: Session
  private let encoder = ScreenEncoder()
  private var server: LocalServer!
  private var started = false
  private(set) var port = -1

  init() {
    let cfg = AppConfig.loadOrCreate()
    let s = Session(token: cfg.token, profile: cfg.profile, controlAvailable: false)
    session = s
    server = LocalServer(session: s, assets: MirrorEngine.bundleAsset)
    encoder.delegate = self
  }

  /// Démarre le serveur et l'encodeur. Retourne nil si tout est prêt, sinon un message d'erreur.
  func start() -> String? {
    if started { return nil }
    let cfg = AppConfig.loadOrCreate()
    session.actions = self
    session.startTicker()
    encoder.setProfile(session.currentProfile())

    // Port préféré (App Group : 8765 par défaut), puis repli 8770, puis port éphémère.
    var bound: Int?
    var candidates: [Int] = [cfg.port]
    if cfg.port != 8770 { candidates.append(8770) }
    candidates.append(0)
    for candidate in candidates {
      if let p = server.start(port: candidate) {
        bound = p
        break
      }
    }
    guard let actual = bound else {
      session.shutdown()
      return "Impossible d'ouvrir un port d'écoute (8765 / 8770)."
    }
    port = actual
    started = true
    AppConfig.setActivePort(actual)
    NSLog("TeslaMirror: serveur prêt sur le port %d (jeton %@, profil %@)",
          actual, session.currentToken(), session.currentProfile())
    return nil
  }

  func stop() {
    if !started { return }
    started = false
    encoder.stop()
    session.shutdown()
    server.stop()
    AppConfig.clearActivePort()
    NSLog("TeslaMirror: diffusion arrêtée")
  }

  func setPaused(_ paused: Bool) {
    session.setPaused(paused)
    if !paused {
      // À la reprise : nouvelle timeline repartant d'une image clé.
      encoder.requestStreamRestart()
    }
  }

  func pushVideo(_ sampleBuffer: CMSampleBuffer) {
    if started { encoder.push(sampleBuffer) }
  }

  /* ================================================================ */
  /* SessionActions                                                   */
  /* ================================================================ */

  func onProfileChanged(_ name: String) {
    AppConfig.saveProfile(name)
    encoder.setProfile(name)
    NSLog("TeslaMirror: profil -> %@", name)
  }

  func onViewerChanged(_ connected: Bool) {
    if connected {
      // Le viewer vient de recevoir l'init : il attend une image clé et tfdt = 0.
      encoder.requestStreamRestart()
    }
  }

  func onTokenChanged(_ token: String) {
    var cfg = AppConfig.loadOrCreate()
    cfg.token = token
    AppConfig.save(cfg)
  }

  /* ================================================================ */
  /* ScreenEncoderDelegate                                            */
  /* ================================================================ */

  func encoderDidUpdateFormat(init initBytes: [UInt8], mime: String, width: Int, height: Int) {
    session.updateVideoFormat(init: initBytes, mime: mime, width: width, height: height, rotationDeg: 0)
    NSLog("TeslaMirror: format vidéo %dx%d %@", width, height, mime)
  }

  func encoderDidPushFragment(_ fragment: [UInt8], sequence: Int64, keyframe: Bool) {
    session.pushFragment(fragment, sequence: sequence, keyframe: keyframe, frames: 1)
  }

  func encoderDidFail(_ message: String) {
    NSLog("TeslaMirror: %@", message)
  }

  /* ================================================================ */
  /* Ressources embarquées (page miroir)                              */
  /* ================================================================ */

  /// Cherche `viewer/<name>` dans le bundle de l'extension, puis à la racine du bundle.
  static func bundleAsset(_ name: String) -> [UInt8]? {
    let candidates: [URL?] = [
      Bundle.main.url(forResource: name, withExtension: nil, subdirectory: "viewer"),
      Bundle.main.url(forResource: name, withExtension: nil),
    ]
    for url in candidates {
      if let url = url, let data = try? Data(contentsOf: url) {
        return Array(data)
      }
    }
    return nil
  }
}
