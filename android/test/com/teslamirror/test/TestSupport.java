package com.teslamirror.test;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Mini harnais de tests JVM (aucune dépendance) : compteurs et vérifications. */
public final class TestSupport {
  private TestSupport() {}

  public static int passed;
  public static int failed;
  public static final List<String> failures = new ArrayList<>();

  public static void section(String name) {
    System.out.println("== " + name);
  }

  public static void check(String name, boolean ok) {
    if (ok) {
      passed++;
      System.out.println("  OK   " + name);
    } else {
      failed++;
      failures.add(name);
      System.out.println("  FAIL " + name);
    }
  }

  public static void eq(String name, Object expected, Object actual) {
    boolean ok = expected == null ? actual == null : expected.equals(actual);
    if (!ok) System.out.println("       attendu=" + expected + " obtenu=" + actual);
    check(name, ok);
  }

  public static void neq(String name, Object unexpected, Object actual) {
    boolean ok = unexpected == null ? actual != null : !unexpected.equals(actual);
    if (!ok) System.out.println("       ne devait pas être " + unexpected);
    check(name, ok);
  }

  public static void near(String name, double expected, double actual, double eps) {
    boolean ok = Math.abs(expected - actual) <= eps;
    if (!ok) System.out.println("       attendu=" + expected + " obtenu=" + actual);
    check(name, ok);
  }

  @SuppressWarnings("unchecked")
  public static Map<String, Object> asMap(Object o) {
    return o instanceof Map ? (Map<String, Object>) o : null;
  }

  @SuppressWarnings("unchecked")
  public static List<Object> asList(Object o) {
    return o instanceof List ? (List<Object>) o : null;
  }

  public static Map<String, Object> map(Object... kv) {
    Map<String, Object> m = new LinkedHashMap<>();
    for (int i = 0; i + 1 < kv.length; i += 2) m.put(String.valueOf(kv[i]), kv[i + 1]);
    return m;
  }

  public static List<Object> list(Object... items) {
    List<Object> l = new ArrayList<>();
    for (Object i : items) l.add(i);
    return l;
  }
}
