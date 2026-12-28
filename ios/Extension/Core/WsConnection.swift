import Foundation
import CryptoKit

protocol WsListener: AnyObject {
  func onText(_ text: String)
  func onBinary(_ data: [UInt8])
  func onClose(_ code: Int, _ reason: String)
}

/// WebSocket RFC 6455 côté serveur, minimal, portage de WsConnection.java :
///   - lecture dans un fil dédié (texte/binaire, fragmentation, ping/pong, close) ;
///   - écriture dans un fil dédié alimenté par une file (sendText/sendBinary ne bloquent jamais) ;
///   - close(code, raison) est idempotent et prioritaire sur les trames en attente.
final class WsConnection {
  static let guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
  private static let maxFrame = 128 * 1024
  private static let maxQueue = 512

  private struct Frame {
    let opcode: UInt8
    let payload: [UInt8]
    let closeAfter: Bool
  }

  private let sock: SocketFd
  private let reader: SocketReader
  private weak var listener: WsListener?

  private let cond = NSCondition()
  private var queue: [Frame] = []
  private var closing = false
  private var finished = false
  private var notified = false
  private var exits = 0

  init(sock: SocketFd, reader: SocketReader, listener: WsListener?) {
    self.sock = sock
    self.reader = reader
    self.listener = listener
  }

  /// Clé d'acceptation RFC 6455 : Base64(SHA-1(clé + GUID)).
  static func acceptKey(_ key: String) -> String {
    let digest = Insecure.SHA1.hash(data: Data((key + WsConnection.guid).utf8))
    return Data(digest).base64EncodedString()
  }

  func isOpen() -> Bool {
    cond.lock()
    let open = !finished && !closing
    cond.unlock()
    return open
  }

  /// Démarre les fils de lecture et d'écriture (une seule fois).
  func start() {
    let w = Thread { [self] in self.writeLoop() }
    w.name = "tm-ws-write"
    w.start()
    let r = Thread { [self] in self.readLoop() }
    r.name = "tm-ws-read"
    r.start()
  }

  /* ================================================================ */
  /* Envoi                                                            */
  /* ================================================================ */

  func sendText(_ text: String) {
    let bytes = Array(text.utf8)
    cond.lock()
    if !closing && !finished { enqueueLocked(Frame(opcode: 0x1, payload: bytes, closeAfter: false)) }
    cond.unlock()
  }

  func sendBinary(_ data: [UInt8]) {
    cond.lock()
    if !closing && !finished { enqueueLocked(Frame(opcode: 0x2, payload: data, closeAfter: false)) }
    cond.unlock()
  }

  private func enqueueLocked(_ f: Frame) {
    if queue.count >= WsConnection.maxQueue { return } // spectateur trop lent : fragments ignorés, il se resynchronise
    queue.append(f)
    cond.signal()
  }

  /// Fermeture propre : trame close (code + raison) puis clôture TCP. Idempotent.
  func close(_ code: Int, _ reason: String) {
    cond.lock()
    if closing { cond.unlock(); return }
    closing = true
    queue.removeAll()
    queue.append(Frame(opcode: 0x8, payload: WsConnection.closePayload(code, reason, 123), closeAfter: true))
    cond.signal()
    cond.unlock()
  }

  private static func closePayload(_ code: Int, _ reason: String, _ maxReason: Int) -> [UInt8] {
    var r = Array(reason.utf8)
    if r.count > maxReason { r = Array(r.prefix(maxReason)) }
    var payload: [UInt8] = [UInt8((code >> 8) & 0xFF), UInt8(code & 0xFF)]
    payload.append(contentsOf: r)
    return payload
  }

  private func writeLoop() {
    var failed = false
    loop: while true {
      cond.lock()
      while queue.isEmpty && !finished { cond.wait() }
      if queue.isEmpty {
        cond.unlock()
        if finished { break loop }
        continue
      }
      let f = queue.removeFirst()
      cond.unlock()
      if !writeFrame(f.opcode, f.payload) {
        failed = true
        break loop
      }
      if f.closeAfter {
        sock.shutdownOnly()
        break loop
      }
    }
    if failed { sock.shutdownOnly() }
    finish(1006, "")
    exitThread()
  }

  private func writeFrame(_ opcode: UInt8, _ payload: [UInt8]) -> Bool {
    var out: [UInt8] = []
    out.reserveCapacity(payload.count + 10)
    out.append(0x80 | (opcode & 0x0F))
    let len = payload.count
    if len < 126 {
      out.append(UInt8(len))
    } else if len <= 0xFFFF {
      out.append(126)
      out.append(UInt8((len >> 8) & 0xFF))
      out.append(UInt8(len & 0xFF))
    } else {
      out.append(127)
      let l = UInt64(len)
      for shift in stride(from: 56, through: 0, by: -8) {
        out.append(UInt8((l >> UInt64(shift)) & 0xFF))
      }
    }
    out.append(contentsOf: payload)
    return sock.writeAll(out)
  }

