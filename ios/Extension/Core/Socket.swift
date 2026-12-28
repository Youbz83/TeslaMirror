import Foundation
import Darwin

/// Descripteur de socket TCP bloquant, utilisable depuis plusieurs fils (lecture, écriture, fermeture).
/// SO_NOSIGPIPE est activé pour qu'une écriture sur un pair déconnecté renvoie une erreur au lieu de
/// tuer l'extension par SIGPIPE.
final class SocketFd {
  private let lock = NSLock()
  private var fd: Int32
  private var closed = false

  init(_ fd: Int32) {
    self.fd = fd
    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
  }

  /// Fermeture « douce » : réveille les lectures/écritures bloquées sans libérer le descripteur.
  func shutdownOnly() {
    lock.lock()
    let f = fd
    lock.unlock()
    if f >= 0 { Darwin.shutdown(f, SHUT_RDWR) }
  }

  /// Fermeture définitive (idempotente, appelable depuis n'importe quel fil).
  func close() {
    lock.lock()
    if closed { lock.unlock(); return }
    closed = true
    let f = fd
    fd = -1
    lock.unlock()
    guard f >= 0 else { return }
    Darwin.shutdown(f, SHUT_RDWR)
    usleep(15_000) // laisse un recv/send en cours se terminer avant de libérer le numéro
    Darwin.close(f)
  }

  /// Lit jusqu'à maxLen octets ; retourne >0, ou 0 sur fin de flux / erreur.
  func readChunk(_ dst: UnsafeMutableRawPointer, _ maxLen: Int) -> Int {
    lock.lock()
    let f = fd
    lock.unlock()
    if f < 0 { return 0 }
    while true {
      let n = Darwin.recv(f, dst, maxLen, 0)
      if n < 0 && errno == EINTR { continue }
      return n > 0 ? n : 0
    }
  }

  /// Écrit tous les octets ; false en cas d'erreur (pair fermé).
  @discardableResult
  func writeAll(_ bytes: [UInt8]) -> Bool {
    if bytes.isEmpty { return true }
    lock.lock()
    let f = fd
    lock.unlock()
    if f < 0 { return false }
    var sent = 0
    while sent < bytes.count {
      let n: Int = bytes.withUnsafeBytes { raw -> Int in
        guard let base = raw.baseAddress else { return -1 }
        return Darwin.send(f, base.advanced(by: sent), bytes.count - sent, 0)
      }
      if n < 0 {
        if errno == EINTR { continue }
        return false
      }
      if n == 0 { return false }
      sent += n
    }
    return true
  }

  /// Accepte une connexion sur un socket d'écoute (TCP_NODELAY activé). Retourne nil sinon.
  func acceptOne() -> SocketFd? {
    lock.lock()
    let f = fd
    lock.unlock()
    if f < 0 { return nil }
    var addr = sockaddr_in()
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let cfd = withUnsafeMutablePointer(to: &addr) { p in
      p.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.accept(f, $0, &len) }
    }
    if cfd < 0 { return nil }
    var yes: Int32 = 1
    setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &yes, socklen_t(MemoryLayout<Int32>.size))
    return SocketFd(cfd)
  }

  /// Ouvre un socket d'écoute TCP sur 0.0.0.0:port (port 0 = port éphémère).
  /// Retourne le socket et le port effectif.
  static func listen(port: Int) -> (SocketFd, Int)? {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    if fd < 0 { return nil }
    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = in_port_t(UInt16(truncatingIfNeeded: port).bigEndian)
    addr.sin_addr = in_addr(s_addr: 0) // INADDR_ANY (0.0.0.0)
    let bindRC = withUnsafePointer(to: &addr) { p in
      p.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    if bindRC != 0 { Darwin.close(fd); return nil }
    if Darwin.listen(fd, 32) != 0 { Darwin.close(fd); return nil }
    var bound = sockaddr_in()
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let nameRC = withUnsafeMutablePointer(to: &bound) { p in
      p.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
    }
    let actual = nameRC == 0 ? Int(UInt16(bigEndian: bound.sin_port)) : port
    return (SocketFd(fd), actual)
  }
}

/// Lecture tamponnée sur un SocketFd (un seul fil lecteur à la fois).
final class SocketReader {
  private let sock: SocketFd
  private var buf = [UInt8](repeating: 0, count: 8192)
  private var start = 0
  private var end = 0

  init(_ sock: SocketFd) { self.sock = sock }

  private func fill() -> Bool {
    start = 0
    end = 0
    var n = 0
    buf.withUnsafeMutableBytes { raw in
      if let base = raw.baseAddress { n = sock.readChunk(base, raw.count) }
    }
    end = n
    return n > 0
  }

  func readByte() -> Int? {
    if start >= end {
      if !fill() { return nil }
    }
    let b = buf[start]
    start += 1
    return Int(b)
  }

  func readN(_ count: Int) -> [UInt8]? {
    if count <= 0 { return [] }
    var out = [UInt8](repeating: 0, count: count)
    var got = 0
    while got < count {
      if start >= end {
        let remaining = count - got
        if remaining >= buf.count {
          var n = 0
          out.withUnsafeMutableBytes { raw in
            if let base = raw.baseAddress {
              n = sock.readChunk(base.advanced(by: got), remaining)
            }
          }
          if n <= 0 { return nil }
          got += n
        } else if !fill() {
          return nil
        }
        continue
      }
      let take = min(count - got, end - start)
      for i in 0..<take { out[got + i] = buf[start + i] }
      start += take
      got += take
    }
    return out
  }

  /// Lit l'en-tête HTTP jusqu'à CRLFCRLF ; nil si connexion vide/fermée ou en-tête trop grand.
  func readHead(maxBytes: Int = 16384) -> String? {
    var bytes: [UInt8] = []
    bytes.reserveCapacity(512)
    var state = 0
    while true {
      guard let b = readByte() else {
        return bytes.isEmpty ? nil : String(bytes: bytes, encoding: .isoLatin1)
      }
      bytes.append(UInt8(b))
      if bytes.count > maxBytes { return nil }
      if state == 0 && b == 13 { state = 1 }
      else if state == 1 && b == 10 { state = 2 }
      else if state == 2 && b == 13 { state = 3 }
      else if state == 3 && b == 10 { break }
      else { state = (b == 13) ? 1 : 0 }
    }
    return String(bytes: bytes, encoding: .isoLatin1)
  }
}
