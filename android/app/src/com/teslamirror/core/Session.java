package com.teslamirror.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * État et logique « côté téléphone » d'une session de miroir (SPEC §7) :
 * jeton, spectateurs uniques (signal + contrôle), messages de contrôle, journal,
 * compteurs et statistiques. Indépendant d'Android et des sockets : testable sur JVM.
 */
public final class Session {
  public static final String APP_NAME = "TeslaMirror";
  public static final String VERSION = "0.2.0";
  public static final int MAX_JOURNAL = 5000;
  public static final int MAX_TEXT_LENGTH = Protocol.MAX_TEXT_LENGTH;

  public interface ControlViewer {
    boolean isOpen();
    void sendJson(Map<String, Object> msg);
    void close(int code, String reason);
  }

  public interface VideoViewer {
    boolean isOpen();
    void sendBinary(byte[] data);
    void close(int code, String reason);
  }

  public interface VideoSource {
    /** Segment d'init fMP4 courant (ftyp+moov), ou null tant que l'encodeur n'a pas produit son format. */
    byte[] initSegment();
  }

  /** Effets côté téléphone (injection des gestes, notification, interface). */
  public interface Actions {
    void onPointer(int id, String phase, double x, double y, double p);
    void onPinch(int[] ids, String phase, double cx, double cy, double scale, double angle);
    void onWheel(double x, double y, double dx, double dy);
    void onKey(String action);
    void onText(String mode, String value);
    void onControlChanged(boolean enabled);
    void onProfileChanged(String name);
    void onPausedChanged(boolean paused);
    void onViewerChanged(boolean videoConnected);
    void onTokenChanged(String token);
  }

  public static final Actions NO_ACTIONS = new Actions() {
    @Override public void onPointer(int id, String phase, double x, double y, double p) {}
    @Override public void onPinch(int[] ids, String phase, double cx, double cy, double scale, double angle) {}
    @Override public void onWheel(double x, double y, double dx, double dy) {}
    @Override public void onKey(String action) {}
    @Override public void onText(String mode, String value) {}
    @Override public void onControlChanged(boolean enabled) {}
    @Override public void onProfileChanged(String name) {}
    @Override public void onPausedChanged(boolean paused) {}
    @Override public void onViewerChanged(boolean videoConnected) {}
    @Override public void onTokenChanged(String token) {}
  };

  /** Lien avec un spectateur de contrôle (limitation de débit et anti-spam de toast par spectateur). */
  public static final class ControlHandle {
    final ControlViewer out;
    long rateStart;
    int rateCount;
    long lastDenyToast;
    volatile boolean closed;

    ControlHandle(ControlViewer out) { this.out = out; }
  }

  private final Object lock = new Object();
  private final int rateLimit;

  private String token;
  private String status = "waiting";
  private boolean paused;
  private boolean control;
  private boolean controlAvailable = true;
  private String profile = "balanced";
  private int phoneW;
  private int phoneH;
  private int rotation;
  private String codec = "video/mp4; codecs=\"avc1.42E01E\"";
  private final String transport = "mse";
  private final long startedAt = System.currentTimeMillis();

  private VideoSource videoSource;
  private Actions actions = NO_ACTIONS;
  private VideoViewer video;
  private boolean streamingYet;
  private ControlHandle controlLink;

  private final List<Map<String, Object>> journal = new ArrayList<>();
  private final Map<String, Object> counters = new LinkedHashMap<>();
  private long lastTextSeq = -1;

  // Fenêtre de statistiques (1 s)
  private long windowBytes;
  private long windowFrames;
  private long statsFps;
  private long statsBitrate;
  private int statsViewers;
  private long statsKeyframe;

  private volatile boolean running;
  private Thread ticker;

  public Session() {
    this(null, false, "balanced", 120);
  }

  public Session(String token, boolean control, String profile, int rateLimit) {
    this.token = token != null && !token.isEmpty() ? token : Token.generate();
    this.control = control;
    this.profile = Protocol.isProfile(profile) ? profile : "balanced";
    this.rateLimit = rateLimit > 0 ? rateLimit : 120;
    counters.put("connections", 0L);
    counters.put("replaced", 0L);
    counters.put("pointers", 0L);
    counters.put("pinches", 0L);
    counters.put("wheels", 0L);
    counters.put("keys", 0L);
    counters.put("texts", 0L);
    counters.put("profileChanges", 0L);
    counters.put("controlChanges", 0L);
    counters.put("invalid", 0L);
    counters.put("rateLimited", 0L);
    counters.put("denied", 0L);
    counters.put("duplicates", 0L);
  }

