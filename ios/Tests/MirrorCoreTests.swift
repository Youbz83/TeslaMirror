import XCTest
import CryptoKit

// Tests unitaires du cœur iOS (Shared + Extension/Core), compilés directement dans la cible
// de tests. Les valeurs de référence du muxeur et des profils proviennent du cœur Android
// (Fmp4Muxer.java / Profiles.java) : le portage Swift doit produire exactement les mêmes octets.

/* ================================================================== */
/* Outils                                                             */
/* ================================================================== */

private func hex(_ s: String) -> [UInt8] {
  let chars = Array(s.utf8)
  var out: [UInt8] = []
  out.reserveCapacity(chars.count / 2)
  var i = 0
  while i + 1 < chars.count {
    guard let hi = nibble(chars[i]), let lo = nibble(chars[i + 1]) else { i += 2; continue }
    out.append((hi << 4) | lo)
    i += 2
  }
  return out
}

private func nibble(_ c: UInt8) -> UInt8? {
  if c >= 48 && c <= 57 { return c - 48 }
  if c >= 65 && c <= 70 { return c - 55 }
  if c >= 97 && c <= 102 { return c - 87 }
  return nil
}

private func sha256Hex(_ bytes: [UInt8]) -> String {
  let digest = SHA256.hash(data: Data(bytes))
  return digest.map { String(format: "%02x", $0) }.joined()
}

private func u32(_ b: [UInt8], _ o: Int) -> Int64 {
  return (Int64(b[o]) << 24) | (Int64(b[o + 1]) << 16) | (Int64(b[o + 2]) << 8) | Int64(b[o + 3])
}

private func u64(_ b: [UInt8], _ o: Int) -> Int64 {
  return (u32(b, o) << 32) | u32(b, o + 4)
}

private func boxType(_ b: [UInt8], _ o: Int) -> String {
  return String(bytes: b[(o + 4)..<(o + 8)], encoding: .isoLatin1) ?? ""
}

private let SPS_HEX = "6742C01EDA0280BFE5C04040401000000300100000030320F1831960"
private let PPS_HEX = "68CE3880"
private let SPS_HIGH_HEX = "67640028ACD9405005BB0110000003001000000303C0F1831960"
private let START_CODE: [UInt8] = [0, 0, 0, 1]

/* ================================================================== */
/* Fmp4Muxer — parité avec la référence Android                       */
/* ================================================================== */

final class MuxerTests: XCTestCase {
  private func makeMuxer() -> Fmp4Muxer {
    let m = Fmp4Muxer()
    m.setNominalFps(30)
    m.setDimensions(640, 360)
    let sps = hex(SPS_HEX)
    let pps = hex(PPS_HEX)
    XCTAssertTrue(m.setCodecConfig([START_CODE + sps, START_CODE + pps]))
    return m
  }

  func testInitSegmentMatchesAndroidByteForByte() {
    let sps = hex(SPS_HEX)
    let pps = hex(PPS_HEX)
    XCTAssertEqual(sps.count, 28)
    XCTAssertEqual(pps.count, 4)

    let empty = Fmp4Muxer()
    empty.setNominalFps(30)
    empty.setDimensions(640, 360)
    XCTAssertNil(empty.initSegment(), "pas d'init sans SPS/PPS")
    XCTAssertTrue(empty.setCodecConfig([START_CODE + sps, START_CODE + pps]))
    guard let initSeg = empty.initSegment() else { return XCTFail("init attendu") }

    // Référence Android : 678 octets, SHA-256 f50dd835...dfbb7
    XCTAssertEqual(initSeg.count, 678)
    XCTAssertEqual(sha256Hex(initSeg), "f50dd83571e960f02aade2869b13b292a5c3234d620fe58eb65f688e683dfbb7")
    XCTAssertEqual(empty.mimeType, "video/mp4; codecs=\"avc1.42C01E\"")
    XCTAssertEqual(empty.codecShort(), "avc1.42C01E")

    XCTAssertEqual(boxType(initSeg, 0), "ftyp")
    XCTAssertEqual(u32(initSeg, 0), 28)
    let moovOff = Int(u32(initSeg, 0))
    XCTAssertEqual(boxType(initSeg, moovOff), "moov")
    XCTAssertEqual(Int64(initSeg.count - moovOff), u32(initSeg, moovOff))

    let mvhdOff = moovOff + 8
    XCTAssertEqual(boxType(initSeg, mvhdOff), "mvhd")
    XCTAssertEqual(u32(initSeg, mvhdOff), 108)
    XCTAssertEqual(u32(initSeg, mvhdOff + 8 + 20), 0x0001_0000) // rate 1.0
    let volume = (Int(initSeg[mvhdOff + 8 + 24]) << 8) | Int(initSeg[mvhdOff + 8 + 25])
    XCTAssertEqual(volume, 0x0100)
    XCTAssertEqual(u32(initSeg, mvhdOff + 108 - 4), 2) // next_track_ID

    let text = String(bytes: initSeg, encoding: .isoLatin1) ?? ""
    XCTAssertFalse(text.contains("esds"))
    for box in ["avc1", "avcC", "pasp", "mvex", "trex", "mvhd", "tkhd", "mdhd", "hdlr", "vmhd",
                "dref", "stsd", "stts", "stsc", "stsz", "stco"] {
      XCTAssertTrue(text.contains(box), "boîte \(box) absente")
    }

    guard let idx = text.range(of: "avcC")?.lowerBound else { return XCTFail("avcC absent") }
    let avcc = text.distance(from: text.startIndex, to: idx) + 4
    XCTAssertEqual(initSeg[avcc], 1)
    XCTAssertEqual(initSeg[avcc + 1], 0x42)
    XCTAssertEqual(initSeg[avcc + 2], 0xC0)
    XCTAssertEqual(initSeg[avcc + 3], 0x1E)
    XCTAssertEqual(initSeg[avcc + 4], 0xFF)
    XCTAssertEqual(initSeg[avcc + 5], 0xE1)
    XCTAssertEqual((Int(initSeg[avcc + 6]) << 8) | Int(initSeg[avcc + 7]), sps.count)
    XCTAssertEqual(Array(initSeg[(avcc + 8)..<(avcc + 8 + sps.count)]), sps)
    let ppsPos = avcc + 8 + sps.count
    XCTAssertEqual(initSeg[ppsPos], 1)
    XCTAssertEqual((Int(initSeg[ppsPos + 1]) << 8) | Int(initSeg[ppsPos + 2]), pps.count)
    XCTAssertEqual(Array(initSeg[(ppsPos + 3)..<(ppsPos + 3 + pps.count)]), pps)

    guard let avc1Range = text.range(of: "avc1")?.lowerBound else { return XCTFail("avc1 absent") }
    let avc1Pos = text.distance(from: text.startIndex, to: avc1Range)
    XCTAssertEqual((Int(initSeg[avc1Pos + 28]) << 8) | Int(initSeg[avc1Pos + 29]), 640)
    XCTAssertEqual((Int(initSeg[avc1Pos + 30]) << 8) | Int(initSeg[avc1Pos + 31]), 360)
  }