  /* ================================================================ */
  /* Réception                                                        */
  /* ================================================================ */

  private func readHeader() -> (fin: Bool, opcode: UInt8, masked: Bool, len: Int64)? {
    guard let b0 = reader.readByte(), let b1 = reader.readByte() else { return nil }
    let fin = (b0 & 0x80) != 0
    let opcode = UInt8(b0 & 0x0F)
    let masked = (b1 & 0x80) != 0
    var len = Int64(b1 & 0x7F)
    if len == 126 {
      guard let a = reader.readByte(), let b = reader.readByte() else { return nil }
      len = Int64((a << 8) | b)
    } else if len == 127 {
      var v: Int64 = 0
      for _ in 0..<8 {
        guard let x = reader.readByte() else { return nil }
        v = (v << 8) | Int64(x)
      }
      len = v
    }
    return (fin, opcode, masked, len)
  }

  private func readLoop() {
    var closeCode = 1006
    var closeReason = ""
    var frag: [UInt8]?
    var fragOpcode: UInt8 = 0
    loop: while true {
      guard let h = readHeader() else { break loop }
      if h.len < 0 || h.len > Int64(WsConnection.maxFrame) {
        closeCode = 1009
        closeReason = "message too big"
        sendCloseOnly(1009, "")
        break loop
      }
      let n = Int(h.len)
      var mask: [UInt8] = []
      if h.masked {
        guard let m = reader.readN(4) else { break loop }
        mask = m
      }
      guard var payload = reader.readN(n) else { break loop }
      if h.masked {
        for i in 0..<payload.count { payload[i] ^= mask[i & 3] }
      }
      switch h.opcode {
      case 0x8:
        if payload.count >= 2 {
          closeCode = (Int(payload[0]) << 8) | Int(payload[1])
        } else {
          closeCode = 1000
        }
        if payload.count > 2 {
          closeReason = String(bytes: payload[2...], encoding: .utf8) ?? ""
        }
        sendCloseOnly(closeCode == 1006 ? 1000 : closeCode, "")
        break loop
      case 0x9:
        sendPong(payload)
      case 0xA:
        break
      case 0x1, 0x2:
        if h.fin {
          deliver(h.opcode, payload)
        } else {
          fragOpcode = h.opcode
          frag = payload
        }
      case 0x0:
        if frag != nil {
          frag!.append(contentsOf: payload)
          if frag!.count > WsConnection.maxFrame {
            closeCode = 1009
            sendCloseOnly(1009, "")
            break loop
          }
          if h.fin {
            deliver(fragOpcode, frag!)
            frag = nil
          }
        }
      default:
        sendCloseOnly(1002, "protocol error")
        closeCode = 1002
        break loop
      }
    }
    finish(closeCode, closeReason)
    sock.shutdownOnly()
    exitThread()
  }

  private func deliver(_ opcode: UInt8, _ payload: [UInt8]) {
    cond.lock()
    let isClosing = closing
    cond.unlock()
    if isClosing { return }
    if opcode == 0x1 {
      listener?.onText(String(bytes: payload, encoding: .utf8) ?? "")
    } else {
      listener?.onBinary(payload)
    }
  }

  private func sendPong(_ payload: [UInt8]) {
    cond.lock()
    if !closing && !finished { enqueueLocked(Frame(opcode: 0xA, payload: payload, closeAfter: false)) }
    cond.unlock()
  }

  /// Demande l'envoi d'une trame close (sans écraser une fermeture déjà demandée).
  private func sendCloseOnly(_ code: Int, _ reason: String) {
    cond.lock()
    if closing { cond.unlock(); return }
    closing = true
    queue.removeAll()
    queue.append(Frame(opcode: 0x8, payload: WsConnection.closePayload(code, reason, 123), closeAfter: true))
    cond.signal()
    cond.unlock()
  }

  private func finish(_ code: Int, _ reason: String) {
    cond.lock()
    finished = true
    if !closing {
      closing = true
      let c = (code == 1006 || code <= 0) ? 1000 : code
      queue.removeAll()
      queue.append(Frame(opcode: 0x8, payload: WsConnection.closePayload(c, "", 123), closeAfter: true))
      cond.signal()
    }
    var notify = false
    if !notified {
      notified = true
      notify = true
    }
    cond.unlock()
    if notify {
      listener?.onClose(code, reason)
    }
  }

  private func exitThread() {
    cond.lock()
    exits += 1
    let last = exits >= 2
    cond.unlock()
    if last { sock.close() }
  }
}
