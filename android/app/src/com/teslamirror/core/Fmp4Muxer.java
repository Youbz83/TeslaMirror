package com.teslamirror.core;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Muxeur fMP4 minimal pour un flux H.264 live (SPEC §6.2 / §7.1) :
 *   - segment d'initialisation ftyp + moov (avcC construit depuis SPS/PPS) ;
 *   - un fragment moof + mdat par image, tfdt et mfhd continus.
 *
 * Entrée : les tampons de sortie de MediaCodec, en Annex-B (start codes) ou
 * déjà en AVCC (longueur sur 4 octets). Sortie : un tableau d'octets par
 * fragment, prêt à être envoyé tel quel sur le WebSocket /signal.
 *
 * Une image est gardée en attente une image (durée = écart de pts réel
 * jusqu'à l'image suivante) pour que la timeline MSE reste continue même si
 * les horodatages de l'encodeur varient. flush() émet la dernière image.
 */
public final class Fmp4Muxer {
  public static final int TIMESCALE = 90000;
  private static final int TRACK_ID = 1;
  private static final long MOVIE_TIMESCALE = 1000L;

  private byte[] sps;
  private byte[] pps;
  private int width;
  private int height;
  private byte[] init;
  private String mime = "video/mp4; codecs=\"avc1.42E01E\"";
  private int nominalFps = 30;
  private long sequence;
  private long lastDuration;
  private byte[] pendingData;
  private long pendingPts;
  private boolean pendingKey;

  /* ================================================================ */
  /* Configuration (SPS / PPS / dimensions)                           */
  /* ================================================================ */

  /**
   * Fournit les tampons de configuration du codec (csd-0, csd-1, …).
   * Retourne true dès que SPS et PPS sont connus et que le segment d'init est prêt.
   */
  public boolean setCodecConfig(byte[]... parts) {
    for (byte[] part : parts) {
      if (part == null || part.length == 0) continue;
      List<byte[]> nals = parseNals(part);
      if (nals == null) continue;
      for (byte[] nal : nals) {
        int type = nal[0] & 0x1F;
        if (type == 7 && nal.length >= 4 && sps == null) sps = nal.clone();
        else if (type == 8 && nal.length >= 1 && pps == null) pps = nal.clone();
      }
    }
    if (sps != null && pps != null && width > 0 && height > 0) {
      buildInit();
      return true;
    }
    return false;
  }

  /** Dimensions de la vidéo (appelées avant setCodecConfig ou juste après). */
  public void setDimensions(int width, int height) {
    if (width <= 0 || height <= 0) return;
    this.width = width;
    this.height = height;
    if (sps != null && pps != null && init == null) buildInit();
  }

  public void setNominalFps(int fps) {
    if (fps > 0 && fps <= 120) {
      nominalFps = fps;
      lastDuration = Math.max(1, TIMESCALE / fps);
    }
  }

  public byte[] initSegment() { return init; }
  public String mime() { return mime; }
  public int width() { return width; }
  public int height() { return height; }
  /** Codec court (« avc1.42C01E ») déduit du SPS, ou null. */
  public String codecShort() {
    if (sps == null) return null;
    return String.format("avc1.%02X%02X%02X", sps[1] & 0xFF, sps[2] & 0xFF, sps[3] & 0xFF);
  }

  /** Réinitialise séquence et horodatages (nouvel encodeur / nouvelle session). */
  public void resetTimeline() {
    sequence = 0;
    lastDuration = Math.max(1, TIMESCALE / nominalFps);
    pendingData = null;
    pendingKey = false;
    pendingPts = 0;
  }

  /** Nouvelle configuration complète (changement de résolution ou de codec). */
  public void reset() {
    sps = null;
    pps = null;
    init = null;
    width = 0;
    height = 0;
    resetTimeline();
  }

  /* ================================================================ */
  /* Images                                                           */
  /* ================================================================ */

