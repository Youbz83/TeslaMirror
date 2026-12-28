package com.teslamirror.test;

import static com.teslamirror.test.TestSupport.*;

import com.teslamirror.core.Fmp4Muxer;
import com.teslamirror.core.Json;
import com.teslamirror.core.Profiles;
import com.teslamirror.core.Protocol;
import com.teslamirror.core.Session;
import com.teslamirror.core.Token;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Tests JVM du cœur : Json, Token, Protocol, Session, Fmp4Muxer. */
public final class CoreTests {
  private CoreTests() {}

  public static void runAll() throws Exception {
    jsonTests();
    tokenTests();
    protocolTests();
    sessionTests();
    controlAvailabilityTests();
    profilesTests();
    muxerTests();
  }

  /* ================================================================ */
  /* Session — contrôle disponible (service d'accessibilité)          */
  /* ================================================================ */

  @SuppressWarnings("unchecked")
  private static void controlAvailabilityTests() {
    section("Session — contrôle disponible / accessibilité");
    Session s = new Session("K7M2QP", false, "balanced", 120);
    RecordingActions actions = new RecordingActions();
    s.setActions(actions);
    eq("disponible par défaut", true, s.controlAvailable());
    s.setControlAvailable(false);
    Map<String, Object> cfg = s.configJson();
    eq("config.control.available = false", false, asMap(cfg.get("control")).get("available"));
    eq("config.control.enabled = false", false, asMap(cfg.get("control")).get("enabled"));

    FakeControl fc = new FakeControl();
    Session.ControlHandle h = s.attachControl(fc);
    fc.clear();
    s.handleControl(h, "{\"t\":\"control\",\"enabled\":true}");
    check("activation refusée si contrôle indisponible", !s.controlEnabled());
    eq("compteur denied = 1", 1L, asMap(s.snapshot().get("counters")).get("denied"));
    check("toast de refus envoyé", fc.last("toast") != null);

    s.setControlAvailable(true);
    eq("config.control.available = true", true, asMap(s.configJson().get("control")).get("available"));
    fc.clear();
    s.handleControl(h, "{\"t\":\"control\",\"enabled\":true}");
    check("activation acceptée quand disponible", s.controlEnabled());
    check("action onControlChanged(true)", actions.events.contains("control:true"));
    check("state diffusé avec control=true", Boolean.TRUE.equals(asMap(fc.last("state")).get("control")));

    // Le service d'accessibilité est désactivé pendant la session : contrôle coupé d'office.
    actions.events.clear();
    fc.clear();
    s.setControlAvailable(false);
    check("contrôle coupé si indisponible", !s.controlEnabled());
    check("action onControlChanged(false)", actions.events.contains("control:false"));
    check("state diffusé avec control=false", Boolean.FALSE.equals(asMap(fc.last("state")).get("control")));

    // Pointeur refusé tant que le contrôle est indisponible.
    actions.events.clear();
    s.handleControl(h, "{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":0.5,\"y\":0.5}");
    check("pointeur refusé", !actions.events.toString().contains("pointer:"));
  }

  /* ================================================================ */
  /* Profils d'encodage (SPEC §6.8)                                   */
  /* ================================================================ */

  private static void profilesTests() {
    section("Profiles — dimensions, cadence, débit, niveau H.264");
    Profiles.Spec eco = Profiles.forProfile("eco", 1080, 2400);
    eq("eco portrait 1080x2400 → 540x1200", "540x1200", eco.width + "x" + eco.height);
    eq("eco 15 i/s", 15, eco.fps);
    eq("eco 1,2 Mbit/s", 1_200_000, eco.bitrateBps);

    Profiles.Spec bal = Profiles.forProfile("balanced", 1080, 2400);
    eq("balanced portrait 1080x2400 → 720x1600", "720x1600", bal.width + "x" + bal.height);
    eq("balanced 30 i/s", 30, bal.fps);
    eq("balanced 3 Mbit/s", 3_000_000, bal.bitrateBps);

    Profiles.Spec q1 = Profiles.forProfile("quality", 2400, 1080);
    eq("quality paysage 2400x1080 → natif", "2400x1080", q1.width + "x" + q1.height);
    eq("quality 30 i/s", 30, q1.fps);
    eq("quality 6 Mbit/s", 6_000_000, q1.bitrateBps);

    Profiles.Spec q2 = Profiles.forProfile("quality", 1440, 3200);
    eq("quality portrait 1440x3200 → 1080x2400", "1080x2400", q2.width + "x" + q2.height);

    // Plafond de 1080 px de large en portrait : 1440x2560 → 2400 de long donnerait 1350 de large.
    Profiles.Spec q3 = Profiles.forProfile("quality", 1440, 2560);
    eq("quality portrait 1440x2560 plafonné → 1080x1920", "1080x1920", q3.width + "x" + q3.height);

    Profiles.Spec q4 = Profiles.forProfile("quality", 1081, 2401);
    check("dimensions toujours paires (" + q4.width + "x" + q4.height + ")",
        (q4.width & 1) == 0 && (q4.height & 1) == 0 && q4.width > 0 && q4.height > 0);

    Profiles.Spec small = Profiles.forProfile("balanced", 640, 360);
    eq("pas d'agrandissement (640x360)", "640x360", small.width + "x" + small.height);

    Profiles.Spec unknown = Profiles.forProfile("inconnu", 1080, 1920);
    eq("profil inconnu → balanced", "balanced", unknown.name);
    eq("1080x1920 balanced → 900x1600", "900x1600", unknown.width + "x" + unknown.height);

    Profiles.Spec noDims = Profiles.forProfile("balanced", 0, 0);
    eq("dimensions inconnues → 1600x900", "1600x900", noDims.width + "x" + noDims.height);

    eq("niveau 640x360@30 → 3.1", 0x1F, Profiles.avcLevel(640, 360, 30));
    eq("niveau 540x1200@15 (éco) → 3.1", 0x1F, Profiles.avcLevel(540, 1200, 15));
    eq("niveau 720x1600@30 (équilibré) → 3.2", 0x20, Profiles.avcLevel(720, 1600, 30));
    eq("niveau 1920x1080@30 → 4.0", 0x28, Profiles.avcLevel(1920, 1080, 30));
    eq("niveau 2400x1080@30 (qualité) → 5.0", 0x32, Profiles.avcLevel(2400, 1080, 30));
    eq("niveau 1080x2400@30 (qualité portrait) → 5.0", 0x32, Profiles.avcLevel(1080, 2400, 30));
  }

