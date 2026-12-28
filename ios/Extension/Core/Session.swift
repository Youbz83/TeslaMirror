import Foundation

protocol ControlViewer: AnyObject {
  func isOpen() -> Bool
  func sendJson(_ msg: [String: Any])
  func close(_ code: Int, _ reason: String)
}

protocol VideoViewer: AnyObject {
  func isOpen() -> Bool
  func sendBinary(_ data: [UInt8])
  func close(_ code: Int, _ reason: String)
}

/// Effets côté extension (profil changé, spectateur vidéo connecté/déconnecté, jeton changé).
/// Les callbacks sont invoqués sur la file interne de la session : ils ne doivent pas
/// rappeler la Session de façon synchrone.
protocol SessionActions: AnyObject {
  func onProfileChanged(_ name: String)
  func onViewerChanged(_ connected: Bool)
  func onTokenChanged(_ token: String)
}

/// État et logique « côté téléphone » d'une session de miroir (SPEC §7), portage de Session.java
/// pour iOS en mode miroir seul : le contrôle est toujours indisponible (`controlAvailable=false`),
/// seuls hello / ping / profile sont traités sur le canal /control.
final class Session {
  static let appName = "TeslaMirror"
  static let version = "0.3.0"
  static let maxJournal = 5000

  /// Lien avec un spectateur de contrôle (limitation de débit et anti-spam de toast).
  final class ControlHandle {
    let out: ControlViewer
    var rateStart: Int64 = 0
    var rateCount = 0
    var lastDenyToast: Int64 = 0
    var closed = false
    init(out: ControlViewer) { self.out = out }
  }

  private let queue = DispatchQueue(label: "com.teslamirror.ios.session")
  private let rateLimit: Int

  private var token: String
  private var status = "waiting"
  private var paused = false
  private let control = false
  private let controlAvailable: Bool
  private var profile: String
  private var phoneW = 0
  private var phoneH = 0
  private var rotation = 0
  private var codec = "video/mp4; codecs=\"avc1.42E01E\""
  private let transport = "mse"
  private let startedAtMs: Int64

  private var lastInit: [UInt8]?
  weak var actions: SessionActions?
  private var video: VideoViewer?
  private var streamingYet = false
  private var controlLink: ControlHandle?

  private var journal: [[String: Any]] = []
  private var counters: [String: Int64] = [:]
  private var lastTextSeq: Int64 = -1

  // Fenêtre de statistiques (1 s)
  private var windowBytes: Int64 = 0
  private var windowFrames: Int64 = 0
  private var statsFps: Int64 = 0
  private var statsBitrate: Int64 = 0
  private var statsViewers = 0
  private var statsKeyframe: Int64 = 0
  private var ticker: DispatchSourceTimer?

  init(token: String? = nil, profile: String = "balanced", controlAvailable: Bool = false, rateLimit: Int = 120) {
    if let t = token, !t.isEmpty { self.token = t } else { self.token = Token.generate() }
    self.profile = ControlProtocol.isProfile(profile) ? profile : "balanced"
    self.controlAvailable = controlAvailable
    self.rateLimit = rateLimit > 0 ? rateLimit : 120
    self.startedAtMs = Session.nowMs()
    for key in ["connections", "replaced", "pointers", "pinches", "wheels", "keys", "texts",
                "profileChanges", "controlChanges", "invalid", "rateLimited", "denied", "duplicates"] {
      counters[key] = 0
    }
  }

  static func nowMs() -> Int64 {
    return Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
  }

  /* ================================================================ */
  /* Accès                                                            */
  /* ================================================================ */

  func currentToken() -> String { return queue.sync { token } }
  func currentStatus() -> String { return queue.sync { status } }
  var rateLimitValue: Int { return rateLimit }
  func controlEnabled() -> Bool { return control }
  func currentProfile() -> String { return queue.sync { profile } }
  func isPaused() -> Bool { return queue.sync { paused } }

  func videoConnected() -> Bool {
    return queue.sync { videoConnectedLocked() }
  }

