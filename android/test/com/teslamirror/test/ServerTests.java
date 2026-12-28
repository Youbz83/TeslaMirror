package com.teslamirror.test;

import static com.teslamirror.test.TestSupport.*;

import com.teslamirror.core.Json;
import com.teslamirror.core.LocalServer;
import com.teslamirror.core.Session;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/** Tests d'intégration du serveur embarqué (HTTP + WebSocket) avec le client JDK. */
public final class ServerTests {
  private ServerTests() {}

  interface Condition { boolean ok() throws Exception; }

  static boolean waitUntil(Condition c, long timeoutMs) throws Exception {
    long end = System.currentTimeMillis() + timeoutMs;
    while (System.currentTimeMillis() < end) {
      if (c.ok()) return true;
      Thread.sleep(10);
    }
    return c.ok();
  }

  /* ================================================================ */
  /* Client WebSocket JDK                                             */
  /* ================================================================ */

  static final class WsClient implements WebSocket.Listener {
    final BlockingQueue<Object> inbox = new LinkedBlockingQueue<>();
    final StringBuilder text = new StringBuilder();
    final ByteArrayOutputStream bin = new ByteArrayOutputStream();
    volatile int closeCode = -1;
    volatile String closeReason = "";
    volatile boolean closed;
    WebSocket ws;

    @Override public void onOpen(WebSocket webSocket) { webSocket.request(1); }

    @Override public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
      text.append(data);
      if (last) {
        inbox.add(text.toString());
        text.setLength(0);
      }
      webSocket.request(1);
      return null;
    }

    @Override public CompletionStage<?> onBinary(WebSocket webSocket, ByteBuffer data, boolean last) {
      byte[] chunk = new byte[data.remaining()];
      data.get(chunk);
      bin.write(chunk, 0, chunk.length);
      if (last) {
        inbox.add(bin.toByteArray());
        bin.reset();
      }
      webSocket.request(1);
      return null;
    }