  func testFragmentsMatchAndroidByteForByte() {
    let m = makeMuxer()
    let nal1 = hex("65AABBCC")
    let nal2 = hex("41DDEE")
    let sample1 = START_CODE + nal1 + START_CODE + nal2 // IDR + P (Annex-B)
    let sample2 = START_CODE + hex("41990011")          // P (Annex-B)
    let sample3: [UInt8] = [0, 0, 0, 3, 0x41, 0x22, 0x33] // déjà AVCC

    XCTAssertNil(m.writeSample(sample1, ptsUs: 1_000_000, keyframe: true), "1re image gardée en attente")
    guard let frag1 = m.writeSample(sample2, ptsUs: 1_033_333, keyframe: false) else {
      return XCTFail("fragment 1 attendu")
    }
    XCTAssertEqual(frag1.count, 123)
    XCTAssertEqual(sha256Hex(frag1), "76a2dbc98fcae2c4db67d7794886e32dc75955259948a5ef57f011f3056c91c2")
    XCTAssertEqual(boxType(frag1, 0), "moof")
    XCTAssertEqual(u32(frag1, 0), 100)
    XCTAssertEqual(boxType(frag1, 8), "mfhd")
    XCTAssertEqual(u32(frag1, 20), 1) // sequence
    XCTAssertEqual(boxType(frag1, 24), "traf")
    XCTAssertEqual(boxType(frag1, 32), "tfhd")
    XCTAssertEqual(u32(frag1, 40) & 0xFFFFFF, 0x020000)
    XCTAssertEqual(boxType(frag1, 48), "tfdt")
    XCTAssertEqual(frag1[56], 1)
    XCTAssertEqual(u64(frag1, 60), 90000)
    XCTAssertEqual(boxType(frag1, 68), "trun")
    XCTAssertEqual(u32(frag1, 76) & 0xFFFFFF, 0x000701)
    XCTAssertEqual(u32(frag1, 80), 1)
    XCTAssertEqual(u32(frag1, 84), 108)
    XCTAssertEqual(u32(frag1, 88), 3000)
    XCTAssertEqual(u32(frag1, 92), 15, "taille AVCC : (4+4) + (4+3) octets")
    XCTAssertEqual(u32(frag1, 96), 0x0200_0000)
    XCTAssertEqual(boxType(frag1, 100), "mdat")
    XCTAssertEqual(u32(frag1, 100), 23, "en-tête 8 + 15 octets AVCC")
    XCTAssertEqual(Array(frag1[108...]), hex("00000004") + nal1 + hex("00000003") + nal2)

    guard let frag2 = m.writeSample(sample3, ptsUs: 1_066_666, keyframe: false) else {
      return XCTFail("fragment 2 attendu")
    }
    XCTAssertEqual(frag2.count, 116)
    XCTAssertEqual(sha256Hex(frag2), "80b7a2eb07a30f4c6fffc8997aecf532a05bc3d5bb43369c908a1f6b33cdd8bb")
    XCTAssertEqual(u32(frag2, 20), 2)
    XCTAssertEqual(u64(frag2, 60), 93000)
    XCTAssertEqual(u32(frag2, 88), 3000)
    XCTAssertEqual(u32(frag2, 96), 0x0101_0000)
    XCTAssertEqual(boxType(frag2, 100), "mdat")
    XCTAssertEqual(Array(frag2[108...]), hex("00000004") + hex("41990011"), "NAL seul précédé de sa longueur AVCC")

    guard let frag3 = m.writeSample(sample2, ptsUs: 1_166_666, keyframe: true) else {
      return XCTFail("fragment 3 attendu")
    }
    XCTAssertEqual(frag3.count, 115)
    XCTAssertEqual(sha256Hex(frag3), "0c263349fe1a5cf7cdd346d781bc7fd56ebca0d021cbe97722c24b9d8e53099e")
    XCTAssertEqual(u32(frag3, 20), 3)
    XCTAssertEqual(u64(frag3, 60), 96000)
    XCTAssertEqual(u32(frag3, 88), 9000, "écart de pts réel")
    XCTAssertEqual(u32(frag3, 96), 0x0101_0000)
    XCTAssertEqual(Array(frag3[108...]), sample3, "image déjà AVCC passée telle quelle")

    guard let last = m.flush() else { return XCTFail("flush attendu") }
    XCTAssertEqual(last.count, 116)
    XCTAssertEqual(sha256Hex(last), "ec0308e1c3c0a0f059af0c275b644662180f5f4a51cb508956d1689f5b72d53e")
    XCTAssertEqual(u32(last, 20), 4)
    XCTAssertEqual(u64(last, 60), 105000)
    XCTAssertEqual(u32(last, 88), 9000)
    XCTAssertEqual(u32(last, 96), 0x0200_0000)
    XCTAssertNil(m.flush(), "flush vide → nil")
  }

