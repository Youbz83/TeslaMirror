package com.teslamirror.test;

import com.teslamirror.core.Fmp4Muxer;
import com.teslamirror.core.Json;
import com.teslamirror.core.LocalServer;
import com.teslamirror.core.Session;

import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * « Faux téléphone » Java pour le test E2E du muxeur : rejoue en boucle des images
 * H.264 extraites du clip de référence à travers {@link Fmp4Muxer} et {@link LocalServer}.
 * Ce n'est pas livré dans l'APK (présent uniquement dans les classes de test).
 *
 * Sortie standard : « LISTENING <port> » puis « EVENT <json> » pour chaque action
 * de contrôle reçue du viewer.
 */
public final class FakePhoneMain {
  public static void main(String[] args) throws Exception {
    if (args.length < 3) {
      System.err.println("usage : FakePhoneMain <frames.bin> <dossier viewer> <jeton>");
      System.exit(2);
    }
    final File framesFile = new File(args[0]);
    final File viewerDir = new File(args[1]);
    final String token = args[2];

    DataInputStream in = new DataInputStream(new BufferedInputStream(new FileInputStream(framesFile)));
    if (in.readInt() != 0x544D4631) throw new IOException("format de frames inconnu");
    final int width = in.readInt();
    final int height = in.readInt();
    final int timescale = in.readInt();
    final int count = in.readInt();
    byte[] sps = new byte[in.readInt()];
    in.readFully(sps);
    byte[] pps = new byte[in.readInt()];
    in.readFully(pps);
    long[] ticks = new long[count];
    boolean[] keys = new boolean[count];
    byte[][] samples = new byte[count][];
    for (int i = 0; i < count; i++) {
      ticks[i] = in.readLong();
      keys[i] = in.readByte() != 0;
      samples[i] = new byte[in.readInt()];
      in.readFully(samples[i]);
    }
    in.close();

    final Fmp4Muxer muxer = new Fmp4Muxer();
    muxer.setNominalFps(30);
    muxer.setDimensions(width, height);
    if (!muxer.setCodecConfig(annex(sps), annex(pps))) throw new IOException("SPS/PPS invalides");

    final Session session = new Session(token, true, "balanced", 120);
    final Map<String, Object> events = new LinkedHashMap<>();
    final Object viewerLock = new Object();
    final boolean[] viewerConnected = { false };
    final int[] viewerGen = { 0 };
    session.setActions(new Session.Actions() {
      @Override public void onPointer(int id, String phase, double x, double y, double p) {
        emit("pointer", "id", (long) id, "phase", phase, "x", x, "y", y, "p", p);
      }
      @Override public void onPinch(int[] ids, String phase, double cx, double cy, double scale, double angle) {
        emit("pinch", "ids", Json.arr((long) ids[0], (long) ids[1]), "phase", phase, "cx", cx, "cy", cy,
            "scale", scale, "angle", angle);
      }
      @Override public void onWheel(double x, double y, double dx, double dy) {
        emit("wheel", "x", x, "y", y, "dx", dx, "dy", dy);
      }
      @Override public void onKey(String action) { emit("key", "action", action); }
      @Override public void onText(String mode, String value) { emit("text", "mode", mode, "value", value); }
      @Override public void onControlChanged(boolean enabled) { emit("control", "enabled", enabled); }
      @Override public void onProfileChanged(String name) { emit("profile", "name", name); }
      @Override public void onPausedChanged(boolean paused) { emit("paused", "value", paused); }
      @Override public void onViewerChanged(boolean connected) {
        synchronized (viewerLock) {
          viewerConnected[0] = connected;
          if (connected) viewerGen[0]++;
          viewerLock.notifyAll();
        }
        emit("viewer", "connected", connected);
      }
      @Override public void onTokenChanged(String t) { emit("token", "value", t); }
      private void emit(String type, Object... kv) {
        Map<String, Object> m = Json.obj("type", type);
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        synchronized (FakePhoneMain.class) {
          System.out.println("EVENT " + Json.stringify(m));
          System.out.flush();
        }
      }
    });
    session.updateVideoFormat(muxer.initSegment(), muxer.mime(), width, height, 0);
    session.setVideoSource(new Session.VideoSource() {
      @Override public byte[] initSegment() { return muxer.initSegment(); }
    });
    session.startTicker();

    LocalServer server = new LocalServer(session, new LocalServer.AssetSource() {
      @Override public byte[] read(String name) {
        try { return Files.readAllBytes(viewerDir.toPath().resolve(name)); } catch (Exception e) { return null; }
      }
    }, "teslamirror-java-test");
    int port = server.start("127.0.0.1", 0);
    System.out.println("LISTENING " + port);
    System.out.flush();

    // Comme le simulateur : chaque nouveau viewer reçoit sa propre timeline repartant de 0,
    // et rien n'est émis tant qu'aucun viewer n'est connecté (le navigateur démarre à currentTime 0).
    long loopTicks = ticks[count - 1] + (count > 1 ? ticks[count - 1] - ticks[count - 2] : timescale / 30);
    int lastGen = 0;
    long baseTicks = 0;
    long startNanos = 0;
    long seq = 0;
    boolean pendingKey = true;
    for (;;) {
      int gen;
      synchronized (viewerLock) {
        while (!viewerConnected[0]) viewerLock.wait(50);
        gen = viewerGen[0];
      }
      if (gen != lastGen) {
        lastGen = gen;
        muxer.resetTimeline();
        baseTicks = 0;
        seq = 0;
        pendingKey = true;
        startNanos = System.nanoTime();
      }
      boolean stop = false;
      for (int i = 0; i < count && !stop; i++) {
        synchronized (viewerLock) {
          if (!viewerConnected[0] || viewerGen[0] != lastGen) { stop = true; break; }
        }
        long targetUs = (baseTicks + ticks[i]) * 1_000_000L / timescale;
        long nowUs = (System.nanoTime() - startNanos) / 1000L;
        if (targetUs > nowUs) {
          try { Thread.sleep((targetUs - nowUs) / 1000L, (int) ((targetUs - nowUs) % 1000L) * 1000); }
          catch (InterruptedException e) { return; }
          synchronized (viewerLock) {
            if (!viewerConnected[0] || viewerGen[0] != lastGen) { stop = true; break; }
          }
        }
        byte[] frag = muxer.writeSample(samples[i], targetUs, keys[i]);
        if (frag != null) {
          seq++;
          session.pushFragment(frag, seq, pendingKey, 1);
        }
        pendingKey = keys[i];
      }
      if (count == 0) return;
      if (!stop) baseTicks += loopTicks;
    }
  }

  private static byte[] annex(byte[] nal) {
    byte[] out = new byte[4 + nal.length];
    out[3] = 1;
    System.arraycopy(nal, 0, out, 4, nal.length);
    return out;
  }

  @SuppressWarnings("unused")
  private static boolean unused() { return Arrays.asList().isEmpty(); }
}
