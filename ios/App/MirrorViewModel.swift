import Foundation
import Combine

/// État de l'application conteneur : lit la configuration partagée (App Group, ou jeton
/// déterministe de repli), l'adresse du partage de connexion et le port réellement écouté.
final class MirrorViewModel: ObservableObject {
  @Published var token: String = ""
  @Published var port: Int = MirrorConfig.defaultPort
  @Published var profile: String = "balanced"
  @Published var ip: String = ""
  /// Vrai si l'App Group est signé et accessible (réglages partagés avec l'extension).
  @Published var shared: Bool = false
  /// Port écouté par l'extension pendant la diffusion en cours (App Group uniquement).
  @Published var runningPort: Int?

  let networkTimer = Timer.publish(every: 2.0, on: .main, in: .common).autoconnect()

  init() {
    refresh()
  }

  func refresh() {
    let sharedNow = AppConfig.hasAppGroup()
    shared = sharedNow
    let cfg = (sharedNow ? AppConfig.loadShared() : nil) ?? AppConfig.loadOrCreate()
    token = cfg.token
    port = cfg.port
    profile = cfg.profile
    runningPort = sharedNow ? AppConfig.activePort() : nil
    ip = HotspotIp.displayAddress()
  }

  /// Rafraîchit périodiquement l'adresse IP (le partage de connexion peut être activé après
  /// l'ouverture de l'app) et, avec App Group, le port actif et le profil changé depuis le viewer.
  func refreshNetwork() {
    let nextIp = HotspotIp.displayAddress()
    if nextIp != ip { ip = nextIp }
    guard shared else { return }
    let active = AppConfig.activePort()
    if active != runningPort { runningPort = active }
    if let live = AppConfig.loadShared(), live.profile != profile { profile = live.profile }
  }

  var effectivePort: Int { return runningPort ?? port }

  /// URL à ouvrir dans le navigateur de la Tesla.
  var url: String { return "http://\(ip):\(effectivePort)/t/\(token)/" }

  /// Enregistre le profil (App Group). Sans App Group, le profil se change depuis la page miroir.
  func setProfile(_ name: String) {
    guard shared, ControlProtocol.isProfile(name) else { return }
    if var cfg = AppConfig.loadShared() {
      cfg.profile = name
      AppConfig.save(cfg)
    } else {
      AppConfig.saveProfile(name)
    }
    profile = name
  }
}