  func testHighProfileAndCodecConfigVariants() {
    let pps = hex(PPS_HEX)
    let high = hex(SPS_HIGH_HEX)

    let m2 = Fmp4Muxer()
    XCTAssertFalse(m2.setCodecConfig([START_CODE + high + START_CODE + pps, START_CODE + pps]),
                   "pas d'init tant que les dimensions manquent")
    m2.setDimensions(640, 360)
    guard let init2 = m2.initSegment() else { return XCTFail("init attendu après dimensions") }
    XCTAssertEqual(m2.codecShort(), "avc1.640028")

    let s2 = String(bytes: init2, encoding: .isoLatin1) ?? ""
    guard let r = s2.range(of: "avcC")?.lowerBound else { return XCTFail("avcC absent") }
    let a2 = s2.distance(from: s2.startIndex, to: r) + 4
    XCTAssertEqual(init2[a2 + 8 + high.count + 3 + pps.count], 0xFD, "extension chroma 4:2:0")

    let m3 = Fmp4Muxer()
    m3.setDimensions(640, 360)
    XCTAssertTrue(m3.setCodecConfig([START_CODE + high + START_CODE + pps, START_CODE + pps]))
    XCTAssertEqual(m3.codecShort(), "avc1.640028")
  }

  func testResetTimelineAndGuards() {
    let m = makeMuxer()
    let sample1 = START_CODE + hex("65AABBCC") + START_CODE + hex("41DDEE")
    let sample2 = START_CODE + hex("41990011")
    let sample3: [UInt8] = [0, 0, 0, 3, 0x41, 0x22, 0x33]

    XCTAssertNil(m.writeSample(sample1, ptsUs: 1_000_000, keyframe: true))
    XCTAssertNotNil(m.writeSample(sample2, ptsUs: 1_033_333, keyframe: false))

    // requestStreamRestart (nouveau spectateur) : la timeline repart de 0 avec l'init conservé.
    // C'est l'appelant (ScreenEncoder) qui attend l'image clé et rebase les pts à 0.
    m.resetTimeline()
    XCTAssertNotNil(m.initSegment(), "resetTimeline conserve l'init")
    XCTAssertNil(m.writeSample(sample1, ptsUs: 0, keyframe: true))
    guard let frag = m.writeSample(sample2, ptsUs: 33_333, keyframe: false) else {
      return XCTFail("fragment attendu")
    }
    XCTAssertEqual(u32(frag, 20), 1, "séquence repart à 1")
    XCTAssertEqual(u64(frag, 60), 0, "tfdt repart de 0")
    XCTAssertEqual(u32(frag, 88), 3000)

    // reset() : tout est oublié, la séquence repart à 1 avec de nouvelles dimensions.
    m.reset()
    XCTAssertNil(m.initSegment())
    XCTAssertNil(m.writeSample(sample1, ptsUs: 0, keyframe: true))
    m.setNominalFps(30)
    m.setDimensions(1280, 720)
    XCTAssertTrue(m.setCodecConfig([START_CODE + hex(SPS_HEX), START_CODE + hex(PPS_HEX)]))
    XCTAssertNil(m.writeSample(sample3, ptsUs: 500_000, keyframe: true))
    guard let fragA = m.writeSample(sample2, ptsUs: 533_333, keyframe: false) else {
      return XCTFail("fragment attendu après reset")
    }
    XCTAssertEqual(u32(fragA, 20), 1)
    XCTAssertEqual(u64(fragA, 60), 45000)
    guard let init1280 = m.initSegment() else { return XCTFail("init attendu") }
    let s1280 = String(bytes: init1280, encoding: .isoLatin1) ?? ""
    guard let r = s1280.range(of: "avc1")?.lowerBound else { return XCTFail("avc1 absent") }
    let p = s1280.distance(from: s1280.startIndex, to: r)
    XCTAssertEqual((Int(init1280[p + 28]) << 8) | Int(init1280[p + 29]), 1280)
    XCTAssertEqual((Int(init1280[p + 30]) << 8) | Int(init1280[p + 31]), 720)

    // Garde-fous
    let empty = Fmp4Muxer()
    XCTAssertNil(empty.writeSample(sample1, ptsUs: 0, keyframe: true), "writeSample sans init → nil")
    XCTAssertNil(empty.flush(), "flush sans init → nil")
    XCTAssertFalse(empty.setCodecConfig([nil, []]), "setCodecConfig(null, vide) → false")
    empty.setNominalFps(30)
    empty.setDimensions(640, 360)
    let garbage: [UInt8] = [0x12, 0x34, 0x56, 0x78, 0x9A]
    XCTAssertFalse(empty.setCodecConfig([garbage, garbage]), "setCodecConfig(non-H264) → false")
    XCTAssertNil(empty.writeSample([], ptsUs: 0, keyframe: false), "fragment sans donnée ignoré")

    // Dimensions invalides et fps hors bornes ignorés
    let guarded = Fmp4Muxer()
    guarded.setDimensions(0, -4)
    guarded.setNominalFps(0)
    guarded.setNominalFps(240)
    guarded.setDimensions(320, 240)
    XCTAssertTrue(guarded.setCodecConfig([START_CODE + hex(SPS_HEX), START_CODE + hex(PPS_HEX)]))
  }
}

/* ================================================================== */
/* Profiles — valeurs de référence Android                            */
/* ================================================================== */

final class ProfilesTests: XCTestCase {
  private func check(_ name: String, _ sw: Int, _ sh: Int, _ w: Int, _ h: Int, _ fps: Int, _ bitrate: Int, _ level: Int) {
    let s = Profiles.forProfile(name, screenW: sw, screenH: sh)
    XCTAssertEqual(s.width, w, "\(name) \(sw)x\(sh) largeur")
    XCTAssertEqual(s.height, h, "\(name) \(sw)x\(sh) hauteur")
    XCTAssertEqual(s.fps, fps, "\(name) \(sw)x\(sh) i/s")
    XCTAssertEqual(s.bitrateBps, bitrate, "\(name) \(sw)x\(sh) débit")
    XCTAssertEqual(Profiles.avcLevel(s.width, s.height, s.fps), level, "\(name) \(sw)x\(sh) niveau")
  }

