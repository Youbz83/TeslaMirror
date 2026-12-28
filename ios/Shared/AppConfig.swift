import Foundation

/// Configuration partagée entre l'application conteneur et l'extension de diffusion.
struct MirrorConfig {
  var token: String
  var port: Int
  var profile: String

  static let defaultPort = 8765
}

/// Échange de configuration par App Group (`group.com.teslamirror.ios`), avec repli
/// automatique quand l'App Group n'est pas signé (compte Apple gratuit / sideloading
/// qui ne conserve pas l'entitlement) :
///   - jeton dérivé du chemin du bundle de l'application (identique dans l'app et l'extension) ;
///   - port 8765 ;
///   - profil « balanced » au démarrage (le profil reste modifiable depuis la page miroir).
enum AppConfig {
  static let appGroup = "group.com.teslamirror.ios"
  private static let keyToken = "token"
  private static let keyPort = "port"
  private static let keyProfile = "profile"
  private static let keyActivePort = "activePort"

  /// Vrai si le conteneur App Group est accessible (entitlement présent dans la signature).
  static func hasAppGroup() -> Bool {
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) != nil
  }

  /// Chemin du bundle `.app` conteneur, identique vu de l'application et de l'extension
  /// (qui vit dans `TeslaMirror.app/PlugIns/*.appex`).
  static func appBundlePath() -> String {
    var url = Bundle.main.bundleURL
    if url.pathExtension == "appex" {
      url = url.deletingLastPathComponent().deletingLastPathComponent()
    }
    return url.standardizedFileURL.path
  }

  static func fallbackConfig() -> MirrorConfig {
    return MirrorConfig(token: Token.derived(fromSeed: appBundlePath()),
                        port: MirrorConfig.defaultPort, profile: "balanced")
  }

  private static func defaults() -> UserDefaults? {
    guard hasAppGroup() else { return nil }
    return UserDefaults(suiteName: appGroup)
  }

  /// Lecture de la configuration partagée, ou nil si l'App Group est indisponible.
  static func loadShared() -> MirrorConfig? {
    guard let d = defaults(), let token = d.string(forKey: keyToken), Token.isValid(token) else { return nil }
    let portValue = d.integer(forKey: keyPort)
    let port = portValue > 0 ? portValue : MirrorConfig.defaultPort
    let rawProfile = d.string(forKey: keyProfile) ?? "balanced"
    let profile = ControlProtocol.isProfile(rawProfile) ? rawProfile : "balanced"
    return MirrorConfig(token: token, port: port, profile: profile)
  }

  /// Configuration à utiliser : App Group (créée au premier appel) ou repli déterministe.
  static func loadOrCreate() -> MirrorConfig {
    if let shared = loadShared() { return shared }
    guard let d = defaults() else { return fallbackConfig() }
    let cfg = MirrorConfig(token: Token.generate(), port: MirrorConfig.defaultPort, profile: "balanced")
    d.set(cfg.token, forKey: keyToken)
    d.set(cfg.port, forKey: keyPort)
    d.set(cfg.profile, forKey: keyProfile)
    return cfg
  }

  static func save(_ cfg: MirrorConfig) {
    guard let d = defaults(), Token.isValid(cfg.token), ControlProtocol.isProfile(cfg.profile) else { return }
    d.set(cfg.token, forKey: keyToken)
    d.set(cfg.port > 0 ? cfg.port : MirrorConfig.defaultPort, forKey: keyPort)
    d.set(cfg.profile, forKey: keyProfile)
  }

  static func saveProfile(_ profile: String) {
    guard ControlProtocol.isProfile(profile), let d = defaults() else { return }
    d.set(profile, forKey: keyProfile)
  }

  /// Port réellement écouté par l'extension (8765, ou repli 8770 / port éphémère).
  static func activePort() -> Int? {
    guard let d = defaults() else { return nil }
    let p = d.integer(forKey: keyActivePort)
    return p > 0 ? p : nil
  }

  static func setActivePort(_ port: Int) {
    guard let d = defaults() else { return }
    d.set(port, forKey: keyActivePort)
  }

  static func clearActivePort() {
    guard let d = defaults() else { return }
    d.removeObject(forKey: keyActivePort)
  }
}