  /* ================================================================ */
  /* Json                                                             */
  /* ================================================================ */

  private static void jsonTests() throws Exception {
    section("Json");
    Object parsed = Json.parse("{\"t\":\"pointer\",\"id\":3,\"x\":0.5,\"p\":1,\"ok\":true,\"n\":null,\"s\":\"a\\\"b\\u00e9\\n\",\"arr\":[1,2,\"x\"]}");
    Map<String, Object> m = asMap(parsed);
    eq("t", "pointer", m.get("t"));
    eq("id entier → Long", 3L, m.get("id"));
    near("x décimal", 0.5, ((Number) m.get("x")).doubleValue(), 0);
    eq("booléen", Boolean.TRUE, m.get("ok"));
    check("null présent", m.containsKey("n") && m.get("n") == null);
    eq("chaîne échappée", "a\"bé\n", m.get("s"));
    eq("tableau", list(1L, 2L, "x"), m.get("arr"));
    eq("obj", map("a", 1L, "b", "x"), Json.obj("a", 1L, "b", "x"));

    String str = Json.stringify(Json.obj("t", "text", "seq", 12L, "value", "bonjour \"toi\"\n\u0001", "d", 1.25, "flag", true, "nil", null));
    Map<String, Object> back = asMap(Json.parse(str));
    eq("aller-retour text.value", "bonjour \"toi\"\n\u0001", back.get("value"));
    eq("aller-retour text.seq", 12L, back.get("seq"));
    eq("aller-retour booléen", Boolean.TRUE, back.get("flag"));
    check("null sérialisé", back.containsKey("nil") && back.get("nil") == null);
    near("décimal", 1.25, ((Number) back.get("d")).doubleValue(), 0);
    check("entier sans .0", Json.stringify(Json.obj("n", 3.0)).equals("{\"n\":3}"));

    for (String bad : new String[] { "", "{", "{\"a\":}", "[1,]", "tru", "\"abc", "01x", "{\"a\":1}x", "\"\\u12\"" }) {
      boolean threw = false;
      try { Json.parse(bad); } catch (Json.ParseException e) { threw = true; }
      check("rejet JSON invalide : " + bad.replace("\n", "\\n"), threw);
    }
    eq("str", "x", Json.str(map("a", "x"), "a"));
    eq("lng défaut", 7L, Json.lng(map("a", "x"), "a", 7L));
    eq("bool défaut", true, Json.bool(map(), "b", true));
  }

  /* ================================================================ */
  /* Token                                                            */
  /* ================================================================ */

  private static void tokenTests() {
    section("Token");
    eq("longueur", 6, Token.LENGTH);
    check("pas de I/L/O/0/1 dans l'alphabet", "ABCDEFGHJKMNPQRSTUVWXYZ23456789".equals(Token.ALPHABET));
    java.util.Set<String> seen = new java.util.HashSet<>();
    boolean allValid = true;
    for (int i = 0; i < 500; i++) {
      String t = Token.generate();
      if (!t.matches("[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}")) allValid = false;
      seen.add(t);
    }
    check("500 jetons conformes", allValid);
    check("jetons variés (> 490 distincts)", seen.size() > 490);
    check("valide", Token.isValid("K7M2QP"));
    check("sensible à la casse", !Token.isValid("k7m2qp"));
    check("rejette I, L, O, 0, 1", !Token.isValid("K7M2QI") && !Token.isValid("K7M2QO") && !Token.isValid("K7M2Q0") && !Token.isValid("K7M2Q1"));
    check("rejette null et mauvaise longueur", !Token.isValid(null) && !Token.isValid("ABC") && !Token.isValid("K7M2QPX"));
  }

  /* ================================================================ */
  /* Protocole                                                        */
  /* ================================================================ */