  func testProfilesMatchAndroidReference() {
    // iPhone 15/16 (1179x2556) portrait puis paysage
    check("eco", 1179, 2556, 554, 1200, 15, 1_200_000, 0x1F)
    check("balanced", 1179, 2556, 738, 1600, 30, 3_000_000, 0x20)
    check("quality", 1179, 2556, 1080, 2340, 30, 6_000_000, 0x32)
    check("eco", 2556, 1179, 1200, 554, 15, 1_200_000, 0x1F)
    check("balanced", 2556, 1179, 1600, 738, 30, 3_000_000, 0x20)
    check("quality", 2556, 1179, 2400, 1106, 30, 6_000_000, 0x32)
    // iPhone mini / SE (750x1334) : aucun agrandissement
    check("eco", 750, 1334, 674, 1200, 15, 1_200_000, 0x1F)
    check("balanced", 750, 1334, 750, 1334, 30, 3_000_000, 0x20)
    check("quality", 750, 1334, 750, 1334, 30, 6_000_000, 0x20)
    // Dimensions inconnues : 16:9 par défaut
    check("eco", 0, 0, 1200, 674, 15, 1_200_000, 0x1F)
    check("balanced", 0, 0, 1600, 900, 30, 3_000_000, 0x28)
    check("quality", 0, 0, 2400, 1350, 30, 6_000_000, 0x32)
  }

  func testDimensionsAlwaysEvenAndUnknownProfileFallsBack() {
    let names = ["eco", "balanced", "quality"]
    let screens: [(Int, Int)] = [(1179, 2556), (2556, 1179), (1290, 2796), (2796, 1290), (828, 1792),
                                 (1170, 2532), (640, 1136), (1536, 2048), (2048, 1536), (333, 999)]
    for (w, h) in screens {
      for name in names {
        let s = Profiles.forProfile(name, screenW: w, screenH: h)
        XCTAssertEqual(s.width % 2, 0, "\(name) \(w)x\(h) largeur impaire")
        XCTAssertEqual(s.height % 2, 0, "\(name) \(w)x\(h) hauteur impaire")
        XCTAssertLessThanOrEqual(max(s.width, s.height), max(w, h), "\(name) \(w)x\(h) agrandit l'image")
        XCTAssertGreaterThanOrEqual(s.width, 2)
        XCTAssertGreaterThanOrEqual(s.height, 2)
      }
    }
    let fallback = Profiles.forProfile("inconnu", screenW: 1179, screenH: 2556)
    XCTAssertEqual(fallback.name, "balanced")
    XCTAssertEqual(fallback.width, 738)
    XCTAssertEqual(fallback.height, 1600)
  }
}

/* ================================================================== */
/* Protocole, JSON, jeton                                             */
/* ================================================================== */

final class ProtocolTests: XCTestCase {
  private func valid(_ json: String) -> Bool {
    guard let parsed = Json.parse(json) else { return false }
    return ControlProtocol.validate(parsed) == nil
  }

