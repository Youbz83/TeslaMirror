package com.teslamirror;

import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.projection.MediaProjection;
import android.os.Build;
import android.os.Bundle;
import android.view.Surface;

import com.teslamirror.core.Fmp4Muxer;
import com.teslamirror.core.Profiles;
import com.teslamirror.core.Session;

import java.io.IOException;
import java.nio.ByteBuffer;

/**
 * Capture d'écran et encodage H.264 (MediaCodec + VirtualDisplay, SPEC §6.2 et §6.8).
 *
 * Le flux produit est un fMP4 live (un fragment par image) poussé dans la Session.
 * La timeline MSE repart de 0 (tfdt = 0, première image clé) :
 *   - au démarrage de l'encodeur ;
 *   - à chaque nouveau spectateur (requestStreamRestart) ou changement de format.
 * L'init fMP4 (ftyp+moov) est publié dans la Session dès que le codec fournit SPS/PPS.
 */
final class ScreenEncoder {
  interface Listener {
    void onError(String message);
  }

  private final MediaProjection projection;
  private final Session session;
  private final Profiles.Spec spec;
  private final int densityDpi;
  private final int rotation;
  private final Listener listener;

  private final Object lock = new Object();
  private final Fmp4Muxer muxer = new Fmp4Muxer();

  private volatile boolean running;
  private Thread thread;
  private MediaCodec codec;
  private Surface inputSurface;
  private VirtualDisplay virtualDisplay;

  // État de la timeline (protégé par lock)
  private boolean awaitingKeyframe = true;
  private long ptsBaseUs = -1L;
  private long sequence = 0L;
  private boolean pendingKey = true;

  ScreenEncoder(MediaProjection projection, Session session, Profiles.Spec spec, int densityDpi,
      int rotation, Listener listener) {
    this.projection = projection;
    this.session = session;
    this.spec = spec;
    this.densityDpi = densityDpi;
    this.rotation = rotation;
    this.listener = listener;
  }

  Profiles.Spec spec() { return spec; }
  int rotation() { return rotation; }

  synchronized byte[] initSegment() {
    return muxer.initSegment();
  }

  /** Démarre l'encodeur et le VirtualDisplay. Retourne false (et signale l'erreur) en cas d'échec. */
  synchronized boolean start() {
    if (running) return true;
    try {
      codec = createCodec();
      inputSurface = codec.createInputSurface();
      muxer.reset();
      muxer.setNominalFps(spec.fps);
      codec.start();
      running = true;
      thread = new Thread(new Runnable() {
        @Override public void run() { drainLoop(); }
      }, "tm-encoder");
      thread.setDaemon(true);
      thread.start();
      virtualDisplay = projection.createVirtualDisplay("TeslaMirror", spec.width, spec.height, densityDpi,
          DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, inputSurface, null, null);
      return true;
    } catch (Exception e) {
      stopInternal();
      if (listener != null) listener.onError("Encodeur H.264 : " + describe(e));
      return false;
    }
  }

  private static String describe(Exception e) {
    String msg = e.getMessage();
    return (msg == null || msg.isEmpty()) ? e.getClass().getSimpleName() : msg;
  }

