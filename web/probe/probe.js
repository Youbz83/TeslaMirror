/* TeslaMirror — Lot 0 : sonde de compatibilité du navigateur (page Tesla).
 * Page autonome, sans dépendance. Cible : Chromium récent (navigateur Tesla) et
 * navigateurs de bureau pour les tests. Évite les syntaxes très récentes.
 */
(function () {
  'use strict';

  /* ================================================================ */
  /* Utilitaires                                                      */
  /* ================================================================ */

  function $(sel, root) { return (root || document).querySelector(sel); }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function errText(e) {
    if (!e) return 'Erreur inconnue';
    if (typeof e === 'string') return e;
    return (e.name ? e.name + ': ' : '') + (e.message || String(e));
  }

  function withTimeout(promise, ms, label) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error('Délai dépassé : ' + (label || 'opération')));
      }, ms);
      Promise.resolve(promise).then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  function onceEvent(target, type, timeoutMs, label) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        target.removeEventListener(type, onEv);
        reject(new Error('Délai dépassé : ' + (label || type)));
      }, timeoutMs);
      function onEv(ev) {
        clearTimeout(timer);
        target.removeEventListener(type, onEv);
        resolve(ev);
      }
      target.addEventListener(type, onEv);
    });
  }

  function round1(n) { return Math.round(n * 10) / 10; }
  function round2(n) { return Math.round(n * 100) / 100; }
  function round3(n) { return Math.round(n * 1000) / 1000; }

  function previewHost(id) {
    var host = document.getElementById('preview-' + id);
    if (host) host.innerHTML = '';
    return host || el('div');
  }

  /* ================================================================ */
  /* Environnement                                                    */
  /* ================================================================ */

  function getGlInfo() {
    try {
      var c = document.createElement('canvas');
      var gl = c.getContext('webgl') || c.getContext('experimental-webgl');
      if (!gl) return { webgl: false };
      var dbg = gl.getExtension('WEBGL_debug_renderer_info');
      var vendor = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      var renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      return {
        webgl: true,
        vendor: String(vendor || ''),
        renderer: String(renderer || ''),
        version: String(gl.getParameter(gl.VERSION) || ''),
        maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) || null
      };
    } catch (e) {
      return { webgl: false, error: errText(e) };
    }
  }

  function collectEnvironment() {
    var env = {
      userAgent: navigator.userAgent,
      platform: navigator.platform || '',
      vendor: navigator.vendor || '',
      language: navigator.language || '',
      languages: (navigator.languages || []).join(', '),
      screen: [screen.width, screen.height],
      availScreen: [screen.availWidth, screen.availHeight],
      viewport: [window.innerWidth, window.innerHeight],
      devicePixelRatio: window.devicePixelRatio || 1,
      colorDepth: screen.colorDepth,
      orientation: (screen.orientation && screen.orientation.type) ||
        (window.innerWidth >= window.innerHeight ? 'landscape' : 'portrait'),
      hardwareConcurrency: navigator.hardwareConcurrency || null,
      deviceMemoryGb: navigator.deviceMemory || null,
      maxTouchPoints: navigator.maxTouchPoints || 0,
      secureContext: Boolean(window.isSecureContext),
      timezone: '',
      webgl: getGlInfo(),
      userAgentData: null
    };
    try { env.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
    try {
      if (navigator.userAgentData && navigator.userAgentData.brands) {
        env.userAgentData = {
          mobile: Boolean(navigator.userAgentData.mobile),
          platform: navigator.userAgentData.platform || '',
          brands: navigator.userAgentData.brands.map(function (b) { return b.brand + ' ' + b.version; }).join(' | ')
        };
      }
    } catch (e) { /* ignore */ }
    return env;
  }

  function testEnvironment() {
    var gl = env.webgl;
    var gpu = gl && gl.renderer ? gl.renderer : (gl && gl.webgl ? 'WebGL sans renderer' : 'WebGL indisponible');
    var summary = 'Écran ' + env.screen[0] + '×' + env.screen[1] + ' @' + env.devicePixelRatio + 'x · fenêtre ' +
      env.viewport[0] + '×' + env.viewport[1] + ' · ' + (env.hardwareConcurrency || '?') + ' cœurs · ' + gpu;
    var details = {};
    for (var k in env) { if (Object.prototype.hasOwnProperty.call(env, k)) details[k] = env[k]; }
    return { status: 'pass', summary: summary, details: details };
  }

  /* ================================================================ */
  /* API navigateur                                                   */
  /* ================================================================ */

  function apiChecks() {
    var checks = [];
    function add(name, fn) {
      var ok = false;
      var note = '';
      try { ok = Boolean(fn()); } catch (e) { note = errText(e); }
      checks.push({ name: name, available: ok, note: note });
    }
    var proto = window.Element ? Element.prototype : {};
    add('RTCPeerConnection', function () { return typeof RTCPeerConnection !== 'undefined'; });
    add('RTCDataChannel', function () { return typeof RTCPeerConnection !== 'undefined' && 'createDataChannel' in RTCPeerConnection.prototype; });
    add('RTCRtpSender.getCapabilities', function () { return typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function'; });
    add('RTCRtpReceiver.getCapabilities', function () { return typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function'; });
    add('MediaSource (MSE)', function () { return typeof window.MediaSource !== 'undefined'; });
    add('ManagedMediaSource', function () { return typeof window.ManagedMediaSource !== 'undefined'; });
    add('WebSocket', function () { return typeof window.WebSocket !== 'undefined'; });
    add('PointerEvent', function () { return typeof window.PointerEvent !== 'undefined'; });
    add('TouchEvent', function () { return typeof window.TouchEvent !== 'undefined' || 'ontouchstart' in window; });
    add('Fullscreen API', function () { return Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled || proto.requestFullscreen || proto.webkitRequestFullscreen); });
    add('requestAnimationFrame', function () { return typeof window.requestAnimationFrame === 'function'; });
    add('canvas.captureStream', function () { return typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function'; });
    add('WebGL', function () { return Boolean(env.webgl.webgl); });
    add('WebGL2', function () { return Boolean(document.createElement('canvas').getContext('webgl2')); });
    add('WebAssembly', function () { return typeof window.WebAssembly !== 'undefined'; });
    add('WebCodecs VideoDecoder', function () { return typeof window.VideoDecoder !== 'undefined'; });
    add('WebCodecs VideoEncoder', function () { return typeof window.VideoEncoder !== 'undefined'; });
    add('AudioContext', function () { return typeof window.AudioContext !== 'undefined' || typeof window.webkitAudioContext !== 'undefined'; });
    add('localStorage', function () { return Boolean(window.localStorage); });
    add('fetch', function () { return typeof window.fetch === 'function'; });
    add('AbortController', function () { return typeof window.AbortController !== 'undefined'; });
    add('ResizeObserver', function () { return typeof window.ResizeObserver !== 'undefined'; });
    add('navigator.mediaDevices', function () { return Boolean(navigator.mediaDevices); });
    add('navigator.clipboard', function () { return Boolean(navigator.clipboard); });
    add('navigator.serviceWorker', function () { return Boolean(navigator.serviceWorker); });
    add('crypto.subtle', function () { return Boolean(window.crypto && window.crypto.subtle); });
    add('EventSource', function () { return typeof window.EventSource !== 'undefined'; });
    return checks;
  }

  function testApis() {
    var checks = apiChecks();
    var byName = {};
    var available = 0;
    checks.forEach(function (c) { byName[c.name] = c.available; if (c.available) available++; });
    var core = ['RTCPeerConnection', 'WebSocket', 'MediaSource (MSE)'];
    var coreMissing = core.filter(function (n) { return !byName[n]; });
    var summary = available + '/' + checks.length + ' API présentes · WebRTC : ' + (byName['RTCPeerConnection'] ? 'oui' : 'NON') +
      ' · MSE : ' + (byName['MediaSource (MSE)'] ? 'oui' : 'NON') +
      ' · WebSocket : ' + (byName['WebSocket'] ? 'oui' : 'NON') +
      ' · PointerEvent : ' + (byName['PointerEvent'] ? 'oui' : 'NON') +
      ' · WebCodecs : ' + (byName['WebCodecs VideoDecoder'] ? 'oui' : 'non') +
      ' · contexte sécurisé : ' + (env.secureContext ? 'oui' : 'non');
    var details = { available: available, total: checks.length, coreMissing: coreMissing, checks: checks };
    return {
      status: coreMissing.length === 0 ? 'pass' : 'warn',
      summary: summary,
      details: details
    };
  }

  /* ================================================================ */
  /* Codecs                                                           */
  /* ================================================================ */

  function rtcCodecs(kind, getter) {
    if (!getter) return { supported: false, codecs: [], error: 'getCapabilities indisponible' };
    try {
      var caps = getter(kind);
      var list = (caps && caps.codecs) || [];
      return {
        supported: true,
        codecs: list.map(function (c) {
          return { mimeType: c.mimeType || '', clockRate: c.clockRate || null, channels: c.channels || null, sdpFmtpLine: c.sdpFmtpLine || '' };
        }),
        error: ''
      };
    } catch (e) {
      return { supported: false, codecs: [], error: errText(e) };
    }
  }

  function hasCodec(caps, re) {
    if (!caps || !caps.codecs) return false;
    for (var i = 0; i < caps.codecs.length; i++) {
      if (re.test(caps.codecs[i].mimeType || '')) return true;
    }
    return false;
  }

  function uniqueMimes(caps) {
    var seen = {};
    var out = [];
    (caps && caps.codecs ? caps.codecs : []).forEach(function (c) {
      var m = String(c.mimeType || '').replace(/^video\//, '');
      if (m && !seen[m]) { seen[m] = true; out.push(m); }
    });
    return out;
  }

  async function checkWebCodecs() {
    var out = { available: typeof window.VideoDecoder !== 'undefined' };
    if (!out.available) return out;
    var cases = [['h264', 'avc1.42E01E'], ['vp8', 'vp8'], ['vp09', 'vp09.00.10.08'], ['av1', 'av01.0.04M.08']];
    for (var i = 0; i < cases.length; i++) {
      var key = cases[i][0];
      var codec = cases[i][1];
      try {
        var res = await VideoDecoder.isConfigSupported({ codec: codec, codedWidth: 1280, codedHeight: 720 });
        out[key] = Boolean(res && res.supported);
      } catch (e) {
        out[key] = false;
        out[key + 'Error'] = errText(e);
      }
    }
    return out;
  }

  async function testCodecs() {
    var recv = rtcCodecs('video', typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities ? RTCRtpReceiver.getCapabilities.bind(RTCRtpReceiver) : null);
    var send = rtcCodecs('video', typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities ? RTCRtpSender.getCapabilities.bind(RTCRtpSender) : null);

    var mseDefs = [
      ['h264-baseline', 'H.264 Baseline 3.0', 'video/mp4; codecs="avc1.42E01E"'],
      ['h264-main', 'H.264 Main 3.1', 'video/mp4; codecs="avc1.4D401F"'],
      ['h264-high', 'H.264 High 4.0', 'video/mp4; codecs="avc1.640028"'],
      ['h264-aac', 'H.264 Baseline + AAC', 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'],
      ['vp8', 'VP8 (WebM)', 'video/webm; codecs="vp8"'],
      ['vp9', 'VP9 (WebM)', 'video/webm; codecs="vp09.00.10.08"'],
      ['av1', 'AV1 (MP4)', 'video/mp4; codecs="av01.0.04M.08"']
    ];
    var mse = {};
    var mseMimes = {};
    mseDefs.forEach(function (d) {
      var sup = false;
      try { sup = Boolean(window.MediaSource && MediaSource.isTypeSupported(d[2])); } catch (e) { sup = false; }
      mse[d[0]] = sup;
      mseMimes[d[0]] = d[2];
    });

    var webcodecs = await checkWebCodecs();

    var rtcH264Recv = hasCodec(recv, /H264/i);
    var rtcH264Send = hasCodec(send, /H264/i);
    var rtcVp8Recv = hasCodec(recv, /VP8/i);
    var rtcVp8Send = hasCodec(send, /VP8/i);

    var h264Fmtp = (recv.codecs || []).filter(function (c) { return /H264/i.test(c.mimeType); })
      .map(function (c) { return c.sdpFmtpLine || '(sans fmtp)'; });

    var summary = 'MSE H.264 Baseline : ' + (mse['h264-baseline'] ? 'OUI' : 'NON') +
      ' · MSE H.264 Main : ' + (mse['h264-main'] ? 'oui' : 'non') +
      ' · MSE H.264 High : ' + (mse['h264-high'] ? 'oui' : 'non') +
      ' · WebRTC H.264 : ' + (rtcH264Recv || rtcH264Send ? 'oui' : 'non') +
      ' · WebRTC VP8 : ' + (rtcVp8Recv || rtcVp8Send ? 'oui' : 'non') +
      ' · WebCodecs H.264 : ' + (webcodecs.h264 ? 'oui' : 'non');

    var details = {
      mse: mse,
      mseMimes: mseMimes,
      webrtcReceive: { supported: recv.supported, mimes: uniqueMimes(recv), h264FmtpLines: h264Fmtp, error: recv.error, codecs: recv.codecs },
      webrtcSend: { supported: send.supported, mimes: uniqueMimes(send), error: send.error, codecs: send.codecs },
      webcodecs: webcodecs
    };

    return {
      status: (mse['h264-baseline'] || rtcH264Recv || rtcH264Send) ? 'pass' : 'warn',
      summary: summary,
      details: details
    };
  }

  /* ================================================================ */
  /* WebSocket binaire (écho serveur)                                 */
  /* ================================================================ */

  function wsOpen(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var ws;
      try { ws = new WebSocket(url); } catch (e) { reject(new Error('Création WebSocket impossible : ' + errText(e))); return; }
      ws.binaryType = 'arraybuffer';
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        try { ws.close(); } catch (e) { /* ignore */ }
        reject(new Error('Connexion WebSocket impossible (délai dépassé)'));
      }, timeoutMs);
      ws.onopen = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ws);
      };
      ws.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new Error('Connexion WebSocket impossible (serveur sans écho /ws ?)'));
      };
    });
  }

  function makeWsEcho(ws) {
    var textQ = [];
    var binQ = [];
    var closed = false;
    ws.onmessage = function (ev) {
      if (typeof ev.data === 'string') {
        var rt = textQ.shift();
        if (rt) rt.succeed(ev.data);
      } else {
        var rb = binQ.shift();
        if (rb) rb.succeed(new Uint8Array(ev.data));
      }
    };
    ws.onclose = function () {
      closed = true;
      var all = textQ.concat(binQ);
      textQ = []; binQ = [];
      all.forEach(function (item) { item.fail(new Error('WebSocket fermé par le serveur')); });
    };
    ws.onerror = function () {
      var all = textQ.concat(binQ);
      textQ = []; binQ = [];
      all.forEach(function (item) { item.fail(new Error('Erreur WebSocket')); });
    };

    function roundtrip(queue, payload, ms, isText) {
      return new Promise(function (resolve, reject) {
        var item = { settled: false };
        var timer = setTimeout(function () {
          if (item.settled) return;
          item.settled = true;
          reject(new Error('Écho sans réponse (délai dépassé)'));
        }, ms);
        item.succeed = function (v) {
          if (item.settled) return;
          item.settled = true;
          clearTimeout(timer);
          resolve(v);
        };
        item.fail = function (e) {
          if (item.settled) return;
          item.settled = true;
          clearTimeout(timer);
          reject(e);
        };
        if (closed) { item.fail(new Error('WebSocket fermé')); return; }
        queue.push(item);
        try { ws.send(payload); } catch (e) { item.fail(e); }
      });
    }

    return {
      text: function (s, ms) { return roundtrip(textQ, s, ms || 3000, true); },
      binary: function (u8, ms) { return roundtrip(binQ, u8, ms || 6000, false); }
    };
  }

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) { if (a[i] !== b[i]) return false; }
    return true;
  }

  async function testWebSocket() {
    if (typeof window.WebSocket === 'undefined') {
      return { status: 'skip', summary: 'WebSocket indisponible', details: {} };
    }
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
      return { status: 'skip', summary: 'Page ouverte hors serveur HTTP : écho WebSocket non testable', details: { pageProtocol: location.protocol } };
    }
    var url = proto + '//' + location.host + '/ws';
    var details = { url: url };
    var ws = null;
    try {
      ws = await wsOpen(url, 4000);
      var echo = makeWsEcho(ws);
      details.protocolNegotiated = ws.protocol || '(aucun)';
      details.extensions = ws.extensions || '';

      // 1) Texte
      var textPayload = 'ping-tesla-' + Date.now();
      var textBack = await echo.text(textPayload, 3000);
      details.textEchoOk = textBack === textPayload;

      // 2) Binaire 1 Ko (motif 0..255)
      var small = new Uint8Array(1024);
      for (var i = 0; i < small.length; i++) small[i] = i & 0xff;
      var smallBack = await echo.binary(small, 4000);
      details.binaryEchoOk = bytesEqual(smallBack, small);

      // 3) RTT sur 20 allers-retours de 1 Ko
      var rtts = [];
      for (var r = 0; r < 20; r++) {
        var t0 = performance.now();
        var back = await echo.binary(small, 4000);
        var dt = performance.now() - t0;
        if (!bytesEqual(back, small)) throw new Error('Écho binaire altéré (1 Ko)');
        rtts.push(dt);
      }
      var sum = rtts.reduce(function (a, b) { return a + b; }, 0);
      details.rtt1kMs = {
        avg: round2(sum / rtts.length),
        min: round2(Math.min.apply(null, rtts)),
        max: round2(Math.max.apply(null, rtts)),
        samples: rtts.length
      };

      // 4) Débit : 6 allers-retours de 256 Ko
      var bigSize = 256 * 1024;
      var big = new Uint8Array(bigSize);
      for (var j = 0; j < bigSize; j++) big[j] = (j * 31 + 7) & 0xff;
      var bigTimes = [];
      for (var k = 0; k < 6; k++) {
        var tb = performance.now();
        var bigBack = await echo.binary(big, 10000);
        bigTimes.push(performance.now() - tb);
        if (!bytesEqual(bigBack, big)) throw new Error('Écho binaire altéré (256 Ko)');
      }
      var avgBigMs = bigTimes.reduce(function (a, b) { return a + b; }, 0) / bigTimes.length;
      var mbps = (bigSize * 2 * 8) / (avgBigMs / 1000) / 1e6;
      details.throughput256k = {
        payloadBytes: bigSize,
        roundtrips: 6,
        avgRoundtripMs: round2(avgBigMs),
        effectiveMbitPerSec: round2(mbps)
      };

      var ok = details.textEchoOk && details.binaryEchoOk;
      details.ok = ok;
      return {
        status: ok ? 'pass' : 'fail',
        summary: ok
          ? 'Écho OK (texte + binaire) · RTT 1 Ko : ' + details.rtt1kMs.avg + ' ms (moy.) · 256 Ko : ' + details.throughput256k.effectiveMbitPerSec + ' Mbit/s utiles'
          : 'Écho incorrect (texte : ' + (details.textEchoOk ? 'ok' : 'échec') + ', binaire : ' + (details.binaryEchoOk ? 'ok' : 'échec') + ')',
        details: details
      };
    } catch (e) {
      details.error = errText(e);
      return { status: 'warn', summary: 'Écho WebSocket indisponible : ' + errText(e), details: details };
    } finally {
      try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    }
  }

  /* ================================================================ */
  /* WebRTC — boucle locale canvas → RTCPeerConnection → <video>      */
  /* ================================================================ */

  function inboundStats(pc) {
    return pc.getStats().then(function (report) {
      var codecs = {};
      var inbound = null;
      report.forEach(function (r) {
        if (r.type === 'codec') {
          codecs[r.id] = (r.mimeType || '') + (r.sdpFmtpLine ? ' [' + r.sdpFmtpLine + ']' : '');
        }
        if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video' || typeof r.framesDecoded === 'number')) {
          if (!inbound || (r.framesDecoded || 0) > (inbound.framesDecoded || 0)) inbound = r;
        }
      });
      if (!inbound) return null;
      return {
        codec: codecs[inbound.codecId] || inbound.codecId || '',
        framesDecoded: inbound.framesDecoded || 0,
        framesReceived: inbound.framesReceived || 0,
        framesPerSecond: inbound.framesPerSecond != null ? inbound.framesPerSecond : null,
        bytesReceived: inbound.bytesReceived || 0,
        packetsLost: inbound.packetsLost != null ? inbound.packetsLost : 0,
        jitter: inbound.jitter != null ? inbound.jitter : null,
        frameWidth: inbound.frameWidth || null,
        frameHeight: inbound.frameHeight || null,
        decoderImplementation: inbound.decoderImplementation || null
      };
    });
  }

  async function testWebRtc(preferred) {
    if (typeof window.RTCPeerConnection === 'undefined') {
      return { status: 'skip', summary: 'RTCPeerConnection indisponible', details: { preferred: preferred } };
    }
    if (!HTMLCanvasElement.prototype.captureStream) {
      return { status: 'skip', summary: 'canvas.captureStream indisponible', details: { preferred: preferred } };
    }
    var host = previewHost('webrtc-' + preferred.toLowerCase());
    var W = 640, H = 360;
    var canvas = el('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');
    var tick = 0;
    var drawing = true;
    var video = null, pc1 = null, pc2 = null, stream = null;
    var details = { preferred: preferred, canvas: [W, H] };

    function draw() {
      if (!drawing) return;
      tick++;
      ctx.fillStyle = '#0b1a2e';
      ctx.fillRect(0, 0, W, H);
      for (var i = 0; i < 6; i++) {
        ctx.fillStyle = 'hsl(' + ((tick * 3 + i * 55) % 360) + ', 82%, 55%)';
        var x = (tick * 5 + i * 110) % (W + 60) - 60;
        ctx.fillRect(x, 36 + i * 42, 80, 34);
      }
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 30px monospace';
      ctx.fillText('WebRTC ' + preferred + ' #' + tick, 18, H - 22);
      requestAnimationFrame(draw);
    }

    try {
      draw();
      stream = canvas.captureStream(30);
      var track = stream.getVideoTracks()[0];
      if (!track) throw new Error('Aucune piste vidéo issue de captureStream');

      video = el('video');
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('muted', '');
      video.autoplay = true;
      host.appendChild(video);

      pc1 = new RTCPeerConnection({ iceServers: [], iceCandidatePoolSize: 0 });
      pc2 = new RTCPeerConnection({ iceServers: [], iceCandidatePoolSize: 0 });

      var q1to2 = [], q2to1 = [];
      var pc1RemoteSet = false, pc2RemoteSet = false;
      pc1.onicecandidate = function (e) {
        if (!e.candidate) return;
        if (pc2RemoteSet) pc2.addIceCandidate(e.candidate).catch(function () { /* ignore */ });
        else q1to2.push(e.candidate);
      };
      pc2.onicecandidate = function (e) {
        if (!e.candidate) return;
        if (pc1RemoteSet) pc1.addIceCandidate(e.candidate).catch(function () { /* ignore */ });
        else q2to1.push(e.candidate);
      };

      var remoteResolve = null;
      var remotePromise = new Promise(function (res) { remoteResolve = res; });
      pc2.ontrack = function (e) {
        details.remoteTrack = (e.track ? e.track.kind : '?') + ' / ' + (e.track ? e.track.id : '');
        if (e.streams && e.streams[0]) {
          video.srcObject = e.streams[0];
          if (remoteResolve) { remoteResolve(); remoteResolve = null; }
        }
      };

      var tr = pc1.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      if (tr.setCodecPreferences && typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function') {
        try {
          var caps = RTCRtpSender.getCapabilities('video');
          if (caps && caps.codecs && caps.codecs.length) {
            var wantRe = new RegExp(preferred, 'i');
            var want = [], rest = [];
            caps.codecs.forEach(function (c) {
              if (wantRe.test(c.mimeType || '')) want.push(c); else rest.push(c);
            });
            if (want.length) {
              tr.setCodecPreferences(want.concat(rest));
              details.codecPreference = 'appliquée (' + want.length + ' codec(s) ' + preferred + ' en tête)';
            } else {
              details.codecPreference = 'codec absent des capacités d\'émission';
            }
          }
        } catch (e) {
          details.codecPreference = 'refusée : ' + errText(e);
        }
      } else {
        details.codecPreference = 'setCodecPreferences indisponible';
      }

      var offer = await pc1.createOffer();
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      pc2RemoteSet = true;
      q1to2.forEach(function (c) { pc2.addIceCandidate(c).catch(function () { /* ignore */ }); });
      q1to2 = [];

      var answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);
      pc1RemoteSet = true;
      q2to1.forEach(function (c) { pc1.addIceCandidate(c).catch(function () { /* ignore */ }); });
      q2to1 = [];

      try { await withTimeout(remotePromise, 4000, 'flux distant'); } catch (e) { details.remoteStreamError = errText(e); }
      try { await withTimeout(video.play(), 2500, 'lecture vidéo'); } catch (e) { details.playError = errText(e); }

      var t0 = performance.now();
      var stats = null;
      while (performance.now() - t0 < 8000) {
        stats = await inboundStats(pc2);
        if (stats && stats.framesDecoded >= 8) break;
        await delay(200);
      }
      details.connectionState = pc1.connectionState || '';
      details.iceConnectionState = pc1.iceConnectionState || '';
      details.iceGatheringState = pc1.iceGatheringState || '';
      details.signalingState = pc1.signalingState || '';
      details.localCandidates = (pc1.localDescription && pc1.localDescription.sdp ? (pc1.localDescription.sdp.match(/a=candidate:/g) || []).length : 0);
      try {
        var rs = pc2.getReceivers();
        details.receiverTracks = rs ? rs.length : 0;
      } catch (e) { /* ignore */ }

      if (!stats || stats.framesDecoded < 8) {
        details.elapsedMs = Math.round(performance.now() - t0);
        details.video = {
          readyState: video.readyState,
          paused: video.paused,
          width: video.videoWidth,
          height: video.videoHeight,
          hasSrcObject: Boolean(video.srcObject),
          error: video.error ? (video.error.message || ('code ' + video.error.code)) : null
        };
        details.stats = stats;
        return {
          status: 'fail',
          summary: 'Aucune image ' + preferred + ' décodée en 8 s (état ' + (pc1.connectionState || '?') + ', ICE ' + (pc1.iceConnectionState || '?') + ')',
          details: details
        };
      }

      var sA = stats, tA = performance.now();
      await delay(1000);
      var sB = await inboundStats(pc2);
      var tB = performance.now();
      var fps = sB ? (sB.framesDecoded - sA.framesDecoded) / ((tB - tA) / 1000) : 0;
      stats = sB || sA;

      details.negotiatedCodec = stats.codec;
      details.framesDecoded = stats.framesDecoded;
      details.measuredFps = round1(fps);
      details.statsFps = stats.framesPerSecond;
      details.bytesReceived = stats.bytesReceived;
      details.packetsLost = stats.packetsLost;
      details.jitter = stats.jitter;
      details.frameWidth = stats.frameWidth;
      details.frameHeight = stats.frameHeight;
      details.decoderImplementation = stats.decoderImplementation;
      details.video = { width: video.videoWidth, height: video.videoHeight, readyState: video.readyState, paused: video.paused };
      details.elapsedMs = Math.round(performance.now() - t0);

      var shortCodec = String(details.negotiatedCodec || preferred).replace(/\s*\[.*\]\s*$/, '').trim();
      var ok = fps >= 5;
      return {
        status: ok ? 'pass' : 'warn',
        summary: (ok ? 'OK' : 'Très lent') + ' — ' + preferred + ' décodé (' + shortCodec + ') · ' +
          video.videoWidth + '×' + video.videoHeight + ' · ' + details.measuredFps + ' i/s · ' +
          Math.round(stats.bytesReceived / 1024) + ' Ko reçus',
        details: details
      };
    } catch (e) {
      details.error = errText(e);
      return { status: 'fail', summary: 'Erreur WebRTC : ' + errText(e), details: details };
    } finally {
      drawing = false;
      try { if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      try { if (pc1) pc1.close(); } catch (e) { /* ignore */ }
      try { if (pc2) pc2.close(); } catch (e) { /* ignore */ }
      if (video) {
        try { video.pause(); video.srcObject = null; } catch (e) { /* ignore */ }
        try { if (video.parentNode) video.parentNode.removeChild(video); } catch (e) { /* ignore */ }
      }
    }
  }

  /* ================================================================ */
  /* MSE — lecture d'un vrai clip H.264 Baseline fragmenté (fMP4)     */
  /* ================================================================ */

  async function testMse() {
    var mime = 'video/mp4; codecs="avc1.42E01E"';
    var assetUrl = 'assets/sample-h264-baseline.mp4';
    var details = { mime: mime, asset: assetUrl };
    if (typeof window.MediaSource === 'undefined') {
      return { status: 'skip', summary: 'MediaSource indisponible', details: details };
    }
    var supported = false;
    try { supported = Boolean(MediaSource.isTypeSupported(mime)); } catch (e) { /* ignore */ }
    details.supported = supported;
    if (!supported) {
      return { status: 'warn', summary: 'MSE H.264 Baseline non supporté par ce navigateur', details: details };
    }

    var host = previewHost('mse');
    var video = el('video');
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.autoplay = true;
    host.appendChild(video);

    var ms = new MediaSource();
    var objectUrl = URL.createObjectURL(ms);
    try {
      video.src = objectUrl;
      await onceEvent(ms, 'sourceopen', 4000, 'sourceopen');

      var resp = await fetch(assetUrl, { cache: 'no-store' });
      if (!resp.ok) throw new Error('Téléchargement du clip : HTTP ' + resp.status);
      var buf = await resp.arrayBuffer();
      details.assetBytes = buf.byteLength;

      var sb = ms.addSourceBuffer(mime);
      await new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { reject(new Error('Ajout du tampon MSE trop long')); }, 6000);
        sb.addEventListener('updateend', function onEnd() {
          sb.removeEventListener('updateend', onEnd);
          clearTimeout(timer);
          resolve();
        });
        sb.addEventListener('error', function onErr() {
          sb.removeEventListener('error', onErr);
          clearTimeout(timer);
          reject(new Error('Erreur SourceBuffer (flux refusé)'));
        });
        try { sb.appendBuffer(buf); } catch (e) { clearTimeout(timer); reject(e); }
      });
      try { if (ms.readyState === 'open' && !ms.updating) ms.endOfStream(); } catch (e) { details.endOfStreamError = errText(e); }

      var playErr = '';
      try { await withTimeout(video.play(), 2500, 'lecture'); } catch (e) { playErr = errText(e); }

      var t0 = performance.now();
      var frames = 0, width = 0, height = 0, currentTime = 0, q = null;
      while (performance.now() - t0 < 5000) {
        q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
        frames = q ? q.totalVideoFrames : Math.round(video.currentTime * 30);
        width = video.videoWidth;
        height = video.videoHeight;
        currentTime = video.currentTime;
        if (width > 0 && frames >= 6) break;
        await delay(150);
      }

      details.videoWidth = width;
      details.videoHeight = height;
      details.currentTimeSec = round2(currentTime);
      details.totalVideoFrames = frames;
      details.droppedVideoFrames = q ? q.droppedVideoFrames : null;
      details.readyState = video.readyState;
      details.paused = video.paused;
      details.playError = playErr;
      details.bufferedEndSec = video.buffered.length ? round2(video.buffered.end(video.buffered.length - 1)) : 0;
      details.mediaSourceState = ms.readyState;
      details.videoError = video.error ? (video.error.message || ('code ' + video.error.code)) : null;
      details.elapsedMs = Math.round(performance.now() - t0);

      var ok = width > 0 && frames >= 3;
      return {
        status: ok ? 'pass' : 'fail',
        summary: ok
          ? 'OK — H.264 Baseline lu via MSE · ' + width + '×' + height + ' · ' + frames + ' images décodées en ' + details.elapsedMs + ' ms'
          : 'Lecture MSE sans images (' + (playErr || details.videoError || 'délai dépassé') + ')',
        details: details
      };
    } catch (e) {
      details.error = errText(e);
      return { status: 'fail', summary: 'Erreur MSE : ' + errText(e), details: details };
    } finally {
      try { video.pause(); } catch (e) { /* ignore */ }
      try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignore */ }
      try { URL.revokeObjectURL(objectUrl); } catch (e) { /* ignore */ }
      try { if (video.parentNode) video.parentNode.removeChild(video); } catch (e) { /* ignore */ }
    }
  }

  /* ================================================================ */
  /* Autoplay & audio                                                 */
  /* ================================================================ */

  async function testAutoplay() {
    var details = {};
    if (!HTMLCanvasElement.prototype.captureStream) {
      return { status: 'skip', summary: 'captureStream indisponible', details: details };
    }
    var c = el('canvas');
    c.width = 320; c.height = 180;
    var ctx = c.getContext('2d');
    ctx.fillStyle = '#0e7490';
    ctx.fillRect(0, 0, 320, 180);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 28px sans-serif';
    ctx.fillText('Autoplay', 76, 102);

    var stream = null;
    try { stream = c.captureStream(10); } catch (e) { details.captureError = errText(e); }
    if (!stream) return { status: 'skip', summary: 'captureStream a échoué', details: details };

    var host = previewHost('autoplay');
    var video = el('video');
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.autoplay = true;
    video.srcObject = stream;
    host.appendChild(video);
    try {
      await withTimeout(video.play(), 1500, 'lecture muette');
      await delay(250);
      details.mutedAutoplay = !video.paused;
    } catch (e) {
      details.mutedAutoplay = false;
      details.mutedError = errText(e);
    }
    details.mutedVideo = { paused: video.paused, currentTime: round2(video.currentTime), width: video.videoWidth };
    try { video.pause(); video.srcObject = null; } catch (e) { /* ignore */ }
    if (video.parentNode) video.parentNode.removeChild(video);
    stream.getTracks().forEach(function (t) { t.stop(); });

    var AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      try {
        var ac = new AC();
        details.audioContextState = ac.state;
        var dest = ac.createMediaStreamDestination();
        var v2 = el('video');
        v2.muted = false;
        v2.playsInline = true;
        v2.setAttribute('playsinline', '');
        v2.autoplay = true;
        v2.volume = 1;
        v2.srcObject = dest.stream;
        try {
          await withTimeout(v2.play(), 1500, 'lecture non muette');
          await delay(200);
          details.unmutedAutoplay = !v2.paused;
        } catch (e) {
          details.unmutedAutoplay = false;
          details.unmutedError = errText(e);
        }
        details.audioContextStateAfter = ac.state;
        try { v2.pause(); v2.srcObject = null; } catch (e) { /* ignore */ }
        try { await ac.close(); } catch (e) { /* ignore */ }
      } catch (e) {
        details.audioError = errText(e);
      }
    } else {
      details.audioContext = 'indisponible';
    }

    var ok = details.mutedAutoplay === true;
    return {
      status: ok ? 'pass' : 'warn',
      summary: 'Autoplay muet : ' + (ok ? 'autorisé' : 'BLOQUÉ') +
        ' · non muet : ' + (details.unmutedAutoplay === false ? 'bloqué sans geste (normal)' : details.unmutedAutoplay === true ? 'autorisé' : 'non testé') +
        ' · AudioContext : ' + (details.audioContextState || 'n/a'),
      details: details
    };
  }

  /* ================================================================ */
  /* Performances de rendu                                            */
  /* ================================================================ */

  function measureRafFps(durationMs) {
    return new Promise(function (resolve) {
      var count = 0;
      var start = 0;
      var done = false;
      function finish(rate) {
        if (done) return;
        done = true;
        resolve(rate);
      }
      function step(t) {
        if (done) return;
        if (!start) start = t;
        count++;
        var elapsed = t - start;
        if (elapsed >= durationMs) {
          finish(round1((count / Math.max(1, elapsed)) * 1000));
        } else {
          requestAnimationFrame(step);
        }
      }
      requestAnimationFrame(step);
      setTimeout(function () {
        finish(round1((count / Math.max(1, performance.now() - (start || performance.now() - durationMs))) * 1000));
      }, durationMs + 500);
    });
  }

  async function testPerf() {
    var details = {};
    details.rafFps = await measureRafFps(1000);

    try {
      var src = el('canvas');
      src.width = 1280; src.height = 720;
      var sctx = src.getContext('2d');
      var grad = sctx.createLinearGradient(0, 0, 1280, 720);
      grad.addColorStop(0, '#0e7490');
      grad.addColorStop(1, '#7c3aed');
      sctx.fillStyle = grad;
      sctx.fillRect(0, 0, 1280, 720);
      sctx.fillStyle = '#ffffff';
      sctx.font = 'bold 64px sans-serif';
      sctx.fillText('TeslaMirror perf', 60, 130);
      sctx.font = '32px monospace';
      for (var i = 0; i < 12; i++) sctx.fillText('Ligne de test ' + i + ' — 0123456789', 60, 200 + i * 40);

      var dst = el('canvas');
      dst.width = 1280; dst.height = 720;
      var dctx = dst.getContext('2d');

      // Échauffement
      for (var w = 0; w < 5; w++) dctx.drawImage(src, 0, 0);
      var n = 30;
      var t0 = performance.now();
      for (var k = 0; k < n; k++) dctx.drawImage(src, 0, 0);
      var total = performance.now() - t0;
      details.drawImage1280x720 = { iterations: n, totalMs: round2(total), avgMs: round2(total / n) };

      // Mise à l'échelle 1280x720 → 640x360
      var dst2 = el('canvas');
      dst2.width = 640; dst2.height = 360;
      var d2 = dst2.getContext('2d');
      var t1 = performance.now();
      for (var k2 = 0; k2 < n; k2++) d2.drawImage(src, 0, 0, 640, 360);
      var total2 = performance.now() - t1;
      details.drawImageScaled640x360 = { iterations: n, totalMs: round2(total2), avgMs: round2(total2 / n) };

      // Lecture d'un pixel (force la synchronisation du GPU sur certaines plateformes)
      var sync0 = performance.now();
      try { dctx.getImageData(0, 0, 1, 1); } catch (e2) { details.getImageDataError = errText(e2); }
      details.gpuSyncAfterBenchMs = round2(performance.now() - sync0);
      details.gpuSyncNote = 'Le coût réel de drawImage peut être différé jusqu\'à cette synchronisation.';

      // Canvas désynchronisé (faible latence)
      try {
        var c3 = el('canvas');
        var ctx3 = c3.getContext('2d', { desynchronized: true });
        details.desynchronizedCanvas = Boolean(ctx3 && ctx3.getContextAttributes && ctx3.getContextAttributes().desynchronized);
      } catch (e3) { details.desynchronizedCanvas = false; }
    } catch (e) {
      details.error = errText(e);
    }

    var rafOk = details.rafFps >= 24;
    var drawOk = !details.drawImage1280x720 || details.drawImage1280x720.avgMs <= 10;
    var summary = 'rAF : ' + details.rafFps + ' i/s' +
      (details.drawImage1280x720 ? ' · drawImage 1280×720 : ' + details.drawImage1280x720.avgMs + ' ms/image' : '') +
      (details.drawImageScaled640x360 ? ' · 640×360 : ' + details.drawImageScaled640x360.avgMs + ' ms' : '') +
      ' · canvas désynchronisé : ' + (details.desynchronizedCanvas ? 'oui' : 'non');
    return { status: rafOk && drawOk ? 'pass' : 'warn', summary: summary, details: details };
  }

  /* ================================================================ */
  /* Stockage local                                                   */
  /* ================================================================ */

  function testStorage() {
    var d = {};
    try {
      localStorage.setItem('teslamirror.probe.test', 'ok');
      d.localStorage = localStorage.getItem('teslamirror.probe.test') === 'ok';
      localStorage.removeItem('teslamirror.probe.test');
    } catch (e) {
      d.localStorage = false;
      d.localStorageError = errText(e);
    }
    try {
      sessionStorage.setItem('t', '1');
      d.sessionStorage = sessionStorage.getItem('t') === '1';
      sessionStorage.removeItem('t');
    } catch (e) {
      d.sessionStorage = false;
      d.sessionStorageError = errText(e);
    }
    d.cookiesEnabled = Boolean(navigator.cookieEnabled);
    return {
      status: d.localStorage ? 'pass' : 'warn',
      summary: d.localStorage ? 'localStorage opérationnel (mémorisation du jeton de session possible)' : 'localStorage indisponible (le jeton devra rester dans l\'URL)',
      details: d
    };
  }

  /* ================================================================ */
  /* Définition des tests automatiques                                */
  /* ================================================================ */

  var AUTO_TESTS = [
    { id: 'env', title: 'Environnement & matériel', run: testEnvironment },
    { id: 'apis', title: 'API du navigateur', run: testApis },
    { id: 'codecs', title: 'Codecs vidéo (MSE · WebRTC · WebCodecs)', run: testCodecs },
    { id: 'websocket', title: 'WebSocket binaire (écho, latence, débit)', run: testWebSocket },
    { id: 'webrtc-h264', title: 'WebRTC boucle locale — H.264', run: function () { return testWebRtc('H264'); } },
    { id: 'webrtc-vp8', title: 'WebRTC boucle locale — VP8', run: function () { return testWebRtc('VP8'); } },
    { id: 'mse', title: 'Lecture MSE — H.264 Baseline (fMP4)', run: testMse },
    { id: 'autoplay', title: 'Autoplay & audio', run: testAutoplay },
    { id: 'perf', title: 'Performances de rendu (rAF, canvas)', run: testPerf },
    { id: 'storage', title: 'Stockage local', run: testStorage }
  ];

  var STATUS_LABEL = { pass: 'OK', warn: 'À vérifier', fail: 'Échec', skip: 'Non testé', pending: 'En attente', running: 'En cours…' };
  var STATUS_CLASS = { pass: 'b-pass', warn: 'b-warn', fail: 'b-fail', skip: 'b-skip', pending: 'b-pending', running: 'b-running' };

  /* ================================================================ */
  /* État                                                             */
  /* ================================================================ */

  var env = collectEnvironment();
  var autoResults = {};
  var running = false;
  var testsCompleted = 0;
  var manual = {
    touch: { status: 'pending', summary: 'Touchez, glissez dans la zone (un doigt, puis deux doigts pour le pincement).', details: null },
    keyboard: { status: 'pending', summary: 'Appuyez dans le champ puis tapez un texte.', details: null },
    fullscreen: { status: 'pending', summary: 'Testez si la page peut masquer l\'interface du navigateur Tesla.', details: null }
  };

  /* ================================================================ */
  /* Rendu : cartes automatiques et synthèse                          */
  /* ================================================================ */

  function ensureAutoCard(test, index) {
    if (document.getElementById('card-' + test.id)) return;
    var grid = $('#auto-grid');
    var card = el('article', 'card');
    card.id = 'card-' + test.id;
    card.setAttribute('data-status', 'pending');

    var head = el('div', 'card-head');
    head.appendChild(el('h3', '', test.title));
    var badge = el('span', 'badge b-pending', STATUS_LABEL.pending);
    badge.id = 'badge-' + test.id;
    head.appendChild(badge);
    card.appendChild(head);

    var summary = el('p', 'summary muted', 'En attente…');
    summary.id = 'summary-' + test.id;
    card.appendChild(summary);

    var preview = el('div', 'preview');
    preview.id = 'preview-' + test.id;
    card.appendChild(preview);

    var details = el('details', 'details');
    details.id = 'details-' + test.id;
    details.appendChild(el('summary', '', 'Détails de la mesure'));
    var pre = el('pre', 'details-json', '—');
    pre.id = 'details-json-' + test.id;
    details.appendChild(pre);
    card.appendChild(details);

    grid.appendChild(card);
  }

  function renderAutoState(id, status, summaryText, detailsObj) {
    var card = document.getElementById('card-' + id);
    var badge = document.getElementById('badge-' + id);
    var summary = document.getElementById('summary-' + id);
    var pre = document.getElementById('details-json-' + id);
    if (!card || !badge || !summary) return;
    card.setAttribute('data-status', status);
    badge.className = 'badge ' + (STATUS_CLASS[status] || 'b-pending');
    badge.textContent = STATUS_LABEL[status] || status;
    summary.textContent = summaryText || '';
    summary.className = 'summary' + (status === 'pending' || status === 'running' ? ' muted' : '');
    if (pre) {
      if (detailsObj === undefined || detailsObj === null) pre.textContent = '—';
      else {
        try { pre.textContent = JSON.stringify(detailsObj, null, 2); } catch (e) { pre.textContent = String(detailsObj); }
      }
    }
  }

  function setRunStatus(text, cls) {
    var pill = $('#run-status');
    if (!pill) return;
    pill.textContent = text;
    pill.className = 'status-pill ' + cls;
  }

  function computeTransportHint() {
    var rtc = autoResults['webrtc-h264'];
    var mse = autoResults['mse'];
    var ws = autoResults['websocket'];
    var rtcOk = Boolean(rtc && rtc.status === 'pass');
    var mseOk = Boolean(mse && mse.status === 'pass');
    var wsOk = Boolean(ws && ws.status === 'pass');
    if (rtcOk) {
      return {
        level: 'good',
        title: 'WebRTC H.264 validé — transport principal recommandé',
        text: 'Android : WebRTC (H.264 + DataChannel). Repli MSE H.264 ' + (mseOk ? 'également validé.' : 'non validé sur ce navigateur.') +
          (wsOk ? ' WebSocket binaire opérationnel.' : '')
      };
    }
    if (mseOk) {
      return {
        level: 'warn',
        title: 'WebRTC H.264 non validé — repli MSE H.264 disponible',
        text: 'Utiliser WebSocket + MSE (fMP4 H.264) pour Android et iOS' + (wsOk ? ' ; WebSocket binaire opérationnel.' : ' ; attention, WebSocket binaire à vérifier.')
      };
    }
    return {
      level: 'bad',
      title: 'Aucun transport H.264 validé sur ce navigateur',
      text: 'Vérifier le serveur (écho WS) et prévoir le repli MJPEG ; consulter les détails des tests WebRTC et MSE.'
    };
  }

  function refreshSummary() {
    var counts = { pass: 0, warn: 0, fail: 0, skip: 0, pending: 0 };
    AUTO_TESTS.forEach(function (t) {
      var st = autoResults[t.id] ? autoResults[t.id].status : 'pending';
      if (counts[st] === undefined) counts[st] = 0;
      counts[st]++;
    });
    ['touch', 'keyboard', 'fullscreen'].forEach(function (k) {
      counts[manual[k].status] = (counts[manual[k].status] || 0) + 1;
    });
    $('#count-pass').textContent = String(counts.pass);
    $('#count-warn').textContent = String(counts.warn);
    $('#count-fail').textContent = String(counts.fail);
    $('#count-skip').textContent = String(counts.skip);
    $('#count-pending').textContent = String(counts.pending);

    var titleEl = $('#verdict-title');
    var textEl = $('#verdict-text');
    var panel = $('#summary-panel');
    if (running) {
      titleEl.textContent = 'Tests en cours… (' + testsCompleted + '/' + AUTO_TESTS.length + ')';
      titleEl.className = 'verdict-title v-info';
      textEl.textContent = 'Mesures en cours sur le navigateur de la voiture.';
      panel.style.borderLeftColor = 'var(--accent)';
      return;
    }
    if (testsCompleted === 0) {
      titleEl.textContent = 'En attente du lancement des tests';
      titleEl.className = 'verdict-title v-info';
      textEl.textContent = 'La sonde mesure les capacités du navigateur (WebRTC, MSE, WebSocket, tactile, clavier…).';
      panel.style.borderLeftColor = 'var(--accent)';
      return;
    }
    var hint = computeTransportHint();
    titleEl.textContent = hint.title;
    titleEl.className = 'verdict-title ' + (hint.level === 'good' ? 'v-good' : hint.level === 'warn' ? 'v-warn' : 'v-bad');
    textEl.textContent = hint.text + (counts.pending > 0 ? ' Tests manuels restants : ' + counts.pending + '.' : ' Tous les tests sont effectués.');
    panel.style.borderLeftColor = hint.level === 'good' ? 'var(--pass)' : hint.level === 'warn' ? 'var(--warn)' : 'var(--fail)';
  }

  /* ================================================================ */
  /* Rapport                                                          */
  /* ================================================================ */

  function buildReport(isFinal) {
    var tests = [];
    AUTO_TESTS.forEach(function (t) {
      var r = autoResults[t.id];
      tests.push({
        id: t.id,
        group: 'auto',
        title: t.title,
        status: r ? r.status : 'pending',
        summary: r ? r.summary : '',
        details: r ? r.details : null
      });
    });
    ['touch', 'keyboard', 'fullscreen'].forEach(function (k) {
      tests.push({
        id: 'manual-' + k,
        group: 'manual',
        title: k === 'touch' ? 'Tactile & Pointer Events' : k === 'keyboard' ? 'Clavier Tesla & saisie de texte' : 'Plein écran',
        status: manual[k].status,
        summary: manual[k].summary,
        details: manual[k].details
      });
    });
    var completed = testsCompleted >= AUTO_TESTS.length;
    var hint = completed ? computeTransportHint() : null;
    return {
      schema: 'teslamirror.probe/1',
      final: Boolean(isFinal),
      generatedAt: new Date().toISOString(),
      pageUrl: location.href,
      environment: env,
      transportHint: hint,
      tests: tests
    };
  }

  function updateJsonPreview() {
    var ta = $('#report-json');
    if (!ta) return;
    try { ta.value = JSON.stringify(buildReport(false), null, 2); } catch (e) { ta.value = '{"error":"' + errText(e) + '"}'; }
  }

  function setSaveStatus(text, cls) {
    var elSave = $('#save-status');
    if (!elSave) return;
    elSave.textContent = text;
    elSave.className = 'save-status ' + (cls ? 'sv-' + cls : '');
  }

  async function sendReport(isFinal) {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
      setSaveStatus('Page ouverte hors serveur : rapport non envoyé (utilisez « Copier le JSON »).', 'err');
      return null;
    }
    setSaveStatus(isFinal ? 'Envoi du rapport final…' : 'Envoi du rapport automatique…', 'pending');
    try {
      var resp = await fetch('/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildReport(isFinal))
      });
      var data = null;
      try { data = await resp.json(); } catch (e) { data = null; }
      if (!resp.ok || !data || !data.ok) {
        throw new Error((data && data.error) || ('HTTP ' + resp.status));
      }
      setSaveStatus((isFinal ? 'Rapport final enregistré' : 'Rapport automatique enregistré') + ' : ' + data.savedAs, 'ok');
      updateJsonPreview();
      return data;
    } catch (e) {
      setSaveStatus('Rapport non envoyé (' + errText(e) + '). Utilisez « Copier le JSON » pour le récupérer.', 'err');
      return null;
    }
  }

  /* ================================================================ */
  /* Boucle des tests automatiques                                    */
  /* ================================================================ */

  async function runTestSafely(test) {
    try {
      var res = await withTimeout(test.run(), 25000, test.title);
      if (!res || typeof res !== 'object') return { status: 'fail', summary: 'Résultat invalide', details: null };
      return res;
    } catch (e) {
      return { status: 'fail', summary: 'Erreur : ' + errText(e), details: { error: errText(e) } };
    }
  }

  async function runAutoTests() {
    if (running) return;
    running = true;
    testsCompleted = 0;
    autoResults = {};
    var btn = $('#btn-rerun');
    if (btn) btn.disabled = true;
    setRunStatus('Tests en cours…', 'st-running');
    refreshSummary();

    for (var i = 0; i < AUTO_TESTS.length; i++) {
      var test = AUTO_TESTS[i];
      renderAutoState(test.id, 'running', 'Mesure en cours…', null);
      var host = document.getElementById('preview-' + test.id);
      if (host) host.innerHTML = '';
      refreshSummary();
      await delay(60);
      var res = await runTestSafely(test);
      autoResults[test.id] = res;
      testsCompleted = i + 1;
      renderAutoState(test.id, res.status, res.summary, res.details);
      refreshSummary();
      updateJsonPreview();
      await delay(30);
    }

    running = false;
    if (btn) btn.disabled = false;
    setRunStatus('Tests terminés', 'st-done');
    refreshSummary();
    updateJsonPreview();
    await sendReport(false);
  }

  /* ================================================================ */
  /* Test manuel : tactile / Pointer Events                           */
  /* ================================================================ */

  function setupTouch() {
    var pad = $('#touchpad');
    var dotsLayer = $('#touch-dots');
    var statsEl = $('#touch-stats');
    var hint = $('#touchpad-hint');
    var pointerSupported = typeof window.PointerEvent !== 'undefined';
    var slots = {}; // pointerId -> slot (couleur)
    var nextSlot = 1;
    var active = {};
    var activeCount = 0;
    var dots = {};
    var st = {
      pointerEventsSupported: pointerSupported,
      pointerDowns: 0, pointerMoves: 0, pointerUps: 0, pointerCancels: 0,
      touchStarts: 0, touchMoves: 0, touchEnds: 0,
      maxSimultaneousPointers: 0,
      pointerTypesSeen: [],
      lastEvent: null
    };

    function noteType(t) {
      if (t && st.pointerTypesSeen.indexOf(t) === -1) st.pointerTypesSeen.push(t);
    }

    function renderStats() {
      var last = st.lastEvent;
      var lastTxt = last
        ? last.type + ' (' + last.pointerType + ', id ' + last.id + ') @ ' + last.u + ', ' + last.v
        : 'aucun';
      statsEl.textContent =
        'Appuis : ' + st.pointerDowns + ' · mouvements : ' + st.pointerMoves + ' · relâchés : ' + st.pointerUps +
        ' · pointeurs simultanés max : ' + st.maxSimultaneousPointers + '\n' +
        'Dernier événement : ' + lastTxt + '\n' +
        'Types vus : ' + (st.pointerTypesSeen.join(', ') || 'aucun') +
        ' · TouchEvents : ' + st.touchStarts + ' début / ' + st.touchMoves + ' mvt · maxTouchPoints : ' + (navigator.maxTouchPoints || 0);
    }

    function setManual(status, summary) {
      manual.touch.status = status;
      manual.touch.summary = summary;
      var badge = $('#badge-touch');
      var sum = $('#summary-touch');
      badge.className = 'badge ' + STATUS_CLASS[status];
      badge.textContent = STATUS_LABEL[status];
      sum.textContent = summary;
      sum.className = 'summary' + (status === 'pending' ? ' muted' : '');
      $('#card-touch').setAttribute('data-status', status);
      manual.touch.details = {
        pointerEventsSupported: st.pointerEventsSupported,
        pointerDowns: st.pointerDowns,
        pointerMoves: st.pointerMoves,
        pointerUps: st.pointerUps,
        pointerCancels: st.pointerCancels,
        touchStarts: st.touchStarts,
        touchMoves: st.touchMoves,
        touchEnds: st.touchEnds,
        maxSimultaneousPointers: st.maxSimultaneousPointers,
        pointerTypesSeen: st.pointerTypesSeen.slice(),
        activePointersAtEnd: activeCount,
        lastEvent: st.lastEvent,
        maxTouchPoints: navigator.maxTouchPoints || 0,
        updatedAt: new Date().toISOString()
      };
      refreshSummary();
      updateJsonPreview();
    }

    function makeDot(id) {
      if (dots[id]) return dots[id];
      var d = el('div', 'touch-dot');
      dots[id] = d;
      dotsLayer.appendChild(d);
      return d;
    }

    function moveDot(id, x, y) {
      var d = makeDot(id);
      d.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
    }

    function removeDot(id) {
      if (slots[id] !== undefined) {
        // Le slot n'est libéré qu'à la fin de tous les pointeurs actifs.
        var stillUsed = Object.keys(slots).some(function (k) { return Number(k) !== Number(id) && active[k]; });
        if (!stillUsed) { nextSlot = 1; Object.keys(slots).forEach(function (k) { delete slots[k]; }); }
      }
      var d = dots[id];
      if (d && d.parentNode) d.parentNode.removeChild(d);
      delete dots[id];
    }

    function pointFromEvent(ev) {
      var rect = pad.getBoundingClientRect();
      var x = ev.clientX - rect.left;
      var y = ev.clientY - rect.top;
      if (x < 0) x = 0; if (y < 0) y = 0;
      if (x > rect.width) x = rect.width; if (y > rect.height) y = rect.height;
      return {
        x: x, y: y,
        u: round3(rect.width ? x / rect.width : 0),
        v: round3(rect.height ? y / rect.height : 0),
        w: rect.width, h: rect.height
      };
    }

    function touchSummary() {
      return 'Pointer Events opérationnels : ' + st.pointerDowns + ' appui(s), ' + st.pointerMoves + ' mouvement(s), ' +
        st.maxSimultaneousPointers + ' pointeur(s) simultané(s) max · type : ' + (st.pointerTypesSeen.join(', ') || '?');
    }

    pad.addEventListener('pointerdown', function (ev) {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      st.pointerDowns++;
      noteType(ev.pointerType || 'inconnu');
      if (!active[ev.pointerId]) {
        active[ev.pointerId] = true;
        activeCount++;
        if (activeCount > st.maxSimultaneousPointers) st.maxSimultaneousPointers = activeCount;
        if (slots[ev.pointerId] === undefined) {
          slots[ev.pointerId] = ((nextSlot - 1) % 3) + 1;
          nextSlot = (nextSlot % 3) + 1;
        }
        var d = makeDot(ev.pointerId);
        var slot = slots[ev.pointerId];
        d.className = 'touch-dot' + (slot > 1 ? ' dot-' + slot : '');
        try { pad.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      }
      var p = pointFromEvent(ev);
      moveDot(ev.pointerId, p.x, p.y);
      st.lastEvent = { type: 'pointerdown', pointerType: ev.pointerType || 'inconnu', id: ev.pointerId, x: round1(p.x), y: round1(p.y), u: p.u, v: p.v, pressure: round3(ev.pressure || 0) };
      pad.classList.add('is-active');
      pad.classList.add('has-touch');
      if (hint) hint.style.opacity = '0';
      renderStats();
      setManual('pass', touchSummary());
    }, { passive: false });

    pad.addEventListener('pointermove', function (ev) {
      if (!active[ev.pointerId]) return;
      ev.preventDefault();
      st.pointerMoves++;
      var p = pointFromEvent(ev);
      moveDot(ev.pointerId, p.x, p.y);
      st.lastEvent = { type: 'pointermove', pointerType: ev.pointerType || 'inconnu', id: ev.pointerId, x: round1(p.x), y: round1(p.y), u: p.u, v: p.v, pressure: round3(ev.pressure || 0) };
      renderStats();
    }, { passive: false });

    function endPointer(ev, cancelled) {
      if (!active[ev.pointerId]) return;
      delete active[ev.pointerId];
      activeCount = Math.max(0, activeCount - 1);
      if (cancelled) st.pointerCancels++; else st.pointerUps++;
      var p = pointFromEvent(ev);
      st.lastEvent = { type: cancelled ? 'pointercancel' : 'pointerup', pointerType: ev.pointerType || 'inconnu', id: ev.pointerId, x: round1(p.x), y: round1(p.y), u: p.u, v: p.v, pressure: round3(ev.pressure || 0) };
      removeDot(ev.pointerId);
      if (activeCount === 0) pad.classList.remove('is-active');
      renderStats();
      setManual('pass', touchSummary());
    }
    pad.addEventListener('pointerup', function (ev) { endPointer(ev, false); });
    pad.addEventListener('pointercancel', function (ev) { endPointer(ev, true); });

    // Repli / information : Touch Events bruts
    pad.addEventListener('touchstart', function () { st.touchStarts++; renderStats(); if (st.pointerDowns === 0 && st.touchStarts === 1) setManual('warn', 'Touch Events reçus mais aucun Pointer Event : prévoir un repli tactile'); }, { passive: true });
    pad.addEventListener('touchmove', function () { st.touchMoves++; renderStats(); }, { passive: true });
    pad.addEventListener('touchend', function () { st.touchEnds++; renderStats(); }, { passive: true });

    $('#btn-touch-reset').addEventListener('click', function () {
      st.pointerDowns = 0; st.pointerMoves = 0; st.pointerUps = 0; st.pointerCancels = 0;
      st.touchStarts = 0; st.touchMoves = 0; st.touchEnds = 0;
      st.maxSimultaneousPointers = 0; st.pointerTypesSeen = []; st.lastEvent = null;
      active = {}; activeCount = 0; slots = {}; nextSlot = 1;
      dotsLayer.innerHTML = ''; dots = {};
      pad.classList.remove('is-active', 'has-touch');
      if (hint) hint.style.opacity = '';
      manual.touch.status = 'pending';
      manual.touch.summary = 'Touchez, glissez dans la zone (un doigt, puis deux doigts pour le pincement).';
      manual.touch.details = null;
      var badge = $('#badge-touch');
      badge.className = 'badge ' + STATUS_CLASS.pending;
      badge.textContent = STATUS_LABEL.pending;
      var sum = $('#summary-touch');
      sum.textContent = manual.touch.summary;
      sum.className = 'summary muted';
      $('#card-touch').setAttribute('data-status', 'pending');
      statsEl.textContent = 'Aucun événement pour l\'instant.';
      refreshSummary();
      updateJsonPreview();
    });

    if (!pointerSupported) {
      setManual('pending', 'PointerEvent non supporté par ce navigateur : le test se rabat sur les Touch Events.');
    }
    renderStats();
  }

  /* ================================================================ */
  /* Test manuel : clavier                                            */
  /* ================================================================ */

  function setupKeyboard() {
    var input = $('#kbd-input');
    var statsEl = $('#kbd-stats');
    var st = {
      inputEvents: 0, beforeInputEvents: 0, keydowns: 0,
      compositionStarts: 0, compositionUpdates: 0, compositionEnds: 0,
      enterKeydowns: 0, valueLength: 0, lastValue: ''
    };
    var idleTimer = null;

    function render() {
      statsEl.textContent =
        'input : ' + st.inputEvents + ' · beforeinput : ' + st.beforeInputEvents + ' · keydown : ' + st.keydowns +
        ' (Entrée : ' + st.enterKeydowns + ')\n' +
        'composition : ' + st.compositionStarts + ' début / ' + st.compositionUpdates + ' maj / ' + st.compositionEnds + ' fin' +
        ' · valeur : ' + st.valueLength + ' caractère(s)';
    }

    function publish() {
      manual.keyboard.details = {
        inputEvents: st.inputEvents,
        beforeInputEvents: st.beforeInputEvents,
        keydowns: st.keydowns,
        enterKeydowns: st.enterKeydowns,
        compositionStarts: st.compositionStarts,
        compositionUpdates: st.compositionUpdates,
        compositionEnds: st.compositionEnds,
        valueLength: st.valueLength,
        lastValue: st.lastValue,
        enterKeyHint: input.getAttribute('enterkeyhint'),
        autocapitalize: input.getAttribute('autocapitalize'),
        autocorrect: input.getAttribute('autocorrect'),
        spellcheck: input.getAttribute('spellcheck'),
        inputMode: input.getAttribute('inputmode'),
        updatedAt: new Date().toISOString()
      };
    }

    function activate() {
      if (st.inputEvents === 0 && st.compositionStarts === 0) return;
      manual.keyboard.status = 'pass';
      var preview = st.lastValue.length > 48 ? st.lastValue.slice(0, 48) + '…' : st.lastValue;
      manual.keyboard.summary = 'Saisie reçue : « ' + preview + ' » (' + st.valueLength + ' caractère(s), ' + st.inputEvents +
        ' événement(s) input, ' + st.keydowns + ' touche(s), ' + st.compositionStarts + ' composition(s))';
      var badge = $('#badge-keyboard');
      badge.className = 'badge ' + STATUS_CLASS.pass;
      badge.textContent = STATUS_LABEL.pass;
      var sum = $('#summary-keyboard');
      sum.textContent = manual.keyboard.summary;
      sum.className = 'summary';
      $('#card-keyboard').setAttribute('data-status', 'pass');
      publish();
      refreshSummary();
      clearTimeout(idleTimer);
      idleTimer = setTimeout(updateJsonPreview, 250);
    }

    input.addEventListener('keydown', function (ev) {
      st.keydowns++;
      if (ev.key === 'Enter') st.enterKeydowns++;
      render();
      activate();
    });
    input.addEventListener('beforeinput', function () {
      st.beforeInputEvents++;
      render();
    });
    input.addEventListener('input', function () {
      st.inputEvents++;
      st.lastValue = input.value;
      st.valueLength = input.value.length;
      render();
      activate();
    });
    input.addEventListener('compositionstart', function () { st.compositionStarts++; render(); });
    input.addEventListener('compositionupdate', function () { st.compositionUpdates++; render(); });
    input.addEventListener('compositionend', function () { st.compositionEnds++; st.lastValue = input.value; st.valueLength = input.value.length; render(); activate(); });

    $('#btn-kbd-reset').addEventListener('click', function () {
      st.inputEvents = 0; st.beforeInputEvents = 0; st.keydowns = 0; st.enterKeydowns = 0;
      st.compositionStarts = 0; st.compositionUpdates = 0; st.compositionEnds = 0;
      st.valueLength = 0; st.lastValue = '';
      input.value = '';
      manual.keyboard.status = 'pending';
      manual.keyboard.summary = 'Appuyez dans le champ puis tapez un texte.';
      manual.keyboard.details = null;
      var badge = $('#badge-keyboard');
      badge.className = 'badge ' + STATUS_CLASS.pending;
      badge.textContent = STATUS_LABEL.pending;
      var sum = $('#summary-keyboard');
      sum.textContent = manual.keyboard.summary;
      sum.className = 'summary muted';
      $('#card-keyboard').setAttribute('data-status', 'pending');
      render();
      refreshSummary();
      updateJsonPreview();
    });

    render();
  }

  /* ================================================================ */
  /* Test manuel : plein écran                                        */
  /* ================================================================ */

  function setupFullscreen() {
    var target = $('#fs-target');
    var statsEl = $('#fs-stats');
    var btn = $('#btn-fs');
    var btnExit = $('#btn-fs-exit');
    var proto = Element.prototype;
    var fs = {
      standardRequest: typeof proto.requestFullscreen === 'function',
      webkitRequest: typeof proto.webkitRequestFullscreen === 'function',
      enabled: Boolean(document.fullscreenEnabled !== undefined ? document.fullscreenEnabled : document.webkitFullscreenEnabled),
      supported: typeof proto.requestFullscreen === 'function' || typeof proto.webkitRequestFullscreen === 'function',
      entered: false,
      exitedAfterSuccess: false,
      method: null,
      viewportAtEntry: null,
      screenAtEntry: null,
      lastError: null
    };

    function activeElement() {
      return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
    }

    function renderStats() {
      var act = activeElement();
      statsEl.textContent =
        'API Fullscreen : ' + (fs.supported ? 'oui' : 'non') + ' (' + (fs.standardRequest ? 'standard' : fs.webkitRequest ? 'webkit' : 'aucune') + ')' +
        ' · activée : ' + (fs.enabled ? 'oui' : 'non') + ' · élément actif : ' + (act ? (act.id || act.tagName) : 'aucun') + '\n' +
        'Fenêtre : ' + window.innerWidth + '×' + window.innerHeight + ' · écran : ' + screen.width + '×' + screen.height;
    }

    function publish(status, summary) {
      manual.fullscreen.status = status;
      manual.fullscreen.summary = summary;
      manual.fullscreen.details = {
        supported: fs.supported,
        enabled: fs.enabled,
        standardRequest: fs.standardRequest,
        webkitRequest: fs.webkitRequest,
        method: fs.method,
        entered: fs.entered,
        exitedAfterSuccess: fs.exitedAfterSuccess,
        viewportAtEntry: fs.viewportAtEntry,
        screenAtEntry: fs.screenAtEntry,
        currentViewport: [window.innerWidth, window.innerHeight],
        lastError: fs.lastError,
        updatedAt: new Date().toISOString()
      };
      var badge = $('#badge-fullscreen');
      badge.className = 'badge ' + STATUS_CLASS[status];
      badge.textContent = STATUS_LABEL[status];
      var sum = $('#summary-fullscreen');
      sum.textContent = summary;
      sum.className = 'summary' + (status === 'pending' ? ' muted' : '');
      $('#card-fullscreen').setAttribute('data-status', status);
      refreshSummary();
      updateJsonPreview();
    }

    function onFullscreenChange() {
      var act = activeElement();
      if (act === target) {
        fs.entered = true;
        fs.exitedAfterSuccess = false;
        fs.viewportAtEntry = [window.innerWidth, window.innerHeight];
        fs.screenAtEntry = [screen.width, screen.height];
        publish('pass', 'Plein écran actif : ' + window.innerWidth + '×' + window.innerHeight + ' sur un écran ' + screen.width + '×' + screen.height + '.');
      } else if (fs.entered && !fs.exitedAfterSuccess) {
        fs.exitedAfterSuccess = true;
        publish('pass', 'Plein écran validé — sortie effectuée (fenêtre ' + window.innerWidth + '×' + window.innerHeight + ').');
      }
      renderStats();
    }

    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);

    btn.addEventListener('click', function () {
      if (!fs.supported) {
        fs.lastError = 'requestFullscreen indisponible';
        publish('warn', 'API Fullscreen non supportée par ce navigateur (ou désactivée).');
        renderStats();
        return;
      }
      var req = proto.requestFullscreen || proto.webkitRequestFullscreen;
      fs.method = proto.requestFullscreen ? 'standard' : 'webkit';
      try {
        var p = req.call(target);
        if (p && typeof p.catch === 'function') {
          p.catch(function (e) {
            fs.lastError = errText(e);
            publish('warn', 'Demande de plein écran refusée : ' + errText(e));
            renderStats();
          });
        }
      } catch (e) {
        fs.lastError = errText(e);
        publish('warn', 'Demande de plein écran refusée : ' + errText(e));
        renderStats();
      }
    });

    btnExit.addEventListener('click', function () {
      var exit = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
      if (exit && activeElement()) {
        try {
          var p = exit.call(document);
          if (p && typeof p.catch === 'function') p.catch(function () { /* ignore */ });
        } catch (e) { /* ignore */ }
      }
    });

    if (!fs.supported) {
      manual.fullscreen.summary = 'API Fullscreen non supportée par ce navigateur.';
      var sum = $('#summary-fullscreen');
      sum.textContent = manual.fullscreen.summary;
      renderStats();
    }
    renderStats();
  }

  /* ================================================================ */
  /* Initialisation                                                   */
  /* ================================================================ */

  function setupReportButtons() {
    $('#btn-send-final').addEventListener('click', function () { sendReport(true); });
    $('#btn-refresh').addEventListener('click', function () {
      updateJsonPreview();
      setSaveStatus('Aperçu du rapport actualisé.', '');
    });
    $('#btn-copy').addEventListener('click', function () {
      var ta = $('#report-json');
      updateJsonPreview();
      var text = ta.value;
      function fallback() {
        try {
          ta.focus();
          ta.select();
          var ok = document.execCommand && document.execCommand('copy');
          setSaveStatus(ok ? 'Rapport copié dans le presse-papiers.' : 'Copie automatique refusée : le texte est sélectionné, copiez-le manuellement (Ctrl+C).', ok ? 'ok' : 'err');
        } catch (e) {
          setSaveStatus('Copie impossible : ouvrez « Aperçu du rapport » et copiez le texte.', 'err');
        }
      }
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(function () {
          setSaveStatus('Rapport copié dans le presse-papiers.', 'ok');
        }, fallback);
      } else {
        fallback();
      }
    });
  }

  function init() {
    var grid = $('#auto-grid');
    AUTO_TESTS.forEach(function (t, i) { ensureAutoCard(t, i); });
    if (grid) { /* les cartes sont créées dans l'ordre */ }

    $('#footer-ua').textContent = env.userAgent;
    var ep = $('#endpoint-info');
    if (ep) {
      ep.textContent = (location.protocol === 'http:' || location.protocol === 'https:')
        ? ('Serveur : ' + location.origin + ' · page : ' + location.pathname)
        : 'Page ouverte en local (file://) : écho WS et envoi de rapport indisponibles';
    }

    setupTouch();
    setupKeyboard();
    setupFullscreen();
    setupReportButtons();

    $('#btn-rerun').addEventListener('click', function () { runAutoTests(); });

    refreshSummary();
    updateJsonPreview();
    if (!pointerSupportedNote()) { /* info déjà gérée dans setupTouch */ }

    // API d'automatisation (tests navigateur headless)
    window.__probe = {
      version: '0.1.0',
      isRunning: function () { return running; },
      isFinished: function () { return !running && testsCompleted >= AUTO_TESTS.length; },
      getResults: function () { return autoResults; },
      getReport: function () { return buildReport(false); },
      run: runAutoTests
    };

    if (location.protocol === 'http:' || location.protocol === 'https:') {
      setTimeout(function () { runAutoTests(); }, 350);
    }
  }

  function pointerSupportedNote() { return typeof window.PointerEvent !== 'undefined'; }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
