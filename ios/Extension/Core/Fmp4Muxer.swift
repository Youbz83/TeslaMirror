import Foundation

/// Muxeur fMP4 minimal pour un flux H.264 live (SPEC §6.2 / §7.1), portage de Fmp4Muxer.java :
///   - segment d'initialisation ftyp + moov (avcC construit depuis SPS/PPS) ;
///   - un fragment moof + mdat par image, tfdt et mfhd continus.
///
/// Entrée : les tampons de sortie VideoToolbox, en AVCC (longueur sur 4 octets) ou
/// en Annex-B (start codes). Sortie : un tableau d'octets par fragment, prêt à être
/// envoyé tel quel sur le WebSocket /signal.
///
/// Une image est gardée en attente une image (durée = écart de pts réel jusqu'à
/// l'image suivante) pour que la timeline MSE reste continue même si les horodatages
/// de l'encodeur varient. flush() émet la dernière image.
final class Fmp4Muxer {
  static let timescale: Int64 = 90000
  private static let trackId: Int64 = 1
  private static let movieTimescale: Int64 = 1000

  private var sps: [UInt8]?
  private var pps: [UInt8]?
  private var width = 0
  private var height = 0
  private var initBytes: [UInt8]?
  private var mime = "video/mp4; codecs=\"avc1.42E01E\""
  private var nominalFps = 30
  private var sequence: Int64 = 0
  private var lastDuration: Int64 = 3000
  private var pendingData: [UInt8]?
  private var pendingPts: Int64 = 0
  private var pendingKey = false

  /* ================================================================ */
  /* Configuration (SPS / PPS / dimensions)                           */
  /* ================================================================ */

  /// Fournit les tampons de configuration du codec (csd-0, csd-1, …).
  /// Retourne true dès que SPS et PPS sont connus et que le segment d'init est prêt.
  @discardableResult
  func setCodecConfig(_ parts: [[UInt8]?]) -> Bool {
    for part in parts {
      guard let part = part, !part.isEmpty, let nals = Fmp4Muxer.parseNals(part) else { continue }
      for nal in nals {
        guard let first = nal.first else { continue }
        let type = Int(first) & 0x1F
        if type == 7 && nal.count >= 4 && sps == nil {
          sps = nal
        } else if type == 8 && !nal.isEmpty && pps == nil {
          pps = nal
        }
      }
    }
    if sps != nil && pps != nil && width > 0 && height > 0 {
      buildInit()
      return true
    }
    return false
  }

  /// Dimensions de la vidéo (appelées avant setCodecConfig ou juste après).
  func setDimensions(_ width: Int, _ height: Int) {
    guard width > 0, height > 0 else { return }
    self.width = width
    self.height = height
    if sps != nil && pps != nil && initBytes == nil { buildInit() }
  }

  func setNominalFps(_ fps: Int) {
    if fps > 0 && fps <= 120 {
      nominalFps = fps
      lastDuration = max(1, Fmp4Muxer.timescale / Int64(fps))
    }
  }

  func initSegment() -> [UInt8]? { return initBytes }
  var mimeType: String { return mime }
  var videoWidth: Int { return width }
  var videoHeight: Int { return height }

  /// Codec court (« avc1.42C01E ») déduit du SPS, ou nil.
  func codecShort() -> String? {
    guard let sps = sps, sps.count >= 4 else { return nil }
    return String(format: "avc1.%02X%02X%02X", Int(sps[1]), Int(sps[2]), Int(sps[3]))
  }

  /// Réinitialise séquence et horodatages (nouvel encodeur / nouvelle session).
  func resetTimeline() {
    sequence = 0
    lastDuration = max(1, Fmp4Muxer.timescale / Int64(nominalFps))
    pendingData = nil
    pendingKey = false
    pendingPts = 0
  }

  /// Nouvelle configuration complète (changement de résolution ou de codec).
  func reset() {
    sps = nil
    pps = nil
    initBytes = nil
    width = 0
    height = 0
    resetTimeline()
  }

  /* ================================================================ */
  /* Images                                                           */
  /* ================================================================ */