  private static void protocolTests() throws Exception {
    section("Protocol");
    String[] valids = {
        "{\"t\":\"hello\",\"v\":1,\"role\":\"viewer\"}",
        "{\"t\":\"hello\"}",
        "{\"t\":\"ping\",\"ts\":1734700000000}",
        "{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":0.5,\"y\":0.25}",
        "{\"t\":\"pointer\",\"id\":0,\"phase\":\"move\",\"x\":0,\"y\":1,\"p\":0}",
        "{\"t\":\"pinch\",\"ids\":[1,2],\"phase\":\"move\",\"cx\":0.5,\"cy\":0.5,\"scale\":1.2,\"angle\":-12.5}",
        "{\"t\":\"wheel\",\"x\":0.5,\"y\":0.5,\"dx\":0,\"dy\":120}",
        "{\"t\":\"key\",\"action\":\"back\"}",
        "{\"t\":\"text\",\"seq\":1,\"mode\":\"replace\",\"value\":\"bonjour\"}",
        "{\"t\":\"control\",\"enabled\":true}",
        "{\"t\":\"profile\",\"name\":\"eco\"}",
    };
    for (String v : valids) eq("valide " + v, null, Protocol.validate(Json.parse(v)));

    String[] invalids = {
        "[]", "42", "\"x\"", "null",
        "{\"t\":\"nope\"}",
        "{\"t\":\"hello\",\"role\":\"phone\"}",
        "{\"t\":\"ping\"}", "{\"t\":\"ping\",\"ts\":\"1\"}",
        "{\"t\":\"pointer\",\"id\":-1,\"phase\":\"down\",\"x\":0.5,\"y\":0.5}",
        "{\"t\":\"pointer\",\"id\":32,\"phase\":\"down\",\"x\":0.5,\"y\":0.5}",
        "{\"t\":\"pointer\",\"id\":1.5,\"phase\":\"down\",\"x\":0.5,\"y\":0.5}",
        "{\"t\":\"pointer\",\"id\":1,\"phase\":\"tap\",\"x\":0.5,\"y\":0.5}",
        "{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":-0.1,\"y\":0.5}",
        "{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":0.5,\"y\":1.01}",
        "{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":0.5,\"y\":0.5,\"p\":2}",
        "{\"t\":\"pinch\",\"ids\":[1,1],\"phase\":\"move\",\"cx\":0.5,\"cy\":0.5,\"scale\":1,\"angle\":0}",
        "{\"t\":\"pinch\",\"ids\":[1,2,3],\"phase\":\"move\",\"cx\":0.5,\"cy\":0.5,\"scale\":1,\"angle\":0}",
        "{\"t\":\"pinch\",\"ids\":[1,2],\"phase\":\"move\",\"cx\":0.5,\"cy\":0.5,\"scale\":0,\"angle\":0}",
        "{\"t\":\"pinch\",\"ids\":[1,2],\"phase\":\"move\",\"cx\":0.5,\"cy\":0.5,\"scale\":101,\"angle\":0}",
        "{\"t\":\"pinch\",\"ids\":[1,2],\"phase\":\"move\",\"cx\":0.5,\"cy\":0.5,\"scale\":1,\"angle\":40000}",
        "{\"t\":\"wheel\",\"x\":0.5,\"y\":0.5,\"dx\":0,\"dy\":100001}",
        "{\"t\":\"key\",\"action\":\"menu\"}",
        "{\"t\":\"text\",\"seq\":-1,\"mode\":\"replace\",\"value\":\"\"}",
        "{\"t\":\"text\",\"seq\":1,\"mode\":\"paste\",\"value\":\"\"}",
        "{\"t\":\"text\",\"seq\":1,\"mode\":\"replace\",\"value\":5}",
        "{\"t\":\"control\",\"enabled\":\"oui\"}",
        "{\"t\":\"profile\",\"name\":\"ultra\"}",
    };
    for (String v : invalids) {
      String p = Protocol.validate(Json.parse(v));
      check("refuse " + v + " → " + p, p != null);
    }
    StringBuilder big = new StringBuilder();
    for (int i = 0; i < 2001; i++) big.append('a');
    check("texte > 2000 refusé", Protocol.validate(map("t", "text", "seq", 1L, "mode", "replace", "value", big.toString())) != null);
    check("libellés profils", "Économie".equals(Protocol.profileLabel("eco")) && "Équilibré".equals(Protocol.profileLabel("balanced")) && "Qualité".equals(Protocol.profileLabel("quality")));
  }

  /* ================================================================ */
  /* Session                                                          */
  /* ================================================================ */

  static final class FakeVideo implements Session.VideoViewer {
    final List<byte[]> sent = Collections.synchronizedList(new ArrayList<byte[]>());
    volatile boolean open = true;
    volatile int closeCode = -1;
    volatile String closeReason;
    @Override public boolean isOpen() { return open; }
    @Override public void sendBinary(byte[] data) { if (open) sent.add(data); }
    @Override public void close(int code, String reason) { open = false; closeCode = code; closeReason = reason; }
  }

  static final class FakeControl implements Session.ControlViewer {
    final List<Map<String, Object>> json = Collections.synchronizedList(new ArrayList<Map<String, Object>>());
    volatile boolean open = true;
    volatile int closeCode = -1;
    volatile String closeReason;
    @Override public boolean isOpen() { return open; }
    @Override public void sendJson(Map<String, Object> msg) { if (open) json.add(msg); }
    @Override public void close(int code, String reason) { open = false; closeCode = code; closeReason = reason; }
    List<Map<String, Object>> ofType(String type) {
      List<Map<String, Object>> out = new ArrayList<>();
      synchronized (json) { for (Map<String, Object> m : json) if (type.equals(m.get("t"))) out.add(m); }
      return out;
    }
    Map<String, Object> last(String type) {
      List<Map<String, Object>> l = ofType(type);
      return l.isEmpty() ? null : l.get(l.size() - 1);
    }
    void clear() { json.clear(); }
    boolean waitFor(String type, int count, long timeoutMs) {
      long end = System.currentTimeMillis() + timeoutMs;
      while (System.currentTimeMillis() < end) {
        if (ofType(type).size() >= count) return true;
        try { Thread.sleep(5); } catch (InterruptedException e) { break; }
      }
      return ofType(type).size() >= count;
    }
  }

  static final class RecordingActions implements Session.Actions {
    final List<String> events = Collections.synchronizedList(new ArrayList<String>());
    @Override public void onPointer(int id, String phase, double x, double y, double p) { events.add("pointer:" + id + ":" + phase + ":" + x + ":" + y + ":" + p); }
    @Override public void onPinch(int[] ids, String phase, double cx, double cy, double scale, double angle) { events.add("pinch:" + ids[0] + "," + ids[1] + ":" + phase + ":" + scale + ":" + angle); }
    @Override public void onWheel(double x, double y, double dx, double dy) { events.add("wheel:" + dx + ":" + dy); }
    @Override public void onKey(String action) { events.add("key:" + action); }
    @Override public void onText(String mode, String value) { events.add("text:" + mode + ":" + value); }
    @Override public void onControlChanged(boolean enabled) { events.add("control:" + enabled); }
    @Override public void onProfileChanged(String name) { events.add("profile:" + name); }
    @Override public void onPausedChanged(boolean paused) { events.add("paused:" + paused); }
    @Override public void onViewerChanged(boolean connected) { events.add("viewer:" + connected); }
    @Override public void onTokenChanged(String token) { events.add("token:" + token); }
  }

