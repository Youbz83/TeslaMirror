import Foundation
import CryptoKit

/// Jeton de session : 6 caractères base32 sans caractères ambigus (ni I, L, O, ni 0, 1).
/// Même alphabet que le cœur Android (SPEC §7.1).
enum Token {
  static let alphabet: [Character] = Array("ABCDEFGHJKMNPQRSTUVWXYZ23456789")
  static let length = 6

  /// Jeton aléatoire (SecRandom / SystemRandomNumberGenerator).
  static func generate() -> String {
    var out = ""
    out.reserveCapacity(length)
    for _ in 0..<length {
      out.append(alphabet[Int.random(in: 0..<alphabet.count)])
    }
    return out
  }

  static func isValid(_ candidate: String?) -> Bool {
    guard let c = candidate, c.count == length else { return false }
    for ch in c {
      if !alphabet.contains(ch) { return false }
    }
    return true
  }

  /// Jeton déterministe par installation, utilisé quand l'App Group n'est pas
  /// disponible (signature gratuite sans entitlement) : l'application conteneur et
  /// l'extension calculent le même jeton à partir du chemin du bundle de l'application.
  static func derived(fromSeed seed: String) -> String {
    // Normalise le préfixe /private (chemin réel vs chemin logique) pour que l'app et
    // l'extension calculent la même graine quel que soit le processus.
    let normalized = seed.hasPrefix("/private/") ? String(seed.dropFirst("/private".count)) : seed
    let digest = SHA256.hash(data: Data(("TeslaMirror-iOS-v1:" + normalized).utf8))
    let bytes = Array(digest)
    var out = ""
    out.reserveCapacity(length)
    for i in 0..<length {
      out.append(alphabet[Int(bytes[i]) % alphabet.count])
    }
    return out
  }
}