  /// Présente une image encodée (pts en microsecondes, drapeau clé).
  /// Retourne le fragment de l'image précédente (ou nil pour la première).
  func writeSample(_ data: [UInt8], ptsUs: Int64, keyframe: Bool) -> [UInt8]? {
    guard initBytes != nil, !data.isEmpty, let avcc = Fmp4Muxer.toAvcc(data), !avcc.isEmpty else { return nil }
    let ticks = max(0, Int64((Double(ptsUs) * Double(Fmp4Muxer.timescale) / 1_000_000.0).rounded()))
    var out: [UInt8]?
    if let pending = pendingData {
      let delta = ticks - pendingPts
      let duration: Int64
      if delta > 0 {
        duration = min(delta, Fmp4Muxer.timescale)
        lastDuration = duration
      } else {
        duration = lastDuration
      }
      out = buildFragment(pending, ptsTicks: pendingPts, duration: duration, key: pendingKey)
    }
    pendingData = avcc
    pendingPts = ticks
    pendingKey = keyframe
    return out
  }

  /// Émet la dernière image en attente (fin de flux, arrêt, pause).
  func flush() -> [UInt8]? {
    guard let pending = pendingData, initBytes != nil else { return nil }
    let out = buildFragment(pending, ptsTicks: pendingPts, duration: lastDuration, key: pendingKey)
    pendingData = nil
    return out
  }

  /* ================================================================ */
  /* Conversion Annex-B → AVCC                                        */
  /* ================================================================ */

  /// Découpe un tampon en NAL unités : Annex-B si des start codes sont présents, sinon AVCC.
  static func parseNals(_ data: [UInt8]) -> [[UInt8]]? {
    if let annex = splitAnnexB(data) { return annex }
    if data.count >= 5 {
      var out: [[UInt8]] = []
      var off = 0
      while off + 4 <= data.count {
        let len = (Int(data[off]) << 24) | (Int(data[off + 1]) << 16) | (Int(data[off + 2]) << 8) | Int(data[off + 3])
        if len <= 0 || off + 4 + len > data.count { out.removeAll(); break }
        out.append(Array(data[(off + 4)..<(off + 4 + len)]))
        off += 4 + len
      }
      if !out.isEmpty && off == data.count { return out }
    }
    return nil
  }

  private static func indexOfStartCode(_ d: [UInt8], from: Int) -> Int {
    var i = max(0, from)
    while i + 2 < d.count {
      if d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 1 { return i }
      i += 1
    }
    return -1
  }

  private static func splitAnnexB(_ d: [UInt8]) -> [[UInt8]]? {
    let first = indexOfStartCode(d, from: 0)
    if first < 0 { return nil }
    var out: [[UInt8]] = []
    var start = first + 3
    while true {
      let next = indexOfStartCode(d, from: start)
      var end = next >= 0 ? next : d.count
      while end > start && d[end - 1] == 0 { end -= 1 } // zéros de fin / préfixe 4 octets
      if end > start { out.append(Array(d[start..<end])) }
      if next < 0 { break }
      start = next + 3
    }
    return out.isEmpty ? nil : out
  }

  private static func toAvcc(_ data: [UInt8]) -> [UInt8]? {
    if indexOfStartCode(data, from: 0) < 0 {
      // Déjà AVCC : vérification légère de cohérence
      guard let nals = parseNals(data), !nals.isEmpty else { return nil }
      return data
    }
    guard let nals = splitAnnexB(data) else { return nil }
    var out: [UInt8] = []
    out.reserveCapacity(nals.reduce(0) { $0 + 4 + $1.count })
    for nal in nals {
      out.append(contentsOf: u32b(Int64(nal.count)))
      out.append(contentsOf: nal)
    }
    return out
  }

  /* ================================================================ */
  /* Construction des boîtes                                          */
  /* ================================================================ */

