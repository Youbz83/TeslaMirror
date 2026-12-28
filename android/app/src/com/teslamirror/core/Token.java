package com.teslamirror.core;

import java.security.SecureRandom;

/** Jeton de session : 6 caractères base32 sans caractères ambigus (ni I, L, O, ni 0, 1). */
public final class Token {
  private Token() {}

  public static final String ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  public static final int LENGTH = 6;
  private static final SecureRandom RANDOM = new SecureRandom();

  public static String generate() {
    StringBuilder sb = new StringBuilder(LENGTH);
    for (int i = 0; i < LENGTH; i++) sb.append(ALPHABET.charAt(RANDOM.nextInt(ALPHABET.length())));
    return sb.toString();
  }

  public static boolean isValid(String candidate) {
    if (candidate == null || candidate.length() != LENGTH) return false;
    for (int i = 0; i < candidate.length(); i++) {
      if (ALPHABET.indexOf(candidate.charAt(i)) < 0) return false;
    }
    return true;
  }
}
