package com.teslamirror.core;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Serveur HTTP + WebSocket embarqué (SPEC §7.1), sans dépendance Android :
 * identique au simulateur tools/phone-sim.mjs pour les routes de session.
 *
 *   GET  /t/{token}            → 302 /t/{token}/
 *   GET  /t/{token}/           → page miroir (assets embarqués)
 *   GET  /t/{token}/viewer.js  → script de la page
 *   GET  /t/{token}/viewer.css → styles de la page
 *   GET  /t/{token}/config     → configuration de session
 *   WS   /t/{token}/signal     → flux fMP4 (init puis fragments moof+mdat)
 *   WS   /t/{token}/control    → messages de contrôle JSON
 *   GET  /health               → { ok, name, version, uptimeSec }
 */
public final class LocalServer {
  /** Source des fichiers de la page miroir (assets APK sur Android, dossier web/viewer en test). */
  public interface AssetSource {
    byte[] read(String name);
  }

  public static final String VERSION = Session.VERSION;

  private static final String CSP_VIEWER =
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
      + "media-src 'self' blob:; connect-src 'self' ws: wss:; base-uri 'none'; "
      + "form-action 'none'; frame-ancestors 'none'";
  private static final String CSP_PLAIN =
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
  private static final Pattern SESSION_PATH = Pattern.compile("^/t/([A-Za-z0-9]+)(/.*)?$");
  private static final Pattern WS_PATH = Pattern.compile("^/t/([A-Za-z0-9]+)/(signal|control)$");
  private static final int MAX_HEADER_BYTES = 16 * 1024;

  private final Session session;
  private final AssetSource assets;
  private final String appName;
  private final Set<Socket> sockets = Collections.newSetFromMap(new ConcurrentHashMap<Socket, Boolean>());

  private volatile boolean running;
  private ServerSocket serverSocket;
  private Thread acceptThread;

  public LocalServer(Session session, AssetSource assets) {
    this(session, assets, "teslamirror-android");
  }

  public LocalServer(Session session, AssetSource assets, String appName) {
    this.session = session;
    this.assets = assets;
    this.appName = appName;
  }

  /* ================================================================ */
  /* Cycle de vie                                                     */
  /* ================================================================ */

  /** Démarre l'écoute et retourne le port effectif (utile avec le port 0). */
  public int start(String bindHost, int port) throws IOException {
    if (running) return serverSocket.getLocalPort();
    ServerSocket ss = new ServerSocket();
    ss.setReuseAddress(true);
    String host = bindHost == null || bindHost.isEmpty() ? "0.0.0.0" : bindHost;
    ss.bind(new InetSocketAddress(host, port), 32);
    serverSocket = ss;
    running = true;
    acceptThread = new Thread(new Runnable() {
      @Override public void run() { acceptLoop(); }
    }, "tm-http-accept");
    acceptThread.setDaemon(true);
    acceptThread.start();
    return ss.getLocalPort();
  }

  public int port() {
    ServerSocket ss = serverSocket;
    return ss != null ? ss.getLocalPort() : -1;
  }

  public boolean isRunning() { return running; }

  public void stop() {
    running = false;
    try { if (serverSocket != null) serverSocket.close(); } catch (IOException ignored) { /* ignore */ }
    for (Socket s : sockets) {
      try { s.close(); } catch (IOException ignored) { /* ignore */ }
    }
    sockets.clear();
  }

  private void acceptLoop() {
    while (running) {
      try {
        final Socket socket = serverSocket.accept();
        sockets.add(socket);
        Thread t = new Thread(new Runnable() {
          @Override public void run() { handle(socket); }
        }, "tm-http-conn");
        t.setDaemon(true);
        t.start();
      } catch (IOException e) {
        if (!running) break;
      }
    }
  }

  /* ================================================================ */
  /* Requêtes HTTP                                                    */
  /* ================================================================ */

  private static final class Request {
    String method;
    String target;
    String path;
    String query;
    final Map<String, String> headers = new LinkedHashMap<>();
    String head;
  }

  /** Lit l'en-tête HTTP (jusqu'à CRLFCRLF) ; retourne null si connexion vide/fermée. */
  private static String readHead(InputStream in) throws IOException {
    ByteArrayOutputStream buf = new ByteArrayOutputStream(1024);
    int state = 0;
    for (;;) {
      int b = in.read();
      if (b < 0) {
        if (buf.size() == 0) return null;
        break;
      }
      buf.write(b);
      if (buf.size() > MAX_HEADER_BYTES) throw new IOException("en-tête trop volumineux");
      if (state == 0 && b == '\r') state = 1;
      else if (state == 1 && b == '\n') state = 2;
      else if (state == 2 && b == '\r') state = 3;
      else if (state == 3 && b == '\n') break;
      else state = (b == '\r') ? 1 : 0;
    }
    return new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
  }

