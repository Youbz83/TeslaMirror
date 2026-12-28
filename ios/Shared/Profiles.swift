import Foundation

/// Paramètres d'encodage par profil de qualité (SPEC §6.8), portage de Profiles.java :
///   eco      : grand côté 1200 px, 15 i/s, 1,2 Mbit/s
///   balanced : grand côté 1600 px, 30 i/s, 3,0 Mbit/s (défaut)
///   quality  : grand côté 2400 px, 30 i/s, 6,0 Mbit/s ; en portrait, largeur plafonnée à 1080 px
///
/// Les dimensions sont calculées à partir de l'écran (orienté) sans agrandissement et
/// arrondies à des nombres pairs (exigence H.264).
enum Profiles {
  struct Spec: Equatable {
    let name: String
    let width: Int
    let height: Int
    let fps: Int
    let bitrateBps: Int

    var macroblocksPerSecond: Int {
      let mbW = (width + 15) / 16
      let mbH = (height + 15) / 16
      return mbW * mbH * fps
    }

    var frameSizeMacroblocks: Int {
      return ((width + 15) / 16) * ((height + 15) / 16)
    }

    var label: String {
      return "\(name) \(width)x\(height)@\(fps) \(bitrateBps / 1000) kbit/s"
    }
  }

  static func forProfile(_ name: String, screenW: Int, screenH: Int) -> Spec {
    let p = ControlProtocol.isProfile(name) ? name : "balanced"
    let targetLong: Int
    let fps: Int
    let bitrate: Int
    if p == "eco" {
      targetLong = 1200; fps = 15; bitrate = 1_200_000
    } else if p == "quality" {
      targetLong = 2400; fps = 30; bitrate = 6_000_000
    } else {
      targetLong = 1600; fps = 30; bitrate = 3_000_000
    }
    if screenW <= 0 || screenH <= 0 {
      let w = targetLong
      let h = ((targetLong * 9 / 16) & ~1)
      return Spec(name: p, width: w, height: h, fps: fps, bitrateBps: bitrate)
    }
    let longSide = max(screenW, screenH)
    var scale = min(1.0, Double(targetLong) / Double(longSide))
    let portrait = screenH > screenW
    if p == "quality" && portrait {
      // Plafond de 1080 px de large en portrait.
      let cap = 1080.0 / Double(screenW)
      if scale > cap { scale = cap }
    }
    let w = max(2, Int((Double(screenW) * scale).rounded())) & ~1
    let h = max(2, Int((Double(screenH) * scale).rounded())) & ~1
    return Spec(name: p, width: w, height: h, fps: fps, bitrateBps: bitrate)
  }

  /// Niveau H.264 minimal (table 3.1 à 5.2, valeur d'octet du niveau) pour la résolution
  /// et la cadence demandées.
  static func avcLevel(_ width: Int, _ height: Int, _ fps: Int) -> Int {
    let mbW = (width + 15) / 16
    let mbH = (height + 15) / 16
    let frameSize = mbW * mbH
    let mbps = frameSize * fps
    let table: [(Int, Int, Int)] = [
      (0x1F, 108000, 3600),   // 3.1
      (0x20, 216000, 5120),   // 3.2
      (0x28, 245760, 8192),   // 4.0
      (0x2A, 522240, 8704),   // 4.2
      (0x32, 589824, 22080),  // 5.0
      (0x33, 983040, 36864),  // 5.1
    ]
    for row in table {
      if mbps <= row.1 && frameSize <= row.2 { return row.0 }
    }
    return 0x34 // 5.2
  }
}
