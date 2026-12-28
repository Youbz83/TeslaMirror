package com.teslamirror;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.graphics.Point;
import android.hardware.display.DisplayManager;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.WindowManager;

import com.teslamirror.core.LocalServer;
import com.teslamirror.core.Profiles;
import com.teslamirror.core.Session;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

/**
 * Service de premier plan du partage d'écran.
 *
 * Cycle de vie (SPEC §6.2) :
 *   1. démarrage en premier plan (type mediaProjection) AVANT getMediaProjection() ;
 *   2. Session + serveur HTTP/WS embarqués + encodeur H.264 + VirtualDisplay ;
 *   3. arrêt : spectateurs coupés (1001), serveur et encodeur libérés, notification retirée.
 */
public class MirrorService extends Service {
  public static final String ACTION_START = "com.teslamirror.action.START";
  public static final String ACTION_STOP = "com.teslamirror.action.STOP";
  public static final String EXTRA_RESULT_CODE = "resultCode";
  public static final String EXTRA_RESULT_DATA = "resultData";
  public static final String EXTRA_PROFILE = "profile";

  private static final String CHANNEL_ID = "teslamirror-share";
  private static final int NOTIF_ID = 42;
  private static final int BASE_PORT = 8765;

  private final Handler handler = new Handler(Looper.getMainLooper());

  private volatile Session session;
  private volatile LocalServer server;
  private volatile ScreenEncoder encoder;
  private volatile MediaProjection projection;
  private MediaProjection.Callback projectionCallback;
  private PowerManager.WakeLock wakeLock;
  private volatile String token;
  private volatile String urlHost = "127.0.0.1";
  private volatile boolean running;
  private volatile boolean startInProgress;

