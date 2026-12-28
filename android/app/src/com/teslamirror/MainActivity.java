package com.teslamirror;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import com.teslamirror.core.Protocol;
import com.teslamirror.core.Session;

/**
 * Interface principale (UI programmatique, sans dépendance AndroidX) :
 *   - état du partage, URL de la page miroir (à ouvrir dans le navigateur Tesla) ;
 *   - Démarrer / Arrêter le partage (consentement MediaProjection à chaque session) ;
 *   - choix du profil de qualité (éco / équilibré / qualité) ;
 *   - interrupteur « Autoriser le contrôle depuis la Tesla » (désactivé par défaut à
 *     chaque session) et accès aux réglages d'accessibilité ;
 *   - statistiques (spectateurs, cadence, débit) et rotation du jeton.
 */
public class MainActivity extends Activity {
  private static final int REQ_CAPTURE = 1001;
  private static final int REQ_NOTIFICATIONS = 1002;

  private final Handler handler = new Handler(Looper.getMainLooper());

  private TextView tvStatus;
  private TextView tvDetail;
  private TextView tvUrl;
  private TextView tvAccessibility;
  private TextView tvStats;
  private Button btnStart;
  private Button btnStop;
  private Button btnCopy;
  private Button btnRotate;
  private Button btnAccessibility;
  private Switch controlSwitch;
  private RadioGroup profileGroup;
  private RadioButton rbEco;
  private RadioButton rbBalanced;
  private RadioButton rbQuality;
  private int idEco;
  private int idBalanced;
  private int idQuality;

  private String selectedProfile = "balanced";
  private boolean uiUpdating;
  private boolean resumed;

  private final Runnable ticker = new Runnable() {
    @Override public void run() {
      if (!resumed) return;
      refreshUi();
      handler.postDelayed(this, 500L);
    }
  };