  /* ================================================================ */
  /* Accès                                                            */
  /* ================================================================ */

  public String token() { synchronized (lock) { return token; } }
  public String status() { synchronized (lock) { return status; } }
  public int rateLimit() { return rateLimit; }
  public boolean controlEnabled() { synchronized (lock) { return control; } }
  public String profile() { synchronized (lock) { return profile; } }
  public boolean paused() { synchronized (lock) { return paused; } }

  public void setActions(Actions actions) {
    synchronized (lock) { this.actions = actions != null ? actions : NO_ACTIONS; }
  }

  public void setVideoSource(VideoSource source) {
    synchronized (lock) { this.videoSource = source; }
  }

  public boolean videoConnected() {
    synchronized (lock) { return video != null && video.isOpen(); }
  }

  public long statsFps() { synchronized (lock) { return statsFps; } }
  public long statsBitrate() { synchronized (lock) { return statsBitrate; } }
  public int statsViewers() { synchronized (lock) { return statsViewers; } }
  public boolean controlAvailable() { synchronized (lock) { return controlAvailable; } }

  private void inc(String key) {
    counters.put(key, ((Long) counters.get(key)).longValue() + 1L);
  }

  private void record(Map<String, Object> fields) {
    Map<String, Object> ev = new LinkedHashMap<>();
    ev.put("at", System.currentTimeMillis());
    ev.putAll(fields);
    journal.add(ev);
    if (journal.size() > MAX_JOURNAL) journal.subList(0, journal.size() - MAX_JOURNAL).clear();
  }

  /* ================================================================ */
  /* Messages d'état et de configuration                              */
  /* ================================================================ */

  private Map<String, Object> phoneJson() {
    return Json.obj("w", (long) phoneW, "h", (long) phoneH, "rotation", (long) rotation);
  }

  public Map<String, Object> stateMessage() {
    synchronized (lock) {
      return Json.obj(
          "t", "state", "v", 1L, "status", status, "transport", transport,
          "control", control, "phone", phoneJson(), "profile", profile);
    }
  }

  public Map<String, Object> configJson() {
    synchronized (lock) {
      List<Object> profiles = new ArrayList<>();
      for (String p : Protocol.PROFILES) profiles.add(p);
      List<Object> transports = new ArrayList<>();
      transports.add("mse");
      return Json.obj(
          "v", 1L, "token", token, "transport", transport, "codec", codec, "transports", transports,
          "phone", phoneJson(),
          "control", Json.obj("available", controlAvailable, "enabled", control),
          "profiles", profiles, "profile", profile,
          "app", Json.obj("name", APP_NAME, "version", VERSION),
          "serverTime", System.currentTimeMillis());
    }
  }

  public long startTimeMs() { return startedAt; }

  public long uptimeSec() {
    return Math.round((System.currentTimeMillis() - startedAt) / 1000.0);
  }

  private void sendToControl(ControlHandle h, Map<String, Object> msg) {
    if (h == null || h.closed) return;
    ControlViewer out = h.out;
    if (out != null && out.isOpen()) {
      try { out.sendJson(msg); } catch (RuntimeException ignored) { /* socket en cours de fermeture */ }
    }
  }

  private void broadcastState() {
    sendToControl(controlLink, stateMessage());
  }

  private void refreshStatusLocked() {
    String next = paused ? "paused"
        : (video == null ? "waiting" : (streamingYet ? "streaming" : "capturing"));
    if (next.equals(status)) return;
    status = next;
    broadcastState();
  }

  /* ================================================================ */
  /* Flux vidéo                                                       */
  /* ================================================================ */

  /** Un nouveau spectateur remplace le précédent (code 4001). */
  public void attachVideo(VideoViewer v) {
    VideoViewer prev;
    byte[] init;
    synchronized (lock) {
      prev = video;
      if (prev != null) inc("replaced");
      video = v;
      streamingYet = false;
      inc("connections");
      init = videoSource != null ? videoSource.initSegment() : null;
      refreshStatusLocked();
    }
    if (prev != null) {
      try { prev.close(4001, "replaced"); } catch (RuntimeException ignored) { /* ignore */ }
    }
    if (init != null) {
      try { v.sendBinary(init); } catch (RuntimeException ignored) { /* ignore */ }
    }
    actions.onViewerChanged(true);
  }

  public void detachVideo(VideoViewer v) {
    boolean changed = false;
    synchronized (lock) {
      if (video == v) {
        video = null;
        streamingYet = false;
        refreshStatusLocked();
        changed = true;
      }
    }
    if (changed) actions.onViewerChanged(false);
  }

