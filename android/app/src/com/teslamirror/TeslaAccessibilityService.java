package com.teslamirror;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Path;
import android.graphics.Rect;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.SparseArray;
import android.view.Display;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import com.teslamirror.core.Session;

import java.util.ArrayList;

/**
 * Service d'accessibilité TeslaMirror (SPEC §6.6, squelette du Lot 2) :
 *   - appui court / long et glissement → dispatchGesture (un trait par pointeur) ;
 *   - pincement → deux traits simultanés dans une même GestureDescription ;
 *   - molette → balayage vertical ou horizontal ;
 *   - boutons système → performGlobalAction / volume via AudioManager ;
 *   - texte → ACTION_SET_TEXT (+ ACTION_IME_ENTER pour « commit »), repli presse-papiers + collage.
 *
 * Le service n'agit que sur demande de la Session, qui n'appelle ces méthodes que si le
 * contrôle est autorisé (interrupteur de l'app + service d'accessibilité actif).
 */
public class TeslaAccessibilityService extends AccessibilityService {
  private static volatile TeslaAccessibilityService instance;

  public static TeslaAccessibilityService instance() {
    return instance;
  }

  /** Vrai si le service TeslaMirror est activé dans les réglages d'accessibilité. */
  public static boolean isEnabled(Context context) {
    if (instance != null) return true;
    try {
      ComponentName cn = new ComponentName(context, TeslaAccessibilityService.class);
      String enabled = Settings.Secure.getString(context.getContentResolver(),
          Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
      if (enabled == null || enabled.isEmpty()) return false;
      String flat = cn.flattenToString();
      String shortFlat = cn.flattenToShortString();
      for (String part : enabled.split(":")) {
        if (part.equalsIgnoreCase(flat) || part.equalsIgnoreCase(shortFlat)) return true;
      }
    } catch (RuntimeException ignored) {
      // Réglages illisibles : considéré comme désactivé.
    }
    return false;
  }

  @Override protected void onServiceConnected() {
    super.onServiceConnected();
    instance = this;
    notifyAvailability(true);
  }

  @Override public boolean onUnbind(Intent intent) {
    if (instance == this) instance = null;
    notifyAvailability(false);
    return super.onUnbind(intent);
  }

  @Override public void onDestroy() {
    if (instance == this) instance = null;
    notifyAvailability(false);
    super.onDestroy();
  }

  @Override public void onAccessibilityEvent(AccessibilityEvent event) {
    // Aucun traitement d'événement nécessaire pour les gestes et le texte.
  }

  @Override public void onInterrupt() {
    // Rien à interrompre.
  }

  private void notifyAvailability(boolean available) {
    Session s = Mirror.session;
    if (s != null) s.setControlAvailable(available);
  }

  /* ================================================================ */
  /* Pointeur : appui, appui long, glissement                         */
  /* ================================================================ */

  private static final class Track {
    final float x0;
    final float y0;
    final long t0;
    final Path path;
    float lastX;
    float lastY;

    Track(float x, float y, float px, float py) {
      x0 = x;
      y0 = y;
      t0 = SystemClock.uptimeMillis();
      lastX = x;
      lastY = y;
      path = new Path();
      path.moveTo(px, py);
    }
  }

  private final Object gestureLock = new Object();
  private final SparseArray<Track> pointers = new SparseArray<>();

  void onPointer(int id, String phase, double nx, double ny, double pressure) {
    synchronized (gestureLock) {
      float[] size = screenSize();
      float px = clamp((float) (nx * size[0]), 0f, size[0] - 1f);
      float py = clamp((float) (ny * size[1]), 0f, size[1] - 1f);
      if ("down".equals(phase)) {
        pointers.put(id, new Track(px, py, px, py));
        return;
      }
      if ("cancel".equals(phase)) {
        pointers.remove(id);
        return;
      }
      Track track = pointers.get(id);
      if ("move".equals(phase)) {
        if (track == null) {
          pointers.put(id, new Track(px, py, px, py));
        } else {
          track.lastX = px;
          track.lastY = py;
          track.path.lineTo(px, py);
        }
        return;
      }
      if (!"up".equals(phase)) return;
      // phase « up » : on dessine le geste complet (du down au up)
      float x0;
      float y0;
      long elapsed;
      Path path;
      if (track == null) {
        x0 = px;
        y0 = py;
        elapsed = 0L;
        path = new Path();
        path.moveTo(px, py);
      } else {
        pointers.remove(id);
        x0 = track.x0;
        y0 = track.y0;
        elapsed = SystemClock.uptimeMillis() - track.t0;
        path = track.path;
        path.lineTo(px, py);
      }
      float distance = (float) Math.hypot(px - x0, py - y0);
      float slop = 12f * getResources().getDisplayMetrics().density;
      long duration;
      if (distance <= slop) {
        // Appui court (50 ms) ou appui long (600 ms, seuil SPEC §6.6.2).
        duration = elapsed >= 600L ? 600L : 50L;
      } else {
        // Durée proportionnelle à la distance (min 100 ms, max 800 ms).
        duration = (long) (distance / 1.2f);
        duration = Math.max(100L, Math.min(800L, duration));
      }
      dispatchStrokes(new Path[] { path }, new long[] { 0L }, duration);
    }
  }

  /* ================================================================ */
  /* Pincement deux doigts                                            */
  /* ================================================================ */

  private boolean pinching;
  private float pinchScale = 1f;
  private float pinchAngle;
  private float pinchCx;
  private float pinchCy;

  void onPinch(String phase, double cx, double cy, double scale, double angle) {
    synchronized (gestureLock) {
      if ("down".equals(phase)) {
        pinching = true;
        pinchCx = (float) cx;
        pinchCy = (float) cy;
        pinchScale = 1f;
        pinchAngle = 0f;
        return;
      }
      if ("move".equals(phase)) {
        if (!pinching) return;
        pinchCx = (float) cx;
        pinchCy = (float) cy;
        pinchScale = (float) scale;
        pinchAngle = (float) angle;
        return;
      }
      if ("cancel".equals(phase)) {
        pinching = false;
        return;
      }
      if (!"up".equals(phase)) return;
      boolean wasPinching = pinching;
      pinching = false;
      if (!wasPinching) return;
      float[] size = screenSize();
      float base = 0.16f * Math.min(size[0], size[1]); // écart initial entre les deux doigts
      float s = clamp((float) scale, 0.3f, 3.0f);
      float px = clamp((float) (cx * size[0]), 0f, size[0] - 1f);
      float py = clamp((float) (cy * size[1]), 0f, size[1] - 1f);
      float a = (float) angle;
      float cos = (float) Math.cos(a);
      float sin = (float) Math.sin(a);
      float half0 = base * 0.5f;
      float half1 = base * 0.5f * s;
      // Doigt A : part de -half0 et va vers -half1 le long de l'axe incliné de « angle ».
      Path pa = new Path();
      pa.moveTo(clamp(px - cos * half0, 0f, size[0] - 1f), clamp(py - sin * half0, 0f, size[1] - 1f));
      pa.lineTo(clamp(px - cos * half1, 0f, size[0] - 1f), clamp(py - sin * half1, 0f, size[1] - 1f));
      // Doigt B : symétrique de l'autre côté du centre.
      Path pb = new Path();
      pb.moveTo(clamp(px + cos * half0, 0f, size[0] - 1f), clamp(py + sin * half0, 0f, size[1] - 1f));
      pb.lineTo(clamp(px + cos * half1, 0f, size[0] - 1f), clamp(py + sin * half1, 0f, size[1] - 1f));
      dispatchStrokes(new Path[] { pa, pb }, new long[] { 0L, 0L }, 160L);
    }
  }

  /* ================================================================ */
  /* Molette → balayage                                               */
  /* ================================================================ */

  void onWheel(double nx, double ny, double dx, double dy) {
    synchronized (gestureLock) {
      float[] size = screenSize();
      float px = clamp((float) (nx * size[0]), 0f, size[0] - 1f);
      float py = clamp((float) (ny * size[1]), 0f, size[1] - 1f);
      Path path = new Path();
      path.moveTo(px, py);
      if (Math.abs(dx) > Math.abs(dy)) {
        float max = 0.6f * size[0];
        float swipe = clamp((float) (-dx * 1.4), -max, max);
        if (Math.abs(swipe) < 24f) swipe = dx >= 0 ? -24f : 24f;
        path.lineTo(clamp(px + swipe, 0f, size[0] - 1f), py);
      } else {
        float max = 0.6f * size[1];
        float swipe = clamp((float) (-dy * 1.4), -max, max);
        if (Math.abs(swipe) < 24f) swipe = dy >= 0 ? -24f : 24f;
        path.lineTo(px, clamp(py + swipe, 0f, size[1] - 1f));
      }
      dispatchStrokes(new Path[] { path }, new long[] { 0L }, 180L);
    }
  }

  /* ================================================================ */
  /* Boutons système et volume                                        */
  /* ================================================================ */

  void onKey(String action) {
    if (action == null) return;
    switch (action) {
      case "back":
        performGlobalAction(GLOBAL_ACTION_BACK);
        break;
      case "home":
        performGlobalAction(GLOBAL_ACTION_HOME);
        break;
      case "recents":
        performGlobalAction(GLOBAL_ACTION_RECENTS);
        break;
      case "volume_up":
        adjustVolume(AudioManager.ADJUST_RAISE);
        break;
      case "volume_down":
        adjustVolume(AudioManager.ADJUST_LOWER);
        break;
      case "power":
        if (Build.VERSION.SDK_INT >= 28) performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN);
        break;
      default:
        break;
    }
  }

