import Foundation

/// Serveur HTTP + WebSocket embarqué dans l'extension de diffusion (SPEC §7.1),
/// portage de LocalServer.java. Écoute sur 0.0.0.0 (hotspot et Wi-Fi).
///
///   GET  /t/{token}            → 302 /t/{token}/
///   GET  /t/{token}/           → page miroir (assets embarqués)
///   GET  /t/{token}/viewer.js  → script de la page
///   GET  /t/{token}/viewer.css → styles de la page
///   GET  /t/{token}/config     → configuration de session
///   WS   /t/{token}/signal     → flux fMP4 (init puis fragments moof+mdat)
///   WS   /t/{token}/control    → messages de contrôle JSON
///   GET  /health               → { ok, name, version, uptimeSec }
final class LocalServer {
  static let cspViewer = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    + "media-src 'self' blob:; connect-src 'self' ws: wss:; base-uri 'none'; "
    + "form-action 'none'; frame-ancestors 'none'"
  static let cspPlain = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"

  /// Source des fichiers de la page miroir (ressources de l'extension, ou dossier web/viewer en test).
  typealias AssetSource = (String) -> [UInt8]?

  private let session: Session
  private let assets: AssetSource
  private let appName: String

  private let stateLock = NSLock()
  private var listener: SocketFd?
  private var running = false
  private var actualPort = -1
  private var clients: [ObjectIdentifier: SocketFd] = [:]

  init(session: Session, assets: @escaping AssetSource, appName: String = "teslamirror-ios") {
    self.session = session
    self.assets = assets
    self.appName = appName
  }

  /* ================================================================ */
  /* Cycle de vie                                                     */
  /* ================================================================ */

  /// Démarre l'écoute et retourne le port effectif (utile avec le port 0), ou nil en cas d'échec.
  func start(port: Int) -> Int? {
    stateLock.lock()
    if running, listener != nil {
      let p = actualPort
      stateLock.unlock()
      return p
    }
    stateLock.unlock()
    guard let (sock, actual) = SocketFd.listen(port: port) else { return nil }
    stateLock.lock()
    listener = sock
    actualPort = actual
    running = true
    stateLock.unlock()
    let t = Thread { [weak self] in self?.acceptLoop(sock) }
    t.name = "tm-http-accept"
    t.start()
    return actual
  }

  var port: Int {
    stateLock.lock()
    defer { stateLock.unlock() }
    return actualPort
  }