  /**
   * Nouveau format de la source vidéo (init fMP4). Envoyé immédiatement au spectateur
   * connecté : le viewer remplace alors sa session MSE.
   */
  public void updateVideoFormat(byte[] init, String mime, int width, int height, int rotationDeg) {
    VideoViewer v;
    boolean changed;
    synchronized (lock) {
      changed = phoneW != width || phoneH != height || rotation != rotationDeg || !mime.equals(codec);
      phoneW = width;
      phoneH = height;
      rotation = rotationDeg;
      codec = mime;
      v = video;
      if (v != null && init != null) {
        try { v.sendBinary(init); } catch (RuntimeException ignored) { /* ignore */ }
      }
      if (changed) broadcastState();
    }
    if (changed) actions.onViewerChanged(videoConnected());
  }

  /**
   * Fragment vidéo prêt (un fragment moof+mdat). Envoyé au spectateur connecté
   * sauf si le partage est en pause ; les statistiques sont cumulées.
   */
  public void pushFragment(byte[] bytes, long sequence, boolean keyframe, int frames) {
    boolean sent = false;
    synchronized (lock) {
      if (paused) return;
      windowBytes += bytes.length;
      windowFrames += Math.max(0, frames);
      if (keyframe) statsKeyframe = sequence;
      VideoViewer v = video;
      if (v != null && v.isOpen()) {
        try {
          v.sendBinary(bytes);
          sent = true;
        } catch (RuntimeException ignored) { /* le lecteur va fermer */ }
        if (!streamingYet) {
          streamingYet = true;
          refreshStatusLocked();
        }
      }
    }
    if (!sent) return;
  }

  /** Coupe les spectateurs (test de reconnexion). */
  public void dropViewers(String what) {
    VideoViewer v;
    ControlHandle c;
    synchronized (lock) {
      v = (what == null || what.equals("all") || what.equals("signal")) ? video : null;
      c = (what == null || what.equals("all") || what.equals("control")) ? controlLink : null;
    }
    if (v != null) v.close(1011, "dropped");
    if (c != null) c.out.close(1011, "dropped");
  }

  /* ================================================================ */
  /* Contrôle                                                         */
  /* ================================================================ */

  public ControlHandle attachControl(ControlViewer out) {
    ControlViewer prev = null;
    ControlHandle handle;
    synchronized (lock) {
      ControlHandle old = controlLink;
      if (old != null && !old.closed) {
        inc("replaced");
        old.closed = true;
        prev = old.out;
      }
      handle = new ControlHandle(out);
      controlLink = handle;
    }
    if (prev != null) {
      try { prev.close(4001, "replaced"); } catch (RuntimeException ignored) { /* ignore */ }
    }
    return handle;
  }

  public void detachControl(ControlHandle handle) {
    if (handle == null) return;
    synchronized (lock) {
      handle.closed = true;
      if (controlLink == handle) controlLink = null;
    }
  }

  private void denyControl(ControlHandle h) {
    inc("denied");
    record(Json.obj("type", "denied"));
    long now = System.currentTimeMillis();
    if (now - h.lastDenyToast > 800) {
      h.lastDenyToast = now;
      sendToControl(h, Json.obj("t", "toast", "level", "warn", "msg", "Contrôle désactivé sur le téléphone"));
    }
  }

