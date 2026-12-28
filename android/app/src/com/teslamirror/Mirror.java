package com.teslamirror;

import com.teslamirror.core.LocalServer;
import com.teslamirror.core.Session;

/**
 * État partagé (processus) entre l'interface {@link MainActivity}, le service de partage
 * {@link MirrorService} et le service d'accessibilité {@link TeslaAccessibilityService}.
 */
final class Mirror {
  private Mirror() {}

  static volatile Session session;
  static volatile LocalServer server;
  static volatile ScreenEncoder encoder;
  static volatile MirrorService service;
  static volatile String url = "";
  static volatile String lastError = "";
  static volatile boolean starting = false;
  static volatile long startingAt = 0L;

  static boolean isActive() {
    return service != null && session != null;
  }

  static void beginStarting() {
    starting = true;
    startingAt = System.currentTimeMillis();
    lastError = "";
  }

  static void publish(MirrorService svc, Session sess, LocalServer srv, ScreenEncoder enc, String urlStr) {
    service = svc;
    session = sess;
    server = srv;
    encoder = enc;
    url = urlStr != null ? urlStr : "";
    lastError = "";
    starting = false;
  }

  static void clear(String error) {
    service = null;
    session = null;
    server = null;
    encoder = null;
    url = "";
    starting = false;
    if (error != null) lastError = error;
  }
}