  func testValidMessages() {
    XCTAssertTrue(valid(#"{"t":"hello"}"#))
    XCTAssertTrue(valid(#"{"t":"hello","role":"viewer","screen":[738,1600]}"#))
    XCTAssertTrue(valid(#"{"t":"ping","ts":1730000000123}"#))
    XCTAssertTrue(valid(#"{"t":"profile","name":"eco"}"#))
    XCTAssertTrue(valid(#"{"t":"pointer","id":0,"phase":"down","x":0.5,"y":0.25}"#))
    XCTAssertTrue(valid(#"{"t":"pointer","id":5,"phase":"move","x":0,"y":1,"p":0.75}"#))
    XCTAssertTrue(valid(#"{"t":"pinch","ids":[1,2],"phase":"move","cx":0.5,"cy":0.5,"scale":1.5,"angle":-12.5}"#))
    XCTAssertTrue(valid(#"{"t":"wheel","x":0.2,"y":0.8,"dx":0,"dy":-120}"#))
    XCTAssertTrue(valid(#"{"t":"key","action":"home"}"#))
    XCTAssertTrue(valid(#"{"t":"text","seq":3,"mode":"replace","value":"bonjour"}"#))
    XCTAssertTrue(valid(#"{"t":"control","enabled":true}"#))
    XCTAssertTrue(valid(#"{"t":"control","enabled":false}"#))
  }

  func testInvalidMessages() {
    XCTAssertNotNil(ControlProtocol.validate(Json.parse("[]")!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse("42")!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"role":"viewer"}"#)!), "type manquant")
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"inconnu"}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"profile","name":"ultra"}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"profile"}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"pointer","id":32,"phase":"down","x":0.5,"y":0.5}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"pointer","id":0,"phase":"tap","x":0.5,"y":0.5}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"pointer","id":0,"phase":"down","x":1.5,"y":0.5}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"pointer","id":0,"phase":"move","x":0.5,"y":0.5,"p":-0.1}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"pinch","ids":[3,3],"phase":"down","cx":0.5,"cy":0.5,"scale":1,"angle":0}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"pinch","ids":[1],"phase":"down","cx":0.5,"cy":0.5,"scale":1,"angle":0}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"pinch","ids":[1,2],"phase":"down","cx":0.5,"cy":0.5,"scale":0,"angle":0}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"wheel","x":0.5,"y":0.5,"dx":"haut","dy":0}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"key","action":"menu"}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"text","seq":1,"mode":"replace","value":42}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"text","seq":1,"mode":"effacer","value":"a"}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"ping","ts":"maintenant"}"#)!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"control","enabled":1}"#)!), "nombre refusé comme booléen")
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"control"}"#)!))
    let long = String(repeating: "a", count: ControlProtocol.maxTextLength + 1)
    XCTAssertNotNil(ControlProtocol.validate(Json.parse("{\"t\":\"text\",\"seq\":1,\"mode\":\"replace\",\"value\":\"\(long)\"}")!))
    XCTAssertNotNil(ControlProtocol.validate(Json.parse(#"{"t":"hello","role":"phone"}"#)!), "rôle autre que viewer refusé")
    XCTAssertNil(ControlProtocol.validate(Json.parse(#"{"t":"hello"}"#)!))
    XCTAssertNil(ControlProtocol.validate(Json.parse(#"{"t":"hello","role":"viewer"}"#)!))
  }

  func testJsonHelpers() {
    guard let obj = Json.parse(#"{"a":1,"b":true,"c":"x","d":[1,2]}"#) as? [String: Any] else {
      return XCTFail("objet JSON attendu")
    }
    XCTAssertEqual(Json.lng(obj, "a", -1), 1)
    XCTAssertEqual(Json.bool(obj, "b", false), true)
    XCTAssertEqual(Json.bool(obj, "c", true), true)
    XCTAssertEqual(Json.str(obj, "c"), "x")
    XCTAssertEqual(Json.lng(obj, "absent", 7), 7)
    XCTAssertTrue(Json.isNull(nil))
    XCTAssertTrue(Json.isNull(NSNull()))
    XCTAssertFalse(Json.isNull("x"))
    XCTAssertEqual(Json.stringify(["t": "x", "n": 2]).contains("\"t\":\"x\""), true)
    XCTAssertNil(Json.parse("pas du json"))
  }
}

final class TokenTests: XCTestCase {
  func testGenerateAndValidate() {
    for _ in 0..<50 {
      let t = Token.generate()
      XCTAssertEqual(t.count, Token.length)
      XCTAssertTrue(Token.isValid(t))
      for ch in t { XCTAssertTrue(Token.alphabet.contains(ch)) }
    }
    XCTAssertFalse(Token.isValid(nil))
    XCTAssertFalse(Token.isValid(""))
    XCTAssertFalse(Token.isValid("ABC23"))     // 5 caractères
    XCTAssertFalse(Token.isValid("ABC2345"))   // 7 caractères
    XCTAssertFalse(Token.isValid("ABC23I"))    // I ambiguë exclue
    XCTAssertFalse(Token.isValid("ABC23L"))    // L exclue
    XCTAssertFalse(Token.isValid("ABC23O"))    // O exclue
    XCTAssertFalse(Token.isValid("ABC230"))    // 0 exclu
    XCTAssertFalse(Token.isValid("ABC231"))    // 1 exclu
    XCTAssertFalse(Token.isValid("ABC-23"))    // caractère hors alphabet
    XCTAssertTrue(Token.isValid("ABC234"))
  }

  func testDerivedIsStableAndPrivatePrefixNormalized() {
    let a = Token.derived(fromSeed: "/var/containers/Bundle/Application/UUID/TeslaMirror.app")
    let b = Token.derived(fromSeed: "/var/containers/Bundle/Application/UUID/TeslaMirror.app")
    let c = Token.derived(fromSeed: "/private/var/containers/Bundle/Application/UUID/TeslaMirror.app")
    let d = Token.derived(fromSeed: "/var/containers/Bundle/Application/AUTRE/TeslaMirror.app")
    XCTAssertEqual(a, b)
    XCTAssertEqual(a, c, "même graine avec ou sans /private")
    XCTAssertNotEqual(a, d)
    XCTAssertTrue(Token.isValid(a))
  }
}

/* ================================================================== */
/* Session — miroir seul, controlAvailable = false                    */
/* ================================================================== */

private final class MockVideoViewer: VideoViewer {
  private let lock = NSLock()
  private var open = true
  private var bins: [[UInt8]] = []
  private var closedWith: [(Int, String)] = []

  func isOpen() -> Bool {
    lock.lock(); defer { lock.unlock() }
    return open
  }
  func sendBinary(_ data: [UInt8]) {
    lock.lock(); bins.append(data); lock.unlock()
  }
  func close(_ code: Int, _ reason: String) {
    lock.lock()
    if open { closedWith.append((code, reason)) }
    open = false
    lock.unlock()
  }
  var binaries: [[UInt8]] {
    lock.lock(); defer { lock.unlock() }
    return bins
  }
  var closes: [(Int, String)] {
    lock.lock(); defer { lock.unlock() }
    return closedWith
  }
}

private final class MockControlViewer: ControlViewer {
  private let lock = NSLock()
  private var open = true
  private var msgs: [[String: Any]] = []
  private var closedWith: [(Int, String)] = []

  func isOpen() -> Bool {
    lock.lock(); defer { lock.unlock() }
    return open
  }
  func sendJson(_ msg: [String: Any]) {
    lock.lock(); msgs.append(msg); lock.unlock()
  }
  func close(_ code: Int, _ reason: String) {
    lock.lock()
    if open { closedWith.append((code, reason)) }
    open = false
    lock.unlock()
  }
  var messages: [[String: Any]] {
    lock.lock(); defer { lock.unlock() }
    return msgs
  }
  var closes: [(Int, String)] {
    lock.lock(); defer { lock.unlock() }
    return closedWith
  }
  func last(ofType type: String) -> [String: Any]? {
    return messages.last { ($0["t"] as? String) == type }
  }
  func count(ofType type: String) -> Int {
    return messages.filter { ($0["t"] as? String) == type }.count
  }
}

private final class MockActions: SessionActions {
  private let lock = NSLock()
  private var profiles: [String] = []
  private var viewers: [Bool] = []
  private var tokens: [String] = []

  func onProfileChanged(_ name: String) {
    lock.lock(); profiles.append(name); lock.unlock()
  }
  func onViewerChanged(_ connected: Bool) {
    lock.lock(); viewers.append(connected); lock.unlock()
  }
  func onTokenChanged(_ token: String) {
    lock.lock(); tokens.append(token); lock.unlock()
  }
  var profileNames: [String] { lock.lock(); defer { lock.unlock() }; return profiles }
  var viewerFlags: [Bool] { lock.lock(); defer { lock.unlock() }; return viewers }
  var tokenNames: [String] { lock.lock(); defer { lock.unlock() }; return tokens }
}

final class SessionTests: XCTestCase {
  private let initA: [UInt8] = [1, 2, 3, 4]
  private let initB: [UInt8] = [9, 8, 7, 6, 5]
  private let frag: [UInt8] = [0xAA, 0xBB, 0xCC]

  func testConfigAndStateExposeMirrorOnly() {
    let s = Session(token: "ABC234", profile: "balanced", controlAvailable: false)
    let cfg = s.configJson()
    XCTAssertEqual(cfg["v"] as? Int, 1)
    XCTAssertEqual(cfg["token"] as? String, "ABC234")
    XCTAssertEqual(cfg["transport"] as? String, "mse")
    XCTAssertEqual(cfg["transports"] as? [String], ["mse"])
    XCTAssertEqual(cfg["profiles"] as? [String], ["eco", "balanced", "quality"])
    XCTAssertEqual(cfg["profile"] as? String, "balanced")
    guard let control = cfg["control"] as? [String: Any] else { return XCTFail("control attendu") }
    XCTAssertEqual(control["available"] as? Bool, false)
    XCTAssertEqual(control["enabled"] as? Bool, false)
    guard let app = cfg["app"] as? [String: Any] else { return XCTFail("app attendu") }
    XCTAssertEqual(app["name"] as? String, "TeslaMirror")
    XCTAssertEqual(app["version"] as? String, "0.3.0")
    XCTAssertNotNil(cfg["serverTime"] as? Int64)
    let state = s.stateMessage()
    XCTAssertEqual(state["t"] as? String, "state")
    XCTAssertEqual(state["status"] as? String, "waiting")
    XCTAssertEqual(state["control"] as? Bool, false)
    XCTAssertFalse(s.controlEnabled())
    XCTAssertFalse(s.isControlAvailable())
    XCTAssertFalse(s.videoConnected())

    let custom = Session(token: nil, profile: "inconnu", controlAvailable: false)
    XCTAssertTrue(Token.isValid(custom.currentToken()))
    XCTAssertEqual(custom.currentProfile(), "balanced")
  }

  func testVideoFlowTimelineAndViewerReplacement() {
    let s = Session(token: "ABC234", profile: "balanced", controlAvailable: false)
    let actions = MockActions()
    s.actions = actions

    s.updateVideoFormat(init: initA, mime: "video/mp4; codecs=\"avc1.42C01E\"", width: 738, height: 1600, rotationDeg: 0)
    XCTAssertEqual(s.currentStatus(), "waiting")

    let v1 = MockVideoViewer()
    s.attachVideo(v1)
    XCTAssertEqual(v1.binaries.first, initA, "l'init est envoyé dès la connexion")
    XCTAssertEqual(s.currentStatus(), "capturing")
    // updateVideoFormat (format changé) a signalé un changement de spectateur, puis la connexion.
    XCTAssertEqual(actions.viewerFlags, [false, true])

    s.pushFragment(frag, sequence: 1, keyframe: true, frames: 1)
    XCTAssertEqual(v1.binaries.count, 2)
    XCTAssertEqual(v1.binaries.last, frag)
    XCTAssertEqual(s.currentStatus(), "streaming")
    XCTAssertEqual(s.statsViewersValue(), 0, "stats figées entre deux ticks")
    s.tickStats()
    XCTAssertEqual(s.statsViewersValue(), 1)
    XCTAssertEqual(s.statsFpsValue(), 1)
    XCTAssertEqual(s.statsBitrateValue(), Int64(frag.count * 8))
    s.tickStats()
    XCTAssertEqual(s.statsFpsValue(), 0, "fenêtre remise à zéro")

    // Nouveau spectateur : l'ancien est fermé (4001) et reçoit l'init en premier.
    let v2 = MockVideoViewer()
    s.attachVideo(v2)
    XCTAssertEqual(v1.closes.count, 1)
    XCTAssertEqual(v1.closes.first?.0, 4001)
    XCTAssertEqual(v2.binaries.first, initA)
    s.pushFragment(frag, sequence: 2, keyframe: false, frames: 1)
    XCTAssertEqual(v1.binaries.count, 2, "l'ancien spectateur ne reçoit plus rien")
    XCTAssertEqual(v2.binaries.count, 2)
    XCTAssertEqual(actions.viewerFlags, [false, true, true])

    // Changement de format : init envoyé au spectateur connecté, config mise à jour.
    s.updateVideoFormat(init: initB, mime: "video/mp4; codecs=\"avc1.640028\"", width: 1080, height: 2340, rotationDeg: 0)
    XCTAssertEqual(v2.binaries.last, initB)
    let cfg = s.configJson()
    XCTAssertEqual(cfg["codec"] as? String, "video/mp4; codecs=\"avc1.640028\"")
    guard let phone = cfg["phone"] as? [String: Any] else { return XCTFail("phone attendu") }
    XCTAssertEqual(phone["w"] as? Int, 1080)
    XCTAssertEqual(phone["h"] as? Int, 2340)
    XCTAssertEqual(actions.viewerFlags, [false, true, true, true])

    // Pause : les fragments sont ignorés ; reprise.
    s.setPaused(true)
    XCTAssertEqual(s.currentStatus(), "paused")
    s.pushFragment([0x01, 0x02], sequence: 3, keyframe: false, frames: 1)
    XCTAssertEqual(v2.binaries.count, 3, "fragment ignoré en pause")
    s.setPaused(false)
    XCTAssertEqual(s.currentStatus(), "streaming")

    // Déconnexion du spectateur courant.
    s.detachVideo(v2)
    XCTAssertEqual(s.currentStatus(), "waiting")
    XCTAssertEqual(actions.viewerFlags, [false, true, true, true, false])
    s.pushFragment(frag, sequence: 4, keyframe: false, frames: 1)
    XCTAssertEqual(v2.binaries.count, 3)
    // Un détachement d'un spectateur qui n'est plus courant est ignoré.
    let v3 = MockVideoViewer()
    s.attachVideo(v3)
    s.detachVideo(v2)
    XCTAssertTrue(s.videoConnected())
  }

  func testControlChannelDeniesControlAndHandlesProfilePingHello() {
    let s = Session(token: "ABC234", profile: "balanced", controlAvailable: false)
    let actions = MockActions()
    s.actions = actions
    s.updateVideoFormat(init: initA, mime: "video/mp4; codecs=\"avc1.42C01E\"", width: 738, height: 1600, rotationDeg: 0)

    let c1 = MockControlViewer()
    let h = s.attachControl(c1)

    s.handleControl(h, #"{"t":"hello","role":"viewer","screen":[738,1600]}"#)
    let state = c1.last(ofType: "state")
    XCTAssertEqual(state?["status"] as? String, "waiting")
    XCTAssertEqual(state?["control"] as? Bool, false)
    XCTAssertEqual((state?["phone"] as? [String: Any])?["h"] as? Int, 1600)

    let ts: Int64 = 1_730_000_000_123
    s.handleControl(h, "{\"t\":\"ping\",\"ts\":\(ts)}")
    let pong = c1.last(ofType: "pong")
    XCTAssertEqual((pong?["ts"] as? NSNumber)?.int64Value, ts)
    XCTAssertNotNil((pong?["serverTs"] as? NSNumber)?.int64Value)

    // Toute commande de contrôle est refusée : deny + toast (anti-spam 800 ms).
    s.handleControl(h, #"{"t":"pointer","id":0,"phase":"down","x":0.5,"y":0.5}"#)
    XCTAssertEqual(c1.count(ofType: "toast"), 1)
    XCTAssertEqual((c1.last(ofType: "toast")?["level"] as? String), "warn")
    s.handleControl(h, #"{"t":"pointer","id":0,"phase":"up","x":0.5,"y":0.5}"#)
    XCTAssertEqual(c1.count(ofType: "toast"), 1, "pas de second toast dans les 800 ms")
    s.handleControl(h, #"{"t":"key","action":"home"}"#)
    s.handleControl(h, #"{"t":"control","enabled":true}"#)
    s.handleControl(h, #"{"t":"wheel","x":0.5,"y":0.5,"dx":0,"dy":10}"#)
    s.handleControl(h, #"{"t":"control","enabled":false}"#)
    XCTAssertEqual(c1.count(ofType: "state"), 2, "control:false renvoie l'état")
    let counters = (s.snapshot()["counters"] as? [String: Int64]) ?? [:]
    XCTAssertEqual(counters["denied"], 5, "pointer x2, key, control:true, wheel (control:false n'est pas refusé)")
    XCTAssertFalse(s.controlEnabled(), "le contrôle reste désactivé")

    // Profil : action, état diffusé, toast, journal.
    let before = s.journalSize()
    s.handleControl(h, #"{"t":"profile","name":"eco"}"#)
    XCTAssertEqual(actions.profileNames, ["eco"])
    XCTAssertEqual(s.currentProfile(), "eco")
    XCTAssertEqual(c1.last(ofType: "state")?["profile"] as? String, "eco")
    XCTAssertEqual(c1.last(ofType: "toast")?["level"] as? String, "info")
    XCTAssertEqual(s.journalSize(), before + 1)
    s.handleControl(h, #"{"t":"profile","name":"eco"}"#)
    XCTAssertEqual(actions.profileNames, ["eco"], "profil inchangé : pas d'action")
    XCTAssertEqual(s.journalSize(), before + 1)
    s.handleControl(h, #"{"t":"profile","name":"turbo"}"#)
    XCTAssertEqual(s.currentProfile(), "eco")
    XCTAssertEqual(s.journalSize(), before + 2, "seul le message invalide (profil turbo) est journalisé")

    // Messages invalides : comptés, sans effet.
    s.handleControl(h, "pas du json")
    s.handleControl(h, #"{"t":"inconnu"}"#)
    let counters2 = (s.snapshot()["counters"] as? [String: Int64]) ?? [:]
    XCTAssertEqual(counters2["invalid"], 3, "profil invalide + json invalide + type inconnu")

    // Limitation de débit : au-delà de rateLimit messages par seconde, ignorés.
    let limited = Session(token: "ABC234", profile: "balanced", controlAvailable: false, rateLimit: 3)
    let c2 = MockControlViewer()
    let h2 = limited.attachControl(c2)
    for _ in 0..<6 { limited.handleControl(h2, #"{"t":"ping","ts":1}"#) }
    XCTAssertEqual(c2.count(ofType: "pong"), 3)
    let lc = (limited.snapshot()["counters"] as? [String: Int64]) ?? [:]
    XCTAssertEqual(lc["rateLimited"], 3)

    // Nouveau canal de contrôle : l'ancien est fermé (4001).
    let c3 = MockControlViewer()
    let h3 = limited.attachControl(c3)
    XCTAssertEqual(c2.closes.first?.0, 4001)
    limited.detachControl(h3)
    limited.handleControl(h3, #"{"t":"ping","ts":2}"#)
    XCTAssertEqual(c3.count(ofType: "pong"), 0, "handle détaché : ignoré")
    s.detachControl(h)
    XCTAssertEqual(c1.closes.count, 0, "detachControl ne ferme pas le socket")
  }

  func testSetProfileRotateTokenAndShutdown() {
    let s = Session(token: "ABC234", profile: "balanced", controlAvailable: false)
    let actions = MockActions()
    s.actions = actions
    s.updateVideoFormat(init: initA, mime: "video/mp4; codecs=\"avc1.42C01E\"", width: 738, height: 1600, rotationDeg: 0)

    s.setProfile("quality", source: "phone")
    XCTAssertEqual(s.currentProfile(), "quality")
    XCTAssertEqual(actions.profileNames, ["quality"])
    s.setProfile("quality", source: "phone")
    XCTAssertEqual(actions.profileNames, ["quality"], "même profil : aucune action")
    s.setProfile("bidon", source: "phone")
    XCTAssertEqual(s.currentProfile(), "quality")

    let v = MockVideoViewer()
    let c = MockControlViewer()
    s.attachVideo(v)
    let h = s.attachControl(c)
    _ = h

    let next = s.rotateToken("NEW234")
    XCTAssertEqual(next, "NEW234")
    XCTAssertEqual(s.currentToken(), "NEW234")
    XCTAssertEqual(v.closes.first?.0, 1001)
    XCTAssertEqual(c.closes.first?.0, 1001)
    XCTAssertEqual(actions.tokenNames, ["NEW234"])
    XCTAssertTrue(s.isPaused())
    XCTAssertEqual(s.currentStatus(), "paused")
    XCTAssertFalse(s.videoConnected())
    // Un jeton généré au hasard reste valide.
    let random = s.rotateToken(nil)
    XCTAssertTrue(Token.isValid(random))
    s.detachControl(h)

    s.shutdown()
    XCTAssertEqual(s.currentStatus(), "stopped")
    XCTAssertTrue(s.isPaused())

    // debugState : journal depuis un index et état complet.
    let dbg = s.debugState(since: 0)
    XCTAssertEqual(dbg["ok"] as? Bool, true)
    XCTAssertEqual(dbg["journalFrom"] as? Int, 0)
    XCTAssertNotNil(dbg["journal"] as? [[String: Any]])
    XCTAssertNotNil(dbg["state"] as? [String: Any])
    let dbgEnd = s.debugState(since: 9999)
    XCTAssertEqual(dbgEnd["journalFrom"] as? Int, s.journalSize())

    // Le ticker de statistiques démarre et s'arrête sans erreur.
    let ticked = Session(token: "ABC234", profile: "balanced", controlAvailable: false)
    ticked.startTicker()
    ticked.startTicker() // idempotent
    ticked.shutdown()
  }
}

/* ================================================================== */
/* WebSocket, serveur, pages                                          */
/* ================================================================== */

final class ServerHelpersTests: XCTestCase {
  func testAcceptKeyRFC6455Example() {
    // Exemple de la RFC 6455 §1.3
    XCTAssertEqual(WsConnection.acceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
  }

  func testSessionPaths() {
    let a = LocalServer.sessionPath("/t/ABC234")
    XCTAssertEqual(a?.token, "ABC234")
    XCTAssertEqual(a?.rest, "")
    let b = LocalServer.sessionPath("/t/ABC234/")
    XCTAssertEqual(b?.token, "ABC234")
    XCTAssertEqual(b?.rest, "/")
    let c = LocalServer.sessionPath("/t/ABC234/viewer.js")
    XCTAssertEqual(c?.token, "ABC234")
    XCTAssertEqual(c?.rest, "/viewer.js")
    let d = LocalServer.sessionPath("/t/ABC234/config?x=1")
    XCTAssertEqual(d?.rest, "/config?x=1")
    XCTAssertNil(LocalServer.sessionPath("/"))
    XCTAssertNil(LocalServer.sessionPath("/health"))
    XCTAssertNil(LocalServer.sessionPath("/t/"))
    XCTAssertNil(LocalServer.sessionPath("/t/AB-C2/viewer.js"))
    // Jeton de longueur quelconque côté routage (comme le motif Android) : la comparaison
    // au jeton courant se charge ensuite du refus (page « Session expirée »).
    XCTAssertEqual(LocalServer.sessionPath("/t/ABC234x")?.token, "ABC234x")
    XCTAssertNil(LocalServer.sessionPath("/autre/ABC234/"))
  }

  func testWsTargets() {
    XCTAssertEqual(LocalServer.wsTarget("/t/ABC234/signal")?.kind, "signal")
    XCTAssertEqual(LocalServer.wsTarget("/t/ABC234/signal")?.token, "ABC234")
    XCTAssertEqual(LocalServer.wsTarget("/t/ABC234/control")?.kind, "control")
    XCTAssertNil(LocalServer.wsTarget("/t/ABC234/autre"))
    XCTAssertNil(LocalServer.wsTarget("/t/ABC234/signal/"))
    XCTAssertNil(LocalServer.wsTarget("/t/ABC234"))
    XCTAssertNil(LocalServer.wsTarget("/health"))
    XCTAssertNil(LocalServer.wsTarget("/t/AB-C234/signal"))
  }

  func testExpiredPageSanitizesToken() {
    let page = LocalServer.expiredPage("<script>alert(1)</script>ABC234")
    XCTAssertTrue(page.contains("Session expirée"))
    XCTAssertFalse(page.contains("<script>"))
    // Seuls les caractères alphanumériques sont conservés, tronqués à 12.
    XCTAssertTrue(page.contains("<code>scriptalert1</code>"))
    XCTAssertFalse(page.contains("scriptalert1s"))
    let long = LocalServer.expiredPage("ABCDEFGHIJKLMNOPQRSTUVWXYZ")
    XCTAssertTrue(long.contains("ABCDEFGHIJKL"))
    XCTAssertFalse(long.contains("ABCDEFGHIJKLM"))
    XCTAssertFalse(LocalServer.expiredPage(nil).isEmpty)
  }

  func testCspMatchesAndroid() {
    XCTAssertTrue(LocalServer.cspViewer.contains("default-src 'self'"))
    XCTAssertTrue(LocalServer.cspViewer.contains("connect-src 'self' ws: wss:"))
    XCTAssertTrue(LocalServer.cspViewer.contains("frame-ancestors 'none'"))
    XCTAssertTrue(LocalServer.cspPlain.contains("default-src 'none'"))
  }

  func testExpiredPageIsSelfContained() {
    let page = LocalServer.expiredPage("ABC234")
    XCTAssertTrue(page.hasPrefix("<!doctype html>"))
    XCTAssertTrue(page.contains("http") == false, "aucune ressource externe")
  }
}
