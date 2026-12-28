import Foundation
import Darwin

/// Déclenche l'invite « réseau local » d'iOS depuis l'application conteneur : l'envoi d'un
/// datagramme en diffusion broadcast est l'un des déclencheurs documentés. L'extension de
/// diffusion (processus séparé) hérite ensuite de cette autorisation pour écouter sur le
/// partage de connexion et le Wi-Fi. Une seule tentative par lancement.
enum LocalNetworkPermission {
  private static var requested = false

  static func requestIfNeeded() {
    if requested { return }
    requested = true
    DispatchQueue.global(qos: .utility).async {
      let fd = socket(AF_INET, SOCK_DGRAM, 0)
      guard fd >= 0 else { return }
      defer { Darwin.close(fd) }
      var yes: Int32 = 1
      setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &yes, socklen_t(MemoryLayout<Int32>.size))
      var addr = sockaddr_in()
      addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
      addr.sin_family = sa_family_t(AF_INET)
      addr.sin_port = in_port_t(MirrorConfig.defaultPort).bigEndian
      addr.sin_addr = in_addr(s_addr: UInt32(0xFFFF_FFFF)) // 255.255.255.255
      let probe: [UInt8] = [0x54, 0x4D] // « TM » : sonde sans effet pour le serveur
      withUnsafePointer(to: &addr) { p in
        p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
          _ = probe.withUnsafeBytes { buf in
            Darwin.sendto(fd, buf.baseAddress, buf.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
          }
        }
      }
    }
  }
}