  private func videoConnectedLocked() -> Bool {
    return video?.isOpen() ?? false
  }

  func statsFpsValue() -> Int64 { return queue.sync { statsFps } }
  func statsBitrateValue() -> Int64 { return queue.sync { statsBitrate } }
  func statsViewersValue() -> Int { return queue.sync { statsViewers } }
  func isControlAvailable() -> Bool { return controlAvailable }

  private func inc(_ key: String) {
    counters[key] = (counters[key] ?? 0) + 1
  }

  private func record(_ fields: [String: Any]) {
    var ev = fields
    ev["at"] = Session.nowMs()
    journal.append(ev)
    if journal.count > Session.maxJournal {
      journal.removeFirst(journal.count - Session.maxJournal)
    }
  }

  /* ================================================================ */
  /* Messages d'état et de configuration                              */
  /* ================================================================ */

  private func phoneJson() -> [String: Any] {
    return ["w": phoneW, "h": phoneH, "rotation": rotation]
  }

  private func stateMessageLocked() -> [String: Any] {
    return [
      "t": "state", "v": 1, "status": status, "transport": transport,
      "control": control, "phone": phoneJson(), "profile": profile,
    ]
  }

  func stateMessage() -> [String: Any] {
    return queue.sync { stateMessageLocked() }
  }

  func configJson() -> [String: Any] {
    return queue.sync {
      [
        "v": 1, "token": token, "transport": transport, "codec": codec, "transports": ["mse"],
        "phone": phoneJson(),
        "control": ["available": controlAvailable, "enabled": control],
        "profiles": ControlProtocol.profiles, "profile": profile,
        "app": ["name": Session.appName, "version": Session.version],
        "serverTime": Session.nowMs(),
      ]
    }
  }

  func startTimeMs() -> Int64 { return startedAtMs }

  func uptimeSec() -> Int64 {
    return Int64(((Double(Session.nowMs() - startedAtMs)) / 1000.0).rounded())
  }

  private func sendToControl(_ h: ControlHandle?, _ msg: [String: Any]) {
    guard let h = h, !h.closed else { return }
    if h.out.isOpen() { h.out.sendJson(msg) }
  }

  private func broadcastStateLocked() {
    sendToControl(controlLink, stateMessageLocked())
  }

  private func refreshStatusLocked() {
    let next: String
    if paused { next = "paused" }
    else if video == nil { next = "waiting" }
    else if streamingYet { next = "streaming" }
    else { next = "capturing" }
    if next == status { return }
    status = next
    broadcastStateLocked()
  }

  /* ================================================================ */
  /* Flux vidéo                                                       */
  /* ================================================================ */

  /// Un nouveau spectateur remplace le précédent (code 4001).
  func attachVideo(_ v: VideoViewer) {
    queue.sync {
      let prev = video
      if prev != nil { inc("replaced") }
      video = v
      streamingYet = false
      inc("connections")
      let initSeg = lastInit
      refreshStatusLocked()
      if let prev = prev { prev.close(4001, "replaced") }
      if let initSeg = initSeg { v.sendBinary(initSeg) }
      actions?.onViewerChanged(true)
    }
  }

  func detachVideo(_ v: VideoViewer) {
    queue.sync {
      guard let cur = video, cur === v else { return }
      video = nil
      streamingYet = false
      refreshStatusLocked()
      actions?.onViewerChanged(false)
    }
  }

  /// Nouveau format de la source vidéo (init fMP4). Envoyé immédiatement au spectateur
  /// connecté : le viewer remplace alors sa session MSE.
  func updateVideoFormat(init initBytes: [UInt8]?, mime: String, width: Int, height: Int, rotationDeg: Int) {
    queue.sync {
      let changed = phoneW != width || phoneH != height || rotation != rotationDeg || codec != mime
      phoneW = width
      phoneH = height
      rotation = rotationDeg
      codec = mime
      if let initBytes = initBytes { lastInit = initBytes }
      if let initBytes = initBytes, let v = video, v.isOpen() { v.sendBinary(initBytes) }
      if changed { broadcastStateLocked() }
      if changed { actions?.onViewerChanged(videoConnectedLocked()) }
    }
  }