  private static Request parseRequest(String head) {
    if (head == null) return null;
    String[] lines = head.split("\r\n");
    if (lines.length == 0) return null;
    String[] first = lines[0].split(" ");
    if (first.length < 3) return null;
    Request r = new Request();
    r.head = head;
    r.method = first[0].toUpperCase(Locale.ROOT);
    r.target = first[1];
    int q = r.target.indexOf('?');
    r.path = q >= 0 ? r.target.substring(0, q) : r.target;
    r.query = q >= 0 ? r.target.substring(q + 1) : "";
    for (int i = 1; i < lines.length; i++) {
      String line = lines[i];
      int c = line.indexOf(':');
      if (c <= 0) continue;
      r.headers.put(line.substring(0, c).trim().toLowerCase(Locale.ROOT), line.substring(c + 1).trim());
    }
    return r;
  }

  private void handle(Socket socket) {
    boolean handedOff = false;
    try {
      socket.setTcpNoDelay(true);
      socket.setSoTimeout(15_000);
      BufferedInputStream in = new BufferedInputStream(socket.getInputStream(), 8192);
      OutputStream out = socket.getOutputStream();
      String head = readHead(in);
      if (head == null) return;
      Request req = parseRequest(head);
      if (req == null) {
        sendText(out, 400, "Requête invalide", "text/plain; charset=utf-8", null, false);
        return;
      }
      boolean upgrade = req.headers.containsKey("upgrade")
          && req.headers.get("upgrade").toLowerCase(Locale.ROOT).contains("websocket");
      if (upgrade) {
        socket.setSoTimeout(0);
        handedOff = handleUpgrade(req, socket, in, out);
        return;
      }
      routeHttp(req, out);
    } catch (IOException e) {
      // connexion coupée par le client
    } finally {
      if (!handedOff) {
        try { socket.close(); } catch (IOException ignored) { /* ignore */ }
        sockets.remove(socket);
      }
    }
  }

  private void routeHttp(Request req, OutputStream out) throws IOException {
    String path = req.path;
    String method = req.method;
    boolean get = "GET".equals(method);
    boolean head = "HEAD".equals(method);
    boolean getOrHead = get || head;

    try {
      if ("/health".equals(path)) {
        long uptime = Math.round((System.currentTimeMillis() - session.startTimeMs()) / 1000.0);
        Map<String, Object> health = Json.obj("ok", true, "name", appName, "version", VERSION, "uptimeSec", uptime);
        sendJson(out, 200, health, head);
        return;
      }
      if ("/".equals(path)) {
        Map<String, String> extra = new LinkedHashMap<>();
        extra.put("Location", "/t/" + session.token() + "/");
        send(out, 302, "Found", null, new byte[0], extra, false, head);
        return;
      }

      Matcher m = SESSION_PATH.matcher(path);
      if (!m.matches()) {
        sendText(out, 404, "Introuvable", "text/plain; charset=utf-8", null, head);
        return;
      }
      String tok = m.group(1);
      String rest = m.group(2) != null ? m.group(2) : "";

      if (!tok.equals(session.token())) {
        if ("/config".equals(rest)) {
          sendJson(out, 404, Json.obj("ok", false, "error", "session_expired"), head);
        } else if (getOrHead) {
          sendText(out, 404, expiredPage(tok), "text/html; charset=utf-8", null, head);
        } else {
          sendText(out, 404, "Introuvable", "text/plain; charset=utf-8", null, head);
        }
        return;
      }

      if (rest.isEmpty()) {
        Map<String, String> extra = new LinkedHashMap<>();
        extra.put("Location", "/t/" + tok + "/");
        send(out, 302, "Found", null, new byte[0], extra, false, head);
        return;
      }
      if ("/".equals(rest)) {
        if (!getOrHead) { sendText(out, 405, "GET attendu", "text/plain; charset=utf-8", null, head); return; }
        serveAsset(out, "index.html", "text/html; charset=utf-8", head, session.token());
        return;
      }
      if ("/viewer.js".equals(rest)) {
        if (!getOrHead) { sendText(out, 405, "GET attendu", "text/plain; charset=utf-8", null, head); return; }
        serveAsset(out, "viewer.js", "text/javascript; charset=utf-8", head, session.token());
        return;
      }
      if ("/viewer.css".equals(rest)) {
        if (!getOrHead) { sendText(out, 405, "GET attendu", "text/plain; charset=utf-8", null, head); return; }
        serveAsset(out, "viewer.css", "text/css; charset=utf-8", head, session.token());
        return;
      }
      if ("/config".equals(rest)) {
        if (!getOrHead) { sendJson(out, 405, Json.obj("ok", false, "error", "GET attendu"), head); return; }
        sendJson(out, 200, session.configJson(), head);
        return;
      }
      sendText(out, 404, "Introuvable", "text/plain; charset=utf-8", null, head);
    } catch (RuntimeException e) {
      try { sendJson(out, 500, Json.obj("ok", false, "error", "Erreur interne"), head); } catch (IOException ignored) { /* ignore */ }
    }
  }