  private void adjustVolume(int direction) {
    AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
    if (am == null) return;
    try {
      am.adjustStreamVolume(AudioManager.STREAM_MUSIC, direction, AudioManager.FLAG_SHOW_UI);
    } catch (RuntimeException ignored) {
      // Mode « Ne pas déranger » ou volume verrouillé.
    }
  }

  /* ================================================================ */
  /* Saisie de texte (SPEC §6.6.3)                                    */
  /* ================================================================ */

  void onText(String mode, String value) {
    String text = value == null ? "" : value;
    AccessibilityNodeInfo node = findEditableNode();
    if (node == null) return;
    if ("key".equals(mode)) {
      CharSequence current = node.getText();
      text = (current != null ? current.toString() : "") + text;
      mode = "replace";
    }
    boolean ok = false;
    try {
      Bundle args = new Bundle();
      args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
      ok = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
    } catch (RuntimeException ignored) {
      ok = false;
    }
    if (!ok) {
      // Repli : presse-papiers + collage (apps qui refusent ACTION_SET_TEXT).
      try {
        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (cm != null) {
          cm.setPrimaryClip(ClipData.newPlainText("TeslaMirror", text));
          node.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
          node.performAction(AccessibilityNodeInfo.ACTION_PASTE);
        }
      } catch (RuntimeException ignored) {
        // Presse-papiers indisponible.
      }
      return;
    }
    if ("commit".equals(mode) && Build.VERSION.SDK_INT >= 30) {
      try {
        node.refresh();
        node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId());
      } catch (RuntimeException ignored) {
        // Certaines apps ignorent ACTION_IME_ENTER.
      }
    }
  }

  /** Nœud éditable focalisé, ou à défaut le premier nœud éditable de la fenêtre active. */
  private AccessibilityNodeInfo findEditableNode() {
    AccessibilityNodeInfo root;
    try {
      root = getRootInActiveWindow();
    } catch (RuntimeException e) {
      return null;
    }
    if (root == null) return null;
    try {
      AccessibilityNodeInfo focus = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (focus != null && focus.isEditable()) return focus;
    } catch (RuntimeException ignored) {
      // Poursuite avec le parcours de l'arbre.
    }
    ArrayList<AccessibilityNodeInfo> queue = new ArrayList<>();
    queue.add(root);
    AccessibilityNodeInfo best = null;
    int visited = 0;
    while (!queue.isEmpty() && visited < 400) {
      AccessibilityNodeInfo n = queue.remove(0);
      visited++;
      if (n == null) continue;
      if (n.isEditable()) {
        if (n.isFocused()) return n;
        if (best == null) best = n;
      }
      int children = n.getChildCount();
      for (int i = 0; i < children; i++) {
        AccessibilityNodeInfo child = n.getChild(i);
        if (child != null) queue.add(child);
      }
    }
    return best;
  }

  /* ================================================================ */
  /* Outils                                                           */
  /* ================================================================ */

  private boolean dispatchStrokes(Path[] paths, long[] starts, long durationMs) {
    try {
      long duration = Math.max(1L, Math.min(59_000L, durationMs));
      GestureDescription.Builder builder = new GestureDescription.Builder();
      for (int i = 0; i < paths.length; i++) {
        builder.addStroke(new GestureDescription.StrokeDescription(paths[i], starts[i], duration));
      }
      return dispatchGesture(builder.build(), null, null);
    } catch (RuntimeException e) {
      return false;
    }
  }

  @SuppressWarnings("deprecation")
  private float[] screenSize() {
    WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
    if (wm != null) {
      if (Build.VERSION.SDK_INT >= 30) {
        try {
          Rect r = wm.getCurrentWindowMetrics().getBounds();
          if (r.width() > 0 && r.height() > 0) return new float[] { r.width(), r.height() };
        } catch (RuntimeException ignored) {
          // Repli ci-dessous.
        }
      }
      Display d = wm.getDefaultDisplay();
      if (d != null) {
        android.graphics.Point p = new android.graphics.Point();
        try {
          d.getRealSize(p);
          if (p.x > 0 && p.y > 0) return new float[] { p.x, p.y };
        } catch (RuntimeException ignored) {
          // Repli ci-dessous.
        }
      }
    }
    android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
    return new float[] { Math.max(1, dm.widthPixels), Math.max(1, dm.heightPixels) };
  }

  private static float clamp(float v, float min, float max) {
    return v < min ? min : (v > max ? max : v);
  }
}
