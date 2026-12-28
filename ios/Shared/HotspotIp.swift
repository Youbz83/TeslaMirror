import Foundation
import Darwin

/// Détection de l'adresse IPv4 du partage de connexion (hotspot) iPhone :
///   - afficher l'URL à ouvrir dans le navigateur Tesla ;
///   - le serveur écoute sur 0.0.0.0 (toutes interfaces) pour couvrir hotspot et Wi-Fi.
///
/// L'iPhone en partage de connexion utilise la passerelle 172.20.10.1 (plage 172.20.10.0/28).
enum HotspotIp {
  struct Candidate {
    let ip: String
    let name: String
    let score: Int
  }

  static func candidates() -> [Candidate] {
    var out: [Candidate] = []
    var ifaddr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return out }
    defer { freeifaddrs(ifaddr) }
    var cursor: UnsafeMutablePointer<ifaddrs>? = first
    while let p = cursor {
      defer { cursor = p.pointee.ifa_next }
      let flags = Int32(p.pointee.ifa_flags)
      guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0 else { continue }
      guard let sa = p.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) else { continue }
      let name = String(cString: p.pointee.ifa_name)
      var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      let rc = getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST)
      guard rc == 0 else { continue }
      let ip = String(cString: host)
      guard !ip.isEmpty, ip != "0.0.0.0" else { continue }
      out.append(Candidate(ip: ip, name: name, score: score(name: name, ip: ip)))
    }
    return out.sorted { $0.score > $1.score }
  }

  static func score(name: String, ip: String) -> Int {
    if ip.hasPrefix("172.20.10.") { return 5 }      // plage du partage de connexion iPhone
    let n = name.lowercased()
    if n.hasPrefix("bridge") { return 4 }
    if n.hasPrefix("en") { return 3 }
    if n.hasPrefix("ap") { return 2 }
    return 1
  }

  /// Adresse IPv4 à afficher dans l'URL (jamais vide).
  static func displayAddress() -> String {
    return candidates().first?.ip ?? "172.20.10.1"
  }
}
