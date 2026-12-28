package com.teslamirror.core;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * WebSocket RFC 6455 côté serveur, minimal et sans dépendance (utilisé par
 * LocalServer sur Android et dans les tests JVM).
 *
 * - lecture dans un thread dédié (messages texte/binaires, fragmentation, ping/pong, close) ;
 * - écriture dans un thread dédié alimenté par une file (les appels sendText/sendBinary
 *   ne bloquent jamais l'appelant : important pour l'encodeur et le verrou de Session) ;
 * - close(code, raison) est idempotent et prioritaire sur les trames en attente.
 */
public final class WsConnection {
  public interface Listener {
    void onText(String text);
    void onBinary(byte[] data);
    void onClose(int code, String reason);
  }

  public static final String GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  private static final int MAX_FRAME = 128 * 1024;
  private static final int MAX_QUEUE = 512;

  private static final class Frame {
    final int opcode;
    final byte[] payload;
    final boolean closeAfter;
    Frame(int opcode, byte[] payload, boolean closeAfter) {
      this.opcode = opcode;
      this.payload = payload;
      this.closeAfter = closeAfter;
    }
  }

  private final Socket socket;
  private final InputStream in;
  private final OutputStream out;
  private final Listener listener;
  private final LinkedBlockingQueue<Frame> queue = new LinkedBlockingQueue<>();
  private final AtomicBoolean closing = new AtomicBoolean(false);
  private final AtomicBoolean notified = new AtomicBoolean(false);
  private final Object writeLock = new Object();
  private volatile boolean finished;

  public WsConnection(Socket socket, InputStream in, OutputStream out, Listener listener) {
    this.socket = socket;
    this.in = in;
    this.out = out;
    this.listener = listener != null ? listener : new Listener() {
      @Override public void onText(String text) {}
      @Override public void onBinary(byte[] data) {}
      @Override public void onClose(int code, String reason) {}
    };
  }

  /** Clé d'acceptation RFC 6455 : Base64(SHA-1(clé + GUID)). */
  public static String acceptKey(String key) {
    try {
      MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
      byte[] digest = sha1.digest((key + GUID).getBytes(StandardCharsets.ISO_8859_1));
      return Base64.getEncoder().encodeToString(digest);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-1 indisponible", e);
    }
  }

  public boolean isOpen() { return !finished && !closing.get(); }

  /** Démarre les threads de lecture et d'écriture (une seule fois). */
  public void start() {
    Thread reader = new Thread(new Runnable() {
      @Override public void run() { readLoop(); }
    }, "tm-ws-read");
    reader.setDaemon(true);
    Thread writer = new Thread(new Runnable() {
      @Override public void run() { writeLoop(); }
    }, "tm-ws-write");
    writer.setDaemon(true);
    writer.start();
    reader.start();
  }

  public void sendText(String text) {
    if (closing.get() || finished) return;
    queue.offer(new Frame(0x1, text.getBytes(StandardCharsets.UTF_8), false));
  }

  public void sendBinary(byte[] data) {
    if (closing.get() || finished || data == null) return;
    queue.offer(new Frame(0x2, data, false));
  }

  /** Fermeture propre : trame close (code + raison) puis clôture TCP. Idempotent. */
  public void close(int code, String reason) {
    if (!closing.compareAndSet(false, true)) return;
    byte[] r = reason == null ? new byte[0] : reason.getBytes(StandardCharsets.UTF_8);
    if (r.length > 123) {
      byte[] cut = new byte[123];
      System.arraycopy(r, 0, cut, 0, 123);
      r = cut;
    }
    byte[] payload = new byte[2 + r.length];
    payload[0] = (byte) ((code >>> 8) & 0xFF);
    payload[1] = (byte) (code & 0xFF);
    System.arraycopy(r, 0, payload, 2, r.length);
    queue.clear();
    queue.offer(new Frame(0x8, payload, true));
  }

  private void writeLoop() {
    try {
      for (;;) {
        Frame f = queue.take();
        writeFrame(f.opcode, f.payload);
        if (f.closeAfter) break;
      }
    } catch (IOException e) {
      // pair déconnecté
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } finally {
      closeSocket();
      finish(1006, "");
    }
  }

  private void writeFrame(int opcode, byte[] payload) throws IOException {
    synchronized (writeLock) {
      out.write(0x80 | (opcode & 0x0F));
      int len = payload.length;
      if (len < 126) {
        out.write(len);
      } else if (len <= 0xFFFF) {
        out.write(126);
        out.write((len >>> 8) & 0xFF);
        out.write(len & 0xFF);
      } else {
        out.write(127);
        long l = len;
        for (int i = 7; i >= 0; i--) out.write((int) ((l >>> (8 * i)) & 0xFF));
      }
      out.write(payload);
      out.flush();
    }
  }

