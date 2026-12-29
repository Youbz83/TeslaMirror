import Foundation

/// Validation des messages de contrôle (SPEC §7.2), miroir de Protocol.java / tools/phone-sim.mjs.
/// Sur iPhone le contrôle est toujours indisponible : `validate` sert surtout à accepter
/// `hello`, `ping` et `profile` et à refuser proprement le reste.
enum ControlProtocol {
  static let profiles = ["eco", "balanced", "quality"]
  static let keyActions = ["back", "home", "recents", "volume_up", "volume_down", "power"]
  static let pointerPhases = ["down", "move", "up", "cancel"]
  static let textModes = ["replace", "commit", "key"]
  static let maxTextLength = 2000

  static func profileLabel(_ name: String) -> String {
    switch name {
    case "eco": return "Économie"
    case "balanced": return "Équilibré"
    case "quality": return "Qualité"
    default: return name
    }
  }

  static func isProfile(_ value: Any?) -> Bool {
    guard let s = value as? String else { return false }
    return profiles.contains(s)
  }

  static func contains(_ values: [String], _ v: Any?) -> Bool {
    guard let s = v as? String else { return false }
    return values.contains(s)
  }

  /// Vrai si la valeur est un nombre JSON (et non un booléen).
  static func asNumber(_ v: Any?) -> Double? {
    guard let v = v else { return nil }
    // JSONSerialization renvoie des NSNumber. Attention : sur Darwin, `v is Bool`
    // est vrai pour NSNumber(0) et NSNumber(1) par pontage Swift ; seul un
    // NSNumber dont le type CoreFoundation est CFBoolean est un booléen JSON.
    if let n = v as? NSNumber {
      return isBoolNumber(n) ? nil : n.doubleValue
    }
    if v is Bool { return nil }
    if let d = v as? Double { return d }
    if let i = v as? Int { return Double(i) }
    return nil
  }

  static func isBoolNumber(_ n: NSNumber) -> Bool {
    return CFGetTypeID(n) == CFBooleanGetTypeID()
  }

  /// Vrai booléen JSON uniquement (un nombre 0/1 est refusé, comme côté Java/Node).
  static func asBool(_ v: Any?) -> Bool? {
    guard let v = v else { return nil }
    // Ne pas passer par `v as? Bool` pour un NSNumber : NSNumber(1) y répondrait vrai.
    if let n = v as? NSNumber {
      return isBoolNumber(n) ? n.boolValue : nil
    }
    if let b = v as? Bool { return b }
    return nil
  }

  static func isNum(_ v: Any?) -> Bool {
    guard let d = asNumber(v) else { return false }
    return d.isFinite
  }

  static func in01(_ v: Any?) -> Bool {
    guard let d = asNumber(v) else { return false }
    return d.isFinite && d >= 0 && d <= 1
  }

  static func isInt(_ v: Any?, _ min: Int64, _ max: Int64) -> Bool {
    guard let d = asNumber(v), d.isFinite, d == d.rounded(), d >= Double(min), d <= Double(max) else { return false }
    return true
  }

  /// Retourne nil si le message est valide, sinon une chaîne décrivant le refus.
  static func validate(_ msg: Any) -> String? {
    guard let m = msg as? [String: Any] else { return "objet JSON attendu" }
    guard let type = m["t"] as? String else { return "type de message inconnu : \(shortText(String(describing: m["t"])))" }
    switch type {
    case "hello":
      if let role = m["role"], !(role is NSNull), (role as? String) != "viewer" { return "role invalide" }
      return nil
    case "ping":
      return isNum(m["ts"]) ? nil : "ping.ts invalide"
    case "pointer":
      if !isInt(m["id"], 0, 31) { return "pointer.id invalide" }
      if !contains(pointerPhases, m["phase"]) { return "pointer.phase invalide" }
      if !in01(m["x"]) || !in01(m["y"]) { return "pointer.x/y hors bornes [0,1]" }
      if let p = m["p"], !(p is NSNull), !in01(p) { return "pointer.p hors bornes [0,1]" }
      return nil
    case "pinch":
      guard let idsObj = m["ids"] as? [Any], idsObj.count == 2 else {
        return "pinch.ids invalide (2 identifiants distincts attendus)"
      }
      guard isInt(idsObj[0], 0, 31), isInt(idsObj[1], 0, 31),
            let a = asNumber(idsObj[0]), let b = asNumber(idsObj[1]), a != b else {
        return "pinch.ids invalide (2 identifiants distincts attendus)"
      }
      if !contains(pointerPhases, m["phase"]) { return "pinch.phase invalide" }
      if !in01(m["cx"]) || !in01(m["cy"]) { return "pinch.cx/cy hors bornes [0,1]" }
      guard let scale = asNumber(m["scale"]), scale.isFinite, scale > 0, scale <= 100 else { return "pinch.scale invalide" }
      guard let angle = asNumber(m["angle"]), angle.isFinite, abs(angle) <= 36000 else { return "pinch.angle invalide" }
      return nil
    case "wheel":
      if !in01(m["x"]) || !in01(m["y"]) { return "wheel.x/y hors bornes [0,1]" }
      guard let dx = asNumber(m["dx"]), let dy = asNumber(m["dy"]), dx.isFinite, dy.isFinite,
            abs(dx) <= 1e5, abs(dy) <= 1e5 else { return "wheel.dx/dy invalide" }
      return nil
    case "key":
      return contains(keyActions, m["action"]) ? nil : "key.action inconnue"
    case "text":
      if !isInt(m["seq"], 0, 1_000_000_000) { return "text.seq invalide" }
      if !contains(textModes, m["mode"]) { return "text.mode invalide" }
      guard let value = m["value"] as? String, value.count <= maxTextLength else { return "text.value invalide" }
      return nil
    case "control":
      return asBool(m["enabled"]) != nil ? nil : "control.enabled booléen attendu"
    case "profile":
      return isProfile(m["name"]) ? nil : "profile.name inconnu"
    default:
      return "type de message inconnu : \(shortText(type))"
    }
  }

  private static func shortText(_ s: String) -> String {
    return s.count > 32 ? String(s.prefix(32)) : s
  }
}