  @Override protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    buildUi();
    requestNotificationPermissionIfNeeded();
  }

  @Override protected void onResume() {
    super.onResume();
    resumed = true;
    handler.removeCallbacks(ticker);
    handler.post(ticker);
  }

  @Override protected void onPause() {
    resumed = false;
    handler.removeCallbacks(ticker);
    super.onPause();
  }

  /* ================================================================ */
  /* Construction de l'interface                                      */
  /* ================================================================ */

  private int dp(float value) {
    return Math.round(value * getResources().getDisplayMetrics().density);
  }

  private GradientDrawable rounded(int fill, float radiusDp, int strokeColor) {
    GradientDrawable g = new GradientDrawable();
    g.setColor(fill);
    g.setCornerRadius(dp(radiusDp));
    if (strokeColor != 0) g.setStroke(Math.max(1, dp(1)), strokeColor);
    return g;
  }

  private TextView makeText(String text, float sizeSp, int color, boolean bold) {
    TextView v = new TextView(this);
    v.setText(text);
    v.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
    v.setTextColor(color);
    if (bold) v.setTypeface(Typeface.DEFAULT_BOLD);
    return v;
  }

  private LinearLayout makeCard() {
    LinearLayout card = new LinearLayout(this);
    card.setOrientation(LinearLayout.VERTICAL);
    card.setPadding(dp(16), dp(14), dp(16), dp(14));
    card.setBackground(rounded(getColor(R.color.surface), 16f, getColor(R.color.outline)));
    return card;
  }

  private void addCard(LinearLayout root, LinearLayout card, int topDp) {
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    lp.topMargin = dp(topDp);
    root.addView(card, lp);
  }

  private TextView makeSectionLabel(String text) {
    TextView v = makeText(text, 13f, getColor(R.color.primary), true);
    v.setAllCaps(true);
    v.setLetterSpacing(0.06f);
    v.setPadding(0, 0, 0, dp(8));
    return v;
  }

  private Button makeButton(String text, boolean primary) {
    Button b = new Button(this);
    b.setText(text);
    b.setAllCaps(false);
    b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
    b.setMinHeight(dp(48));
    b.setPadding(dp(14), dp(10), dp(14), dp(10));
    if (primary) {
      b.setBackground(rounded(getColor(R.color.primary), 14f, 0));
      b.setTextColor(Color.WHITE);
      b.setTypeface(Typeface.DEFAULT_BOLD);
    } else {
      b.setBackground(rounded(getColor(R.color.surface), 14f, getColor(R.color.outline)));
      b.setTextColor(getColor(R.color.primary));
    }
    b.setStateListAnimator(null);
    return b;
  }

  private LinearLayout.LayoutParams matchWrap(int topDp) {
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    lp.topMargin = dp(topDp);
    return lp;
  }

  private void buildUi() {
    ScrollView scroll = new ScrollView(this);
    scroll.setFillViewport(true);
    scroll.setBackgroundColor(getColor(R.color.background));

    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setPadding(dp(18), dp(24), dp(18), dp(32));
    scroll.addView(root);

    TextView title = makeText("TeslaMirror", 28f, getColor(R.color.on_surface), true);
    root.addView(title);
    TextView subtitle = makeText(
        "Miroir d'écran local vers le navigateur de la voiture. Aucune donnée ne quitte le réseau du téléphone.",
        14f, getColor(R.color.muted), false);
    subtitle.setPadding(0, dp(4), 0, dp(14));
    root.addView(subtitle);

    // --- Carte état + URL ---
    LinearLayout statusCard = makeCard();
    tvStatus = makeText("Arrêté", 20f, getColor(R.color.on_surface), true);
    statusCard.addView(tvStatus);
    tvDetail = makeText("", 13f, getColor(R.color.muted), false);
    tvDetail.setPadding(0, dp(4), 0, dp(8));
    statusCard.addView(tvDetail);

    tvUrl = makeText("", 15f, getColor(R.color.primary), false);
    tvUrl.setTypeface(Typeface.MONOSPACE);
    tvUrl.setTextIsSelectable(true);
    tvUrl.setPadding(dp(10), dp(10), dp(10), dp(10));
    tvUrl.setBackground(rounded(getColor(R.color.surface_muted), 10f, 0));
    statusCard.addView(tvUrl, matchWrap(4));

    LinearLayout urlRow = new LinearLayout(this);
    urlRow.setOrientation(LinearLayout.HORIZONTAL);
    btnCopy = makeButton("Copier l'URL", false);
    btnRotate = makeButton("Nouveau jeton", false);
    LinearLayout.LayoutParams half1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
    half1.topMargin = dp(10);
    half1.rightMargin = dp(5);
    urlRow.addView(btnCopy, half1);
    LinearLayout.LayoutParams half2 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
    half2.topMargin = dp(10);
    half2.leftMargin = dp(5);
    urlRow.addView(btnRotate, half2);
    statusCard.addView(urlRow);

    TextView urlHint = makeText(
        "Connectez la Tesla au partage de connexion du téléphone, puis ouvrez cette adresse dans son navigateur.",
        12f, getColor(R.color.muted), false);
    urlHint.setPadding(0, dp(8), 0, 0);
    statusCard.addView(urlHint);
    addCard(root, statusCard, 4);

    // --- Démarrer / Arrêter ---
    btnStart = makeButton("Démarrer le partage", true);
    btnStart.setOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) { requestStart(); }
    });
    root.addView(btnStart, matchWrap(16));

    btnStop = makeButton("Arrêter", false);
    btnStop.setOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) { requestStop(); }
    });
    root.addView(btnStop, matchWrap(8));

    // --- Qualité ---
    LinearLayout qualityCard = makeCard();
    qualityCard.addView(makeSectionLabel("Qualité vidéo"));
    profileGroup = new RadioGroup(this);
    profileGroup.setOrientation(RadioGroup.VERTICAL);
    rbEco = makeProfileRadio("eco", "Économie\n1200 px · 15 i/s · 1,2 Mbit/s");
    rbBalanced = makeProfileRadio("balanced", "Équilibré\n1600 px · 30 i/s · 3 Mbit/s");
    rbQuality = makeProfileRadio("quality", "Qualité\n2400 px (1080 px de large max en portrait) · 30 i/s · 6 Mbit/s");
    idEco = rbEco.getId();
    idBalanced = rbBalanced.getId();
    idQuality = rbQuality.getId();
    profileGroup.addView(rbEco);
    profileGroup.addView(rbBalanced);
    profileGroup.addView(rbQuality);
    profileGroup.check(idBalanced);
    profileGroup.setOnCheckedChangeListener(new RadioGroup.OnCheckedChangeListener() {
      @Override public void onCheckedChanged(RadioGroup group, int checkedId) {
        if (uiUpdating) return;
        selectedProfile = profileFromId(checkedId);
        Session s = Mirror.session;
        if (s != null) s.setProfile(selectedProfile, "phone");
        refreshUi();
      }
    });
    qualityCard.addView(profileGroup);
    TextView qualityHint = makeText(
        "Le changement de profil recrée l'encodeur ; la page miroir se resynchronise automatiquement.",
        12f, getColor(R.color.muted), false);
    qualityHint.setPadding(0, dp(6), 0, 0);
    qualityCard.addView(qualityHint);
    addCard(root, qualityCard, 18);

    // --- Contrôle ---
    LinearLayout controlCard = makeCard();
    controlCard.addView(makeSectionLabel("Contrôle depuis la Tesla"));
    controlSwitch = new Switch(this);
    controlSwitch.setText("Autoriser le contrôle");
    controlSwitch.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
    controlSwitch.setTextColor(getColor(R.color.on_surface));
    controlSwitch.setPadding(0, dp(4), 0, dp(6));
    controlSwitch.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
      @Override public void onCheckedChanged(android.widget.CompoundButton buttonView, boolean isChecked) {
        if (uiUpdating) return;
        Session s = Mirror.session;
        if (s == null) {
          refreshUi();
          return;
        }
        if (isChecked && !TeslaAccessibilityService.isEnabled(MainActivity.this)) {
          toast("Activez d'abord le service d'accessibilité TeslaMirror");
          refreshUi();
          return;
        }
        s.setControl(isChecked, "phone");
        refreshUi();
      }
    });
    controlCard.addView(controlSwitch);

    tvAccessibility = makeText("", 13f, getColor(R.color.muted), false);
    tvAccessibility.setPadding(0, dp(2), 0, dp(8));
    controlCard.addView(tvAccessibility);

    btnAccessibility = makeButton("Réglages d'accessibilité", false);
    btnAccessibility.setOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) {
        try {
          startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
        } catch (RuntimeException e) {
          toast("Réglages d'accessibilité indisponibles");
        }
      }
    });
    controlCard.addView(btnAccessibility);
    TextView controlHint = makeText(
        "Désactivé par défaut à chaque nouvelle session. Le service d'accessibilité permet d'injecter les gestes, les boutons système et le texte envoyés depuis la page miroir.",
        12f, getColor(R.color.muted), false);
    controlHint.setPadding(0, dp(8), 0, 0);
    controlCard.addView(controlHint);
    addCard(root, controlCard, 18);

    // --- Session ---
    LinearLayout sessionCard = makeCard();
    sessionCard.addView(makeSectionLabel("Session"));
    tvStats = makeText("—", 15f, getColor(R.color.on_surface), false);
    sessionCard.addView(tvStats);
    TextView sessionHint = makeText(
        "Un seul spectateur à la fois : ouvrir la page sur un autre écran remplace le précédent. « Nouveau jeton » invalide l'ancienne adresse.",
        12f, getColor(R.color.muted), false);
    sessionHint.setPadding(0, dp(6), 0, 0);
    sessionCard.addView(sessionHint);
    addCard(root, sessionCard, 18);

    TextView footnote = makeText(
        "Android 14 et plus : le consentement à la capture d'écran est demandé à chaque démarrage. "
            + "Le contrôle nécessite aussi le service d'accessibilité ; certaines apps bloquent gestures ou saisie.",
        12f, getColor(R.color.muted), false);
    footnote.setPadding(dp(4), dp(18), dp(4), 0);
    root.addView(footnote);

    setContentView(scroll);

    btnCopy.setOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) { copyUrl(); }
    });
    btnRotate.setOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) { rotateToken(); }
    });
  }

  private RadioButton makeProfileRadio(String tag, String label) {
    RadioButton rb = new RadioButton(this);
    rb.setId(View.generateViewId());
    rb.setTag(tag);
    rb.setText(label);
    rb.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
    rb.setTextColor(getColor(R.color.on_surface));
    rb.setPadding(0, dp(6), 0, dp(6));
    return rb;
  }

  private String profileFromId(int id) {
    if (id == idEco) return "eco";
    if (id == idQuality) return "quality";
    return "balanced";
  }

  private int idForProfile(String name) {
    if ("eco".equals(name)) return idEco;
    if ("quality".equals(name)) return idQuality;
    return idBalanced;
  }

  /* ================================================================ */
  /* Actions utilisateur                                              */
  /* ================================================================ */

  private void requestNotificationPermissionIfNeeded() {
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      try {
        requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQ_NOTIFICATIONS);
      } catch (RuntimeException ignored) {
        // Sans notification visible, le partage fonctionne quand même.
      }
    }
  }

  private void requestStart() {
    if (Mirror.isActive() || Mirror.starting) return;
    MediaProjectionManager manager = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
    if (manager == null) {
      toast("Capture d'écran indisponible sur cet appareil");
      return;
    }
    try {
      Mirror.beginStarting();
      startActivityForResult(manager.createScreenCaptureIntent(), REQ_CAPTURE);
      refreshUi();
    } catch (RuntimeException e) {
      Mirror.starting = false;
      Mirror.lastError = "Capture d'écran indisponible : " + e.getMessage();
      refreshUi();
    }
  }

  @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
    super.onActivityResult(requestCode, resultCode, data);
    if (requestCode != REQ_CAPTURE) return;
    if (resultCode != RESULT_OK || data == null) {
      Mirror.starting = false;
      toast("Capture d'écran refusée");
      refreshUi();
      return;
    }
    Intent svc = new Intent(this, MirrorService.class);
    svc.setAction(MirrorService.ACTION_START);
    svc.putExtra(MirrorService.EXTRA_RESULT_CODE, resultCode);
    svc.putExtra(MirrorService.EXTRA_RESULT_DATA, data);
    svc.putExtra(MirrorService.EXTRA_PROFILE, selectedProfile);
    try {
      startForegroundService(svc);
    } catch (RuntimeException e) {
      Mirror.starting = false;
      Mirror.lastError = "Impossible de démarrer le service : " + e.getMessage();
      toast(Mirror.lastError);
    }
    refreshUi();
  }

  private void requestStop() {
    try {
      Intent stop = new Intent(this, MirrorService.class);
      stop.setAction(MirrorService.ACTION_STOP);
      startService(stop);
      if (!Mirror.isActive()) stopService(stop);
    } catch (RuntimeException e) {
      toast("Arrêt impossible : " + e.getMessage());
    }
    refreshUi();
  }

  private void copyUrl() {
    String url = Mirror.url;
    if (url == null || url.isEmpty()) return;
    try {
      ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
      if (cm != null) {
        cm.setPrimaryClip(ClipData.newPlainText("TeslaMirror", url));
        toast("URL copiée");
      }
    } catch (RuntimeException e) {
      toast("Copie impossible");
    }
  }

  private void rotateToken() {
    Session s = Mirror.session;
    if (s == null) return;
    s.rotateToken(null);
    // rotateToken met la session en pause et coupe les spectateurs : on réarme la diffusion
    // pour le prochain jeton (la timeline repart à la prochaine image clé / connexion).
    s.setPaused(false);
    ScreenEncoder enc = Mirror.encoder;
    if (enc != null) enc.requestStreamRestart();
    toast("Nouveau jeton généré : l'ancienne URL est expirée");
    refreshUi();
  }

  private void toast(String message) {
    try {
      Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    } catch (RuntimeException ignored) {
      // Activité en cours de fermeture.
    }
  }

  /* ================================================================ */
  /* Rafraîchissement périodique de l'interface                       */
  /* ================================================================ */

  private static String statusLabel(String status) {
    if ("waiting".equals(status)) return "En attente d'un spectateur";
    if ("capturing".equals(status)) return "Capture en cours";
    if ("streaming".equals(status)) return "Diffusion en direct";
    if ("paused".equals(status)) return "En pause";
    if ("stopped".equals(status)) return "Arrêté";
    return status == null ? "Arrêté" : status;
  }

  private void refreshUi() {
    Session s = Mirror.session;
    boolean active = Mirror.isActive();
    boolean access = TeslaAccessibilityService.isEnabled(this);
    if (s != null) s.setControlAvailable(access);
    if (Mirror.starting && !active && System.currentTimeMillis() - Mirror.startingAt > 15000L) {
      Mirror.starting = false;
      Mirror.lastError = "Le partage n'a pas démarré (délai dépassé)";
    }

    uiUpdating = true;
    try {
      // --- État ---
      String statusText;
      int statusColor;
      String detail;
      if (active && s != null) {
        String st = s.status();
        statusText = statusLabel(st);
        if ("streaming".equals(st)) statusColor = getColor(R.color.ok);
        else if ("paused".equals(st) || "stopped".equals(st)) statusColor = getColor(R.color.warn);
        else statusColor = getColor(R.color.primary);
        detail = "Profil " + Protocol.profileLabel(s.profile()) + " · "
            + (s.videoConnected() ? "1 spectateur connecté" : "aucun spectateur connecté");
      } else if (Mirror.starting) {
        statusText = "Démarrage…";
        statusColor = getColor(R.color.primary);
        detail = "Confirmez la capture d'écran si Android le demande.";
      } else {
        statusText = "Arrêté";
        statusColor = getColor(R.color.muted);
        detail = "Appuyez sur « Démarrer le partage » pour diffuser l'écran du téléphone.";
      }
      if (Mirror.lastError != null && !Mirror.lastError.isEmpty()) {
        detail = Mirror.lastError;
        statusColor = getColor(R.color.error);
      }
      tvStatus.setText(statusText);
      tvStatus.setTextColor(statusColor);
      tvDetail.setText(detail);

      // --- URL ---
      String url = (active && Mirror.url != null) ? Mirror.url : "";
      if (url.isEmpty()) {
        tvUrl.setText("L'adresse de la page miroir s'affiche une fois le partage démarré.");
        tvUrl.setTextColor(getColor(R.color.muted));
      } else {
        tvUrl.setText(url);
        tvUrl.setTextColor(getColor(R.color.primary));
      }
      setEnabledState(btnCopy, !url.isEmpty());
      setEnabledState(btnRotate, active && s != null);
      setEnabledState(btnStart, !active && !Mirror.starting);
      btnStart.setText(Mirror.starting && !active ? "Démarrage…" : "Démarrer le partage");
      setEnabledState(btnStop, active);

      // --- Profil ---
      String prof = (s != null) ? s.profile() : selectedProfile;
      selectedProfile = prof;
      int wantedId = idForProfile(prof);
      if (profileGroup.getCheckedRadioButtonId() != wantedId) profileGroup.check(wantedId);

      // --- Contrôle ---
      controlSwitch.setChecked(active && s != null && s.controlEnabled());
      controlSwitch.setEnabled(active && access && s != null);
      controlSwitch.setAlpha((active && access) ? 1f : 0.55f);
      if (access) {
        tvAccessibility.setText("Service d'accessibilité : activé");
        tvAccessibility.setTextColor(getColor(R.color.ok));
      } else {
        tvAccessibility.setText("Service d'accessibilité : désactivé (requis pour le contrôle)");
        tvAccessibility.setTextColor(getColor(R.color.warn));
      }

      // --- Statistiques ---
      if (active && s != null) {
        long kbps = s.statsBitrate() / 1000L;
        String viewers = s.statsViewers() > 0 ? "1 spectateur" : "0 spectateur";
        tvStats.setText(viewers + " · " + s.statsFps() + " i/s · " + kbps + " kbit/s");
      } else {
        tvStats.setText("—");
      }
    } finally {
      uiUpdating = false;
    }
  }

  private void setEnabledState(View v, boolean enabled) {
    v.setEnabled(enabled);
    v.setAlpha(enabled ? 1f : 0.45f);
  }
}