  @SuppressWarnings("unchecked")
  public void handleControl(ControlHandle h, String raw) {
    synchronized (lock) {
      if (h == null || h.closed) return;
      long now = System.currentTimeMillis();
      if (now - h.rateStart >= 1000) {
        h.rateStart = now;
        h.rateCount = 0;
      }
      h.rateCount++;
      if (h.rateCount > rateLimit) {
        inc("rateLimited");
        return;
      }

      Object parsed;
      try {
        parsed = Json.parse(raw);
      } catch (Json.ParseException e) {
        inc("invalid");
        return;
      }
      String problem = Protocol.validate(parsed);
      if (problem != null) {
        inc("invalid");
        record(Json.obj("type", "invalid", "error", problem));
        return;
      }
      Map<String, Object> msg = (Map<String, Object>) parsed;
      String type = (String) msg.get("t");
      switch (type) {
        case "hello": {
          sendToControl(h, stateMessage());
          Object screen = msg.get("screen");
          Object scr = null;
          if (screen instanceof List) {
            List<Object> in = (List<Object>) screen;
            List<Object> out = new ArrayList<>();
            for (int i = 0; i < in.size() && i < 2; i++) out.add(in.get(i));
            scr = out;
          }
          record(Json.obj("type", "hello", "screen", scr));
          break;
        }
        case "ping":
          sendToControl(h, Json.obj("t", "pong", "ts", msg.get("ts"), "serverTs", now));
          break;
        case "pointer": {
          if (!control) { denyControl(h); break; }
          inc("pointers");
          Map<String, Object> ev = Json.obj("type", "pointer", "id", msg.get("id"), "phase", msg.get("phase"),
              "x", msg.get("x"), "y", msg.get("y"));
          if (msg.containsKey("p")) ev.put("p", msg.get("p"));
          record(ev);
          actions.onPointer(((Number) msg.get("id")).intValue(), (String) msg.get("phase"),
              ((Number) msg.get("x")).doubleValue(), ((Number) msg.get("y")).doubleValue(),
              msg.containsKey("p") ? ((Number) msg.get("p")).doubleValue() : 0.5);
          break;
        }
        case "pinch": {
          if (!control) { denyControl(h); break; }
          inc("pinches");
          List<Object> ids = (List<Object>) msg.get("ids");
          record(Json.obj("type", "pinch", "ids", ids, "phase", msg.get("phase"), "cx", msg.get("cx"),
              "cy", msg.get("cy"), "scale", msg.get("scale"), "angle", msg.get("angle")));
          actions.onPinch(
              new int[] { ((Number) ids.get(0)).intValue(), ((Number) ids.get(1)).intValue() },
              (String) msg.get("phase"), ((Number) msg.get("cx")).doubleValue(), ((Number) msg.get("cy")).doubleValue(),
              ((Number) msg.get("scale")).doubleValue(), ((Number) msg.get("angle")).doubleValue());
          break;
        }
        case "wheel": {
          if (!control) { denyControl(h); break; }
          inc("wheels");
          record(Json.obj("type", "wheel", "x", msg.get("x"), "y", msg.get("y"), "dx", msg.get("dx"), "dy", msg.get("dy")));
          actions.onWheel(((Number) msg.get("x")).doubleValue(), ((Number) msg.get("y")).doubleValue(),
              ((Number) msg.get("dx")).doubleValue(), ((Number) msg.get("dy")).doubleValue());
          break;
        }
        case "key": {
          if (!control) { denyControl(h); break; }
          inc("keys");
          record(Json.obj("type", "key", "action", msg.get("action")));
          actions.onKey((String) msg.get("action"));
          break;
        }
        case "text": {
          if (!control) { denyControl(h); break; }
          long seq = ((Number) msg.get("seq")).longValue();
          if (seq <= lastTextSeq) { inc("duplicates"); break; }
          lastTextSeq = seq;
          inc("texts");
          record(Json.obj("type", "text", "seq", seq, "mode", msg.get("mode"), "value", msg.get("value")));
          actions.onText((String) msg.get("mode"), (String) msg.get("value"));
          break;
        }
        case "control": {
          boolean want = ((Boolean) msg.get("enabled")).booleanValue();
          if (want && !controlAvailable) { denyControl(h); break; }
          control = want;
          inc("controlChanges");
          record(Json.obj("type", "control", "enabled", control));
          actions.onControlChanged(control);
          broadcastState();
          break;
        }
        case "profile": {
          profile = (String) msg.get("name");
          inc("profileChanges");
          record(Json.obj("type", "profile", "name", profile));
          actions.onProfileChanged(profile);
          broadcastState();
          sendToControl(h, Json.obj("t", "toast", "level", "info", "msg", "Profil : " + Protocol.profileLabel(profile)));
          break;
        }
        default:
          inc("invalid");
      }
    }
  }

  /* ================================================================ */
  /* Réglages côté téléphone                                          */
  /* ================================================================ */

  public void setPaused(boolean value) {
    boolean changed;
    synchronized (lock) {
      if (paused == value) return;
      paused = value;
      refreshStatusLocked();
      changed = true;
    }
    if (changed) actions.onPausedChanged(value);
  }

  public void setControl(boolean enabled, String source) {
    synchronized (lock) {
      control = enabled;
      inc("controlChanges");
      record(Json.obj("type", "control", "enabled", enabled, "source", source != null ? source : "phone"));
      actions.onControlChanged(enabled);
      broadcastState();
    }
  }

  /**
   * Indique si le contrôle est possible sur ce téléphone (service d'accessibilité actif).
   * Si le contrôle devient indisponible, il est immédiatement désactivé.
   */
  public void setControlAvailable(boolean available) {
    boolean turnedOff = false;
    synchronized (lock) {
      if (controlAvailable == available) return;
      controlAvailable = available;
      if (!available && control) {
        control = false;
        turnedOff = true;
      }
      broadcastState();
    }
    if (turnedOff) actions.onControlChanged(false);
  }