  private void serveAsset(OutputStream out, String name, String type, boolean head, String token) throws IOException {
    byte[] data = assets != null ? assets.read(name) : null;
    if (data == null) {
      sendText(out, 404, "Introuvable", "text/plain; charset=utf-8", null, head);
      return;
    }
    // La page se charge en relatif (viewer.css / viewer.js) : aucune substitution dans le HTML,
    // sauf l'URL des WebSockets construite par viewer.js à partir de location.pathname.
    Map<String, String> extra = new LinkedHashMap<>();
    extra.put("Content-Security-Policy", CSP_VIEWER);
    send(out, 200, "OK", type, data, extra, true, head);
  }

  /* ================================================================ */
  /* WebSocket                                                        */
  /* ================================================================ */

  private boolean handleUpgrade(Request req, Socket socket, InputStream in, OutputStream out) throws IOException {
    Matcher m = WS_PATH.matcher(req.path);
    if (!m.matches()) {
      rejectUpgrade(out, 404, "Not Found", null);
      return false;
    }
    if (!m.group(1).equals(session.token())) {
      rejectUpgrade(out, 404, "Not Found", "session_expired");
      return false;
    }
    String key = req.headers.get("sec-websocket-key");
    if (key == null || key.isEmpty()) {
      rejectUpgrade(out, 400, "Bad Request", "missing key");
      return false;
    }
    String kind = m.group(2);
    String response = "HTTP/1.1 101 Switching Protocols\r\n"
        + "Upgrade: websocket\r\n"
        + "Connection: Upgrade\r\n"
        + "Sec-WebSocket-Accept: " + WsConnection.acceptKey(key) + "\r\n\r\n";
    synchronized (out) {
      out.write(response.getBytes(StandardCharsets.ISO_8859_1));
      out.flush();
    }
    if ("signal".equals(kind)) attachSignal(socket, in, out);
    else attachControl(socket, in, out);
    return true;
  }

  private static void rejectUpgrade(OutputStream out, int status, String reason, String detail) throws IOException {
    String body = detail == null ? "" : detail;
    String resp = "HTTP/1.1 " + status + " " + reason + "\r\n"
        + "Connection: close\r\n"
        + "Content-Type: text/plain; charset=utf-8\r\n"
        + "Content-Length: " + body.length() + "\r\n"
        + "Cache-Control: no-store\r\n\r\n" + body;
    out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
    out.flush();
  }

  private void attachSignal(Socket socket, InputStream in, OutputStream out) {
    final VideoConn vc = new VideoConn();
    WsConnection conn = new WsConnection(socket, in, out, vc);
    vc.conn = conn;
    session.attachVideo(vc);
    conn.start();
  }

  private void attachControl(Socket socket, InputStream in, OutputStream out) {
    final ControlConn cc = new ControlConn();
    WsConnection conn = new WsConnection(socket, in, out, cc);
    cc.conn = conn;
    cc.handle = session.attachControl(cc);
    conn.start();
  }

  /** Spectateur du flux vidéo (/signal). */
  private final class VideoConn implements Session.VideoViewer, WsConnection.Listener {
    WsConnection conn;

    @Override public boolean isOpen() { return conn != null && conn.isOpen(); }
    @Override public void sendBinary(byte[] data) { if (conn != null) conn.sendBinary(data); }
    @Override public void close(int code, String reason) { if (conn != null) conn.close(code, reason); }

    @Override public void onText(String text) { /* le canal signal n'accepte que du binaire */ }
    @Override public void onBinary(byte[] data) { /* ignoré */ }
    @Override public void onClose(int code, String reason) { session.detachVideo(this); }
  }