  /// Fragment vidéo prêt (un fragment moof+mdat). Envoyé au spectateur connecté
  /// sauf si le partage est en pause ; les statistiques sont cumulées.
  func pushFragment(_ bytes: [UInt8], sequence: Int64, keyframe: Bool, frames: Int) {
    queue.sync {
      if paused { return }
      windowBytes += Int64(bytes.count)
      windowFrames += Int64(max(0, frames))
      if keyframe { statsKeyframe = sequence }
      guard let v = video, v.isOpen() else { return }
      v.sendBinary(bytes)
      if !streamingYet {
        streamingYet = true
        refreshStatusLocked()
      }
    }
  }

  /* ================================================================ */
  /* Contrôle (lecture seule sur iOS)                                 */
  /* ================================================================ */

  func attachControl(_ out: ControlViewer) -> ControlHandle {
    return queue.sync {
      if let old = controlLink, !old.closed {
        inc("replaced")
        old.closed = true
        old.out.close(4001, "replaced")
      }
      let handle = ControlHandle(out: out)
      controlLink = handle
      return handle
    }
  }

  func detachControl(_ handle: ControlHandle?) {
    guard let handle = handle else { return }
    queue.sync {
      handle.closed = true
      if controlLink === handle { controlLink = nil }
    }
  }

  private func denyControl(_ h: ControlHandle) {
    inc("denied")
    record(["type": "denied"])
    let now = Session.nowMs()
    if now - h.lastDenyToast > 800 {
      h.lastDenyToast = now
      sendToControl(h, ["t": "toast", "level": "warn", "msg": "Contrôle indisponible sur iPhone (lecture seule)"])
    }
  }

  func handleControl(_ h: ControlHandle?, _ raw: String) {
    queue.sync {
      guard let h = h, !h.closed else { return }
      let now = Session.nowMs()
      if now - h.rateStart >= 1000 {
        h.rateStart = now
        h.rateCount = 0
      }
      h.rateCount += 1
      if h.rateCount > rateLimit {
        inc("rateLimited")
        return
      }
      guard let parsed = Json.parse(raw) else {
        inc("invalid")
        return
      }
      if let problem = ControlProtocol.validate(parsed) {
        inc("invalid")
        record(["type": "invalid", "error": problem])
        return
      }
      guard let msg = parsed as? [String: Any], let type = msg["t"] as? String else {
        inc("invalid")
        return
      }
      switch type {
      case "hello":
        sendToControl(h, stateMessageLocked())
        var scre: Any = NSNull()
        if let screen = msg["screen"] as? [Any] { scre = Array(screen.prefix(2)) }
        record(["type": "hello", "screen": scre])
      case "ping":
        sendToControl(h, ["t": "pong", "ts": msg["ts"] ?? NSNull(), "serverTs": now])
      case "pointer", "pinch", "wheel", "key", "text":
        denyControl(h)
      case "control":
        if let want = ControlProtocol.asBool(msg["enabled"]), want {
          denyControl(h)
        } else {
          sendToControl(h, stateMessageLocked())
        }
      case "profile":
        let name = msg["name"] as? String ?? ""
        if ControlProtocol.isProfile(name), profile != name {
          inc("profileChanges")
          profile = name
          record(["type": "profile", "name": name, "source": "viewer"])
          actions?.onProfileChanged(name)
          broadcastStateLocked()
          sendToControl(h, ["t": "toast", "level": "info", "msg": "Profil : \(ControlProtocol.profileLabel(name))"])
        }
      default:
        inc("invalid")
      }
    }
  }

  /* ================================================================ */
  /* Réglages côté téléphone                                          */
  /* ================================================================ */

  func setPaused(_ value: Bool) {
    queue.sync {
      if paused == value { return }
      paused = value
      refreshStatusLocked()
    }
  }