  @Override public void onCreate() {
    super.onCreate();
    createChannel();
  }

  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    String action = intent != null ? intent.getAction() : null;
    if (ACTION_STOP.equals(action)) {
      stopSharingInternal(null);
      stopSelf();
      return START_NOT_STICKY;
    }
    if (ACTION_START.equals(action)) {
      int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
      Intent data = intent.getParcelableExtra(EXTRA_RESULT_DATA);
      String profile = intent.getStringExtra(EXTRA_PROFILE);
      startSharing(resultCode, data, profile);
      return START_NOT_STICKY;
    }
    // Redémarrage par le système sans consentement de capture : impossible de continuer.
    if (!running) {
      stopSharingInternal("Partage interrompu");
    }
    return START_NOT_STICKY;
  }

  @Override public IBinder onBind(Intent intent) {
    return null;
  }

  @Override public void onConfigurationChanged(Configuration newConfig) {
    super.onConfigurationChanged(newConfig);
    if (running) restartEncoder();
  }

  @Override public void onDestroy() {
    stopSharingInternal(null);
    super.onDestroy();
  }

  /* ================================================================ */
  /* Démarrage / arrêt                                               */
  /* ================================================================ */

  @SuppressWarnings("deprecation")
  private void startSharing(int resultCode, Intent data, String profile) {
    if (running || startInProgress) return;
    startInProgress = true;
    startForegroundCompat(buildNotification("Démarrage du partage…"));
    Mirror.beginStarting();

    if (resultCode != Activity.RESULT_OK || data == null) {
      failStart("Consentement de capture refusé");
      return;
    }
    MediaProjectionManager manager = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
    MediaProjection mp;
    try {
      mp = manager.getMediaProjection(resultCode, data);
    } catch (RuntimeException e) {
      failStart("Projection refusée : " + e.getMessage());
      return;
    }
    if (mp == null) {
      failStart("Projection d'écran indisponible");
      return;
    }
    projection = mp;
    projectionCallback = new MediaProjection.Callback() {
      @Override public void onStop() {
        handler.post(new Runnable() {
          @Override public void run() {
            if (running) stopSharingInternal("Partage d'écran arrêté par le système");
          }
        });
      }
    };
    mp.registerCallback(projectionCallback, handler);

    Session sess = new Session(null, false, profile, 120);
    boolean access = TeslaAccessibilityService.isEnabled(this);
    sess.setControlAvailable(access);
    sess.setActions(new ServiceActions());
    sess.setVideoSource(new Session.VideoSource() {
      @Override public byte[] initSegment() {
        ScreenEncoder e = encoder;
        return e != null ? e.initSegment() : null;
      }
    });
    sess.startTicker();
    session = sess;
    token = sess.token();

    LocalServer srv = new LocalServer(sess, new LocalServer.AssetSource() {
      @Override public byte[] read(String name) {
        return readViewerAsset(name);
      }
    });
    server = srv;
    String url = startServer(srv);
    if (url == null) {
      failStart("Impossible d'ouvrir le serveur local");
      return;
    }

    if (!startEncoder()) {
      failStart(Mirror.lastError.isEmpty() ? "Encodeur vidéo indisponible" : Mirror.lastError);
      return;
    }

    PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
    if (pm != null) {
      wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TeslaMirror:share");
      wakeLock.setReferenceCounted(false);
      wakeLock.acquire();
    }

    running = true;
    startInProgress = false;
    Mirror.publish(this, sess, srv, encoder, url);
    updateNotification();
  }

  /** Tente d'ouvrir le serveur sur l'IP du hotspot (ou toutes interfaces) et retourne l'URL. */
  private String startServer(LocalServer srv) {
    String preferred = HotspotIp.bindHost();
    String[] hosts = preferred.equals("0.0.0.0") ? new String[] { "0.0.0.0" } : new String[] { preferred, "0.0.0.0" };
    int[] ports = { BASE_PORT, BASE_PORT + 1, BASE_PORT + 2, BASE_PORT + 3, BASE_PORT + 4, BASE_PORT + 5, 0 };
    for (String host : hosts) {
      for (int port : ports) {
        try {
          srv.start(host, port);
          urlHost = host.equals("0.0.0.0") ? HotspotIp.displayAddress() : host;
          return "http://" + urlHost + ":" + srv.port() + "/t/" + token + "/";
        } catch (IOException e) {
          if (port == 0) break;
        }
      }
    }
    return null;
  }

  private byte[] readViewerAsset(String name) {
    // Liste blanche : uniquement les fichiers de la page miroir embarqués dans l'APK.
    if (!"index.html".equals(name) && !"viewer.js".equals(name) && !"viewer.css".equals(name)) return null;
    InputStream in = null;
    try {
      in = getAssets().open("viewer/" + name);
      ByteArrayOutputStream out = new ByteArrayOutputStream(16 * 1024);
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
      return out.toByteArray();
    } catch (IOException e) {
      return null;
    } finally {
      if (in != null) {
        try { in.close(); } catch (IOException ignored) { /* ignore */ }
      }
    }
  }

  private boolean startEncoder() {
    Session sess = session;
    MediaProjection mp = projection;
    if (sess == null || mp == null) return false;
    Point size = screenSize();
    Profiles.Spec spec = Profiles.forProfile(sess.profile(), size.x, size.y);
    int dpi = getResources().getDisplayMetrics().densityDpi;
    ScreenEncoder enc = new ScreenEncoder(mp, sess, spec, dpi, displayRotation(), new ScreenEncoder.Listener() {
      @Override public void onError(final String message) {
        handler.post(new Runnable() {
          @Override public void run() {
            if (running) stopSharingInternal(message);
          }
        });
      }
    });
    if (!enc.start()) {
      return false;
    }
    encoder = enc;
    Mirror.encoder = enc;
    return true;
  }

  /** Recrée l'encodeur (changement de profil ou de rotation) : nouvel init fMP4 envoyé au viewer. */
  private void restartEncoder() {
    if (!running || session == null || projection == null) return;
    ScreenEncoder old = encoder;
    encoder = null;
    Mirror.encoder = null;
    if (old != null) old.stop();
    // En cas d'échec, le listener de ScreenEncoder poste l'arrêt du partage avec le message d'erreur.
    if (!startEncoder()) {
      final String msg = Mirror.lastError;
      handler.post(new Runnable() {
        @Override public void run() {
          if (running) stopSharingInternal(msg == null || msg.isEmpty() ? "Encodeur vidéo indisponible" : msg);
        }
      });
    }
  }

  private void failStart(String message) {
    stopSharingInternal(message);
  }

  private void stopSharingInternal(String error) {
    boolean hadAnything = running || startInProgress || session != null || server != null || encoder != null || projection != null;
    running = false;
    startInProgress = false;

    ScreenEncoder enc = encoder;
    encoder = null;
    if (enc != null) enc.stop();

    MediaProjection mp = projection;
    projection = null;
    MediaProjection.Callback cb = projectionCallback;
    projectionCallback = null;
    if (mp != null) {
      try { if (cb != null) mp.unregisterCallback(cb); } catch (RuntimeException ignored) { /* ignore */ }
      try { mp.stop(); } catch (RuntimeException ignored) { /* ignore */ }
    }

    LocalServer srv = server;
    server = null;
    if (srv != null) srv.stop();

    Session sess = session;
    session = null;
    if (sess != null) sess.shutdown();

    if (wakeLock != null) {
      try { if (wakeLock.isHeld()) wakeLock.release(); } catch (RuntimeException ignored) { /* ignore */ }
      wakeLock = null;
    }

    Mirror.clear(error != null ? error : (hadAnything ? "" : null));
    if (hadAnything || error != null) {
      try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (RuntimeException ignored) { /* ignore */ }
      stopSelf();
    }
  }

  /* ================================================================ */
  /* Notification de premier plan                                    */
  /* ================================================================ */

  private void createChannel() {
    NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    if (nm == null) return;
    NotificationChannel channel = new NotificationChannel(CHANNEL_ID,
        getString(R.string.notification_channel_name), NotificationManager.IMPORTANCE_LOW);
    channel.setDescription(getString(R.string.notification_channel_description));
    channel.setShowBadge(false);
    nm.createNotificationChannel(channel);
  }

  private void startForegroundCompat(Notification notification) {
    if (Build.VERSION.SDK_INT >= 29) {
      startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
    } else {
      startForeground(NOTIF_ID, notification);
    }
  }

  private Notification buildNotification(String text) {
    Intent open = new Intent(this, MainActivity.class);
    open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    PendingIntent content = PendingIntent.getActivity(this, 0, open,
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    Intent stop = new Intent(this, MirrorService.class).setAction(ACTION_STOP);
    PendingIntent stopPi = PendingIntent.getService(this, 1, stop,
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    Notification.Builder b = new Notification.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_stat_mirror)
        .setContentTitle(getString(R.string.notification_title))
        .setContentText(text)
        .setOngoing(true)
        .setCategory(Notification.CATEGORY_SERVICE)
        .setContentIntent(content)
        .addAction(new Notification.Action.Builder(null, "Arrêter", stopPi).build());
    if (Build.VERSION.SDK_INT >= 31) {
      b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
    }
    return b.build();
  }

  private String notificationText() {
    Session s = session;
    String text;
    if (s == null) {
      text = "Miroir actif";
    } else if (s.videoConnected()) {
      text = "Miroir actif — 1 spectateur connecté";
    } else {
      text = "Miroir actif — en attente d'un spectateur";
    }
    if (s != null && s.controlEnabled()) text += " · contrôle autorisé";
    return text;
  }

  private void updateNotification() {
    if (!running) return;
    NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    if (nm == null) return;
    try {
      nm.notify(NOTIF_ID, buildNotification(notificationText()));
    } catch (RuntimeException ignored) { /* permission de notification refusée */ }
  }

  /* ================================================================ */
  /* Écran                                                            */
  /* ================================================================ */

  private Display defaultDisplay() {
    WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
    return wm != null ? wm.getDefaultDisplay() : null;
  }

  private int displayRotation() {
    Display d = defaultDisplay();
    return d != null ? d.getRotation() : 0;
  }

  @SuppressWarnings("deprecation")
  private Point screenSize() {
    Point p = new Point();
    Display d = defaultDisplay();
    if (d != null) {
      try {
        d.getRealSize(p);
      } catch (RuntimeException ignored) { /* repli ci-dessous */ }
    }
    if (p.x <= 0 || p.y <= 0) {
      DisplayMetrics dm = getResources().getDisplayMetrics();
      p.set(Math.max(1, dm.widthPixels), Math.max(1, dm.heightPixels));
    }
    return p;
  }

  /* ================================================================ */
  /* Effets des messages de contrôle                                  */
  /* ================================================================ */

  private final class ServiceActions implements Session.Actions {
    @Override public void onPointer(final int id, final String phase, final double x, final double y, final double p) {
      handler.post(new Runnable() {
        @Override public void run() {
          TeslaAccessibilityService a = TeslaAccessibilityService.instance();
          if (a != null) a.onPointer(id, phase, x, y, p);
        }
      });
    }

    @Override public void onPinch(final int[] ids, final String phase, final double cx, final double cy,
        final double scale, final double angle) {
      handler.post(new Runnable() {
        @Override public void run() {
          TeslaAccessibilityService a = TeslaAccessibilityService.instance();
          if (a != null) a.onPinch(phase, cx, cy, scale, angle);
        }
      });
    }

    @Override public void onWheel(final double x, final double y, final double dx, final double dy) {
      handler.post(new Runnable() {
        @Override public void run() {
          TeslaAccessibilityService a = TeslaAccessibilityService.instance();
          if (a != null) a.onWheel(x, y, dx, dy);
        }
      });
    }

    @Override public void onKey(final String action) {
      handler.post(new Runnable() {
        @Override public void run() {
          TeslaAccessibilityService a = TeslaAccessibilityService.instance();
          if (a != null) a.onKey(action);
        }
      });
    }

    @Override public void onText(final String mode, final String value) {
      handler.post(new Runnable() {
        @Override public void run() {
          TeslaAccessibilityService a = TeslaAccessibilityService.instance();
          if (a != null) a.onText(mode, value);
        }
      });
    }

    @Override public void onControlChanged(boolean enabled) {
      handler.post(new Runnable() {
        @Override public void run() { updateNotification(); }
      });
    }

    @Override public void onProfileChanged(String name) {
      handler.post(new Runnable() {
        @Override public void run() {
          if (running) restartEncoder();
          updateNotification();
        }
      });
    }

    @Override public void onPausedChanged(boolean paused) {
      // La pause est appliquée par Session.pushFragment (aucun fragment envoyé).
      handler.post(new Runnable() {
        @Override public void run() { updateNotification(); }
      });
    }

    @Override public void onViewerChanged(boolean videoConnected) {
      if (videoConnected) {
        ScreenEncoder e = encoder;
        if (e != null) e.requestStreamRestart();
      }
      handler.post(new Runnable() {
        @Override public void run() { updateNotification(); }
      });
    }

    @Override public void onTokenChanged(final String newToken) {
      token = newToken;
      handler.post(new Runnable() {
        @Override public void run() {
          LocalServer srv = server;
          if (srv != null && token != null) {
            Mirror.url = "http://" + urlHost + ":" + srv.port() + "/t/" + token + "/";
          }
          updateNotification();
        }
      });
    }
  }
}