  /**
   * Présente une image encodée (pts en microsecondes, drapeau clé).
   * Retourne le fragment de l'image précédente (ou null pour la première).
   */
  public byte[] writeSample(byte[] data, long ptsUs, boolean keyframe) {
    if (init == null || data == null || data.length == 0) return null;
    byte[] avcc = toAvcc(data);
    if (avcc == null || avcc.length == 0) return null;
    long ptsTicks = Math.max(0L, Math.round(ptsUs * (double) TIMESCALE / 1_000_000.0));
    byte[] out = null;
    if (pendingData != null) {
      long delta = ptsTicks - pendingPts;
      long duration;
      if (delta > 0) {
        duration = Math.min(delta, TIMESCALE);
        lastDuration = duration;
      } else {
        duration = lastDuration;
      }
      out = buildFragment(pendingData, pendingPts, duration, pendingKey);
    }
    pendingData = avcc;
    pendingPts = ptsTicks;
    pendingKey = keyframe;
    return out;
  }

  /** Émet la dernière image en attente (fin de flux, arrêt, pause). */
  public byte[] flush() {
    if (pendingData == null || init == null) return null;
    byte[] out = buildFragment(pendingData, pendingPts, lastDuration, pendingKey);
    pendingData = null;
    return out;
  }

  /* ================================================================ */
  /* Conversion Annex-B → AVCC                                        */
  /* ================================================================ */

  /** Découpe un tampon en NAL unités : Annex-B si des start codes sont présents, sinon AVCC. */
  static List<byte[]> parseNals(byte[] data) {
    List<byte[]> annex = splitAnnexB(data);
    if (annex != null) return annex;
    // AVCC : suite [longueur 4 octets][NAL]
    if (data.length >= 5) {
      List<byte[]> out = new ArrayList<>();
      int off = 0;
      while (off + 4 <= data.length) {
        long len = ((long) (data[off] & 0xFF) << 24) | ((data[off + 1] & 0xFF) << 16)
            | ((data[off + 2] & 0xFF) << 8) | (data[off + 3] & 0xFF);
        if (len <= 0 || off + 4 + len > data.length) { out.clear(); break; }
        out.add(Arrays.copyOfRange(data, off + 4, off + 4 + (int) len));
        off += 4 + (int) len;
      }
      if (!out.isEmpty() && off == data.length) return out;
    }
    return null;
  }

  private static int indexOfStartCode(byte[] d, int from) {
    for (int i = Math.max(0, from); i + 2 < d.length; i++) {
      if (d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 1) return i;
    }
    return -1;
  }

  private static List<byte[]> splitAnnexB(byte[] d) {
    int first = indexOfStartCode(d, 0);
    if (first < 0) return null;
    List<byte[]> out = new ArrayList<>();
    int start = first + 3;
    for (;;) {
      int next = indexOfStartCode(d, start);
      int end = next >= 0 ? next : d.length;
      while (end > start && d[end - 1] == 0) end--; // zéros de fin / préfixe 4 octets
      if (end > start) out.add(Arrays.copyOfRange(d, start, end));
      if (next < 0) break;
      start = next + 3;
    }
    return out.isEmpty() ? null : out;
  }

  private static byte[] toAvcc(byte[] data) {
    int first = indexOfStartCode(data, 0);
    if (first < 0) {
      // Déjà AVCC : vérification légère de cohérence
      List<byte[]> nals = parseNals(data);
      return (nals == null || nals.isEmpty()) ? null : data;
    }
    List<byte[]> nals = splitAnnexB(data);
    if (nals == null) return null;
    int total = 0;
    for (byte[] nal : nals) total += 4 + nal.length;
    ByteArrayOutputStream o = new ByteArrayOutputStream(total);
    for (byte[] nal : nals) {
      u32(o, nal.length);
      o.write(nal, 0, nal.length);
    }
    return o.toByteArray();
  }

  /* ================================================================ */
  /* Construction des boîtes                                          */
  /* ================================================================ */

