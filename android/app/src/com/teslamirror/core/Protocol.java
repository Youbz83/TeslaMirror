package com.teslamirror.core;

import java.util.List;
import java.util.Map;

/** Validation des messages de contrôle (SPEC §7.2), miroir exact de tools/phone-sim.mjs. */
public final class Protocol {
  private Protocol() {}

  public static final String[] PROFILES = { "eco", "balanced", "quality" };
  public static final String[] KEY_ACTIONS = { "back", "home", "recents", "volume_up", "volume_down", "power" };
  public static final String[] POINTER_PHASES = { "down", "move", "up", "cancel" };
  public static final String[] TEXT_MODES = { "replace", "commit", "key" };
  public static final int MAX_TEXT_LENGTH = 2000;

  public static String profileLabel(String name) {
    if ("eco".equals(name)) return "Économie";
    if ("balanced".equals(name)) return "Équilibré";
    if ("quality".equals(name)) return "Qualité";
    return name;
  }

  public static boolean isProfile(Object name) {
    return contains(PROFILES, name);
  }

  public static boolean contains(String[] values, Object v) {
    if (!(v instanceof String)) return false;
    for (String s : values) if (s.equals(v)) return true;
    return false;
  }

  public static boolean isNum(Object v) {
    return v instanceof Number;
  }

  public static boolean in01(Object v) {
    if (!(v instanceof Number)) return false;
    double d = ((Number) v).doubleValue();
    return !Double.isNaN(d) && d >= 0 && d <= 1;
  }

  public static boolean isInt(Object v, long min, long max) {
    if (v instanceof Long || v instanceof Integer || v instanceof Short || v instanceof Byte) {
      long x = ((Number) v).longValue();
      return x >= min && x <= max;
    }
    if (v instanceof Double || v instanceof Float) {
      double d = ((Number) v).doubleValue();
      return !Double.isInfinite(d) && d == Math.rint(d) && d >= min && d <= max;
    }
    return false;
  }

  /** Retourne null si le message est valide, sinon une chaîne décrivant le refus. */
  @SuppressWarnings("unchecked")
  public static String validate(Object msg) {
    if (!(msg instanceof Map)) return "objet JSON attendu";
    Map<String, Object> m = (Map<String, Object>) msg;
    Object type = m.get("t");
    if (!(type instanceof String)) return "type de message inconnu : " + shortText(String.valueOf(type));
    switch ((String) type) {
      case "hello":
        if (m.containsKey("role") && !"viewer".equals(m.get("role"))) return "role invalide";
        return null;
      case "ping":
        return isNum(m.get("ts")) ? null : "ping.ts invalide";
      case "pointer":
        if (!isInt(m.get("id"), 0, 31)) return "pointer.id invalide";
        if (!contains(POINTER_PHASES, m.get("phase"))) return "pointer.phase invalide";
        if (!in01(m.get("x")) || !in01(m.get("y"))) return "pointer.x/y hors bornes [0,1]";
        if (m.containsKey("p") && !in01(m.get("p"))) return "pointer.p hors bornes [0,1]";
        return null;
      case "pinch": {
        Object idsObj = m.get("ids");
        if (!(idsObj instanceof List)) return "pinch.ids invalide (2 identifiants distincts attendus)";
        List<Object> ids = (List<Object>) idsObj;
        if (ids.size() != 2 || !isInt(ids.get(0), 0, 31) || !isInt(ids.get(1), 0, 31)
            || ((Number) ids.get(0)).longValue() == ((Number) ids.get(1)).longValue()) {
          return "pinch.ids invalide (2 identifiants distincts attendus)";
        }
        if (!contains(POINTER_PHASES, m.get("phase"))) return "pinch.phase invalide";
        if (!in01(m.get("cx")) || !in01(m.get("cy"))) return "pinch.cx/cy hors bornes [0,1]";
        if (!isNum(m.get("scale")) || ((Number) m.get("scale")).doubleValue() <= 0 || ((Number) m.get("scale")).doubleValue() > 100) {
          return "pinch.scale invalide";
        }
        if (!isNum(m.get("angle")) || Math.abs(((Number) m.get("angle")).doubleValue()) > 36000) return "pinch.angle invalide";
        return null;
      }
      case "wheel":
        if (!in01(m.get("x")) || !in01(m.get("y"))) return "wheel.x/y hors bornes [0,1]";
        if (!isNum(m.get("dx")) || !isNum(m.get("dy"))
            || Math.abs(((Number) m.get("dx")).doubleValue()) > 1e5
            || Math.abs(((Number) m.get("dy")).doubleValue()) > 1e5) return "wheel.dx/dy invalide";
        return null;
      case "key":
        return contains(KEY_ACTIONS, m.get("action")) ? null : "key.action inconnue";
      case "text":
        if (!isInt(m.get("seq"), 0, 1000000000L)) return "text.seq invalide";
        if (!contains(TEXT_MODES, m.get("mode"))) return "text.mode invalide";
        if (!(m.get("value") instanceof String) || ((String) m.get("value")).length() > MAX_TEXT_LENGTH) return "text.value invalide";
        return null;
      case "control":
        return (m.get("enabled") instanceof Boolean) ? null : "control.enabled booléen attendu";
      case "profile":
        return isProfile(m.get("name")) ? null : "profile.name inconnu";
      default:
        return "type de message inconnu : " + shortText((String) type);
    }
  }

  private static String shortText(String s) {
    return s.length() > 32 ? s.substring(0, 32) : s;
  }
}
