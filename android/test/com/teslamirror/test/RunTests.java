package com.teslamirror.test;

/** Point d'entrée des tests JVM du cœur Android (`node android/test/run-tests.mjs`). */
public final class RunTests {
  public static void main(String[] args) throws Exception {
    CoreTests.runAll();
    if (!java.util.Arrays.asList(args).contains("--core-only")) ServerTests.runAll();
    System.out.println();
    System.out.println("Tests JVM : " + TestSupport.passed + " réussis, " + TestSupport.failed + " échoué(s)");
    if (TestSupport.failed > 0) {
      System.out.println("Échecs : " + TestSupport.failures);
      System.exit(1);
    }
    System.exit(0);
  }
}