  private void buildInit() {
    byte[] ftyp = box("ftyp", ascii("isom"), u32(0x00000200L), ascii("isom"), ascii("iso6"), ascii("mp41"));

    byte[] mvhd = fullBox("mvhd", 0, 0, concat(
        u32(0), u32(0), u32(MOVIE_TIMESCALE), u32(0),
        u32(0x00010000L),                          // rate 1.0 (16.16)
        u16(0x0100),                               // volume 1.0 (8.8)
        new byte[10],                              // reserved (2 + 2×4)
        matrix(),
        new byte[24],
        u32(2)));

    byte[] tkhd = fullBox("tkhd", 0, 3, concat(
        u32(0), u32(0), u32(TRACK_ID), u32(0), u32(0),
        new byte[8],
        u16(0), u16(0), u16(0), u16(0),
        matrix(),
        u32(((long) width) << 16), u32(((long) height) << 16)));

    // mdhd v0 : création, modification, timescale, durée, langue « und », pre_defined
    byte[] mdhd = fullBox("mdhd", 0, 0, concat(
        u32(0), u32(0), u32(TIMESCALE), u32(0), u16(0x55C4), u16(0)));

    byte[] hdlr = fullBox("hdlr", 0, 0, concat(
        u32(0), ascii("vide"), new byte[12], ascii("VideoHandler"), new byte[] { 0 }));

    byte[] vmhd = fullBox("vmhd", 0, 1, concat(u16(0), u16(0), u16(0), u16(0)));
    byte[] url = fullBox("url ", 0, 1);
    byte[] dref = fullBox("dref", 0, 0, concat(u32(1), url));
    byte[] dinf = box("dinf", dref);

    byte[] avcC = buildAvcC();
    byte[] pasp = box("pasp", u32(1), u32(1));
    byte[] avc1Body = concat(
        new byte[6], u16(1),                     // reserved + data_reference_index
        u16(0), u16(0), new byte[12],            // pre_defined, reserved, pre_defined[3]
        u16(width), u16(height),
        u32(0x00480000L), u32(0x00480000L),      // 72 dpi
        new byte[4], u16(1),                     // reserved, frame_count
        new byte[32],                            // compressorname
        u16(0x0018), u16(0xFFFF));               // depth, pre_defined = -1
    byte[] avc1 = box("avc1", concat(avc1Body, avcC, pasp));
    byte[] stsd = fullBox("stsd", 0, 0, concat(u32(1), avc1));
    byte[] stts = fullBox("stts", 0, 0, u32(0));
    byte[] stsc = fullBox("stsc", 0, 0, u32(0));
    byte[] stsz = fullBox("stsz", 0, 0, concat(u32(0), u32(0)));
    byte[] stco = fullBox("stco", 0, 0, u32(0));
    byte[] stbl = box("stbl", stsd, stts, stsc, stsz, stco);
    byte[] minf = box("minf", vmhd, dinf, stbl);
    byte[] mdia = box("mdia", mdhd, hdlr, minf);
    byte[] trak = box("trak", tkhd, mdia);
    byte[] trex = fullBox("trex", 0, 0, concat(u32(TRACK_ID), u32(1), u32(0), u32(0), u32(0)));
    byte[] mvex = box("mvex", trex);
    byte[] moov = box("moov", mvhd, trak, mvex);

    init = concat(ftyp, moov);
    mime = "video/mp4; codecs=\"" + codecShort() + "\"";
  }

  private byte[] buildAvcC() {
    ByteArrayOutputStream o = new ByteArrayOutputStream();
    u8(o, 1);
    u8(o, sps[1] & 0xFF);
    u8(o, sps[2] & 0xFF);
    u8(o, sps[3] & 0xFF);
    u8(o, 0xFF);                                  // lengthSizeMinusOne = 3
    u8(o, 0xE1);                                  // numOfSequenceParameterSets = 1
    u16(o, sps.length);
    o.write(sps, 0, sps.length);
    u8(o, 1);                                     // numOfPictureParameterSets
    u16(o, pps.length);
    o.write(pps, 0, pps.length);
    int profile = sps[1] & 0xFF;
    if (profile == 100 || profile == 110 || profile == 122 || profile == 144) {
      u8(o, 0xFC | 1);                            // chroma_format_idc = 4:2:0
      u8(o, 0xF8);                                // bit_depth_luma_minus8 = 0
      u8(o, 0xF8);                                // bit_depth_chroma_minus8 = 0
      u8(o, 0);                                   // numOfSequenceParameterSetExt
    }
    return box("avcC", o.toByteArray());
  }