  @SuppressWarnings("unchecked")
  private static void sessionTests() throws Exception {
    section("Session — configuration et état initial");
    Session s = new Session("K7M2QP", false, "balanced", 120);
    RecordingActions actions = new RecordingActions();
    s.setActions(actions);
    Map<String, Object> cfg = s.configJson();
    eq("config.v", 1L, cfg.get("v"));
    eq("config.token", "K7M2QP", cfg.get("token"));
    eq("config.transport", "mse", cfg.get("transport"));
    eq("config.transports", list("mse"), cfg.get("transports"));
    eq("config.profiles", list("eco", "balanced", "quality"), cfg.get("profiles"));
    eq("config.profile", "balanced", cfg.get("profile"));
    Map<String, Object> ctl = asMap(cfg.get("control"));
    eq("control.available", true, ctl.get("available"));
    eq("control.enabled (défaut OFF)", false, ctl.get("enabled"));
    Map<String, Object> app = asMap(cfg.get("app"));
    eq("app.name", "TeslaMirror", app.get("name"));
    eq("app.version", "0.2.0", app.get("version"));
    check("serverTime numérique", cfg.get("serverTime") instanceof Long);
    Map<String, Object> st = s.stateMessage();
    eq("state.t", "state", st.get("t"));
    eq("state.status initial", "waiting", st.get("status"));
    eq("state.control", false, st.get("control"));
    eq("snapshot compteurs", 0L, asMap(s.snapshot().get("counters")).get("connections"));

    section("Session — flux vidéo, 4001, états");
    final byte[] init = { 1, 2, 3, 4 };
    final byte[] init2 = { 9, 9, 9 };
    s.setVideoSource(new Session.VideoSource() { @Override public byte[] initSegment() { return init; } });
    s.updateVideoFormat(init, "video/mp4; codecs=\"avc1.42C01E\"", 720, 1600, 0);
    eq("codec config mis à jour", "video/mp4; codecs=\"avc1.42C01E\"", s.configJson().get("codec"));
    eq("phone.w", 720L, asMap(s.configJson().get("phone")).get("w"));
    eq("phone.h", 1600L, asMap(s.configJson().get("phone")).get("h"));

    FakeControl c1 = new FakeControl();
    Session.ControlHandle h1 = s.attachControl(c1);
    s.handleControl(h1, "{\"t\":\"hello\",\"v\":1,\"role\":\"viewer\",\"screen\":[1920,1080]}");
    check("hello → state", c1.waitFor("state", 1, 1000));
    eq("state.status waiting", "waiting", c1.last("state").get("status"));
    eq("hello journalisé", "hello", s.journalSlice(0).get(s.journalSize() - 1).get("type"));

    FakeVideo v1 = new FakeVideo();
    s.attachVideo(v1);
    eq("init envoyé au 1er viewer", 1, v1.sent.size());
    check("init identique", Arrays.equals(init, v1.sent.get(0)));
    eq("status → capturing", "capturing", s.status());
    check("state capturing diffusé", c1.waitFor("state", 2, 1000) && "capturing".equals(c1.last("state").get("status")));
    check("action viewer(true)", actions.events.contains("viewer:true"));

    s.pushFragment(new byte[] { 5, 6 }, 1, true, 2);
    eq("fragment envoyé", 2, v1.sent.size());
    eq("status → streaming", "streaming", s.status());
    check("state streaming diffusé", c1.waitFor("state", 3, 1000) && "streaming".equals(c1.last("state").get("status")));

    FakeVideo v2 = new FakeVideo();
    s.attachVideo(v2);
    check("ancien viewer fermé 4001", !v1.open && v1.closeCode == 4001 && "replaced".equals(v1.closeReason));
    eq("compteur replaced", 1L, asMap(s.snapshot().get("counters")).get("replaced"));
    eq("nouveau viewer reçoit l'init", 1, v2.sent.size());
    check("init v2", Arrays.equals(init, v2.sent.get(0)));
    eq("status après remplacement", "capturing", s.status());
    s.pushFragment(new byte[] { 7 }, 2, false, 1);
    eq("v1 ne reçoit plus rien", 2, v1.sent.size());
    eq("v2 reçoit le fragment", 2, v2.sent.size());
    eq("status redevient streaming", "streaming", s.status());

    s.updateVideoFormat(init2, "video/mp4; codecs=\"avc1.42C01E\"", 1600, 720, 0);
    eq("nouveau format → init envoyé", 3, v2.sent.size());
    check("init2", Arrays.equals(init2, v2.sent.get(2)));
    eq("phone.w mis à jour", 1600L, asMap(s.configJson().get("phone")).get("w"));

    s.setPaused(true);
    eq("pause → status paused", "paused", s.status());
    check("action paused(true)", actions.events.contains("paused:true"));
    int before = v2.sent.size();
    s.pushFragment(new byte[] { 8 }, 3, false, 1);
    eq("pause → aucun fragment envoyé", before, v2.sent.size());
    s.setPaused(false);
    eq("reprise → streaming", "streaming", s.status());
    s.pushFragment(new byte[] { 8 }, 3, false, 1);
    eq("reprise → fragment envoyé", before + 1, v2.sent.size());

    s.detachVideo(v2);
    eq("détachement → waiting", "waiting", s.status());

    section("Session — contrôle");
    c1.clear();
    s.handleControl(h1, "{\"t\":\"ping\",\"ts\":1734700000000}");
    Map<String, Object> pong = c1.last("pong");
    check("ping → pong", pong != null && Long.valueOf(1734700000000L).equals(pong.get("ts")) && pong.get("serverTs") instanceof Long);

    // Contrôle OFF : geste refusé, compté, toast warn (au plus 1 par 800 ms)
    s.handleControl(h1, "{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":0.5,\"y\":0.5}");
    Map<String, Object> snap = s.snapshot();
    eq("contrôle OFF → denied", 1L, asMap(snap.get("counters")).get("denied"));
    eq("contrôle OFF → pointer non compté", 0L, asMap(snap.get("counters")).get("pointers"));
    Map<String, Object> toast = c1.last("toast");
    check("toast warn contrôle désactivé", toast != null && "warn".equals(toast.get("level")) && "Contrôle désactivé sur le téléphone".equals(toast.get("msg")));
    check("aucun geste injecté", !actions.events.toString().contains("pointer:"));
    s.handleControl(h1, "{\"t\":\"key\",\"action\":\"back\"}");
    eq("2e refus compté", 2L, asMap(s.snapshot().get("counters")).get("denied"));
    eq("toast anti-spam (1 seul)", 1, c1.ofType("toast").size());

    // Activation par le viewer
    s.handleControl(h1, "{\"t\":\"control\",\"enabled\":true}");
    check("control → enabled", s.controlEnabled());
    check("state control=true diffusé", c1.last("state") != null && Boolean.TRUE.equals(c1.last("state").get("control")));
    check("action control:true", actions.events.contains("control:true"));

    c1.clear();
    s.handleControl(h1, "{\"t\":\"pointer\",\"id\":2,\"phase\":\"down\",\"x\":0.25,\"y\":0.75,\"p\":0.8}");
    s.handleControl(h1, "{\"t\":\"pointer\",\"id\":2,\"phase\":\"move\",\"x\":0.3,\"y\":0.8}");
    check("pointer down injecté", actions.events.contains("pointer:2:down:0.25:0.75:0.8"));
    check("pointer move injecté (p défaut 0.5)", actions.events.contains("pointer:2:move:0.3:0.8:0.5"));
    s.handleControl(h1, "{\"t\":\"pinch\",\"ids\":[3,4],\"phase\":\"move\",\"cx\":0.5,\"cy\":0.5,\"scale\":1.5,\"angle\":10}");
    check("pinch injecté", actions.events.contains("pinch:3,4:move:1.5:10.0"));
    s.handleControl(h1, "{\"t\":\"wheel\",\"x\":0.5,\"y\":0.5,\"dx\":0,\"dy\":120}");
    check("wheel injecté", actions.events.contains("wheel:0.0:120.0"));
    s.handleControl(h1, "{\"t\":\"key\",\"action\":\"home\"}");
    check("key injectée", actions.events.contains("key:home"));
    snap = s.snapshot();
    Map<String, Object> cnt = asMap(snap.get("counters"));
    eq("compteur pointers", 2L, cnt.get("pointers"));
    eq("compteur pinches", 1L, cnt.get("pinches"));
    eq("compteur wheels", 1L, cnt.get("wheels"));
    eq("compteur keys", 1L, cnt.get("keys"));

    // Texte : déduplication par seq
    s.handleControl(h1, "{\"t\":\"text\",\"seq\":5,\"mode\":\"replace\",\"value\":\"bonjour\"}");
    s.handleControl(h1, "{\"t\":\"text\",\"seq\":5,\"mode\":\"replace\",\"value\":\"bonjour\"}");
    s.handleControl(h1, "{\"t\":\"text\",\"seq\":4,\"mode\":\"replace\",\"value\":\"ancien\"}");
    s.handleControl(h1, "{\"t\":\"text\",\"seq\":6,\"mode\":\"commit\",\"value\":\"bonjour\"}");
    eq("textes acceptés", 2L, asMap(s.snapshot().get("counters")).get("texts"));
    eq("doublons ignorés", 2L, asMap(s.snapshot().get("counters")).get("duplicates"));
    check("ordre des textes", actions.events.contains("text:replace:bonjour") && actions.events.contains("text:commit:bonjour"));
    check("texte ancien ignoré", !actions.events.contains("text:replace:ancien"));

    // Messages invalides
    long invalidBefore = (Long) asMap(s.snapshot().get("counters")).get("invalid");
    s.handleControl(h1, "{pas du json");
    s.handleControl(h1, "{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":2,\"y\":0.5}");
    s.handleControl(h1, "{\"t\":\"inconnu\"}");
    eq("3 messages invalides comptés", invalidBefore + 3, asMap(s.snapshot().get("counters")).get("invalid"));

    // Profil
    c1.clear();
    s.handleControl(h1, "{\"t\":\"profile\",\"name\":\"quality\"}");
    eq("profil appliqué", "quality", s.profile());
    check("action profile:quality", actions.events.contains("profile:quality"));
    check("state profile=quality", c1.waitFor("state", 1, 1000) && "quality".equals(c1.last("state").get("profile")));
    check("toast profil", c1.waitFor("toast", 1, 1000) && "Profil : Qualité".equals(c1.last("toast").get("msg")));

    // Interrupteur côté téléphone
    c1.clear();
    s.setControl(false, "phone");
    check("setControl(false) → state", c1.waitFor("state", 1, 1000) && Boolean.FALSE.equals(c1.last("state").get("control")));
    s.setProfile("eco", "phone");
    eq("setProfile phone → eco", "eco", s.profile());
    s.setProfile("ultra", "phone");
    eq("setProfile invalide ignoré", "eco", s.profile());

    // Remplacement du viewer de contrôle → 4001
    FakeControl c2 = new FakeControl();
    Session.ControlHandle h2 = s.attachControl(c2);
    check("ancien viewer contrôle fermé 4001", !c1.open && c1.closeCode == 4001 && "replaced".equals(c1.closeReason));
    s.handleControl(h2, "{\"t\":\"hello\"}");
    check("nouveau viewer contrôle reçoit state", c2.waitFor("state", 1, 1000));

    // Statistiques (on remet d'abord les fenêtres à zéro avec un tick en pause)
    s.setPaused(true);
    s.tickStats();
    c2.clear();
    s.setPaused(false);
    FakeVideo v3 = new FakeVideo();
    s.attachVideo(v3);
    s.pushFragment(new byte[1000], 42, true, 3);
    s.tickStats();
    Map<String, Object> stats = c2.last("stats");
    check("stats émises", stats != null);
    if (stats != null) {
      eq("stats.fps", 3L, stats.get("fps"));
      eq("stats.bitrate", 8000L, stats.get("bitrate"));
      eq("stats.keyframe", 42L, stats.get("keyframe"));
      eq("stats.viewers", 1L, stats.get("viewers"));
    }
    s.setPaused(true);
    c2.clear();
    s.tickStats();
    stats = c2.last("stats");
    check("stats en pause : fps/bitrate 0", stats != null && Long.valueOf(0L).equals(stats.get("fps")) && Long.valueOf(0L).equals(stats.get("bitrate")));

    section("Session — rotation du jeton, arrêt");
    String old = s.token();
    String next = s.rotateToken(null);
    check("nouveau jeton valide et différent", Token.isValid(next) && !next.equals(old));
    check("spectateur vidéo fermé 1001", !v3.open && v3.closeCode == 1001 && "session ended".equals(v3.closeReason));
    check("spectateur contrôle fermé 1001", !c2.open && c2.closeCode == 1001 && "session ended".equals(c2.closeReason));
    eq("rotation → paused", "paused", s.status());
    check("action token changé", actions.events.contains("token:" + next));
    s.rotateToken("ABCDEF");
    eq("jeton imposé", "ABCDEF", s.token());
    s.shutdown();
    eq("arrêt → stopped", "stopped", s.status());
    eq("config après arrêt : jeton inchangé", "ABCDEF", s.configJson().get("token"));

    section("Session — limitation de débit (3 msg/s)");
    Session rl = new Session("K7M2QR", false, "balanced", 3);
    FakeControl cr = new FakeControl();
    Session.ControlHandle hr = rl.attachControl(cr);
    for (int i = 0; i < 6; i++) rl.handleControl(hr, "{\"t\":\"ping\",\"ts\":" + i + "}");
    eq("3 pongs sur 6 messages", 3, cr.ofType("pong").size());
    eq("3 messages limités", 3L, asMap(rl.snapshot().get("counters")).get("rateLimited"));
    rl.shutdown();

    section("Session — debugState / journal");
    Map<String, Object> dbg = s.debugState(0);
    eq("debugState.ok", true, dbg.get("ok"));
    check("debugState.state.token", "ABCDEF".equals(asMap(dbg.get("state")).get("token")));
    eq("debugState.journal = journal complet", s.journalSize(), asList(dbg.get("journal")).size());
    eq("journalFrom = since demandé", 0L, dbg.get("journalFrom"));
    Map<String, Object> dbgEnd = s.debugState(s.journalSize());
    eq("debugState(total) : journal vide", 0, asList(dbgEnd.get("journal")).size());
    eq("debugState(total) : journalFrom = total", (long) s.journalSize(), dbgEnd.get("journalFrom"));
    eq("debugState(999999) : journalFrom borné au total", (long) s.journalSize(), s.debugState(999999).get("journalFrom"));
  }