  private func buildInit() {
    guard let sps = sps, let pps = pps, sps.count >= 4 else { return }
    let ftyp = box("ftyp", [ascii("isom"), u32b(0x0000_0200), ascii("isom"), ascii("iso6"), ascii("mp41")])

    let mvhd = fullBox("mvhd", 0, 0, [
      u32b(0), u32b(0), u32b(Fmp4Muxer.movieTimescale), u32b(0),
      u32b(0x0001_0000),                    // rate 1.0 (16.16)
      u16b(0x0100),                         // volume 1.0 (8.8)
      zeros(10),                            // reserved (2 + 2×4)
      matrix(),
      zeros(24),
      u32b(2),
    ])

    let tkhd = fullBox("tkhd", 0, 3, [
      u32b(0), u32b(0), u32b(Fmp4Muxer.trackId), u32b(0), u32b(0),
      zeros(8),
      u16b(0), u16b(0), u16b(0), u16b(0),
      matrix(),
      u32b(Int64(width) << 16), u32b(Int64(height) << 16),
    ])

    // mdhd v0 : création, modification, timescale, durée, langue « und », pre_defined
    let mdhd = fullBox("mdhd", 0, 0, [
      u32b(0), u32b(0), u32b(Fmp4Muxer.timescale), u32b(0), u16b(0x55C4), u16b(0),
    ])

    let hdlr = fullBox("hdlr", 0, 0, [
      u32b(0), ascii("vide"), zeros(12), ascii("VideoHandler"), [0],
    ])

    let vmhd = fullBox("vmhd", 0, 1, [u16b(0), u16b(0), u16b(0), u16b(0)])
    let url = fullBox("url ", 0, 1, [])
    let dref = fullBox("dref", 0, 0, [u32b(1), url])
    let dinf = box("dinf", [dref])

    let avcC = buildAvcC(sps, pps)
    let pasp = box("pasp", [u32b(1), u32b(1)])
    let avc1Body: [UInt8] = concat([
      zeros(6), u16b(1),                    // reserved + data_reference_index
      u16b(0), u16b(0), zeros(12),          // pre_defined, reserved, pre_defined[3]
      u16b(width), u16b(height),
      u32b(0x0048_0000), u32b(0x0048_0000), // 72 dpi
      zeros(4), u16b(1),                    // reserved, frame_count
      zeros(32),                            // compressorname
      u16b(0x0018), u16b(0xFFFF),           // depth, pre_defined = -1
    ])
    let avc1 = box("avc1", [avc1Body, avcC, pasp])
    let stsd = fullBox("stsd", 0, 0, [u32b(1), avc1])
    let stts = fullBox("stts", 0, 0, [u32b(0)])
    let stsc = fullBox("stsc", 0, 0, [u32b(0)])
    let stsz = fullBox("stsz", 0, 0, [u32b(0), u32b(0)])
    let stco = fullBox("stco", 0, 0, [u32b(0)])
    let stbl = box("stbl", [stsd, stts, stsc, stsz, stco])
    let minf = box("minf", [vmhd, dinf, stbl])
    let mdia = box("mdia", [mdhd, hdlr, minf])
    let trak = box("trak", [tkhd, mdia])
    let trex = fullBox("trex", 0, 0, [u32b(Fmp4Muxer.trackId), u32b(1), u32b(0), u32b(0), u32b(0)])
    let mvex = box("mvex", [trex])
    let moov = box("moov", [mvhd, trak, mvex])

    initBytes = concat([ftyp, moov])
    mime = "video/mp4; codecs=\"\(codecShort() ?? "avc1.42E01E")\""
  }

  private func buildAvcC(_ sps: [UInt8], _ pps: [UInt8]) -> [UInt8] {
    var body: [UInt8] = []
    body.append(1)
    body.append(sps[1])
    body.append(sps[2])
    body.append(sps[3])
    body.append(0xFF)                       // lengthSizeMinusOne = 3
    body.append(0xE1)                       // numOfSequenceParameterSets = 1
    body.append(contentsOf: u16b(sps.count))
    body.append(contentsOf: sps)
    body.append(1)                          // numOfPictureParameterSets
    body.append(contentsOf: u16b(pps.count))
    body.append(contentsOf: pps)
    let profile = Int(sps[1])
    if profile == 100 || profile == 110 || profile == 122 || profile == 144 {
      body.append(0xFC | 1)                 // chroma_format_idc = 4:2:0
      body.append(0xF8)                     // bit_depth_luma_minus8 = 0
      body.append(0xF8)                     // bit_depth_chroma_minus8 = 0
      body.append(0)                        // numOfSequenceParameterSetExt
    }
    return box("avcC", [body])
  }

