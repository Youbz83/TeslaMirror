/* TeslaMirror — page miroir Tesla (Lot 1).
 * Transport MSE (WebSocket fMP4 H.264) + contrôle JSON (WebSocket).
 * Aucune dépendance, aucune ressource externe. ES2017.
 */
(function () {
  'use strict';

  /* ================================================================ */
  /* Raccourcis & constantes                                          */
  /* ================================================================ */

  const doc = document;
  const $ = (id) => doc.getElementById(id);

  const app = $('app');
  const video = $('video');
  const touchEl = $('touch');
  const dotsEl = $('touch-dots');
  const overlay = $('overlay');
  const ovTitle = $('ov-title');
  const ovText = $('ov-text');
  const ovBtn = $('ov-btn');
  const pill = $('pill');
  const toastEl = $('toast');
  const diagEl = $('diag');
  const diagList = $('diag-list');
  const btnControl = $('btn-control');
  const controlLabel = $('control-label');
  const btnKeyboard = $('btn-keyboard');
  const btnRotate = $('btn-rotate');
  const rotateLabel = $('rotate-label');
  const btnFullscreen = $('btn-fullscreen');
  const fullscreenLabel = $('fullscreen-label');
  const btnDiag = $('btn-diag');
  const kbdPanel = $('keyboard-panel');
  const textInput = $('text-input');
  const brand = $('brand');

  const AUTOSTART_KEY = 'teslamirror.autostart';
  const PROFILE_LABELS = { eco: 'Économie', balanced: 'Équilibré', quality: 'Qualité' };
  const PHONE_STATUS_LABELS = { waiting: 'en attente', capturing: 'capture', streaming: 'en direct', paused: 'en pause', stopped: 'arrêté' };
  const PING_INTERVAL_MS = 2000;
  const TICK_MS = 250;
  const UI_IDLE_MS = 4500;
  const STALL_MS = 6000;
  const MAX_QUEUE = 150;
  const FALLBACK_MIME = 'video/mp4; codecs="avc1.42E01E"';

  /* ================================================================ */
  /* État                                                             */
  /* ================================================================ */

  const token = (function () {
    const m = /^\/t\/([A-Za-z0-9]+)\/?$/.exec(location.pathname);
    return m ? m[1] : '';
  })();

  const S = {
    token,
    state: 'boot',
    initialized: false,
    config: null,
    started: false,
    replaced: false,
    rotation: 0,
    remote: { status: '', control: false, profile: '', phone: null },
    controlWs: null,
    signalWs: null,
    controlOpen: false,
    signalOpen: false,
    controlAttempt: 0,
    signalAttempt: 0,
    controlTimer: 0,
    signalTimer: 0,
    configTimer: 0,
    mse: { ms: null, sb: null, url: '', queue: [], pre: [], gen: 0 },
    lastProgressAt: 0,
    lastResyncAt: 0,
    lastSeekAt: 0,
    lastPurgeAt: 0,
    seq: 0,
    textSeq: 0,
    rtt: 0,
    stats: null,
    metrics: {
      connects: 0, reconnects: 0, resyncs: 0, fragments: 0, bytes: 0, frames: 0, dropFrames: 0,
      bufferedAhead: 0, fps: 0, bitrate: 0, startedAt: 0, firstFrameAt: 0, lastResetReason: '', texts: 0,
    },
    fpsWin: { t: 0, n: 0 },
    diagOpen: false,
    kbdOpen: false,
    uiIdleTimer: 0,
    toastTimer: 0,
    textTimer: 0,
  };

  /* ================================================================ */
  /* Interface : états, calque, pastille, toasts                      */
  /* ================================================================ */

  const UI = {
    boot: { pill: 'Démarrage…', cls: 'pill-idle', title: 'Chargement…', text: '', btn: '' },
    ready: {
      pill: 'Prêt', cls: 'pill-idle', title: 'Prêt à diffuser',
      text: 'Appuyez sur « Démarrer le miroir », puis pilotez le téléphone depuis cet écran.', btn: 'Démarrer le miroir',
    },
    connecting: { pill: 'Connexion…', cls: 'pill-busy', title: 'Connexion au téléphone…', text: 'En attente de la première image.', btn: '' },
    streaming: { pill: 'En direct', cls: 'pill-live', title: '', text: '', btn: '' },
    reconnecting: { pill: 'Reconnexion…', cls: 'pill-busy', title: 'Reconnexion au téléphone…', text: 'Le miroir reprend automatiquement dès que le lien revient.', btn: '' },
    paused: { pill: 'En pause', cls: 'pill-warn', title: 'Miroir en pause', text: 'Relancez le partage sur le téléphone — la reprise est automatique.', btn: '' },
    stopped: { pill: 'Arrêté', cls: 'pill-warn', title: 'Partage arrêté', text: 'Relancez le partage sur le téléphone, puis réessayez.', btn: 'Réessayer' },
    replaced: { pill: 'Remplacé', cls: 'pill-warn', title: 'Un autre écran a pris le relais', text: 'Un seul spectateur à la fois. Appuyez pour reprendre la main.', btn: 'Reprendre la main' },
    expired: { pill: 'Session expirée', cls: 'pill-err', title: 'Session expirée', text: 'Saisissez l’adresse affichée sur le téléphone : un nouveau jeton est créé à chaque partage.', btn: '' },
    unreachable: { pill: 'Hors ligne', cls: 'pill-err', title: 'Téléphone injoignable', text: 'Vérifiez que la Tesla est connectée au Wi-Fi du téléphone, puis réessayez.', btn: 'Réessayer' },
    invalid: { pill: 'Adresse invalide', cls: 'pill-err', title: 'Adresse invalide', text: 'Ouvrez l’adresse complète affichée sur le téléphone (…/t/XXXXXX/).', btn: '' },
  };
  const OVERLAY_ACTIONS = { ready: 'start', replaced: 'start', stopped: 'retry', unreachable: 'retry' };

  function setState(next) {
    if (!UI[next]) next = 'ready';
    if (S.state === next) { renderOverlay(); return; }
    S.state = next;
    app.dataset.state = next;
    const ui = UI[next];
    pill.textContent = ui.pill;
    pill.className = 'pill ' + ui.cls;
    renderOverlay();
    if (next === 'streaming') noteUiActivity();
    else app.classList.remove('ui-idle');
    if (next === 'paused' || next === 'stopped' || next === 'replaced') tryPlay();
  }

  function renderOverlay() {
    const ui = UI[S.state];
    ovTitle.textContent = ui.title;
    ovText.textContent = ui.text;
    const action = OVERLAY_ACTIONS[S.state];
    if (ui.btn && action) {
      ovBtn.hidden = false;
      ovBtn.textContent = ui.btn;
      ovBtn.dataset.action = action;
    } else {
      ovBtn.hidden = true;
    }
  }

  function showToast(msg, level) {
    toastEl.textContent = msg;
    toastEl.className = 'show toast-' + (level || 'info');
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => { toastEl.className = toastEl.className.replace('show', '').trim(); }, 2800);
  }

  function noteUiActivity() {
    app.classList.remove('ui-idle');
    clearTimeout(S.uiIdleTimer);
    S.uiIdleTimer = setTimeout(() => {
      if (S.state === 'streaming') app.classList.add('ui-idle');
    }, UI_IDLE_MS);
  }

  /* ================================================================ */
  /* Configuration de session (GET /t/{token}/config)                 */
  /* ================================================================ */

  function readAutostart() {
    try { return localStorage.getItem(AUTOSTART_KEY) || ''; } catch (e) { return ''; }
  }
  function writeAutostart(value) {
    try {
      if (value) localStorage.setItem(AUTOSTART_KEY, value);
      else localStorage.removeItem(AUTOSTART_KEY);
    } catch (e) { /* stockage indisponible : démarrage manuel */ }
  }

  function refreshConfig() {
    clearTimeout(S.configTimer);
    if (!token) { setState('invalid'); return Promise.resolve(false); }
    return fetch('config', { cache: 'no-store' })
      .then((res) => {
        if (res.status === 404 || res.status === 410) { const e = new Error('expired'); e.expired = true; throw e; }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then((cfg) => {
        if (!cfg || cfg.ok === false || typeof cfg.token !== 'string' || cfg.token !== token) throw new Error('config invalide');
        applyConfig(cfg);
        return true;
      })
      .catch((err) => {
        if (err && err.expired) { onExpired(); return false; }
        if (!S.config) { setState('unreachable'); scheduleConfigRetry(); }
        return false;
      });
  }

  function scheduleConfigRetry() {
    clearTimeout(S.configTimer);
    S.configTimer = setTimeout(() => {
      if (!S.started) refreshConfig();
    }, 3000);
  }

  function applyConfig(cfg) {
    S.config = cfg;
    S.remote.control = Boolean(cfg.control && cfg.control.enabled);
    if (cfg.phone) S.remote.phone = cfg.phone;
    applyControl(S.remote.control, true);
    applyProfile(cfg.profile || '');
    applyRotation();
    if (!S.initialized) {
      S.initialized = true;
      if (readAutostart() === token) start();
      else setState('ready');
    }
  }

  function onExpired() {
    stopEverything();
    writeAutostart('');
    S.config = null;
    S.initialized = true;
    setState('expired');
  }

  /* ================================================================ */
  /* Démarrage, arrêt, remplacement                                   */
  /* ================================================================ */

  function start() {
    if (!S.config) { retryFromOverlay(); return; }
    S.started = true;
    S.replaced = false;
    S.controlAttempt = 0;
    S.signalAttempt = 0;
    S.textSeq = 0;
    writeAutostart(token);
    S.metrics.startedAt = Date.now();
    S.metrics.firstFrameAt = 0;
    S.lastProgressAt = Date.now();
    S.lastResyncAt = 0;
    setState('connecting');
    resetMse();
    connectControl();
    connectSignal();
    tryPlay();
  }

  function retryFromOverlay() {
    refreshConfig().then((ok) => {
      if (ok) start();
    });
  }

  function onReplaced() {
    if (S.replaced) return;
    S.replaced = true;
    stopEverything();
    writeAutostart('');
    setState('replaced');
  }

  function stopEverything() {
    S.started = false;
    clearTimeout(S.controlTimer);
    clearTimeout(S.signalTimer);
    clearTimeout(S.configTimer);
    closeWs('controlWs');
    closeWs('signalWs');
    S.controlOpen = false;
    S.signalOpen = false;
    resetMse();
    cancelAllPointers();
  }

  function closeWs(slot) {
    const ws = S[slot];
    if (!ws) return;
    S[slot] = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try { ws.close(); } catch (e) { /* ignore */ }
  }

  function wsUrl(kind) {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    return proto + location.host + '/t/' + token + '/' + kind;
  }

  /* ================================================================ */
  /* WebSocket de contrôle                                            */
  /* ================================================================ */

  function connectControl() {
    if (!S.started) return;
    clearTimeout(S.controlTimer);
    closeWs('controlWs');
    let ws;
    try { ws = new WebSocket(wsUrl('control')); } catch (e) { scheduleControlReconnect(); return; }
    S.controlWs = ws;
    ws.onopen = () => {
      if (S.controlWs !== ws) return;
      S.controlOpen = true;
      S.controlAttempt = 0;
      sendControlMsg({
        t: 'hello', v: 1, role: 'viewer',
        screen: [Math.round(screen.width || innerWidth), Math.round(screen.height || innerHeight)],
        dpr: window.devicePixelRatio || 1,
      });
    };
    ws.onmessage = (ev) => {
      if (S.controlWs !== ws || typeof ev.data !== 'string') return;
      handleControlMessage(ev.data);
    };
    ws.onclose = (ev) => {
      if (S.controlWs !== ws) return;
      S.controlWs = null;
      S.controlOpen = false;
      if (ev.code === 4001) { onReplaced(); return; }
      if (S.started) scheduleControlReconnect();
    };
    ws.onerror = () => { /* onclose suit */ };
  }

  function scheduleControlReconnect() {
    if (!S.started || S.replaced) return;
    clearTimeout(S.controlTimer);
    const delay = Math.min(3000, 350 * Math.pow(1.7, S.controlAttempt++));
    S.controlTimer = setTimeout(connectControl, delay);
  }

  function sendControlMsg(obj) {
    const ws = S.controlWs;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function canControl() {
    return Boolean(S.config && S.config.control && S.config.control.available !== false && S.remote.control && S.controlOpen);
  }

  function handleControlMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'state':
        S.remote.status = typeof msg.status === 'string' ? msg.status : '';
        if (typeof msg.control === 'boolean') applyControl(msg.control);
        if (typeof msg.profile === 'string') applyProfile(msg.profile);
        if (msg.phone) S.remote.phone = msg.phone;
        applyRemoteStatus();
        break;
      case 'stats':
        S.stats = msg;
        break;
      case 'toast':
        if (typeof msg.msg === 'string') showToast(msg.msg, msg.level);
        break;
      case 'pong':
        if (typeof msg.ts === 'number' && Number.isFinite(msg.ts)) S.rtt = Math.max(0, Date.now() - msg.ts);
        break;
      default:
        break;
    }
  }

  function applyRemoteStatus() {
    if (!S.started || S.replaced) return;
    const st = S.remote.status;
    if (st === 'paused') { setState('paused'); return; }
    if (st === 'stopped') { setState('stopped'); return; }
    if (S.state === 'paused' || S.state === 'stopped') {
      S.lastProgressAt = Date.now();
      if (S.signalOpen) { setState('connecting'); tryPlay(); }
      else setState('reconnecting');
    }
  }

  function applyControl(enabled, silent) {
    const next = Boolean(enabled);
    const changed = S.remote.control !== next;
    S.remote.control = next;
    btnControl.setAttribute('aria-pressed', next ? 'true' : 'false');
    controlLabel.textContent = next ? 'Activé' : 'Désactivé';
    btnControl.disabled = Boolean(S.config && S.config.control && S.config.control.available === false);
    if (!next && changed && !silent) {
      cancelAllPointers();
      showToast('Contrôle désactivé sur le téléphone', 'warn');
    } else if (!next) {
      cancelAllPointers();
    }
  }

  function applyProfile(name) {
    S.remote.profile = name || '';
    doc.querySelectorAll('.seg-btn').forEach((b) => {
      b.setAttribute('aria-pressed', b.dataset.profile === S.remote.profile ? 'true' : 'false');
    });
  }

  setInterval(() => {
    if (S.controlOpen) sendControlMsg({ t: 'ping', ts: Date.now() });
  }, PING_INTERVAL_MS);

  /* ================================================================ */
  /* Flux vidéo MSE (WebSocket signal)                                */
  /* ================================================================ */

  function connectSignal() {
    if (!S.started || S.replaced) return;
    clearTimeout(S.signalTimer);
    closeWs('signalWs');
    let ws;
    try { ws = new WebSocket(wsUrl('signal')); } catch (e) { scheduleSignalReconnect(); return; }
    ws.binaryType = 'arraybuffer';
    S.signalWs = ws;
    ws.onopen = () => {
      if (S.signalWs !== ws) return;
      S.signalOpen = true;
      S.signalAttempt = 0;
      S.metrics.connects++;
      S.lastProgressAt = Date.now();
      S.lastResyncAt = 0;
    };
    ws.onmessage = (ev) => {
      if (S.signalWs !== ws || typeof ev.data === 'string') return;
      handleMedia(ev.data);
    };
    ws.onclose = (ev) => {
      if (S.signalWs !== ws) return;
      S.signalWs = null;
      S.signalOpen = false;
      if (ev.code === 4001) { onReplaced(); return; }
      if (!S.started) return;
      if (S.remote.status !== 'paused' && S.remote.status !== 'stopped') setState('reconnecting');
      scheduleSignalReconnect();
    };
    ws.onerror = () => { /* onclose suit */ };
  }

  function scheduleSignalReconnect(baseDelay) {
    if (!S.started || S.replaced) return;
    clearTimeout(S.signalTimer);
    const attempt = S.signalAttempt++;
    const delay = baseDelay !== undefined ? baseDelay : Math.min(3000, 350 * Math.pow(1.7, attempt));
    S.metrics.reconnects++;
    S.signalTimer = setTimeout(() => {
      if (!S.started || S.replaced) return;
      refreshConfig();
      connectSignal();
    }, delay);
  }

  function pickMime() {
    const codec = S.config && S.config.codec;
    try {
      if (codec && MediaSource.isTypeSupported(codec)) return codec;
      if (MediaSource.isTypeSupported(FALLBACK_MIME)) return FALLBACK_MIME;
    } catch (e) { /* ignore */ }
    return codec || FALLBACK_MIME;
  }

  function resetMse() {
    const m = S.mse;
    m.gen++;
    m.queue.length = 0;
    m.pre.length = 0;
    m.sb = null;
    m.ms = null;
    if (m.url) { try { URL.revokeObjectURL(m.url); } catch (e) { /* ignore */ } m.url = ''; }
    try { video.pause(); } catch (e) { /* ignore */ }
    try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignore */ }
    video.playbackRate = 1;
    // Le compteur d'images décodées repart de zéro avec le nouveau média : sans cela,
    // le watchdog « flux figé » ne voit plus la progression et boucle en reconnexions.
    S.metrics.frames = 0;
    S.metrics.fps = 0;
    S.fpsWin = { t: 0, n: 0 };
  }

  function handleMedia(data) {
    const u8 = new Uint8Array(data);
    if (u8.length < 8) return;
    const box = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
    if (box === 'ftyp') { beginMseSession(u8); return; }
    S.metrics.fragments++;
    S.metrics.bytes += u8.length;
    if (!S.mse.ms) return; // pas encore de session MSE (init pas encore reçu)
    enqueue(u8);
  }

  function beginMseSession(initBytes) {
    if (typeof window.MediaSource === 'undefined') { showToast('MediaSource indisponible sur ce navigateur', 'error'); return; }
    resetMse();
    S.lastProgressAt = Date.now();
    const gen = S.mse.gen;
    let ms;
    try { ms = new MediaSource(); } catch (e) { showToast('MediaSource indisponible', 'error'); return; }
    S.mse.ms = ms;
    const url = URL.createObjectURL(ms);
    S.mse.url = url;
    video.src = url;
    const onOpen = () => {
      if (gen !== S.mse.gen) return;
      let sb;
      try { sb = ms.addSourceBuffer(pickMime()); } catch (e) {
        if (gen === S.mse.gen) hardResync('SourceBuffer refusé : ' + (e && e.message ? e.message : e));
        return;
      }
      S.mse.sb = sb;
      sb.addEventListener('updateend', () => { if (gen === S.mse.gen) pump(); });
      sb.addEventListener('error', () => { if (gen === S.mse.gen) hardResync('SourceBuffer en erreur'); });
      // Le segment d'init d'abord, puis les fragments arrivés pendant l'ouverture.
      enqueue(initBytes);
      const waiting = S.mse.pre.splice(0);
      waiting.forEach((chunk) => enqueue(chunk));
      tryPlay();
    };
    if (ms.readyState === 'open') onOpen();
    else ms.addEventListener('sourceopen', onOpen, { once: true });
    tryPlay();
  }

  function enqueue(chunk) {
    const m = S.mse;
    if (!m.sb) {
      // SourceBuffer pas encore créé (sourceopen asynchrone) : on met de côté.
      if (m.pre.length >= 12) m.pre.shift();
      m.pre.push(chunk);
      return;
    }
    if (m.queue.length >= MAX_QUEUE) { hardResync('retard du tampon'); return; }
    m.queue.push(chunk);
    pump();
  }

  function pump() {
    const m = S.mse;
    const ms = m.ms;
    const sb = m.sb;
    if (!sb || !ms || ms.readyState !== 'open' || sb.updating || !m.queue.length) return;
    const chunk = m.queue.shift();
    try {
      sb.appendBuffer(chunk);
    } catch (e) {
      if (e && (e.name === 'QuotaExceededError' || e.code === 22)) {
        let removed = false;
        try {
          const b = sb.buffered;
          if (b.length && video.currentTime - b.start(0) > 5) { sb.remove(b.start(0), video.currentTime - 2); removed = true; }
        } catch (e2) { /* ignore */ }
        m.queue.unshift(chunk);
        if (!removed) hardResync('quota du tampon dépassé');
      } else {
        hardResync('ajout refusé : ' + (e && e.message ? e.message : e));
      }
    }
  }

  function hardResync(reason) {
    if (!S.started || S.replaced) return;
    S.metrics.lastResetReason = String(reason || '');
    S.metrics.resyncs++;
    S.lastProgressAt = Date.now();
    resetMse();
    closeWs('signalWs');
    S.signalOpen = false;
    if (S.remote.status !== 'paused' && S.remote.status !== 'stopped') {
      setState('reconnecting');
      scheduleSignalReconnect(300);
    }
  }

  function tryPlay() {
    if (!S.started) return;
    try {
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => { /* autoplay mural : réessayé plus tard */ });
    } catch (e) { /* ignore */ }
  }

  video.addEventListener('loadeddata', tryPlay);
  video.addEventListener('canplay', tryPlay);
  video.addEventListener('error', () => { if (S.started && video.error) hardResync('erreur vidéo ' + video.error.code); });

  /* ================================================================ */
  /* Boucle de surveillance : images, latence, watchdog                */
  /* ================================================================ */

  function frameCount() {
    if (typeof video.getVideoPlaybackQuality === 'function') {
      const q = video.getVideoPlaybackQuality();
      S.metrics.dropFrames = q.droppedVideoFrames || 0;
      return q.totalVideoFrames || 0;
    }
    return Math.round(video.currentTime * 30);
  }

  function chaseLatency() {
    const sb = S.mse.sb;
    if (!sb || S.state !== 'streaming' || video.paused || video.readyState < 2) return;
    let b;
    try { b = sb.buffered; } catch (e) { return; }
    if (!b || !b.length) return;
    const start = b.start(b.length - 1);
    const end = b.end(b.length - 1);
    const ahead = end - video.currentTime;
    S.metrics.bufferedAhead = ahead;
    const now = Date.now();
    if (ahead < 0 || ahead > 2.2) {
      if (now - S.lastSeekAt > 1500) {
        S.lastSeekAt = now;
        try { video.currentTime = Math.max(start, end - 0.25); } catch (e) { /* ignore */ }
      }
    } else if (ahead > 0.8) {
      if (video.playbackRate !== 1.07) video.playbackRate = 1.07;
    } else if (ahead < 0.18) {
      if (video.playbackRate !== 0.95) video.playbackRate = 0.95;
    } else if (video.playbackRate !== 1) {
      video.playbackRate = 1;
    }
    const oldest = b.start(0);
    if (oldest < 0.5 && video.currentTime - oldest > 12 && now - S.lastPurgeAt > 3000 && !sb.updating && !S.mse.queue.length) {
      S.lastPurgeAt = now;
      try { sb.remove(oldest, video.currentTime - 4); } catch (e) { /* ignore */ }
    }
  }

  function tick() {
    const now = Date.now();
    if (S.started) {
      const f = frameCount();
      if (f < S.metrics.frames) {
        // Le navigateur a remis le compteur à zéro (nouveau média / nouveau MSE).
        S.metrics.frames = 0;
        S.fpsWin = { t: 0, n: 0 };
      }
      if (f > S.metrics.frames) {
        S.metrics.frames = f;
        S.lastProgressAt = now;
        S.lastResyncAt = 0;
        if (!S.metrics.firstFrameAt) S.metrics.firstFrameAt = now;
      }
      if (!S.fpsWin.t) { S.fpsWin.t = now; S.fpsWin.n = f; }
      else if (now - S.fpsWin.t >= 1000) {
        S.metrics.fps = Math.round(((f - S.fpsWin.n) * 1000 / (now - S.fpsWin.t)) * 10) / 10;
        S.fpsWin.t = now;
        S.fpsWin.n = f;
      }
      const progressing = now - S.lastProgressAt < 900 && f > 0;
      const healthy = S.remote.status !== 'paused' && S.remote.status !== 'stopped';
      if (progressing && healthy && S.signalOpen && S.state !== 'streaming') {
        setState('streaming');
      }
      if (healthy && S.signalOpen && S.started && !S.replaced && now - S.lastProgressAt > STALL_MS && now - S.lastResyncAt > STALL_MS) {
        S.lastResyncAt = now;
        hardResync('flux figé');
      }
      chaseLatency();
    }
    if (S.diagOpen) updateDiag();
  }

  /* ================================================================ */
  /* Tactile : Pointer Events, pincement, molette                     */
  /* ================================================================ */

  const active = new Map(); // pointerId navigateur → pointeur
  let nextPointerId = 1;
  let pinch = null;
  let moveRaf = 0;
  const pendingMoves = new Set();

  const round1 = (n) => Math.round(n * 10) / 10;
  const round2 = (n) => Math.round(n * 100) / 100;
  const round3 = (n) => Math.round(n * 1000) / 1000;
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const nowMs = () => (window.performance && performance.now ? performance.now() : Date.now());

  /** Vrai si la vidéo reçue est en paysage (plus large que haute). */
  function isLandscapeVideo() {
    return video.videoWidth > 0 && video.videoHeight > 0 && video.videoWidth > video.videoHeight;
  }

  /** Rotation choisie avec le bouton Pivoter (0/90/180/270°). */
  function userRotationDeg() {
    return ((Math.round(S.rotation / 90) * 90) % 360 + 360) % 360;
  }

  /** Rotation affichée : demi-tour automatique (180°) en paysage, en plus du choix local. */
  function rotationDeg() {
    const base = userRotationDeg();
    return isLandscapeVideo() ? (base + 180) % 360 : base;
  }

  function videoNaturalSize() {
    let vw = video.videoWidth;
    let vh = video.videoHeight;
    if (!vw || !vh) {
      const ph = S.config && S.config.phone;
      vw = (ph && ph.w) || 16;
      vh = (ph && ph.h) || 9;
    }
    return { vw: vw, vh: vh };
  }

  /** Applique la rotation locale (0/90/180/270°) à la vidéo et met à jour son libellé. */
  function applyRotation() {
    const r = rotationDeg();
    const box = touchEl.getBoundingClientRect();
    const n = videoNaturalSize();
    const sideways = r === 90 || r === 270;
    const fitW = sideways ? n.vh : n.vw;
    const fitH = sideways ? n.vw : n.vh;
    if (box.width > 0 && box.height > 0) {
      const k = Math.min(box.width / fitW, box.height / fitH);
      video.style.width = Math.max(1, n.vw * k).toFixed(2) + 'px';
      video.style.height = Math.max(1, n.vh * k).toFixed(2) + 'px';
      video.style.left = '50%';
      video.style.top = '50%';
      video.style.right = 'auto';
      video.style.bottom = 'auto';
      video.style.transform = 'translate(-50%, -50%) rotate(' + r + 'deg)';
    }
    if (rotateLabel) rotateLabel.textContent = r + '°';
    if (btnRotate) btnRotate.setAttribute('aria-label', 'Pivoter l’image de 90° (rotation actuelle : ' + r + '°)');
  }

  function contentRect() {
    const r = touchEl.getBoundingClientRect();
    const n = videoNaturalSize();
    const rdeg = rotationDeg();
    const sideways = rdeg === 90 || rdeg === 270;
    const vw = sideways ? n.vh : n.vw;
    const vh = sideways ? n.vw : n.vh;
    const scale = Math.min(r.width / vw, r.height / vh);
    const w = vw * scale;
    const h = vh * scale;
    return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
  }

  /** Coordonnées normalisées [0,1] dans l'orientation du téléphone (rotation locale inversée). */
  function normFromClient(clientX, clientY) {
    const c = contentRect();
    const rawX = (clientX - c.left) / c.width;
    const rawY = (clientY - c.top) / c.height;
    const inside = rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1;
    const sx = clamp01(rawX);
    const sy = clamp01(rawY);
    const rdeg = rotationDeg();
    if (rdeg === 90) return { x: sy, y: 1 - sx, inside: inside };
    if (rdeg === 180) return { x: 1 - sx, y: 1 - sy, inside: inside };
    if (rdeg === 270) return { x: 1 - sy, y: sx, inside: inside };
    return { x: sx, y: sy, inside: inside };
  }

  function rotateViewer() {
    noteUiActivity();
    S.rotation = (userRotationDeg() + 90) % 360;
    cancelAllPointers();
    applyRotation();
    showToast('Image pivotée à ' + rotationDeg() + '°', 'info');
  }
  btnRotate.addEventListener('click', rotateViewer);
  window.addEventListener('resize', applyRotation);
  video.addEventListener('loadedmetadata', applyRotation);
  video.addEventListener('resize', applyRotation);

  function makeDot(p) {
    const d = doc.createElement('div');
    d.className = 'touch-dot' + (p.id % 2 === 0 ? ' dot-2' : '');
    dotsEl.appendChild(d);
    p.dot = d;
  }
  function moveDot(p, clientX, clientY) {
    if (!p.dot) return;
    const sr = touchEl.getBoundingClientRect();
    p.dot.style.transform = 'translate(' + (clientX - sr.left).toFixed(1) + 'px,' + (clientY - sr.top).toFixed(1) + 'px)';
  }
  function removeDot(p) {
    if (p.dot && p.dot.parentNode) p.dot.parentNode.removeChild(p.dot);
    p.dot = null;
  }
  function cancelAllPointers() {
    active.forEach(removeDot);
    active.clear();
    pendingMoves.clear();
    pinch = null;
    if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
  }

  function dist(a, b) { return Math.hypot(a.cx - b.cx, a.cy - b.cy); }
  function angle(a, b) { return Math.atan2(b.cy - a.cy, b.cx - a.cx); }

  function updatePinchGeometry(a, b) {
    pinch.scale = Math.max(0.01, dist(a, b) / pinch.d0);
    let deg = (angle(a, b) - pinch.a0) * 180 / Math.PI;
    deg = ((deg + 540) % 360) - 180;
    pinch.angle = deg;
    pinch.cx = (a.x + b.x) / 2;
    pinch.cy = (a.y + b.y) / 2;
  }

  function sendPinch(phase) {
    const a = active.get(pinch.pa);
    const b = active.get(pinch.pb);
    const cx = pinch.cx !== undefined ? pinch.cx : (a && b ? (a.x + b.x) / 2 : 0.5);
    const cy = pinch.cy !== undefined ? pinch.cy : (a && b ? (a.y + b.y) / 2 : 0.5);
    sendControlMsg({
      t: 'pinch', ids: [pinch.ids[0], pinch.ids[1]], phase,
      cx: round3(cx), cy: round3(cy), scale: round3(pinch.scale), angle: round2(pinch.angle),
    });
  }

  function flushMoves() {
    moveRaf = 0;
    const keys = Array.from(pendingMoves);
    pendingMoves.clear();
    if (pinch) {
      const a = active.get(pinch.pa);
      const b = active.get(pinch.pb);
      if (a && b) { updatePinchGeometry(a, b); sendPinch('move'); }
      return;
    }
    keys.forEach((pid) => {
      const p = active.get(pid);
      if (!p || p.suppress) return;
      sendControlMsg({ t: 'pointer', id: p.id, phase: 'move', x: round3(p.x), y: round3(p.y), p: 0.5 });
    });
  }

  touchEl.addEventListener('pointerdown', (ev) => {
    if (S.state !== 'streaming') return;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    if (active.size >= 2) return;
    const norm = normFromClient(ev.clientX, ev.clientY);
    if (!norm.inside) return;
    if (!canControl()) { showToast('Contrôle désactivé sur le téléphone', 'warn'); return; }
    try { touchEl.setPointerCapture(ev.pointerId); } catch (e) { /* pointeur synthétique */ }
    if (nextPointerId > 31) nextPointerId = 1;
    let id = nextPointerId++;
    while (Array.from(active.values()).some((q) => q.id === id)) { id = nextPointerId++; if (nextPointerId > 31) nextPointerId = 1; }
    const p = {
      id, pid: ev.pointerId, x: norm.x, y: norm.y, sx: norm.x, sy: norm.y,
      cx: ev.clientX, cy: ev.clientY, t0: nowMs(), moved: false, suppress: false, dot: null,
    };
    makeDot(p);
    active.set(ev.pointerId, p);
    moveDot(p, ev.clientX, ev.clientY);
    if (active.size === 1) {
      sendControlMsg({ t: 'pointer', id: p.id, phase: 'down', x: round3(p.x), y: round3(p.y), p: 0.5 });
    } else if (active.size === 2) {
      const list = Array.from(active.values());
      pendingMoves.clear();
      pinch = {
        ids: [list[0].id, list[1].id], pa: list[0].pid, pb: list[1].pid,
        d0: Math.max(1, dist(list[0], list[1])), a0: angle(list[0], list[1]), scale: 1, angle: 0,
      };
      sendPinch('down');
    }
  });

  touchEl.addEventListener('pointermove', (ev) => {
    const p = active.get(ev.pointerId);
    if (!p) return;
    ev.preventDefault();
    const norm = normFromClient(ev.clientX, ev.clientY);
    p.x = norm.x; p.y = norm.y; p.cx = ev.clientX; p.cy = ev.clientY;
    if (Math.hypot(p.x - p.sx, p.y - p.sy) > 0.008) p.moved = true;
    moveDot(p, ev.clientX, ev.clientY);
    if (p.suppress) return;
    pendingMoves.add(ev.pointerId);
    if (!moveRaf) moveRaf = requestAnimationFrame(flushMoves);
  });

  function endPointer(ev, cancelled) {
    const p = active.get(ev.pointerId);
    if (!p) return;
    if (ev.cancelable) ev.preventDefault();
    const norm = normFromClient(ev.clientX, ev.clientY);
    p.x = norm.x; p.y = norm.y; p.cx = ev.clientX; p.cy = ev.clientY;
    active.delete(ev.pointerId);
    pendingMoves.delete(ev.pointerId);
    try { touchEl.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    removeDot(p);
    if (pinch && (pinch.pa === ev.pointerId || pinch.pb === ev.pointerId)) {
      const pa = pinch.pa === ev.pointerId ? p : active.get(pinch.pa);
      const pb = pinch.pb === ev.pointerId ? p : active.get(pinch.pb);
      if (pa && pb) updatePinchGeometry(pa, pb);
      sendPinch(cancelled ? 'cancel' : 'up');
      pinch = null;
      active.forEach((q) => { q.suppress = true; });
      return;
    }
    if (p.suppress) return;
    sendControlMsg({ t: 'pointer', id: p.id, phase: cancelled ? 'cancel' : 'up', x: round3(p.x), y: round3(p.y), p: 0.5 });
  }
  touchEl.addEventListener('pointerup', (ev) => endPointer(ev, false));
  touchEl.addEventListener('pointercancel', (ev) => endPointer(ev, true));

  let lastWheelSent = 0;
  touchEl.addEventListener('wheel', (ev) => {
    if (S.state !== 'streaming' || !canControl()) return;
    ev.preventDefault();
    const t = Date.now();
    if (t - lastWheelSent < 40) return;
    lastWheelSent = t;
    const norm = normFromClient(ev.clientX, ev.clientY);
    sendControlMsg({ t: 'wheel', x: round3(norm.x), y: round3(norm.y), dx: Math.round(ev.deltaX || 0), dy: Math.round(ev.deltaY || 0) });
  }, { passive: false });

  /* ================================================================ */
  /* Rails : boutons système, contrôle, qualité, clavier, plein écran */
  /* ================================================================ */

  doc.querySelectorAll('[data-key]').forEach((btn) => {
    btn.addEventListener('click', () => {
      noteUiActivity();
      const action = btn.dataset.key;
      if (!canControl()) { showToast('Contrôle désactivé sur le téléphone', 'warn'); return; }
      sendControlMsg({ t: 'key', action });
      btn.classList.add('pressed');
      setTimeout(() => btn.classList.remove('pressed'), 140);
    });
  });

  btnControl.addEventListener('click', () => {
    noteUiActivity();
    if (!S.config) return;
    if (S.config.control && S.config.control.available === false) { showToast('Contrôle indisponible sur ce téléphone', 'warn'); return; }
    if (!S.controlOpen) { showToast('Téléphone hors ligne', 'warn'); return; }
    sendControlMsg({ t: 'control', enabled: !S.remote.control });
  });

  doc.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      noteUiActivity();
      const name = btn.dataset.profile;
      if (name === S.remote.profile) return;
      if (!S.controlOpen) { showToast('Téléphone hors ligne', 'warn'); return; }
      sendControlMsg({ t: 'profile', name });
    });
  });

  /* ---------------- Clavier / saisie de texte ---------------- */

  function toggleKeyboard(force) {
    S.kbdOpen = force !== undefined ? Boolean(force) : !S.kbdOpen;
    kbdPanel.hidden = !S.kbdOpen;
    btnKeyboard.setAttribute('aria-pressed', S.kbdOpen ? 'true' : 'false');
    if (S.kbdOpen) {
      noteUiActivity();
      setTimeout(() => { try { textInput.focus(); } catch (e) { /* ignore */ } }, 30);
    } else {
      textInput.blur();
      clearTimeout(S.textTimer);
    }
  }

  function sendTextMessage(mode, value) {
    if (!canControl()) { showToast('Contrôle désactivé sur le téléphone', 'warn'); return; }
    S.textSeq++;
    if (sendControlMsg({ t: 'text', seq: S.textSeq, mode, value })) S.metrics.texts++;
  }

  btnKeyboard.addEventListener('click', () => { noteUiActivity(); toggleKeyboard(); });
  $('btn-kbd-close').addEventListener('click', () => { toggleKeyboard(false); noteUiActivity(); });

  textInput.addEventListener('input', () => {
    noteUiActivity();
    clearTimeout(S.textTimer);
    S.textTimer = setTimeout(() => {
      if (S.kbdOpen) sendTextMessage('replace', textInput.value);
    }, 130);
  });
  textInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      clearTimeout(S.textTimer);
      sendTextMessage('commit', textInput.value);
    }
  });
  $('btn-text-clear').addEventListener('click', () => {
    noteUiActivity();
    textInput.value = '';
    clearTimeout(S.textTimer);
    sendTextMessage('replace', '');
    try { textInput.focus(); } catch (e) { /* ignore */ }
  });
  $('btn-text-enter').addEventListener('click', () => {
    noteUiActivity();
    clearTimeout(S.textTimer);
    sendTextMessage('commit', textInput.value);
    try { textInput.focus(); } catch (e) { /* ignore */ }
  });

  /* ---------------- Plein écran ---------------- */

  function fullscreenElement() {
    return doc.fullscreenElement || doc.webkitFullscreenElement || null;
  }
  function toggleFullscreen() {
    noteUiActivity();
    try {
      if (fullscreenElement()) {
        const p = (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc);
        if (p && p.catch) p.catch(() => showToast('Impossible de quitter le plein écran', 'warn'));
      } else {
        const el = doc.documentElement;
        const fn = el.requestFullscreen || el.webkitRequestFullscreen;
        if (!fn) { showToast('Plein écran indisponible sur ce navigateur', 'warn'); return; }
        const p = fn.call(el);
        if (p && p.catch) p.catch(() => showToast('Plein écran refusé par le navigateur', 'warn'));
      }
    } catch (e) { showToast('Plein écran indisponible', 'warn'); }
  }
  function onFullscreenChange() {
    const on = Boolean(fullscreenElement());
    fullscreenLabel.textContent = on ? 'Quitter' : 'Plein écran';
    btnFullscreen.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  btnFullscreen.addEventListener('click', toggleFullscreen);
  doc.addEventListener('fullscreenchange', onFullscreenChange);
  doc.addEventListener('webkitfullscreenchange', onFullscreenChange);

  /* ---------------- Diagnostic ---------------- */

  const DIAG_ROWS = [
    ['État', 'st'], ['Transport', 'tr'], ['Image', 'img'], ['Images décodées', 'frames'],
    ['Débit vidéo', 'bitrate'], ['Avance du tampon', 'ahead'], ['Images sautées', 'dropped'],
    ['RTT contrôle', 'rtt'], ['Téléphone', 'phone'], ['Profil', 'profile'], ['Contrôle', 'control'], ['Connexions', 'conn'],
  ];
  const diagCells = {};
  DIAG_ROWS.forEach(([label, key]) => {
    const dt = doc.createElement('dt');
    dt.textContent = label;
    const dd = doc.createElement('dd');
    dd.textContent = '—';
    diagList.appendChild(dt);
    diagList.appendChild(dd);
    diagCells[key] = dd;
  });

  function toggleDiag(force) {
    S.diagOpen = force !== undefined ? Boolean(force) : !S.diagOpen;
    diagEl.hidden = !S.diagOpen;
    btnDiag.setAttribute('aria-pressed', S.diagOpen ? 'true' : 'false');
    if (S.diagOpen) updateDiag();
  }

  function updateDiag() {
    const c = diagCells;
    const cfg = S.config;
    const stats = S.stats;
    c.st.textContent = S.state + (S.remote.status ? ' · téléphone : ' + (PHONE_STATUS_LABELS[S.remote.status] || S.remote.status) : '');
    c.tr.textContent = 'MSE · ' + (video.currentSrc && video.currentSrc.indexOf('blob:') === 0 ? 'tampon actif' : 'en attente') + (cfg ? ' · ' + cfg.codec : '');
    c.img.textContent = (video.videoWidth || 0) + '×' + (video.videoHeight || 0) + (cfg && cfg.phone ? ' (téléphone ' + cfg.phone.w + '×' + cfg.phone.h + ', rot. ' + (cfg.phone.rotation || 0) + '°)' : '');
    c.frames.textContent = S.metrics.frames + ' (' + round1(S.metrics.fps) + ' i/s)';
    c.bitrate.textContent = (stats ? (stats.bitrate / 1e6).toFixed(2) + ' Mbit/s (téléphone)' : '—') + ' · reçus ' + (S.metrics.bytes / 1e6).toFixed(2) + ' Mo';
    c.ahead.textContent = round2(S.metrics.bufferedAhead) + ' s · lecture ×' + video.playbackRate.toFixed(2);
    c.dropped.textContent = String(S.metrics.dropFrames);
    c.rtt.textContent = S.rtt + ' ms';
    c.phone.textContent = S.remote.phone ? S.remote.phone.w + '×' + S.remote.phone.h + ' · rot. ' + (S.remote.phone.rotation || 0) + '°' : '—';
    c.profile.textContent = PROFILE_LABELS[S.remote.profile] || S.remote.profile || '—';
    c.control.textContent = S.remote.control ? 'Autorisé' : 'Désactivé';
    c.conn.textContent = (S.controlOpen ? 'contrôle ✓' : 'contrôle ✗') + ' · ' + (S.signalOpen ? 'signal ✓' : 'signal ✗') +
      ' · reconn. ' + S.metrics.reconnects + ' · resync ' + S.metrics.resyncs +
      (S.metrics.lastResetReason ? ' (' + S.metrics.lastResetReason + ')' : '');
  }

  btnDiag.addEventListener('click', () => { noteUiActivity(); toggleDiag(); });
  $('diag-close').addEventListener('click', () => { toggleDiag(false); noteUiActivity(); });

  // Appui long sur le logo : diagnostic (SPEC §6.5)
  let brandTimer = 0;
  brand.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    clearTimeout(brandTimer);
    brandTimer = setTimeout(() => toggleDiag(), 650);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((t) => brand.addEventListener(t, () => clearTimeout(brandTimer)));

  /* ---------------- Rails escamotés ---------------- */

  $('edge-left').addEventListener('click', noteUiActivity);
  $('edge-right').addEventListener('click', noteUiActivity);
  doc.addEventListener('pointerdown', (ev) => {
    const t = ev.target;
    if (t && t.closest && t.closest('.rail, #topbar, #keyboard-panel, .edge-tab, #diag')) noteUiActivity();
  }, true);
  doc.addEventListener('keydown', noteUiActivity, true);

  /* ---------------- Calque d'état ---------------- */

  ovBtn.addEventListener('click', () => {
    const action = ovBtn.dataset.action;
    if (action === 'start') start();
    else if (action === 'retry') retryFromOverlay();
  });

  /* ================================================================ */
  /* Démarrage de la page                                             */
  /* ================================================================ */

  setInterval(tick, TICK_MS);
  renderOverlay();
  applyRotation();

  if (!token) {
    S.initialized = true;
    setState('invalid');
  } else {
    refreshConfig();
  }

  /* API d'observation (tests E2E, diagnostic) */
  window.__viewer = {
    get state() { return S.state; },
    get metrics() { return S.metrics; },
    get remote() { return S.remote; },
    get config() { return S.config; },
    get stats() { return S.stats; },
    get rtt() { return S.rtt; },
    get started() { return S.started; },
    get diagOpen() { return S.diagOpen; },
    get kbdOpen() { return S.kbdOpen; },
    get controlOpen() { return S.controlOpen; },
    get signalOpen() { return S.signalOpen; },
    get rotation() { return rotationDeg(); },
    get video() { return video; },
    rotate: rotateViewer,
    contentRect,
    normFromClient,
  };
})();
