package com.teslamirror.core;

/**
 * Paramètres d'encodage par profil de qualité (SPEC §6.8) :
 *   eco      : grand côté 1200 px, 15 i/s, 1,2 Mbit/s
 *   balanced : grand côté 1600 px, 30 i/s, 3,0 Mbit/s (défaut)
 *   quality  : grand côté 2400 px, 30 i/s, 6,0 Mbit/s ; en portrait, largeur plafonnée à 1080 px
 *
 * Les dimensions sont calculées à partir de l'écran dans son orientation courante, sans
 * agrandissement (un écran plus petit que la cible garde sa résolution native) et arrondies
 * à des nombres pairs (exigence H.264).
 */
public final class Profiles {
  private Profiles() {}

  public static final class Spec {
    public final String name;
    public final int width;
    public final int height;
    public final int fps;
    public final int bitrateBps;

    Spec(String name, int width, int height, int fps, int bitrateBps) {
      this.name = name;
      this.width = width;
      this.height = height;
      this.fps = fps;
      this.bitrateBps = bitrateBps;
    }

    public long macroblocksPerSecond() {
      long mbW = (width + 15) / 16;
      long mbH = (height + 15) / 16;
      return mbW * mbH * fps;
    }

    public long frameSizeMacroblocks() {
      return ((long) (width + 15) / 16) * ((height + 15) / 16);
    }

    @Override public String toString() {
      return name + " " + width + "x" + height + "@" + fps + " " + (bitrateBps / 1000) + " kbit/s";
    }
  }

  public static Spec forProfile(String name, int screenW, int screenH) {
    String p = Protocol.isProfile(name) ? name : "balanced";
    int targetLong;
    int fps;
    int bitrate;
    if ("eco".equals(p)) {
      targetLong = 1200; fps = 15; bitrate = 1_200_000;
    } else if ("quality".equals(p)) {
      targetLong = 2400; fps = 30; bitrate = 6_000_000;
    } else {
      targetLong = 1600; fps = 30; bitrate = 3_000_000;
    }
    if (screenW <= 0 || screenH <= 0) {
      // Dimensions inconnues : cible par défaut en 16:9.
      int w = targetLong;
      int h = ((targetLong * 9 / 16) & ~1);
      return new Spec(p, w, h, fps, bitrate);
    }
    int longSide = Math.max(screenW, screenH);
    double scale = Math.min(1.0, (double) targetLong / longSide);
    boolean portrait = screenH > screenW;
    if ("quality".equals(p) && portrait) {
      // Plafond de 1080 px de large en portrait.
      double cap = 1080.0 / screenW;
      if (scale > cap) scale = cap;
    }
    int w = Math.max(2, (int) Math.round(screenW * scale)) & ~1;
    int h = Math.max(2, (int) Math.round(screenH * scale)) & ~1;
    return new Spec(p, w, h, fps, bitrate);
  }

  /**
   * Niveau H.264 minimal (table 3.1 à 5.2, valeur d'octet du niveau) pour la résolution
   * et la cadence demandées : macroblocs/seconde et taille d'image maximale.
   */
  public static int avcLevel(int width, int height, int fps) {
    long mbW = (width + 15) / 16;
    long mbH = (height + 15) / 16;
    long frameSize = mbW * mbH;
    long mbps = frameSize * fps;
    int[][] table = {
        { 0x1F, 108000, 3600 },   // 3.1
        { 0x20, 216000, 5120 },   // 3.2
        { 0x28, 245760, 8192 },   // 4.0
        { 0x2A, 522240, 8704 },   // 4.2
        { 0x32, 589824, 22080 },  // 5.0
        { 0x33, 983040, 36864 },  // 5.1
    };
    for (int[] row : table) {
      if (mbps <= row[1] && frameSize <= row[2]) return row[0];
    }
    return 0x34; // 5.2
  }
}