  /* ================================================================ */
  /* Muxeur fMP4                                                      */
  /* ================================================================ */

  private static byte[] hex(String s) {
    String clean = s.replace(" ", "");
    byte[] out = new byte[clean.length() / 2];
    for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(clean.substring(2 * i, 2 * i + 2), 16);
    return out;
  }

  private static byte[] concat(byte[]... parts) {
    int n = 0;
    for (byte[] p : parts) n += p.length;
    byte[] out = new byte[n];
    int off = 0;
    for (byte[] p : parts) { System.arraycopy(p, 0, out, off, p.length); off += p.length; }
    return out;
  }

  private static long u32(byte[] b, int o) {
    return ((long) (b[o] & 0xFF) << 24) | ((b[o + 1] & 0xFF) << 16) | ((b[o + 2] & 0xFF) << 8) | (b[o + 3] & 0xFF);
  }

  private static long u64(byte[] b, int o) {
    return (u32(b, o) << 32) | u32(b, o + 4);
  }

  private static String type(byte[] b, int o) {
    return new String(b, o + 4, 4, java.nio.charset.StandardCharsets.ISO_8859_1);
  }

  private static final String SPS_HEX = "6742C01EDA0280BFE5C04040401000000300100000030320F1831960";
  private static final String PPS_HEX = "68CE3880";