  /** Spectateur du canal de contrôle (/control). */
  private final class ControlConn implements Session.ControlViewer, WsConnection.Listener {
    WsConnection conn;
    volatile Session.ControlHandle handle;

    @Override public boolean isOpen() { return conn != null && conn.isOpen(); }
    @Override public void sendJson(Map<String, Object> msg) { if (conn != null) conn.sendText(Json.stringify(msg)); }
    @Override public void close(int code, String reason) { if (conn != null) conn.close(code, reason); }

    @Override public void onText(String text) {
      Session.ControlHandle h = handle;
      if (h != null) session.handleControl(h, text);
    }
    @Override public void onBinary(byte[] data) { /* ignoré sur le canal JSON */ }
    @Override public void onClose(int code, String reason) {
      Session.ControlHandle h = handle;
      if (h != null) session.detachControl(h);
    }
  }

  /* ================================================================ */
  /* Réponses HTTP                                                    */
  /* ================================================================ */

  private void sendJson(OutputStream out, int status, Map<String, Object> obj, boolean head) throws IOException {
    send(out, status, reason(status), "application/json; charset=utf-8",
        Json.stringify(obj).getBytes(StandardCharsets.UTF_8), null, false, head);
  }

  private void sendText(OutputStream out, int status, String text, String type, Map<String, String> extra, boolean head) throws IOException {
    send(out, status, reason(status), type, text.getBytes(StandardCharsets.UTF_8), extra, false, head);
  }

  /**
   * @param viewerHeaders true pour la page miroir (CSP viewer), false pour la CSP « plain »
   */
  private void send(OutputStream out, int status, String reason, String type, byte[] body,
      Map<String, String> extra, boolean viewerHeaders, boolean head) throws IOException {
    StringBuilder sb = new StringBuilder(256);
    sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
    sb.append("Cache-Control: no-store\r\n");
    sb.append("X-Content-Type-Options: nosniff\r\n");
    sb.append("Referrer-Policy: no-referrer\r\n");
    sb.append("Content-Security-Policy: ").append(viewerHeaders ? CSP_VIEWER : CSP_PLAIN).append("\r\n");
    if (type != null) sb.append("Content-Type: ").append(type).append("\r\n");
    sb.append("Content-Length: ").append(body.length).append("\r\n");
    sb.append("Connection: close\r\n");
    if (extra != null) {
      for (Map.Entry<String, String> e : extra.entrySet()) {
        if ("Content-Security-Policy".equals(e.getKey())) continue; // déjà ajoutée ci-dessus
        sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
      }
    }
    sb.append("\r\n");
    synchronized (out) {
      out.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
      if (!head && body.length > 0) out.write(body);
      out.flush();
    }
  }

  private static String reason(int status) {
    switch (status) {
      case 200: return "OK";
      case 302: return "Found";
      case 400: return "Bad Request";
      case 404: return "Not Found";
      case 405: return "Method Not Allowed";
      default: return "Internal Server Error";
    }
  }

  /** Page « Session expirée » (même présentation que le simulateur). */
  static String expiredPage(String token) {
    String safe = token == null ? "" : token.replaceAll("[^A-Za-z0-9]", "");
    if (safe.length() > 12) safe = safe.substring(0, 12);
    return "<!doctype html>\n"
        + "<html lang=\"fr\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
        + "<meta name=\"color-scheme\" content=\"dark\"><title>TeslaMirror — Session expirée</title>\n"
        + "<style>\n"
        + "html,body{height:100%;margin:0;background:#05080f;color:#e9eff9;font-family:system-ui,-apple-system,\"Segoe UI\",Roboto,Arial,sans-serif;display:flex;align-items:center;justify-content:center;text-align:center}\n"
        + "main{max-width:560px;padding:32px}\n"
        + "h1{font-size:2rem;margin:0 0 12px;color:#fbbf24}\n"
        + "p{color:#94a6c2;font-size:1.15rem;line-height:1.5;margin:0 0 10px}\n"
        + "code{color:#22d3ee;font-family:ui-monospace,Consolas,monospace}\n"
        + "</style></head><body><main>\n"
        + "<h1>Session expirée</h1>\n"
        + "<p>Le jeton <code>" + safe + "</code> n’est plus valide.</p>\n"
        + "<p>Chaque partage crée une nouvelle adresse. Ouvrez l’application sur le téléphone et saisissez l’URL affichée à l’écran dans le navigateur de la Tesla.</p>\n"
        + "</main></body></html>";
  }
}
