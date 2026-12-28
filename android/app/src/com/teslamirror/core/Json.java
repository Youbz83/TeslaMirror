package com.teslamirror.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * JSON minimal (analyse + sérialisation), sans dépendance Android : utilisé par
 * le protocole de contrôle, le serveur local et les tests JVM.
 * Les objets sont des LinkedHashMap, les tableaux des ArrayList, les nombres
 * entiers des Long et les nombres décimaux des Double.
 */
public final class Json {
  private Json() {}

  public static final class ParseException extends Exception {
    public ParseException(String message) { super(message); }
  }

  public static Object parse(String text) throws ParseException {
    if (text == null) throw new ParseException("texte nul");
    Parser p = new Parser(text);
    p.skipWs();
    Object value = p.value();
    p.skipWs();
    if (p.pos != text.length()) throw new ParseException("caractère inattendu à la position " + p.pos);
    return value;
  }

  private static final class Parser {
    final String s;
    int pos;

    Parser(String s) { this.s = s; }

    void skipWs() {
      while (pos < s.length()) {
        char c = s.charAt(pos);
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') pos++;
        else break;
      }
    }

    char peek() throws ParseException {
      if (pos >= s.length()) throw new ParseException("fin inattendue");
      return s.charAt(pos);
    }

    Object value() throws ParseException {
      if (pos >= s.length()) throw new ParseException("fin inattendue");
      char c = s.charAt(pos);
      switch (c) {
        case '{': return object();
        case '[': return array();
        case '"': return string();
        case 't': literal("true"); return Boolean.TRUE;
        case 'f': literal("false"); return Boolean.FALSE;
        case 'n': literal("null"); return null;
        default: return number();
      }
    }

    void literal(String lit) throws ParseException {
      if (!s.startsWith(lit, pos)) throw new ParseException("littéral attendu : " + lit);
      pos += lit.length();
    }

    Map<String, Object> object() throws ParseException {
      Map<String, Object> map = new LinkedHashMap<>();
      pos++; // {
      skipWs();
      if (peek() == '}') { pos++; return map; }
      for (;;) {
        skipWs();
        if (peek() != '"') throw new ParseException("clé attendue");
        String key = string();
        skipWs();
        if (peek() != ':') throw new ParseException("':' attendu");
        pos++;
        skipWs();
        map.put(key, value());
        skipWs();
        char c = peek();
        pos++;
        if (c == '}') return map;
        if (c != ',') throw new ParseException("',' ou '}' attendu");
      }
    }

    List<Object> array() throws ParseException {
      List<Object> list = new ArrayList<>();
      pos++; // [
      skipWs();
      if (peek() == ']') { pos++; return list; }
      for (;;) {
        skipWs();
        list.add(value());
        skipWs();
        char c = peek();
        pos++;
        if (c == ']') return list;
        if (c != ',') throw new ParseException("',' ou ']' attendu");
      }
    }

    String string() throws ParseException {
      pos++; // "
      StringBuilder sb = new StringBuilder();
      for (;;) {
        if (pos >= s.length()) throw new ParseException("chaîne non terminée");
        char c = s.charAt(pos++);
        if (c == '"') return sb.toString();
        if (c == '\\') {
          if (pos >= s.length()) throw new ParseException("échappement incomplet");
          char e = s.charAt(pos++);
          switch (e) {
            case '"': sb.append('"'); break;
            case '\\': sb.append('\\'); break;
            case '/': sb.append('/'); break;
            case 'b': sb.append('\b'); break;
            case 'f': sb.append('\f'); break;
            case 'n': sb.append('\n'); break;
            case 'r': sb.append('\r'); break;
            case 't': sb.append('\t'); break;
            case 'u':
              if (pos + 4 > s.length()) throw new ParseException("\\u incomplet");
              int code = 0;
              for (int i = 0; i < 4; i++) {
                int d = Character.digit(s.charAt(pos++), 16);
                if (d < 0) throw new ParseException("\\u invalide");
                code = (code << 4) | d;
              }
              sb.append((char) code);
              break;
            default: throw new ParseException("échappement invalide");
          }
        } else if (c < 0x20) {
          throw new ParseException("caractère de contrôle dans une chaîne");
        } else {
          sb.append(c);
        }
      }
    }