  private byte[] buildFragment(byte[] sample, long ptsTicks, long duration, boolean key) {
    sequence++;
    byte[] mfhd = fullBox("mfhd", 0, 0, u32(sequence & 0xFFFFFFFFL));
    byte[] tfhd = fullBox("tfhd", 0, 0x020000, u32(TRACK_ID)); // default-base-is-moof
    byte[] tfdt = fullBox("tfdt", 1, 0, u64(ptsTicks));

    long sampleFlags = key ? 0x02000000L : 0x01010000L;
    byte[] trun = buildTrun(0, duration, sample.length, sampleFlags);
    int moofSize = box("moof", mfhd, box("traf", tfhd, tfdt, trun)).length;
    long dataOffset = moofSize + 8L;              // le mdat suit immédiatement le moof
    trun = buildTrun(dataOffset, duration, sample.length, sampleFlags);
    byte[] moof = box("moof", mfhd, box("traf", tfhd, tfdt, trun));
    byte[] mdat = box("mdat", sample);
    return concat(moof, mdat);
  }

  private static byte[] buildTrun(long dataOffset, long duration, int size, long sampleFlags) {
    // flags : data-offset(0x1) + durée(0x100) + taille(0x200) + drapeaux(0x400)
    return fullBox("trun", 0, 0x000701, concat(
        u32(1), u32(dataOffset & 0xFFFFFFFFL), u32(duration & 0xFFFFFFFFL),
        u32(size & 0xFFFFFFFFL), u32(sampleFlags & 0xFFFFFFFFL)));
  }

  private static byte[] matrix() {
    return concat(u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0),
        u32(0), u32(0), u32(0x40000000));
  }

  /* ================================================================ */
  /* Outils binaires                                                  */
  /* ================================================================ */

  private static void u8(ByteArrayOutputStream o, int v) { o.write(v & 0xFF); }

  private static void u16(ByteArrayOutputStream o, int v) {
    o.write((v >>> 8) & 0xFF);
    o.write(v & 0xFF);
  }

  private static void u32(ByteArrayOutputStream o, long v) {
    o.write((int) ((v >>> 24) & 0xFF));
    o.write((int) ((v >>> 16) & 0xFF));
    o.write((int) ((v >>> 8) & 0xFF));
    o.write((int) (v & 0xFF));
  }

  private static void u64(ByteArrayOutputStream o, long v) {
    u32(o, v >>> 32);
    u32(o, v & 0xFFFFFFFFL);
  }

  private static byte[] ascii(String s) {
    byte[] b = new byte[s.length()];
    for (int i = 0; i < s.length(); i++) b[i] = (byte) s.charAt(i);
    return b;
  }

  private static byte[] u16(int v) {
    ByteArrayOutputStream o = new ByteArrayOutputStream(2);
    u16(o, v);
    return o.toByteArray();
  }

  private static byte[] u32(long v) {
    ByteArrayOutputStream o = new ByteArrayOutputStream(4);
    u32(o, v);
    return o.toByteArray();
  }

  private static byte[] u64(long v) {
    ByteArrayOutputStream o = new ByteArrayOutputStream(8);
    u64(o, v);
    return o.toByteArray();
  }

  private static byte[] concat(byte[]... parts) {
    int total = 0;
    for (byte[] p : parts) total += p.length;
    ByteArrayOutputStream o = new ByteArrayOutputStream(total);
    for (byte[] p : parts) o.write(p, 0, p.length);
    return o.toByteArray();
  }

  private static byte[] box(String type, byte[]... payload) {
    byte[] body = concat(payload);
    ByteArrayOutputStream o = new ByteArrayOutputStream(8 + body.length);
    u32(o, 8L + body.length);
    o.write(ascii(type), 0, 4);
    o.write(body, 0, body.length);
    return o.toByteArray();
  }

  private static byte[] fullBox(String type, int version, int flags, byte[]... payload) {
    ByteArrayOutputStream h = new ByteArrayOutputStream(4);
    u8(h, version);
    u8(h, (flags >>> 16) & 0xFF);
    u8(h, (flags >>> 8) & 0xFF);
    u8(h, flags & 0xFF);
    byte[] rest = concat(payload);
    return box(type, concat(h.toByteArray(), rest));
  }
}