  func setProfile(_ name: String, source: String) {
    guard ControlProtocol.isProfile(name) else { return }
    queue.sync {
      if profile == name { return }
      profile = name
      inc("profileChanges")
      record(["type": "profile", "name": name, "source": source])
      actions?.onProfileChanged(name)
      broadcastStateLocked()
      sendToControl(controlLink, ["t": "toast", "level": "info", "msg": "Profil : \(ControlProtocol.profileLabel(name))"])
    }
  }

  /// Invalide le jeton courant et en installe un nouveau : les spectateurs sont coupés (1001).
  @discardableResult
  func rotateToken(_ next: String?) -> String {
    return queue.sync {
      let nextToken: String
      if let n = next, !n.isEmpty { nextToken = n } else { nextToken = Token.generate() }
      token = nextToken
      let v = video
      video = nil
      streamingYet = false
      let c = controlLink
      controlLink = nil
      c?.closed = true
      paused = true
      refreshStatusLocked()
      if let v = v { v.close(1001, "session ended") }
      if let c = c { c.out.close(1001, "session ended") }
      actions?.onTokenChanged(nextToken)
      actions?.onViewerChanged(false)
      return nextToken
    }
  }

  /* ================================================================ */
  /* Statistiques périodiques                                         */
  /* ================================================================ */

  private func tickStatsLocked() {
    statsFps = paused ? 0 : windowFrames
    statsBitrate = paused ? 0 : windowBytes * 8
    statsViewers = videoConnectedLocked() ? 1 : 0
    windowBytes = 0
    windowFrames = 0
    sendToControl(controlLink, [
      "t": "stats", "fps": statsFps, "bitrate": statsBitrate,
      "keyframe": statsKeyframe, "viewers": statsViewers,
    ])
  }

  func tickStats() {
    queue.sync { tickStatsLocked() }
  }

  func startTicker() {
    queue.sync {
      if ticker != nil { return }
      let timer = DispatchSource.makeTimerSource(queue: queue)
      timer.schedule(deadline: .now() + 1.0, repeating: 1.0, leeway: .milliseconds(100))
      timer.setEventHandler { [weak self] in self?.tickStatsLocked() }
      timer.resume()
      ticker = timer
    }
  }

  /// Arrêt complet (fin de diffusion ou fin de test).
  func shutdown() {
    queue.sync {
      ticker?.cancel()
      ticker = nil
      let v = video
      video = nil
      streamingYet = false
      let c = controlLink
      controlLink = nil
      c?.closed = true
      paused = true
      status = "stopped"
      if let v = v { v.close(1001, "shutdown") }
      if let c = c { c.out.close(1001, "shutdown") }
    }
  }

  /* ================================================================ */
  /* Observation (diagnostic, tests)                                  */
  /* ================================================================ */

  func journalSize() -> Int {
    return queue.sync { journal.count }
  }

  func snapshot() -> [String: Any] {
    return queue.sync {
      [
        "token": token, "status": status, "transport": transport, "codec": codec,
        "control": control, "controlAvailable": controlAvailable, "profile": profile,
        "phone": phoneJson(), "journal": journal, "counters": counters,
        "lastTextSeq": lastTextSeq,
        "stats": ["fps": statsFps, "bitrate": statsBitrate, "keyframe": statsKeyframe, "viewers": statsViewers],
      ]
    }
  }

  /// Réponse de la route de débogage /debug/state (même forme que le simulateur Node).
  func debugState(since: Int) -> [String: Any] {
    return queue.sync {
      let total = journal.count
      let from = max(0, min(since, total))
      return [
        "ok": true, "state": snapshotLocked(), "journalFrom": from,
        "journal": Array(journal[from..<total]),
      ]
    }
  }

  private func snapshotLocked() -> [String: Any] {
    return [
      "token": token, "status": status, "transport": transport, "codec": codec,
      "control": control, "controlAvailable": controlAvailable, "profile": profile,
      "phone": phoneJson(), "journal": journal, "counters": counters,
      "lastTextSeq": lastTextSeq,
      "stats": ["fps": statsFps, "bitrate": statsBitrate, "keyframe": statsKeyframe, "viewers": statsViewers],
    ]
  }
}