    Object number() throws ParseException {
      int start = pos;
      if (pos < s.length() && s.charAt(pos) == '-') pos++;
      int digits = 0;
      while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') { pos++; digits++; }
      if (digits == 0) throw new ParseException("valeur attendue");
      boolean integral = true;
      if (pos < s.length() && s.charAt(pos) == '.') {
        integral = false;
        pos++;
        int frac = 0;
        while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') { pos++; frac++; }
        if (frac == 0) throw new ParseException("partie décimale attendue");
      }
      if (pos < s.length() && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
        integral = false;
        pos++;
        if (pos < s.length() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
        int exp = 0;
        while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') { pos++; exp++; }
        if (exp == 0) throw new ParseException("exposant attendu");
      }
      String token = s.substring(start, pos);
      if (integral) {
        try { return Long.valueOf(Long.parseLong(token)); } catch (NumberFormatException ignored) { /* trop grand → Double */ }
      }
      return Double.valueOf(Double.parseDouble(token));
    }
  }

  public static String stringify(Object value) {
    StringBuilder sb = new StringBuilder();
    write(sb, value);
    return sb.toString();
  }

  @SuppressWarnings("unchecked")
  private static void write(StringBuilder sb, Object value) {
    if (value == null) {
      sb.append("null");
    } else if (value instanceof String) {
      quote(sb, (String) value);
    } else if (value instanceof Boolean) {
      sb.append(((Boolean) value).booleanValue() ? "true" : "false");
    } else if (value instanceof Double || value instanceof Float) {
      double d = ((Number) value).doubleValue();
      if (Double.isNaN(d) || Double.isInfinite(d)) sb.append("null");
      else if (d == Math.rint(d) && Math.abs(d) < 1e15) sb.append((long) d);
      else sb.append(Double.toString(d));
    } else if (value instanceof Number) {
      sb.append(value.toString());
    } else if (value instanceof Map) {
      sb.append('{');
      boolean first = true;
      for (Map.Entry<Object, Object> e : ((Map<Object, Object>) value).entrySet()) {
        if (!first) sb.append(',');
        first = false;
        quote(sb, String.valueOf(e.getKey()));
        sb.append(':');
        write(sb, e.getValue());
      }
      sb.append('}');
    } else if (value instanceof Iterable) {
      sb.append('[');
      boolean first = true;
      for (Object item : (Iterable<Object>) value) {
        if (!first) sb.append(',');
        first = false;
        write(sb, item);
      }
      sb.append(']');
    } else if (value instanceof Object[]) {
      sb.append('[');
      Object[] arr = (Object[]) value;
      for (int i = 0; i < arr.length; i++) {
        if (i > 0) sb.append(',');
        write(sb, arr[i]);
      }
      sb.append(']');
    } else if (value instanceof int[]) {
      sb.append('[');
      int[] arr = (int[]) value;
      for (int i = 0; i < arr.length; i++) {
        if (i > 0) sb.append(',');
        sb.append(arr[i]);
      }
      sb.append(']');
    } else {
      quote(sb, String.valueOf(value));
    }
  }

  private static void quote(StringBuilder sb, String s) {
    sb.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"': sb.append("\\\""); break;
        case '\\': sb.append("\\\\"); break;
        case '\b': sb.append("\\b"); break;
        case '\f': sb.append("\\f"); break;
        case '\n': sb.append("\\n"); break;
        case '\r': sb.append("\\r"); break;
        case '\t': sb.append("\\t"); break;
        default:
          if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
          else sb.append(c);
      }
    }
    sb.append('"');
  }

  /** Construit un objet JSON ordonné : obj("a", 1, "b", "x"). */
  public static Map<String, Object> obj(Object... kv) {
    Map<String, Object> map = new LinkedHashMap<>();
    for (int i = 0; i + 1 < kv.length; i += 2) map.put((String) kv[i], kv[i + 1]);
    return map;
  }

  public static List<Object> arr(Object... items) {
    List<Object> list = new ArrayList<>(items.length);
    for (Object item : items) list.add(item);
    return list;
  }

  /* ---------------- Accès typés ---------------- */

  public static String str(Map<String, Object> m, String key) {
    Object v = m.get(key);
    return v instanceof String ? (String) v : null;
  }

  public static double num(Map<String, Object> m, String key, double def) {
    Object v = m.get(key);
    return v instanceof Number ? ((Number) v).doubleValue() : def;
  }

  public static long lng(Map<String, Object> m, String key, long def) {
    Object v = m.get(key);
    return v instanceof Number ? ((Number) v).longValue() : def;
  }

  public static boolean bool(Map<String, Object> m, String key, boolean def) {
    Object v = m.get(key);
    return v instanceof Boolean ? ((Boolean) v).booleanValue() : def;
  }
}