  private int readByte() throws IOException {
    int b = in.read();
    if (b < 0) throw new IOException("EOF");
    return b;
  }

  private byte[] readN(int n) throws IOException {
    byte[] buf = new byte[n];
    int off = 0;
    while (off < n) {
      int r = in.read(buf, off, n - off);
      if (r < 0) throw new IOException("EOF");
      off += r;
    }
    return buf;
  }

  private void readLoop() {
    int closeCode = 1006;
    String closeReason = "";
    try {
      ByteArrayOutputStream frag = null;
      int fragOpcode = 0;
      for (;;) {
        int b0 = readByte();
        int b1 = readByte();
        boolean fin = (b0 & 0x80) != 0;
        int opcode = b0 & 0x0F;
        boolean masked = (b1 & 0x80) != 0;
        long len = b1 & 0x7F;
        if (len == 126) len = ((long) readByte() << 8) | readByte();
        else if (len == 127) {
          len = 0;
          for (int i = 0; i < 8; i++) len = (len << 8) | readByte();
        }
        if (len < 0 || len > MAX_FRAME) {
          closeCode = 1009;
          closeReason = "message too big";
          sendCloseOnly(1009, "");
          break;
        }
        byte[] mask = masked ? readN(4) : null;
        byte[] payload = readN((int) len);
        if (masked) {
          for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        if (opcode == 0x8) {
          if (payload.length >= 2) {
            closeCode = ((payload[0] & 0xFF) << 8) | (payload[1] & 0xFF);
          } else {
            closeCode = 1000;
          }
          if (payload.length > 2) closeReason = new String(payload, 2, payload.length - 2, StandardCharsets.UTF_8);
          sendCloseOnly(closeCode == 1006 ? 1000 : closeCode, "");
          break;
        } else if (opcode == 0x9) {
          if (!closing.get()) queue.offer(new Frame(0xA, payload, false));
        } else if (opcode == 0xA) {
          // pong : sans effet
        } else if (opcode == 0x1 || opcode == 0x2) {
          if (fin) {
            deliver(opcode, payload);
          } else {
            fragOpcode = opcode;
            frag = new ByteArrayOutputStream();
            frag.write(payload);
          }
        } else if (opcode == 0x0) {
          if (frag != null) {
            frag.write(payload);
            if (fin) {
              deliver(fragOpcode, frag.toByteArray());
              frag = null;
            }
          }
        } else {
          sendCloseOnly(1002, "protocol error");
          closeCode = 1002;
          break;
        }
      }
    } catch (IOException e) {
      // déconnexion brutale : code 1006
    } finally {
      finish(closeCode, closeReason);
    }
  }

  private void deliver(int opcode, byte[] payload) {
    if (closing.get()) return;
    try {
      if (opcode == 0x1) listener.onText(new String(payload, StandardCharsets.UTF_8));
      else listener.onBinary(payload);
    } catch (RuntimeException ignored) {
      // un callback défaillant ne doit pas tuer la lecture
    }
  }

  /** Demande l'envoi d'une trame close (sans écraser une fermeture déjà demandée). */
  private void sendCloseOnly(int code, String reason) {
    if (closing.get()) return;
    closing.set(true);
    byte[] r = reason.getBytes(StandardCharsets.UTF_8);
    byte[] payload = new byte[2 + r.length];
    payload[0] = (byte) ((code >>> 8) & 0xFF);
    payload[1] = (byte) (code & 0xFF);
    System.arraycopy(r, 0, payload, 2, r.length);
    queue.clear();
    queue.offer(new Frame(0x8, payload, true));
  }

  private void finish(int code, String reason) {
    finished = true;
    // Si aucune trame de fermeture n'a encore été demandée (EOF brutal, erreur),
    // on en envoie une pour réveiller le thread d'écriture, qui fermera le socket.
    if (closing.compareAndSet(false, true)) {
      int c = (code == 1006 || code <= 0) ? 1000 : code;
      byte[] payload = new byte[2];
      payload[0] = (byte) ((c >>> 8) & 0xFF);
      payload[1] = (byte) (c & 0xFF);
      queue.clear();
      queue.offer(new Frame(0x8, payload, true));
    }
    if (notified.compareAndSet(false, true)) {
      try {
        listener.onClose(code, reason);
      } catch (RuntimeException ignored) {
        // ignore
      }
    }
  }

  private void closeSocket() {
    try { socket.close(); } catch (IOException ignored) { /* ignore */ }
  }
}
