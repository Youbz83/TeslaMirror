package com.teslamirror;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.SocketException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;

/**
 * Détection de l'adresse IPv4 du partage de connexion (hotspot) pour :
 *   - afficher l'URL à ouvrir dans le navigateur Tesla ;
 *   - lier idéalement le serveur à l'interface du hotspot.
 *
 * Les noms d'interfaces varient selon les constructeurs : ap0, swlan0, softap0, wlan1,
 * rndis0, usb0… En l'absence d'interface de hotspot identifiable, le serveur écoute sur
 * toutes les interfaces (0.0.0.0) et l'URL affichée utilise la première adresse privée.
 */
final class HotspotIp {
  private HotspotIp() {}

  private static final class Candidate {
    final String ip;
    final String name;
    final int score;

    Candidate(String ip, String name, int score) {
      this.ip = ip;
      this.name = name;
      this.score = score;
    }
  }

  private static int score(String name) {
    String n = name.toLowerCase(Locale.ROOT);
    if (n.contains("ap") && !n.contains("wlan") && !n.startsWith("rmnet")) return 4; // ap0, softap0…
    if (n.contains("softap") || n.contains("swlan") || n.contains("wifiap") || n.contains("hotspot")) return 4;
    if (n.contains("rndis") || n.contains("usb")) return 3;
    if (n.contains("p2p")) return 2;
    if (n.contains("wlan") || n.contains("wifi")) return 2;
    return 1;
  }

  private static List<Candidate> candidates() {
    List<Candidate> out = new ArrayList<>();
    try {
      Enumeration<NetworkInterface> ifs = NetworkInterface.getNetworkInterfaces();
      if (ifs == null) return out;
      while (ifs.hasMoreElements()) {
        NetworkInterface ni = ifs.nextElement();
        try {
          if (!ni.isUp() || ni.isLoopback()) continue;
        } catch (SocketException e) {
          continue;
        }
        String name = ni.getName();
        String lower = name.toLowerCase(Locale.ROOT);
        if (lower.startsWith("rmnet") || lower.startsWith("dummy") || lower.startsWith("tun") || lower.startsWith("ppp")) {
          continue;
        }
        for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
          InetAddress a = ia.getAddress();
          if (a instanceof Inet4Address && !a.isLoopbackAddress() && a.isSiteLocalAddress()) {
            out.add(new Candidate(a.getHostAddress(), name, score(name)));
          }
        }
      }
    } catch (SocketException ignored) {
      // Aucune interface disponible.
    }
    Collections.sort(out, new Comparator<Candidate>() {
      @Override public int compare(Candidate a, Candidate b) {
        return Integer.compare(b.score, a.score);
      }
    });
    return out;
  }

  /** Adresse IPv4 à afficher dans l'URL (jamais null). */
  static String displayAddress() {
    List<Candidate> c = candidates();
    if (!c.isEmpty()) return c.get(0).ip;
    return "127.0.0.1";
  }

  /**
   * Adresse d'écoute : l'IP d'une interface de hotspot dédiée (ap/softap/swlan/rndis),
   * sinon 0.0.0.0 pour écouter sur toutes les interfaces (Wi-Fi, hotspot, USB).
   */
  static String bindHost() {
    for (Candidate c : candidates()) {
      if (c.score >= 3) return c.ip;
    }
    return "0.0.0.0";
  }
}