  private static void muxerTests() {
    section("Fmp4Muxer — segment d'init");
    byte[] sps = hex(SPS_HEX);
    byte[] pps = hex(PPS_HEX);
    byte[] sc = { 0, 0, 0, 1 };
    Fmp4Muxer m = new Fmp4Muxer();
    m.setNominalFps(30);
    m.setDimensions(640, 360);
    check("pas d'init sans SPS/PPS", m.initSegment() == null);
    check("setCodecConfig(csd0, csd1) prêt", m.setCodecConfig(concat(sc, sps), concat(sc, pps)));
    byte[] init = m.initSegment();
    check("init non nul", init != null && init.length > 100);
    eq("ftyp en tête", "ftyp", type(init, 0));
    eq("taille ftyp", 28L, u32(init, 0));
    int moovOff = (int) u32(init, 0);
    eq("moov suit ftyp", "moov", type(init, moovOff));
    eq("taille moov = reste de l'init", (long) (init.length - moovOff), u32(init, moovOff));
    eq("codec court depuis SPS", "avc1.42C01E", m.codecShort());
    eq("mime", "video/mp4; codecs=\"avc1.42C01E\"", m.mime());
    // mvhd v0 : 108 octets (comme la référence), rate 1.0, volume 1.0, next_track_ID = 2
    int mvhdOff = moovOff + 8;
    eq("mvhd en tête de moov", "mvhd", type(init, mvhdOff));
    eq("taille mvhd = 108", 108L, u32(init, mvhdOff));
    eq("mvhd.rate = 1.0", 0x00010000L, u32(init, mvhdOff + 8 + 20));
    eq("mvhd.volume = 1.0", 0x0100, ((init[mvhdOff + 8 + 24] & 0xFF) << 8) | (init[mvhdOff + 8 + 25] & 0xFF));
    eq("mvhd.next_track_ID = 2", 2L, u32(init, mvhdOff + 108 - 4));
    String initStr = new String(init, java.nio.charset.StandardCharsets.ISO_8859_1);
    check("init contient avc1, avcC, pasp, mvex, trex, mvhd, tkhd, mdhd, hdlr, vmhd, dref, stsd, stts, stsc, stsz, stco",
        initStr.contains("avc1") && initStr.contains("avcC") && initStr.contains("pasp") && initStr.contains("mvex")
            && initStr.contains("trex") && initStr.contains("mvhd") && initStr.contains("tkhd") && initStr.contains("mdhd")
            && initStr.contains("hdlr") && initStr.contains("vmhd") && initStr.contains("dref") && initStr.contains("stsd")
            && initStr.contains("stts") && initStr.contains("stsc") && initStr.contains("stsz") && initStr.contains("stco"));
    // avcC : version 1, profil 0x42, compat 0xC0, niveau 0x1E, longueur NAL 4 octets, 1 SPS, 1 PPS
    int idx = initStr.indexOf("avcC");
    check("avcC présent", idx > 0);
    int avcc = idx + 4;
    eq("avcC.configVersion", 1, init[avcc] & 0xFF);
    eq("avcC.profil", 0x42, init[avcc + 1] & 0xFF);
    eq("avcC.compat", 0xC0, init[avcc + 2] & 0xFF);
    eq("avcC.niveau", 0x1E, init[avcc + 3] & 0xFF);
    eq("avcC.lengthSizeMinusOne=3", 0xFF, init[avcc + 4] & 0xFF);
    eq("avcC.numSPS=1", 0xE1, init[avcc + 5] & 0xFF);
    eq("avcC.taille SPS", (long) sps.length, ((long) (init[avcc + 6] & 0xFF) << 8) | (init[avcc + 7] & 0xFF));
    check("avcC SPS identique", Arrays.equals(sps, Arrays.copyOfRange(init, avcc + 8, avcc + 8 + sps.length)));
    int ppsPos = avcc + 8 + sps.length;
    eq("avcC.numPPS=1", 1, init[ppsPos] & 0xFF);
    eq("avcC.taille PPS", (long) pps.length, ((long) (init[ppsPos + 1] & 0xFF) << 8) | (init[ppsPos + 2] & 0xFF));
    check("avcC PPS identique", Arrays.equals(pps, Arrays.copyOfRange(init, ppsPos + 3, ppsPos + 3 + pps.length)));
    // dimensions 640x360 dans tkhd (16.16) et avc1
    int avc1Pos = initStr.indexOf("avc1");
    eq("avc1.width", 640, ((init[avc1Pos + 28] & 0xFF) << 8) | (init[avc1Pos + 29] & 0xFF));
    eq("avc1.height", 360, ((init[avc1Pos + 30] & 0xFF) << 8) | (init[avc1Pos + 31] & 0xFF));

    // csd unique contenant SPS + PPS (et csd1 redondant) ; profil High → extension avcC
    Fmp4Muxer m2 = new Fmp4Muxer();
    byte[] spsHigh = hex("67640028ACD9405005BB0110000003001000000303C0F1831960");
    check("pas d'init tant que les dimensions manquent", !m2.setCodecConfig(concat(sc, spsHigh, sc, pps), concat(sc, pps)));
    m2.setDimensions(640, 360);
    check("init construit dès que les dimensions arrivent", m2.initSegment() != null);
    eq("codec High", "avc1.640028", m2.codecShort());
    Fmp4Muxer m3 = new Fmp4Muxer();
    m3.setDimensions(640, 360);
    check("SPS+PPS dans csd-0 (repli redondant dans csd-1)", m3.setCodecConfig(concat(sc, spsHigh, sc, pps), concat(sc, pps)));
    eq("m3 codec High", "avc1.640028", m3.codecShort());
    String s2 = new String(m2.initSegment(), java.nio.charset.StandardCharsets.ISO_8859_1);
    int a2 = s2.indexOf("avcC") + 4;
    eq("avcC High : extension chroma 4:2:0", 0xFD, m2.initSegment()[a2 + 8 + spsHigh.length + 3 + pps.length] & 0xFF);

    section("Fmp4Muxer — fragments");
    Fmp4Muxer mx = new Fmp4Muxer();
    mx.setNominalFps(30);
    mx.setDimensions(640, 360);
    mx.setCodecConfig(concat(sc, sps), concat(sc, pps));
    byte[] nal1 = hex("65AABBCC");
    byte[] nal2 = hex("41DDEE");
    byte[] sample1 = concat(sc, nal1, sc, nal2);       // IDR + P (Annex-B)
    byte[] sample2 = concat(sc, hex("41990011"));       // P
    byte[] sample3 = { 0, 0, 0, 3, 0x41, 0x22, 0x33 };  // déjà AVCC
    check("1re image gardée en attente", mx.writeSample(sample1, 1_000_000L, true) == null);
    byte[] frag1 = mx.writeSample(sample2, 1_033_333L, false);
    check("fragment 1 émis", frag1 != null);
    // Disposition : moof (100 o) = mfhd(16) + traf(76 : tfhd 16 + tfdt 20 + trun 32),
    // puis mdat (8 + données) ; les données AVCC commencent à l'offset 108.
    int avccLen = 4 + 4 + 4 + 3;
    eq("taille fragment = 100 + 8 + données", (long) (108 + avccLen), (long) frag1.length);
    eq("moof en tête", "moof", type(frag1, 0));
    eq("taille moof = 100", 100L, u32(frag1, 0));
    eq("mfhd", "mfhd", type(frag1, 8));
    eq("sequence = 1", 1L, u32(frag1, 20));
    eq("traf", "traf", type(frag1, 24));
    eq("tfhd", "tfhd", type(frag1, 32));
    eq("tfhd default-base-is-moof", 0x020000L, u32(frag1, 40) & 0xFFFFFF);
    eq("tfdt", "tfdt", type(frag1, 48));
    eq("tfdt v1", 1, frag1[56] & 0xFF);
    eq("tfdt baseMediaDecodeTime = 90000", 90000L, CoreTests.u64(frag1, 60));
    eq("trun", "trun", type(frag1, 68));
    eq("trun flags = data-offset+durée+taille+drapeaux", 0x000701L, u32(frag1, 76) & 0xFFFFFF);
    eq("trun sample_count = 1", 1L, u32(frag1, 80));
    eq("trun data_offset = 108", 108L, u32(frag1, 84));
    eq("trun duration = 3000", 3000L, u32(frag1, 88));
    eq("trun size = taille AVCC", (long) avccLen, u32(frag1, 92));
    eq("trun drapeaux image clé (0x02000000)", 0x02000000L, u32(frag1, 96));
    eq("mdat", "mdat", type(frag1, 100));
    eq("taille mdat", (long) (8 + avccLen), u32(frag1, 100));
    check("données AVCC (longueurs 4 octets)", Arrays.equals(concat(hex("00000004"), nal1, hex("00000003"), nal2), Arrays.copyOfRange(frag1, 108, 108 + avccLen)));

    byte[] frag2 = mx.writeSample(sample3, 1_066_666L, false);
    eq("fragment 2 : séquence = 2", 2L, u32(frag2, 20));
    eq("fragment 2 : tfdt = 93000", 93000L, u64(frag2, 60));
    eq("fragment 2 : durée = 3000", 3000L, u32(frag2, 88));
    eq("fragment 2 : drapeaux non clé (0x01010000)", 0x01010000L, u32(frag2, 96));
    eq("fragment 2 : mdat", "mdat", type(frag2, 100));
    // frag2 contient l'image 2 (Annex-B convertie en AVCC)
    check("fragment 2 : image 2 convertie en AVCC", Arrays.equals(concat(hex("00000004"), hex("41990011")), Arrays.copyOfRange(frag2, 108, frag2.length)));

    // Écart de pts irrégulier → durée réelle (clampée à 1 s max)
    byte[] frag3 = mx.writeSample(sample2, 1_166_666L, true);
    eq("fragment 3 : séquence = 3", 3L, u32(frag3, 20));
    eq("fragment 3 : tfdt = 96000", 96000L, u64(frag3, 60));
    eq("fragment 3 : durée = 9000 (écart réel)", 9000L, u32(frag3, 88));
    eq("fragment 3 : drapeaux non clé (image 3)", 0x01010000L, u32(frag3, 96));
    check("fragment 3 : image AVCC passée telle quelle", Arrays.equals(sample3, Arrays.copyOfRange(frag3, 108, frag3.length)));
    byte[] last = mx.flush();
    check("flush émet la dernière image", last != null && "moof".equals(type(last, 0)));
    eq("dernière image : séquence = 4", 4L, u32(last, 20));
    eq("dernière image : tfdt = 105000", 105000L, u64(last, 60));
    eq("dernière image : durée = 9000", 9000L, u32(last, 88));
    eq("dernière image : drapeaux clé", 0x02000000L, u32(last, 96));
    check("flush vide → null", mx.flush() == null);

    // reset() : tout est oublié, la séquence repart à 1
    mx.reset();
    check("reset efface l'init", mx.initSegment() == null && mx.writeSample(sample1, 0, true) == null);
    mx.setNominalFps(30);
    mx.setDimensions(1280, 720);
    check("reconfiguration 1280x720", mx.setCodecConfig(concat(sc, sps), concat(sc, pps)));
    check("image AVCC en premier", mx.writeSample(sample3, 500_000L, true) == null);
    byte[] fragA = mx.writeSample(sample2, 533_333L, false);
    eq("après reset : séquence = 1", 1L, u32(fragA, 20));
    eq("après reset : tfdt = 45000", 45000L, u64(fragA, 60));
    String s1280 = new String(mx.initSegment(), java.nio.charset.StandardCharsets.ISO_8859_1);
    int p1280 = s1280.indexOf("avc1");
    eq("nouvelles dimensions", 1280, ((mx.initSegment()[p1280 + 28] & 0xFF) << 8) | (mx.initSegment()[p1280 + 29] & 0xFF));

    section("Fmp4Muxer — garde-fous");
    Fmp4Muxer empty = new Fmp4Muxer();
    check("writeSample sans init → null", empty.writeSample(sample1, 0, true) == null);
    check("flush sans init → null", empty.flush() == null);
    check("setCodecConfig(null) → false", !empty.setCodecConfig(null, new byte[0]));
    empty.setNominalFps(30);
    empty.setDimensions(640, 360);
    byte[] garbage = { 0x12, 0x34, 0x56, 0x78, (byte) 0x9A };
    check("setCodecConfig(non-H264) → false", !empty.setCodecConfig(garbage, garbage));
    eq("fragment sans donnée ignoré", null, empty.writeSample(new byte[0], 0, false));
    byte[] annex = concat(sc, nal2, sc, hex("41EE"));
    List<Object> unused = new ArrayList<>(Collections.emptyList());
    check("liste utilitaire", unused.isEmpty() && new LinkedHashMap<String, Object>().isEmpty());
  }
}