  private MediaCodec createCodec() throws IOException {
    MediaCodec c = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
    try {
      c.configure(buildFormat(true), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
      return c;
    } catch (RuntimeException first) {
      // Certains encodeurs refusent profil/niveau imposés ou KEY_LOW_LATENCY : repli minimal.
      try {
        c.release();
      } catch (RuntimeException ignored) { /* ignore */ }
      c = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
      c.configure(buildFormat(false), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
      return c;
    }
  }

  private MediaFormat buildFormat(boolean advanced) {
    MediaFormat f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, spec.width, spec.height);
    f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
    f.setInteger(MediaFormat.KEY_BIT_RATE, spec.bitrateBps);
    f.setInteger(MediaFormat.KEY_FRAME_RATE, spec.fps);
    f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1); // GOP = 1 s
    f.setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR);
    if (advanced) {
      f.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileMain);
      f.setInteger(MediaFormat.KEY_LEVEL, Profiles.avcLevel(spec.width, spec.height, spec.fps));
      if (Build.VERSION.SDK_INT >= 30) f.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
      f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 1_000_000L); // 1 s en microsecondes
    }
    return f;
  }

  /**
   * Repart d'une timeline neuve à la prochaine image clé (nouveau spectateur, reprise).
   * L'init reste valable : le viewer remet sa session MSE à zéro en le recevant à la connexion.
   */
  void requestStreamRestart() {
    synchronized (lock) {
      awaitingKeyframe = true;
      ptsBaseUs = -1L;
      pendingKey = true;
    }
    requestKeyframe();
  }

  void requestKeyframe() {
    MediaCodec c = codec;
    if (c == null) return;
    try {
      Bundle params = new Bundle();
      params.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
      c.setParameters(params);
    } catch (RuntimeException ignored) {
      // Encodeur en cours d'arrêt ou paramètre non supporté : la prochaine image clé (GOP 1 s) suffit.
    }
  }

  private void drainLoop() {
    MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
    while (running) {
      MediaCodec c = codec;
      if (c == null) break;
      int index;
      try {
        index = c.dequeueOutputBuffer(info, 10_000L);
      } catch (RuntimeException e) {
        if (!running) break;
        fail("Lecture encodeur : " + describe(e));
        return;
      }
      if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        onOutputFormat(c);
        continue;
      }
      if (index < 0) continue; // INFO_TRY_AGAIN_LATER / INFO_OUTPUT_BUFFERS_CHANGED
      ByteBuffer buffer;
      byte[] data = null;
      try {
        buffer = c.getOutputBuffer(index);
        if (buffer != null && info.size > 0) {
          data = new byte[info.size];
          buffer.position(info.offset);
          buffer.limit(info.offset + info.size);
          buffer.get(data);
        }
        c.releaseOutputBuffer(index, false);
      } catch (RuntimeException e) {
        if (!running) break;
        fail("Tampon encodeur : " + describe(e));
        return;
      }
      if (data == null) continue;
      if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) continue; // SPS/PPS déjà vus via le format
      boolean isKey = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
      synchronized (lock) {
        if (muxer.initSegment() == null) continue;
        if (awaitingKeyframe) {
          if (!isKey) continue;
          awaitingKeyframe = false;
          ptsBaseUs = info.presentationTimeUs;
          muxer.resetTimeline();
          sequence = 0L;
        }
        long ptsUs = Math.max(0L, info.presentationTimeUs - ptsBaseUs);
        byte[] fragment = muxer.writeSample(data, ptsUs, isKey);
        if (fragment != null) {
          sequence++;
          session.pushFragment(fragment, sequence, pendingKey, 1);
        }
        pendingKey = isKey;
      }
    }
  }

  private void onOutputFormat(MediaCodec c) {
    MediaFormat out = c.getOutputFormat();
    byte[] csd0 = bytesOf(out.getByteBuffer("csd-0"));
    byte[] csd1 = bytesOf(out.getByteBuffer("csd-1"));
    muxer.setDimensions(spec.width, spec.height);
    if (!muxer.setCodecConfig(csd0, csd1)) return;
    byte[] init = muxer.initSegment();
    if (init == null) return;
    session.updateVideoFormat(init, muxer.mime(), spec.width, spec.height, rotation);
  }

  private static byte[] bytesOf(ByteBuffer buffer) {
    if (buffer == null) return null;
    ByteBuffer dup = buffer.duplicate();
    byte[] out = new byte[dup.remaining()];
    dup.get(out);
    return out;
  }

  private void fail(String message) {
    if (listener != null) listener.onError(message);
  }

  /** Arrête l'encodeur, le VirtualDisplay et libère les ressources. */
  void stop() {
    stopInternal();
  }

  private synchronized void stopInternal() {
    running = false;
    Thread t = thread;
    thread = null;
    if (t != null) {
      t.interrupt();
      try {
        t.join(1500L);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
    }
    VirtualDisplay vd = virtualDisplay;
    virtualDisplay = null;
    if (vd != null) {
      try { vd.release(); } catch (RuntimeException ignored) { /* ignore */ }
    }
    MediaCodec c = codec;
    codec = null;
    if (c != null) {
      try { c.stop(); } catch (RuntimeException ignored) { /* pas démarré ou déjà arrêté */ }
      try { c.release(); } catch (RuntimeException ignored) { /* ignore */ }
    }
    Surface s = inputSurface;
    inputSurface = null;
    if (s != null) {
      try { s.release(); } catch (RuntimeException ignored) { /* ignore */ }
    }
    synchronized (lock) {
      muxer.reset();
    }
  }
}