  var isRunning: Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return running
  }

  func stop() {
    stateLock.lock()
    running = false
    let l = listener
    listener = nil
    let all = Array(clients.values)
    clients.removeAll()
    stateLock.unlock()
    l?.close()
    for c in all { c.close() }
  }

  private func register(_ sock: SocketFd) {
    stateLock.lock()
    clients[ObjectIdentifier(sock)] = sock
    stateLock.unlock()
  }

  private func unregister(_ sock: SocketFd) {
    stateLock.lock()
    clients.removeValue(forKey: ObjectIdentifier(sock))
    stateLock.unlock()
  }

  private func isRunningLocked() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return running
  }

  private func acceptLoop(_ sock: SocketFd) {
    while isRunningLocked() {
      guard let client = sock.acceptOne() else {
        if !isRunningLocked() { break }
        usleep(5_000)
        continue
      }
      register(client)
      let t = Thread { [weak self] in
        self?.handle(client)
        self?.unregister(client)
      }
      t.name = "tm-http-conn"
      t.start()
    }
  }

  /* ================================================================ */
  /* Requêtes HTTP                                                    */
  /* ================================================================ */

  private struct Request {
    var method = ""
    var target = ""
    var path = ""
    var query = ""
    var headers: [String: String] = [:]
  }

  private static func parseRequest(_ head: String) -> Request? {
    let lines = head.components(separatedBy: "\r\n")
    guard let first = lines.first else { return nil }
    let parts = first.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
    guard parts.count >= 3 else { return nil }
    var r = Request()
    r.method = parts[0].uppercased()
    r.target = parts[1]
    if let q = r.target.firstIndex(of: "?") {
      r.path = String(r.target[r.target.startIndex..<q])
      r.query = String(r.target[r.target.index(after: q)...])
    } else {
      r.path = r.target
    }
    for i in 1..<lines.count {
      let line = lines[i]
      guard let c = line.firstIndex(of: ":") else { continue }
      let name = line[line.startIndex..<c].trimmingCharacters(in: .whitespaces).lowercased()
      let value = line[line.index(after: c)...].trimmingCharacters(in: .whitespaces)
      if !name.isEmpty { r.headers[name] = value }
    }
    return r
  }

  private func handle(_ sock: SocketFd) {
    var handedOff = false
    defer { if !handedOff { sock.close() } }
    let reader = SocketReader(sock)
    guard let head = reader.readHead() else { return }
    guard let req = Self.parseRequest(head) else {
      sendText(sock, 400, "Requête invalide", "text/plain; charset=utf-8", nil, false)
      return
    }
    let upgrade = (req.headers["upgrade"] ?? "").lowercased().contains("websocket")
    if upgrade {
      handedOff = handleUpgrade(req, sock, reader)
      return
    }
    do {
      try routeHttp(req, sock)
    } catch {
      // connexion coupée par le client
    }
  }

  private func routeHttp(_ req: Request, _ sock: SocketFd) throws {
    let path = req.path
    let get = req.method == "GET"
    let head = req.method == "HEAD"
    let getOrHead = get || head

    if path == "/health" {
      let uptime = Int64(((Double(Session.nowMs() - session.startTimeMs())) / 1000.0).rounded())
      let health: [String: Any] = ["ok": true, "name": appName, "version": Session.version, "uptimeSec": uptime]
      sendJson(sock, 200, health, head)
      return
    }
    if path == "/" {
      send(sock, 302, "Found", nil, [], ["Location": "/t/\(session.currentToken())/"], false, head)
      return
    }
    guard let (tok, rest) = Self.sessionPath(path) else {
      sendText(sock, 404, "Introuvable", "text/plain; charset=utf-8", nil, head)
      return
    }
    if tok != session.currentToken() {
      if rest == "/config" {
        sendJson(sock, 404, ["ok": false, "error": "session_expired"], head)
      } else if getOrHead {
        sendText(sock, 404, Self.expiredPage(tok), "text/html; charset=utf-8", nil, head)
      } else {
        sendText(sock, 404, "Introuvable", "text/plain; charset=utf-8", nil, head)
      }
      return
    }
    if rest.isEmpty {
      send(sock, 302, "Found", nil, [], ["Location": "/t/\(tok)/"], false, head)
      return
    }
    if rest == "/" {
      if !getOrHead { sendText(sock, 405, "GET attendu", "text/plain; charset=utf-8", nil, head); return }
      serveAsset(sock, "index.html", "text/html; charset=utf-8", head)
      return
    }
    if rest == "/viewer.js" {
      if !getOrHead { sendText(sock, 405, "GET attendu", "text/plain; charset=utf-8", nil, head); return }
      serveAsset(sock, "viewer.js", "text/javascript; charset=utf-8", head)
      return
    }
    if rest == "/viewer.css" {
      if !getOrHead { sendText(sock, 405, "GET attendu", "text/plain; charset=utf-8", nil, head); return }
      serveAsset(sock, "viewer.css", "text/css; charset=utf-8", head)
      return
    }
    if rest == "/config" {
      if !getOrHead { sendJson(sock, 405, ["ok": false, "error": "GET attendu"], head); return }
      sendJson(sock, 200, session.configJson(), head)
      return
    }
    sendText(sock, 404, "Introuvable", "text/plain; charset=utf-8", nil, head)
  }

  /// Décompose `/t/{token}` ou `/t/{token}/{reste}` ; nil si la forme ne correspond pas.
  static func sessionPath(_ path: String) -> (token: String, rest: String)? {
    guard path.hasPrefix("/t/") else { return nil }
    let tail = path.dropFirst(3)
    if let slash = tail.firstIndex(of: "/") {
      let tok = String(tail[tail.startIndex..<slash])
      guard isTokenChars(tok) else { return nil }
      return (tok, String(tail[slash...]))
    }
    let tok = String(tail)
    guard isTokenChars(tok) else { return nil }
    return (tok, "")
  }

  private static func isTokenChars(_ s: String) -> Bool {
    if s.isEmpty { return false }
    for ch in s.unicodeScalars {
      let v = ch.value
      let digit = v >= 48 && v <= 57
      let upper = v >= 65 && v <= 90
      let lower = v >= 97 && v <= 122
      if !(digit || upper || lower) { return false }
    }
    return true
  }

  static func wsTarget(_ path: String) -> (token: String, kind: String)? {
    let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard parts.count == 4, parts[0] == "", parts[1] == "t", parts[3] == "signal" || parts[3] == "control" else {
      return nil
    }
    guard isTokenChars(parts[2]) else { return nil }
    return (parts[2], parts[3])
  }

  private func serveAsset(_ sock: SocketFd, _ name: String, _ type: String, _ head: Bool) {
    guard let data = assets(name) else {
      sendText(sock, 404, "Introuvable", "text/plain; charset=utf-8", nil, head)
      return
    }
    send(sock, 200, "OK", type, data, nil, true, head)
  }

  /* ================================================================ */
  /* WebSocket                                                        */
  /* ================================================================ */

  private func handleUpgrade(_ req: Request, _ sock: SocketFd, _ reader: SocketReader) -> Bool {
    guard let (tok, kind) = Self.wsTarget(req.path) else {
      rejectUpgrade(sock, 404, "Not Found", nil)
      return false
    }
    guard tok == session.currentToken() else {
      rejectUpgrade(sock, 404, "Not Found", "session_expired")
      return false
    }
    guard let key = req.headers["sec-websocket-key"], !key.isEmpty else {
      rejectUpgrade(sock, 400, "Bad Request", "missing key")
      return false
    }
    let response = "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\n"
      + "Connection: Upgrade\r\n"
      + "Sec-WebSocket-Accept: " + WsConnection.acceptKey(key) + "\r\n\r\n"
    guard sock.writeAll(Array(response.utf8)) else { return false }
    if kind == "signal" {
      attachSignal(sock, reader)
    } else {
      attachControl(sock, reader)
    }
    return true
  }

  private func rejectUpgrade(_ sock: SocketFd, _ status: Int, _ reason: String, _ detail: String?) {
    let body = detail ?? ""
    let resp = "HTTP/1.1 \(status) \(reason)\r\n"
      + "Connection: close\r\n"
      + "Content-Type: text/plain; charset=utf-8\r\n"
      + "Content-Length: \(body.utf8.count)\r\n"
      + "Cache-Control: no-store\r\n\r\n" + body
    _ = sock.writeAll(Array(resp.utf8))
  }

  private func attachSignal(_ sock: SocketFd, _ reader: SocketReader) {
    let vc = VideoConn()
    vc.session = session
    let conn = WsConnection(sock: sock, reader: reader, listener: vc)
    vc.conn = conn
    session.attachVideo(vc)
    conn.start()
  }

  private func attachControl(_ sock: SocketFd, _ reader: SocketReader) {
    let cc = ControlConn()
    cc.session = session
    let conn = WsConnection(sock: sock, reader: reader, listener: cc)
    cc.conn = conn
    cc.handle = session.attachControl(cc)
    conn.start()
  }

  /// Spectateur du flux vidéo (/signal).
  private final class VideoConn: VideoViewer, WsListener {
    var conn: WsConnection?

    func isOpen() -> Bool { return conn?.isOpen() ?? false }
    func sendBinary(_ data: [UInt8]) { conn?.sendBinary(data) }
    func close(_ code: Int, _ reason: String) { conn?.close(code, reason) }

    func onText(_ text: String) {}
    func onBinary(_ data: [UInt8]) {}
    func onClose(_ code: Int, _ reason: String) {
      session.detachVideo(self)
    }
    // La session est capturée à la construction par LocalServer ; on la lui transmet via une closure.
    var session: Session!
  }

  /// Spectateur du canal de contrôle (/control).
  private final class ControlConn: ControlViewer, WsListener {
    var conn: WsConnection?
    var handle: Session.ControlHandle?
    var session: Session!

    func isOpen() -> Bool { return conn?.isOpen() ?? false }
    func sendJson(_ msg: [String: Any]) { conn?.sendText(Json.stringify(msg)) }
    func close(_ code: Int, _ reason: String) { conn?.close(code, reason) }

    func onText(_ text: String) {
      if let h = handle { session.handleControl(h, text) }
    }
    func onBinary(_ data: [UInt8]) {}
    func onClose(_ code: Int, _ reason: String) {
      if let h = handle { session.detachControl(h) }
    }
  }

  /* ================================================================ */
  /* Réponses HTTP                                                    */
  /* ================================================================ */

  private func sendJson(_ sock: SocketFd, _ status: Int, _ obj: [String: Any], _ head: Bool) {
    send(sock, status, Self.reason(status), "application/json; charset=utf-8",
         Array(Json.stringify(obj).utf8), nil, false, head)
  }

  private func sendText(_ sock: SocketFd, _ status: Int, _ text: String, _ type: String,
                        _ extra: [String: String]?, _ head: Bool) {
    send(sock, status, Self.reason(status), type, Array(text.utf8), extra, false, head)
  }

  private func send(_ sock: SocketFd, _ status: Int, _ reason: String, _ type: String?, _ body: [UInt8],
                    _ extra: [String: String]?, _ viewerHeaders: Bool, _ head: Bool) {
    var sb = "HTTP/1.1 \(status) \(reason)\r\n"
    sb += "Cache-Control: no-store\r\n"
    sb += "X-Content-Type-Options: nosniff\r\n"
    sb += "Referrer-Policy: no-referrer\r\n"
    sb += "Content-Security-Policy: " + (viewerHeaders ? Self.cspViewer : Self.cspPlain) + "\r\n"
    if let type = type { sb += "Content-Type: \(type)\r\n" }
    sb += "Content-Length: \(body.count)\r\n"
    sb += "Connection: close\r\n"
    if let extra = extra {
      for (k, v) in extra where k != "Content-Security-Policy" {
        sb += "\(k): \(v)\r\n"
      }
    }
    sb += "\r\n"
    var out = Array(sb.utf8)
    if !head { out.append(contentsOf: body) }
    _ = sock.writeAll(out)
  }

  private static func reason(_ status: Int) -> String {
    switch status {
    case 200: return "OK"
    case 302: return "Found"
    case 400: return "Bad Request"
    case 404: return "Not Found"
    case 405: return "Method Not Allowed"
    default: return "Internal Server Error"
    }
  }

  /// Page « Session expirée » (même présentation que le simulateur et Android).
  static func expiredPage(_ token: String?) -> String {
    var safeBytes: [UInt8] = []
    for b in Array((token ?? "").utf8) {
      let alnum = (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122)
      if alnum { safeBytes.append(b) }
      if safeBytes.count >= 12 { break }
    }
    let safe = String(decoding: safeBytes, as: UTF8.self)
    return "<!doctype html>\n"
      + "<html lang=\"fr\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
      + "<meta name=\"color-scheme\" content=\"dark\"><title>TeslaMirror — Session expirée</title>\n"
      + "<style>\n"
      + "html,body{height:100%;margin:0;background:#05080f;color:#e9eff9;font-family:system-ui,-apple-system,\"Segoe UI\",Roboto,Arial,sans-serif;display:flex;align-items:center;justify-content:center;text-align:center}\n"
      + "main{max-width:560px;padding:32px}\n"
      + "h1{font-size:2rem;margin:0 0 12px;color:#fbbf24}\n"
      + "p{color:#94a6c2;font-size:1.15rem;line-height:1.5;margin:0 0 10px}\n"
      + "code{color:#22d3ee;font-family:ui-monospace,Consolas,monospace}\n"
      + "</style></head><body><main>\n"
      + "<h1>Session expirée</h1>\n"
      + "<p>Le jeton <code>" + safe + "</code> n’est plus valide.</p>\n"
      + "<p>Chaque partage crée une nouvelle adresse. Ouvrez l’application sur le téléphone et saisissez l’URL affichée à l’écran dans le navigateur de la Tesla.</p>\n"
      + "</main></body></html>"
  }
}
