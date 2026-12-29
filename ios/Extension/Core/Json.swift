import Foundation

/// Aides JSON (Foundation) : analyse tolérante, sérialisation compacte, accès typés.
enum Json {
  static func parse(_ text: String) -> Any? {
    guard let data = text.data(using: .utf8) else { return nil }
    return try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
  }

  static func stringify(_ value: Any) -> String {
    guard JSONSerialization.isValidJSONObject(value),
          let data = try? JSONSerialization.data(withJSONObject: value, options: []),
          let text = String(data: data, encoding: .utf8) else { return "null" }
    return text
  }

  static func str(_ m: [String: Any], _ key: String) -> String? {
    return m[key] as? String
  }

  static func bool(_ m: [String: Any], _ key: String, _ def: Bool) -> Bool {
    if let b = ControlProtocol.asBool(m[key]) { return b }
    return def
  }

  static func lng(_ m: [String: Any], _ key: String, _ def: Int64) -> Int64 {
    if let n = ControlProtocol.asNumber(m[key]) { return Int64(n) }
    return def
  }

  static func num(_ m: [String: Any], _ key: String, _ def: Double) -> Double {
    if let n = ControlProtocol.asNumber(m[key]) { return n }
    return def
  }

  static func isNull(_ v: Any?) -> Bool {
    return v == nil || v is NSNull
  }
}