  public void setProfile(String name, String source) {
    if (!Protocol.isProfile(name)) return;
    synchronized (lock) {
      profile = name;
      inc("profileChanges");
      record(Json.obj("type", "profile", "name", name, "source", source != null ? source : "phone"));
      actions.onProfileChanged(name);
      broadcastState();
      sendToControl(controlLink, Json.obj("t", "toast", "level", "info", "msg", "Profil : " + Protocol.profileLabel(name)));
    }
  }

  /** Invalide le jeton courant et en installe un nouveau : les spectateurs sont coupés (1001). */
  public String rotateToken(String next) {
    VideoViewer v;
    ControlHandle c;
    String nextToken;
    synchronized (lock) {
      token = next != null && !next.isEmpty() ? next : Token.generate();
      nextToken = token;
      v = video;
      video = null;
      streamingYet = false;
      c = controlLink;
      controlLink = null;
      if (c != null) c.closed = true;
      paused = true;
      refreshStatusLocked();
    }
    if (v != null) { try { v.close(1001, "session ended"); } catch (RuntimeException ignored) { /* ignore */ } }
    if (c != null) { try { c.out.close(1001, "session ended"); } catch (RuntimeException ignored) { /* ignore */ } }
    actions.onTokenChanged(nextToken);
    actions.onViewerChanged(false);
    return nextToken;
  }

  /* ================================================================ */
  /* Statistiques périodiques                                         */
  /* ================================================================ */

  public void tickStats() {
    synchronized (lock) {
      statsFps = paused ? 0 : windowFrames;
      statsBitrate = paused ? 0 : windowBytes * 8L;
      statsViewers = (video != null && video.isOpen()) ? 1 : 0;
      windowBytes = 0;
      windowFrames = 0;
      sendToControl(controlLink, Json.obj("t", "stats", "fps", statsFps, "bitrate", statsBitrate,
          "keyframe", statsKeyframe, "viewers", (long) statsViewers));
    }
  }

  public void startTicker() {
    if (running) return;
    running = true;
    ticker = new Thread(new Runnable() {
      @Override public void run() {
        while (running) {
          try { Thread.sleep(1000L); } catch (InterruptedException e) { break; }
          if (!running) break;
          tickStats();
        }
      }
    }, "tm-stats");
    ticker.setDaemon(true);
    ticker.start();
  }

  /** Arrêt complet (service détruit ou fin de test). */
  public void shutdown() {
    running = false;
    if (ticker != null) ticker.interrupt();
    VideoViewer v;
    ControlHandle c;
    synchronized (lock) {
      v = video;
      video = null;
      streamingYet = false;
      c = controlLink;
      controlLink = null;
      if (c != null) c.closed = true;
      paused = true;
      status = "stopped";
    }
    if (v != null) { try { v.close(1001, "shutdown"); } catch (RuntimeException ignored) { /* ignore */ } }
    if (c != null) { try { c.out.close(1001, "shutdown"); } catch (RuntimeException ignored) { /* ignore */ } }
  }

  /* ================================================================ */
  /* Observation (diagnostic, tests)                                  */
  /* ================================================================ */

  /** Instantané complet (journal inclus) pour le débogage et les tests. */
  public Map<String, Object> snapshot() {
    synchronized (lock) {
      List<Map<String, Object>> j = new ArrayList<>(journal.size());
      for (Map<String, Object> e : journal) j.add(new LinkedHashMap<>(e));
      return Json.obj(
          "token", token, "status", status, "transport", transport, "codec", codec,
          "control", control, "controlAvailable", controlAvailable, "profile", profile,
          "phone", phoneJson(), "journal", j, "counters", new LinkedHashMap<>(counters),
          "lastTextSeq", lastTextSeq,
          "stats", Json.obj("fps", statsFps, "bitrate", statsBitrate, "keyframe", statsKeyframe, "viewers", (long) statsViewers));
    }
  }

  public int journalSize() {
    synchronized (lock) { return journal.size(); }
  }

  public List<Map<String, Object>> journalSlice(int from) {
    synchronized (lock) {
      int start = Math.max(0, Math.min(from, journal.size()));
      List<Map<String, Object>> out = new ArrayList<>();
      for (int i = start; i < journal.size(); i++) out.add(new LinkedHashMap<>(journal.get(i)));
      return out;
    }
  }

  /** Réponse de la route de débogage /debug/state (même forme que le simulateur Node). */
  public Map<String, Object> debugState(int since) {
    synchronized (lock) {
      int total = journal.size();
      int from = Math.max(0, Math.min(since, total));
      return Json.obj("ok", true, "state", snapshot(), "journalFrom", (long) from, "journal", journalSlice(from));
    }
  }
}