  private func buildFragment(_ sample: [UInt8], ptsTicks: Int64, duration: Int64, key: Bool) -> [UInt8] {
    sequence += 1
    let mfhd = fullBox("mfhd", 0, 0, [u32b(sequence & 0xFFFF_FFFF)])
    let tfhd = fullBox("tfhd", 0, 0x020000, [u32b(Fmp4Muxer.trackId)]) // default-base-is-moof
    let tfdt = fullBox("tfdt", 1, 0, [u64b(ptsTicks)])

    let sampleFlags: Int64 = key ? 0x0200_0000 : 0x0101_0000
    var trun = Fmp4Muxer.buildTrun(dataOffset: 0, duration: duration, size: sample.count, sampleFlags: sampleFlags)
    let moofSize = box("moof", [mfhd, box("traf", [tfhd, tfdt, trun])]).count
    let dataOffset = Int64(moofSize + 8)    // le mdat suit immédiatement le moof
    trun = Fmp4Muxer.buildTrun(dataOffset: dataOffset, duration: duration, size: sample.count, sampleFlags: sampleFlags)
    let moof = box("moof", [mfhd, box("traf", [tfhd, tfdt, trun])])
    let mdat = box("mdat", [sample])
    return concat([moof, mdat])
  }

  private static func buildTrun(dataOffset: Int64, duration: Int64, size: Int, sampleFlags: Int64) -> [UInt8] {
    // flags : data-offset(0x1) + durée(0x100) + taille(0x200) + drapeaux(0x400)
    return fullBox("trun", 0, 0x000701, [
      u32b(1), u32b(dataOffset & 0xFFFF_FFFF), u32b(duration & 0xFFFF_FFFF),
      u32b(Int64(size) & 0xFFFF_FFFF), u32b(sampleFlags & 0xFFFF_FFFF),
    ])
  }

}

/* ================================================================ */
/* Outils binaires                                                  */
/*                                                                  */
/* Fonctions de portée fichier (et non `static` dans la classe) :   */
/* en Swift, un membre statique ne peut pas être appelé sans son    */
/* qualificatif depuis une méthode d'instance (`box(...)` a échoué  */
/* à la compilation dans buildInit/buildAvcC/buildFragment).        */
/* ================================================================ */

private func matrix() -> [UInt8] {
  return concat([
    u32b(0x0001_0000), u32b(0), u32b(0), u32b(0), u32b(0x0001_0000), u32b(0),
    u32b(0), u32b(0), u32b(0x4000_0000),
  ])
}

private func u16b(_ v: Int) -> [UInt8] {
  return [UInt8((v >> 8) & 0xFF), UInt8(v & 0xFF)]
}

private func u32b(_ v: Int64) -> [UInt8] {
  return [
    UInt8((v >> 24) & 0xFF), UInt8((v >> 16) & 0xFF), UInt8((v >> 8) & 0xFF), UInt8(v & 0xFF),
  ]
}

private func u64b(_ v: Int64) -> [UInt8] {
  return u32b((v >> 32) & 0xFFFF_FFFF) + u32b(v & 0xFFFF_FFFF)
}

private func ascii(_ s: String) -> [UInt8] {
  return Array(s.utf8)
}

private func zeros(_ n: Int) -> [UInt8] {
  return [UInt8](repeating: 0, count: n)
}

private func concat(_ parts: [[UInt8]]) -> [UInt8] {
  var out: [UInt8] = []
  let total = parts.reduce(0) { $0 + $1.count }
  out.reserveCapacity(total)
  for p in parts { out.append(contentsOf: p) }
  return out
}

private func box(_ type: String, _ parts: [[UInt8]]) -> [UInt8] {
  let body = concat(parts)
  var out = u32b(Int64(8 + body.count))
  out.append(contentsOf: ascii(type))
  out.append(contentsOf: body)
  return out
}

private func fullBox(_ type: String, _ version: Int, _ flags: Int, _ parts: [[UInt8]]) -> [UInt8] {
  let header: [UInt8] = [
    UInt8(version & 0xFF),
    UInt8((flags >> 16) & 0xFF),
    UInt8((flags >> 8) & 0xFF),
    UInt8(flags & 0xFF),
  ]
  return box(type, [header] + parts)
}