    @Override public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
      closeCode = statusCode;
      closeReason = reason == null ? "" : reason;
      closed = true;
      inbox.add("__CLOSED__");
      return null;
    }

    @Override public void onError(WebSocket webSocket, Throwable error) {
      closed = true;
      inbox.add("__ERROR__");
    }

    void send(String json) throws Exception {
      ws.sendText(json, true).get(3, TimeUnit.SECONDS);
    }

    /** Attend un message JSON satisfaisant le prédicat (les autres textes sont ignorés). */
    @SuppressWarnings("unchecked")
    Map<String, Object> nextJson(java.util.function.Predicate<Map<String, Object>> pred, long timeoutMs) throws Exception {
      long end = System.currentTimeMillis() + timeoutMs;
      for (;;) {
        long remain = end - System.currentTimeMillis();
        if (remain <= 0) return null;
        Object item = inbox.poll(remain, TimeUnit.MILLISECONDS);
        if (item == null) return null;
        if (!(item instanceof String)) continue;
        String s = (String) item;
        if (s.startsWith("__")) continue;
        try {
          Object parsed = Json.parse(s);
          if (parsed instanceof Map) {
            Map<String, Object> m = (Map<String, Object>) parsed;
            if (pred == null || pred.test(m)) return m;
          }
        } catch (Json.ParseException ignored) { /* ignore */ }
      }
    }

    byte[] nextBinary(long timeoutMs) throws Exception {
      long end = System.currentTimeMillis() + timeoutMs;
      for (;;) {
        long remain = end - System.currentTimeMillis();
        if (remain <= 0) return null;
        Object item = inbox.poll(remain, TimeUnit.MILLISECONDS);
        if (item == null) return null;
        if (item instanceof byte[]) return (byte[]) item;
      }
    }

    boolean awaitClosed(long timeoutMs) throws Exception {
      long end = System.currentTimeMillis() + timeoutMs;
      while (System.currentTimeMillis() < end) {
        if (closed) return true;
        Thread.sleep(10);
      }
      return closed;
    }
  }

  private static final HttpClient HTTP = HttpClient.newBuilder()
      .version(HttpClient.Version.HTTP_1_1)
      .connectTimeout(Duration.ofSeconds(3))
      .followRedirects(HttpClient.Redirect.NEVER)
      .build();

  static HttpResponse<String> http(String method, String url) throws Exception {
    HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(4));
    if ("GET".equals(method)) b.GET();
    else if ("HEAD".equals(method)) b.method("HEAD", HttpRequest.BodyPublishers.noBody());
    else b.method(method, HttpRequest.BodyPublishers.noBody());
    return HTTP.send(b.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
  }

  static WsClient openWs(String url) {
    WsClient c = new WsClient();
    try {
      c.ws = HTTP.newWebSocketBuilder().connectTimeout(Duration.ofSeconds(4)).buildAsync(URI.create(url), c).get(5, TimeUnit.SECONDS);
      return c;
    } catch (ExecutionException e) {
      Throwable cause = e.getCause() != null ? e.getCause() : e;
      System.out.println("       handshake échoué : " + cause.getClass().getSimpleName() + " " + cause.getMessage());
      return null;
    } catch (Exception e) {
      System.out.println("       handshake échoué : " + e);
      return null;
    }
  }

  /* ================================================================ */
  /* Scénario                                                         */
  /* ================================================================ */

  @SuppressWarnings("unchecked")
  public static void runAll() throws Exception {
    final Path viewerDir = Paths.get(System.getProperty("tm.viewerDir", "web/viewer"));
    LocalServer.AssetSource assetSource = new LocalServer.AssetSource() {
      @Override public byte[] read(String name) {
        try { return Files.readAllBytes(viewerDir.resolve(name)); } catch (Exception e) { return null; }
      }
    };
    byte[] indexBytes = assetSource.read("index.html");
    check("assets web/viewer présents (" + viewerDir.toAbsolutePath() + ")", indexBytes != null && assetSource.read("viewer.js") != null && assetSource.read("viewer.css") != null);

    final byte[] init = { 0x11, 0x22, 0x33, 0x44 };
    final byte[] frag1 = { 0x51, 0x52, 0x53 };
    final byte[] frag2 = { 0x61, 0x62, 0x63, 0x64 };
    Session session = new Session("K7M2QP", true, "balanced", 120);
    final CoreTests.RecordingActions actions = new CoreTests.RecordingActions();
    session.setActions(actions);
    session.updateVideoFormat(init, "video/mp4; codecs=\"avc1.42C01E\"", 640, 360, 0);
    session.setVideoSource(new Session.VideoSource() { @Override public byte[] initSegment() { return init; } });

    LocalServer server = new LocalServer(session, assetSource, "teslamirror-android");
    int port = server.start("127.0.0.1", 0);
    String base = "http://127.0.0.1:" + port;
    String wsBase = "ws://127.0.0.1:" + port;
    System.out.println("       serveur de test sur " + base);

    try {
      /* ---------------- HTTP ---------------- */
      section("HTTP — santé, redirections, page miroir");
      HttpResponse<String> r = http("GET", base + "/health");
      eq("GET /health → 200", 200, r.statusCode());
      Map<String, Object> health = asMap(Json.parse(r.body()));
      eq("health.ok", true, health.get("ok"));
      eq("health.name", "teslamirror-android", health.get("name"));
      eq("health.version", "0.2.0", health.get("version"));
      check("health.uptimeSec numérique", health.get("uptimeSec") instanceof Number);

      r = http("GET", base + "/");
      eq("GET / → 302", 302, r.statusCode());
      eq("Location /", "/t/K7M2QP/", r.headers().firstValue("location").orElse(""));

      r = http("GET", base + "/t/K7M2QP");
      eq("GET /t/{token} → 302", 302, r.statusCode());
      eq("Location /t/{token}", "/t/K7M2QP/", r.headers().firstValue("location").orElse(""));

      r = http("GET", base + "/t/K7M2QP/");
      eq("GET /t/{token}/ → 200", 200, r.statusCode());
      check("page = index.html embarqué", indexBytes != null && java.util.Arrays.equals(indexBytes, r.body().getBytes(StandardCharsets.UTF_8)));
      eq("Content-Type html", "text/html; charset=utf-8", r.headers().firstValue("content-type").orElse(""));
      eq("Cache-Control no-store", "no-store", r.headers().firstValue("cache-control").orElse(""));
      eq("X-Content-Type-Options", "nosniff", r.headers().firstValue("x-content-type-options").orElse(""));
      eq("Referrer-Policy", "no-referrer", r.headers().firstValue("referrer-policy").orElse(""));
      String csp = r.headers().firstValue("content-security-policy").orElse("");
      check("CSP viewer stricte", csp.contains("default-src 'self'") && csp.contains("script-src 'self'") && csp.contains("connect-src 'self' ws: wss:") && !csp.contains("unsafe-inline"));

      r = http("HEAD", base + "/t/K7M2QP/");
      eq("HEAD /t/{token}/ → 200", 200, r.statusCode());
      eq("HEAD sans corps", "", r.body());

      r = http("GET", base + "/t/K7M2QP/viewer.js");
      eq("GET viewer.js → 200", 200, r.statusCode());
      eq("Content-Type js", "text/javascript; charset=utf-8", r.headers().firstValue("content-type").orElse(""));
      eq("viewer.js = fichier source", new String(assetSource.read("viewer.js"), StandardCharsets.UTF_8), r.body());

      r = http("GET", base + "/t/K7M2QP/viewer.css");
      eq("GET viewer.css → 200", 200, r.statusCode());
      eq("Content-Type css", "text/css; charset=utf-8", r.headers().firstValue("content-type").orElse(""));
      eq("viewer.css = fichier source", new String(assetSource.read("viewer.css"), StandardCharsets.UTF_8), r.body());

      section("HTTP — configuration et erreurs");
      r = http("GET", base + "/t/K7M2QP/config");
      eq("GET config → 200", 200, r.statusCode());
      eq("config Content-Type", "application/json; charset=utf-8", r.headers().firstValue("content-type").orElse(""));
      check("config CSP plain", r.headers().firstValue("content-security-policy").orElse("").contains("default-src 'none'"));
      Map<String, Object> cfg = asMap(Json.parse(r.body()));
      eq("config.v", 1L, cfg.get("v"));
      eq("config.token", "K7M2QP", cfg.get("token"));
      eq("config.transport", "mse", cfg.get("transport"));
      eq("config.codec", "video/mp4; codecs=\"avc1.42C01E\"", cfg.get("codec"));
      eq("config.transports", list("mse"), cfg.get("transports"));
      eq("config.phone", map("w", 640L, "h", 360L, "rotation", 0L), cfg.get("phone"));
      eq("config.control", map("available", true, "enabled", true), cfg.get("control"));
      eq("config.profiles", list("eco", "balanced", "quality"), cfg.get("profiles"));
      eq("config.profile", "balanced", cfg.get("profile"));
      eq("config.app", map("name", "TeslaMirror", "version", "0.2.0"), cfg.get("app"));
      check("config.serverTime", cfg.get("serverTime") instanceof Number);

      r = http("GET", base + "/t/k7m2qp/config");
      eq("mauvais jeton (casse) /config → 404", 404, r.statusCode());
      eq("404 JSON session_expired", map("ok", false, "error", "session_expired"), asMap(Json.parse(r.body())));

      r = http("GET", base + "/t/AAAAAA/");
      eq("mauvais jeton page → 404", 404, r.statusCode());
      check("page Session expirée", r.body().contains("Session expirée") && r.body().contains("AAAAAA") && r.body().contains("n’est plus valide"));
      check("page expirée : CSP plain", r.headers().firstValue("content-security-policy").orElse("").contains("default-src 'none'"));

      r = http("POST", base + "/t/AAAAAA/");
      eq("mauvais jeton POST → 404 texte", 404, r.statusCode());
      eq("corps sobre", "Introuvable", r.body());

      r = http("GET", base + "/t/K7M2QP/inconnu");
      eq("chemin inconnu sous session → 404", 404, r.statusCode());
      eq("corps Introuvable", "Introuvable", r.body());

      r = http("POST", base + "/t/K7M2QP/");
      eq("POST page → 405", 405, r.statusCode());

      r = http("POST", base + "/t/K7M2QP/config");
      eq("POST config → 405 JSON", 405, r.statusCode());
      eq("405 corps JSON", map("ok", false, "error", "GET attendu"), asMap(Json.parse(r.body())));

      r = http("GET", base + "/inconnu");
      eq("route inconnue → 404", 404, r.statusCode());
      check("requête invalide → 400", rawHttp(port, "NIMPORTE QUOI\r\n\r\n").startsWith("HTTP/1.1 400"));

      section("WebSocket — refus d'upgrade et contrôle");
      check("WS signal mauvais jeton refusé", openWs(wsBase + "/t/AAAAAA/signal") == null);
      check("WS control mauvais jeton refusé", openWs(wsBase + "/t/AAAAAA/control") == null);
      check("WS chemin inconnu refusé", openWs(wsBase + "/t/K7M2QP/autre") == null);
      eq("aucun viewer après refus", "waiting", session.status());

      WsClient ctrl = openWs(wsBase + "/t/K7M2QP/control");
      check("WS control ouvert", ctrl != null);
      if (ctrl != null) {
        ctrl.send("{\"t\":\"hello\",\"v\":1,\"role\":\"viewer\",\"screen\":[1920,1080]}");
        Map<String, Object> state = ctrl.nextJson(m -> "state".equals(m.get("t")), 2000);
        check("hello → state", state != null);
        if (state != null) {
          eq("state.status waiting", "waiting", state.get("status"));
          eq("state.control true", true, state.get("control"));
          eq("state.transport mse", "mse", state.get("transport"));
          eq("state.profile balanced", "balanced", state.get("profile"));
          eq("state.phone", map("w", 640L, "h", 360L, "rotation", 0L), state.get("phone"));
        }
        ctrl.send("{\"t\":\"ping\",\"ts\":1734700000000}");
        Map<String, Object> pong = ctrl.nextJson(m -> "pong".equals(m.get("t")), 2000);
        check("ping → pong", pong != null && Long.valueOf(1734700000000L).equals(pong.get("ts")) && pong.get("serverTs") instanceof Number);

        ctrl.send("{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":0.5,\"y\":0.25,\"p\":0.6}");
        ctrl.send("{\"t\":\"pointer\",\"id\":1,\"phase\":\"up\",\"x\":0.5,\"y\":0.25}");
        check("pointer → action injectée", waitUntil(() -> actions.events.contains("pointer:1:down:0.5:0.25:0.6") && actions.events.contains("pointer:1:up:0.5:0.25:0.5"), 1500));
        ctrl.send("{\"t\":\"pinch\",\"ids\":[2,3],\"phase\":\"move\",\"cx\":0.5,\"cy\":0.5,\"scale\":1.25,\"angle\":-5}");
        ctrl.send("{\"t\":\"key\",\"action\":\"back\"}");
        ctrl.send("{\"t\":\"wheel\",\"x\":0.5,\"y\":0.5,\"dx\":0,\"dy\":-120}");
        ctrl.send("{\"t\":\"text\",\"seq\":1,\"mode\":\"replace\",\"value\":\"bonjour\"}");
        ctrl.send("{\"t\":\"text\",\"seq\":1,\"mode\":\"replace\",\"value\":\"bonjour\"}");
        check("pinch/key/wheel/texte injectés",
            waitUntil(() -> actions.events.contains("pinch:2,3:move:1.25:-5.0")
                && actions.events.contains("key:back") && actions.events.contains("wheel:0.0:-120.0")
                && actions.events.contains("text:replace:bonjour"), 1500));
        check("doublon texte ignoré", waitUntil(() -> Long.valueOf(1L).equals(asMap(session.snapshot().get("counters")).get("duplicates")), 1500));

        ctrl.send("{\"t\":\"profile\",\"name\":\"quality\"}");
        Map<String, Object> stQ = ctrl.nextJson(m -> "state".equals(m.get("t")) && "quality".equals(m.get("profile")), 2000);
        check("profil → state quality", stQ != null);
        Map<String, Object> tQ = ctrl.nextJson(m -> "toast".equals(m.get("t")), 2000);
        check("profil → toast", tQ != null && "Profil : Qualité".equals(tQ.get("msg")));
        eq("profil appliqué", "quality", session.profile());

        ctrl.send("{pas du json");
        ctrl.send("{\"t\":\"pointer\",\"id\":1,\"phase\":\"down\",\"x\":9,\"y\":0.5}");
        check("2 messages invalides comptés", waitUntil(() -> Long.valueOf(2L).equals(asMap(session.snapshot().get("counters")).get("invalid")), 1500));

        // Contrôle coupé côté téléphone
        session.setControl(false, "phone");
        Map<String, Object> stOff = ctrl.nextJson(m -> "state".equals(m.get("t")) && Boolean.FALSE.equals(m.get("control")), 2000);
        check("setControl(false) → state control=false", stOff != null);
        ctrl.send("{\"t\":\"pointer\",\"id\":4,\"phase\":\"down\",\"x\":0.1,\"y\":0.1}");
        Map<String, Object> toastOff = ctrl.nextJson(m -> "toast".equals(m.get("t")) && "warn".equals(m.get("level")), 2000);
        check("geste refusé → toast warn", toastOff != null && "Contrôle désactivé sur le téléphone".equals(toastOff.get("msg")));
        check("geste refusé compté (denied=1)", waitUntil(() -> Long.valueOf(1L).equals(asMap(session.snapshot().get("counters")).get("denied")), 1500));
        check("aucun gesture id 4 injecté", !actions.events.toString().contains("pointer:4:"));
        session.setControl(true, "phone");
        Map<String, Object> stOn = ctrl.nextJson(m -> "state".equals(m.get("t")) && Boolean.TRUE.equals(m.get("control")), 2000);
        check("setControl(true) → state control=true", stOn != null);

        // Remplacement du viewer de contrôle
        WsClient ctrl2 = openWs(wsBase + "/t/K7M2QP/control");
        check("2e viewer contrôle ouvert", ctrl2 != null);
        check("ancien viewer contrôle fermé", ctrl.awaitClosed(2000));
        eq("code de fermeture 4001", 4001, ctrl.closeCode);
        eq("raison replaced", "replaced", ctrl.closeReason);
        eq("compteur replaced", 1L, asMap(session.snapshot().get("counters")).get("replaced"));
        ctrl2.send("{\"t\":\"hello\"}");
        check("2e viewer reçoit state", ctrl2.nextJson(m -> "state".equals(m.get("t")), 2000) != null);

        /* ---------------- Signal vidéo ---------------- */
        section("WebSocket — flux vidéo fMP4");
        WsClient sig1 = openWs(wsBase + "/t/K7M2QP/signal");
        check("WS signal ouvert", sig1 != null);
        if (sig1 != null) {
          byte[] first = sig1.nextBinary(2000);
          check("init reçu à l'ouverture", java.util.Arrays.equals(init, first));
          eq("status → capturing", "capturing", session.status());
          Map<String, Object> stCap = ctrl2.nextJson(m -> "state".equals(m.get("t")), 2000);
          check("state capturing diffusé", stCap != null && "capturing".equals(stCap.get("status")));

          session.pushFragment(frag1, 1, true, 1);
          check("fragment 1 reçu", java.util.Arrays.equals(frag1, sig1.nextBinary(2000)));
          eq("status → streaming", "streaming", session.status());
          Map<String, Object> stStr = ctrl2.nextJson(m -> "state".equals(m.get("t")), 2000);
          check("state streaming diffusé", stStr != null && "streaming".equals(stStr.get("status")));

          WsClient sig2 = openWs(wsBase + "/t/K7M2QP/signal");
          check("2e viewer signal ouvert", sig2 != null);
          check("ancien viewer signal fermé", sig1.awaitClosed(2000));
          eq("code 4001 signal", 4001, sig1.closeCode);
          eq("raison replaced signal", "replaced", sig1.closeReason);
          check("2e viewer reçoit init", sig2 != null && java.util.Arrays.equals(init, sig2.nextBinary(2000)));
          session.pushFragment(frag2, 2, false, 1);
          check("fragment 2 reçu par le 2e viewer", sig2 != null && java.util.Arrays.equals(frag2, sig2.nextBinary(2000)));
          Thread.sleep(150);
          boolean oldGotBinary = false;
          for (Object o : sig1.inbox) if (o instanceof byte[]) oldGotBinary = true;
          check("l'ancien viewer ne reçoit plus de fragment", !oldGotBinary);
          check("compteur replaced = 2", Long.valueOf(2L).equals(asMap(session.snapshot().get("counters")).get("replaced")));

          // Déconnexion propre du viewer → waiting
          try { sig2.ws.sendClose(1000, "bye").get(2, TimeUnit.SECONDS); } catch (Exception ignored) { /* déjà fermé */ }
          check("déconnexion signal → waiting", waitUntil(() -> "waiting".equals(session.status()), 2500));
          Map<String, Object> stWait = ctrl2.nextJson(m -> "state".equals(m.get("t")) && "waiting".equals(m.get("status")), 2000);
          check("state waiting diffusé", stWait != null);

          // Pause / reprise avec un viewer connecté : aucun fragment pendant la pause
          WsClient sig3 = openWs(wsBase + "/t/K7M2QP/signal");
          check("WS signal réouvert + init", sig3 != null && java.util.Arrays.equals(init, sig3.nextBinary(2000)));
          check("state capturing (2e connexion)", ctrl2.nextJson(m -> "state".equals(m.get("t")) && "capturing".equals(m.get("status")), 2000) != null);
          session.setPaused(true);
          check("state paused diffusé", ctrl2.nextJson(m -> "state".equals(m.get("t")) && "paused".equals(m.get("status")), 2000) != null);
          session.pushFragment(frag1, 3, true, 1);
          Thread.sleep(120);
          boolean gotWhilePaused = false;
          for (Object o : sig3.inbox) if (o instanceof byte[]) gotWhilePaused = true;
          check("aucun fragment envoyé pendant la pause", !gotWhilePaused);
          session.setPaused(false);
          check("state capturing après reprise", ctrl2.nextJson(m -> "state".equals(m.get("t")) && "capturing".equals(m.get("status")), 2000) != null);
          session.pushFragment(frag2, 4, false, 1);
          check("fragment reçu après reprise", java.util.Arrays.equals(frag2, sig3.nextBinary(2000)));
          check("state streaming après reprise", ctrl2.nextJson(m -> "state".equals(m.get("t")) && "streaming".equals(m.get("status")), 2000) != null);

          /* ---------------- Rotation du jeton ---------------- */
          section("WebSocket — rotation du jeton et arrêt");
          session.rotateToken("NEWT0K".replace('0', 'Q'));
          String newToken = session.token();
          check("jeton renouvelé", "NEWTQK".equals(newToken) && !"K7M2QP".equals(newToken));
          check("viewer contrôle fermé 1001", ctrl2.awaitClosed(2000) && ctrl2.closeCode == 1001 && "session ended".equals(ctrl2.closeReason));
          check("viewer signal fermé 1001", sig3.awaitClosed(2000) && sig3.closeCode == 1001 && "session ended".equals(sig3.closeReason));
          check("status → paused", "paused".equals(session.status()));
          check("ancien jeton /config → 404 JSON", http("GET", base + "/t/K7M2QP/config").statusCode() == 404);
          r = http("GET", base + "/t/" + newToken + "/config");
          check("nouveau jeton /config → 200", r.statusCode() == 200 && newToken.equals(asMap(Json.parse(r.body())).get("token")));
          check("WS ancien jeton refusé", openWs(wsBase + "/t/K7M2QP/signal") == null);
          WsClient sigNew = openWs(wsBase + "/t/" + newToken + "/signal");
          check("WS nouveau jeton accepté + init", sigNew != null && java.util.Arrays.equals(init, sigNew.nextBinary(2000)));
        }
      }

      /* ---------------- Limitation de débit ---------------- */
      section("WebSocket — limitation de débit (5 msg/s)");
      final Session limited = new Session("K7M2QL", true, "balanced", 5);
      LocalServer server2 = new LocalServer(limited, assetSource, "teslamirror-android");
      int port2 = server2.start("127.0.0.1", 0);
      try {
        WsClient lc = openWs("ws://127.0.0.1:" + port2 + "/t/K7M2QL/control");
        check("WS contrôle (session limitée) ouvert", lc != null);
        if (lc != null) {
          for (int i = 0; i < 8; i++) lc.send("{\"t\":\"ping\",\"ts\":" + i + "}");
          int pongs = 0;
          for (int i = 0; i < 5; i++) if (lc.nextJson(m -> "pong".equals(m.get("t")), 1500) != null) pongs++;
          Map<String, Object> p6 = lc.nextJson(m -> "pong".equals(m.get("t")), 300);
          eq("5 pongs reçus sur 8 pings", 5, pongs);
          check("6e ping non répondu", p6 == null);
          eq("compteur rateLimited = 3", 3L, asMap(limited.snapshot().get("counters")).get("rateLimited"));
          try { lc.ws.sendClose(1000, "").get(2, TimeUnit.SECONDS); } catch (Exception ignored) { /* ignore */ }
        }
      } finally {
        server2.stop();
      }
    } finally {
      server.stop();
    }

    section("Serveur — arrêt");
    check("serveur arrêté", !server.isRunning());
    boolean refused = false;
    try { http("GET", base + "/health"); } catch (Exception e) { refused = true; }
    check("connexions refusées après arrêt", refused);
    session.shutdown();
  }

  /** Envoie une requête HTTP brute et retourne la réponse (pour les cas malformés). */
  static String rawHttp(int port, String request) throws Exception {
    try (java.net.Socket s = new java.net.Socket("127.0.0.1", port)) {
      s.setSoTimeout(2000);
      s.getOutputStream().write(request.getBytes(StandardCharsets.ISO_8859_1));
      s.getOutputStream().flush();
      java.io.InputStream in = s.getInputStream();
      ByteArrayOutputStream buf = new ByteArrayOutputStream();
      byte[] chunk = new byte[1024];
      int r;
      while ((r = in.read(chunk)) > 0) {
        buf.write(chunk, 0, r);
        if (buf.size() > 8192) break;
      }
      return new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
    }
  }
}
