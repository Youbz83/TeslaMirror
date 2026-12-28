#!/usr/bin/env node
/**
 * Test de bout en bout de la page miroir /t/{jeton}/ (Lot 1) dans Firefox headless.
 *
 * Prérequis :
 *   - Firefox installé (ou FIREFOX_BIN) + geckodriver (PATH ou GECKODRIVER)
 *   - Le test démarre le simulateur téléphone (tools/phone-sim.mjs) en mémoire : flux MSE
 *     H.264 réel, WebSocket de contrôle, journal des gestes.
 *
 * Vérifie : démarrage explicite, lecture MSE, latence/live edge, rails escamotés, gestes
 * (glissement souris + pincement deux doigts), clavier Tesla (replace/commit), boutons
 * système, profil, contrôle ON/OFF, diagnostic, pause/reprise, reconnexion, rechargement
 * (reprise auto ≤ 3 s), remplacement par un autre écran, jeton expiré.
 *
 * Usage : node tests/e2e-viewer.mjs [--screenshot docs/probe-reports/e2e-viewer-firefox.png]
 */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createPhoneSim } from '../tools/phone-sim.mjs';

const BROWSER = (process.env.BROWSER || 'firefox').toLowerCase();
const DRIVER_PORT = Number(process.env.WEBDRIVER_PORT || 4467);
const DRIVER = process.env.GECKODRIVER || 'geckodriver';
const FIREFOX_BIN = process.env.FIREFOX_BIN || '';
const shotArgIndex = process.argv.indexOf('--screenshot');
const SCREENSHOT_PATH = shotArgIndex >= 0 ? process.argv[shotArgIndex + 1] : '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wd(method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${DRIVER_PORT}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { value: text }; }
  if (!res.ok || (json.value && json.value.error)) {
    throw new Error(`WebDriver ${method} ${urlPath} → ${res.status}: ${text.slice(0, 600)}`);
  }
  return json.value;
}

async function waitForDriver() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${DRIVER_PORT}/status`); if (r.ok) return; } catch { /* pas prêt */ }
    await sleep(200);
  }
  throw new Error('geckodriver ne répond pas');
}

const problems = [];
const notes = [];
let passed = 0;
function check(cond, label) {
  if (cond) { passed++; console.log(`  ✔ ${label}`); }
  else { console.log(`  ✘ ${label}`); problems.push(label); }
}

async function main() {
  if (BROWSER !== 'firefox') throw new Error('Ce test E2E cible Firefox (geckodriver).');
  const sim = createPhoneSim({ quiet: true, fragmentMs: 1000, rateLimit: 1000 });
  await new Promise((resolve) => sim.listen(0, '127.0.0.1', resolve));
  const simPort = sim.address().port;
  let token = sim.sim.token;
  const simBase = `http://127.0.0.1:${simPort}`;
  const sessionUrl = () => `${simBase}/t/${token}/`;

  async function simState(since = 0) {
    const r = await fetch(`${simBase}/t/${token}/debug/state?since=${since}`);
    if (!r.ok) throw new Error('debug/state HTTP ' + r.status);
    return r.json();
  }
  async function simPost(route, body) {
    const r = await fetch(`${simBase}/t/${token}/debug/${route}`, { method: 'POST', body: JSON.stringify(body || {}) });
    return r.json();
  }

  const driver = spawn(DRIVER, ['--port', String(DRIVER_PORT), '--log', 'fatal'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let driverErr = '';
  driver.stderr.on('data', (d) => { driverErr += d.toString(); });
  let sessionId = null;

  try {
    await waitForDriver();
    const firefoxOptions = {
      args: ['-headless', '-no-remote', '-width=1600', '-height=1200'],
      prefs: { 'media.peerconnection.ice.loopback': true },
    };
    if (FIREFOX_BIN) firefoxOptions.binary = FIREFOX_BIN;
    const created = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': firefoxOptions } } });
    sessionId = created.sessionId;
    if (!sessionId) throw new Error('Session WebDriver sans identifiant');

    const run = (script, args = []) => wd('POST', `/session/${sessionId}/execute/sync`, { script, args });
    const navigate = (url) => wd('POST', `/session/${sessionId}/url`, { url });
    const find = async (selector) => {
      const el = await wd('POST', `/session/${sessionId}/element`, { using: 'css selector', value: selector });
      return el['element-6066-11e4-a52e-4f735466cecf'];
    };
    const click = async (selector) => {
      const el = await find(selector);
      await wd('POST', `/session/${sessionId}/element/${el}/click`, {});
    };
    async function waitForScript(script, timeoutMs, label, intervalMs = 150) {
      const t0 = Date.now();
      for (;;) {
        const v = await run(script);
        if (v) return v;
        if (Date.now() - t0 > timeoutMs) throw new Error(`Délai dépassé (${label || script.slice(0, 60)})`);
        await sleep(intervalMs);
      }
    }
    const waitState = (state, timeoutMs, label) =>
      waitForScript(`return (window.__viewer && window.__viewer.state === ${JSON.stringify(state)}) ? true : false;`, timeoutMs, label || `état ${state}`);
    const viewerState = () => run(`var v = window.__viewer; if (!v) return null; return {
      state: v.state, started: v.started, metrics: JSON.parse(JSON.stringify(v.metrics)), remote: JSON.parse(JSON.stringify(v.remote)),
      rtt: v.rtt, diagOpen: v.diagOpen, kbdOpen: v.kbdOpen, controlOpen: v.controlOpen, signalOpen: v.signalOpen,
      stats: v.stats ? JSON.parse(JSON.stringify(v.stats)) : null,
      frames: v.video.getVideoPlaybackQuality ? v.video.getVideoPlaybackQuality().totalVideoFrames : -1,
      currentTime: v.video.currentTime, videoWidth: v.video.videoWidth, videoHeight: v.video.videoHeight,
      playbackRate: v.video.playbackRate, paused: v.video.paused,
      pill: document.getElementById('pill').textContent, pillClass: document.getElementById('pill').className,
      overlayTitle: document.getElementById('ov-title').textContent, overlayHidden: getComputedStyle(document.getElementById('overlay')).display === 'none',
      uiIdle: document.getElementById('app').classList.contains('ui-idle'),
      toast: document.getElementById('toast').textContent, toastShown: document.getElementById('toast').classList.contains('show'),
      controlPressed: document.getElementById('btn-control').getAttribute('aria-pressed'),
      controlLabel: document.getElementById('control-label').textContent,
      diagText: document.getElementById('diag').textContent
    };`);
    async function wakeUI() {
      await run(`var app = document.getElementById('app'); if (app.classList.contains('ui-idle')) document.getElementById('edge-left').click(); return true;`);
      await sleep(80);
    }
    async function mouseDrag(x0, y0, x1, y1) {
      const actions = [
        { type: 'pointerMove', duration: 0, origin: 'viewport', x: Math.round(x0), y: Math.round(y0) },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 70 },
        { type: 'pointerMove', duration: 90, origin: 'viewport', x: Math.round((x0 + x1) / 2), y: Math.round((y0 + y1) / 2) },
        { type: 'pointerMove', duration: 90, origin: 'viewport', x: Math.round(x1), y: Math.round(y1) },
        { type: 'pause', duration: 60 },
        { type: 'pointerUp', button: 0 },
      ];
      await wd('POST', `/session/${sessionId}/actions`, { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions }] });
      await wd('DELETE', `/session/${sessionId}/actions`);
    }
    async function dispatchPointer(type, id, x, y) {
      await run(`(function(){
        var el = document.getElementById('touch');
        el.dispatchEvent(new PointerEvent('${type}', { pointerId: ${id}, pointerType: 'touch', isPrimary: ${id === 51}, clientX: ${x}, clientY: ${y}, bubbles: true, cancelable: true }));
        return true;
      })()`);
    }

    /* ============================ 1. Chargement ============================ */
    console.log('\n1) Chargement de la page miroir');
    await navigate(sessionUrl());
    await waitForScript(`return !!(window.__viewer && window.__viewer.state === 'ready');`, 8000, 'état ready');
    let v = await viewerState();
    check(v.overlayTitle === 'Prêt à diffuser', 'calque d’accueil « Prêt à diffuser »');
    const startBtn = await run(`var b = document.getElementById('ov-btn'); return { hidden: b.hidden, text: b.textContent, box: b.getBoundingClientRect().width };`);
    check(!startBtn.hidden && startBtn.text === 'Démarrer le miroir' && startBtn.box > 100, 'bouton « Démarrer le miroir » visible');
    check(v.controlPressed === 'true' && v.controlLabel === 'Activé', 'contrôle affiché activé (config)');
    check(await run(`return document.querySelector('.seg-btn[data-profile="balanced"]').getAttribute('aria-pressed');`) === 'true', 'profil « Équilibré » actif');

    /* ============================ 2. Démarrage + MSE ============================ */
    console.log('\n2) Démarrage du miroir (MSE H.264)');
    const tStart = Date.now();
    await click('#ov-btn');
    await waitState('streaming', 15000, 'streaming');
    const tStream = Date.now() - tStart;
    await waitForScript(`return window.__viewer.metrics.frames >= 10;`, 12000, '10 images décodées');
    v = await viewerState();
    notes.push(`Première image après clic : ${Date.now() - tStart} ms (état streaming à ${tStream} ms)`);
    check(v.state === 'streaming' && v.pill === 'En direct' && /pill-live/.test(v.pillClass), 'pastille « En direct »');
    check(v.videoWidth === 640 && v.videoHeight === 360, `vidéo 640×360 décodée (${v.videoWidth}×${v.videoHeight})`);
    check(v.frames >= 10 && v.currentTime > 0.2 && !v.paused, `lecture en cours : ${v.frames} images, t=${v.currentTime.toFixed(2)} s`);
    check(v.overlayHidden, 'calque d’accueil masqué');
    check(v.controlOpen && v.signalOpen, 'WebSockets contrôle et signal ouverts');
    check(typeof v.rtt === 'number', 'ping/pong actif');

    // Live edge : les images continuent d'arriver, le tampon reste maîtrisé
    const f1 = v.frames;
    await sleep(2600);
    v = await viewerState();
    const fpsLive = (v.frames - f1) / 2.6;
    notes.push(`Cadence mesurée : ${fpsLive.toFixed(1)} i/s · avance tampon ${v.metrics.bufferedAhead.toFixed(2)} s · vitesse ×${v.playbackRate.toFixed(2)}`);
    check(v.frames - f1 >= 40, `images régulières (${v.frames - f1} images en 2,6 s)`);
    check(v.metrics.bufferedAhead > -0.2 && v.metrics.bufferedAhead < 2.6, `avance du tampon maîtrisée (${v.metrics.bufferedAhead.toFixed(2)} s)`);

    // Rails escamotés après 4,5 s d'inactivité de l'interface
    const idle = await waitForScript(`return document.getElementById('app').classList.contains('ui-idle');`, 9000, 'rails escamotés', 250);
    check(Boolean(idle), 'rails et barre escamotés après inactivité');
    const tabOpacity = await run(`return parseFloat(getComputedStyle(document.getElementById('edge-left')).opacity);`);
    check(tabOpacity > 0.5, 'onglet de réveil visible sur le bord');
    await click('#edge-left');
    await sleep(120);
    check(await run(`return !document.getElementById('app').classList.contains('ui-idle');`), 'les commandes réapparaissent au toucher de l’onglet');

    /* ============================ 3. Tactile ============================ */
    console.log('\n3) Tactile : glissement souris puis pincement deux doigts');
    let ji = (await simState()).state.journal.length;
    const rect = await run(`return window.__viewer.contentRect();`);
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    notes.push(`Zone vidéo affichée : ${Math.round(rect.width)}×${Math.round(rect.height)} px @ (${Math.round(rect.left)}, ${Math.round(rect.top)})`);
    check(Math.abs(rect.width / rect.height - 640 / 360) < 0.02, 'zone vidéo au rapport 16:9 (bandes noires exclues)');
    await mouseDrag(cx, cy, cx + rect.width * 0.2, cy + rect.height * 0.1);
    await sleep(250);
    let js = await simState(ji);
    let evs = js.journal.filter((e) => e.type === 'pointer');
    check(evs.length >= 3, `glissement reçu : ${evs.length} événements pointer`);
    const down = evs.find((e) => e.phase === 'down');
    const up = evs.filter((e) => e.phase === 'up').pop();
    const moves = evs.filter((e) => e.phase === 'move');
    check(down && Math.abs(down.x - 0.5) < 0.03 && Math.abs(down.y - 0.5) < 0.03, `appui normalisé au centre (${down ? down.x + ', ' + down.y : '—'})`);
    check(moves.length >= 1 && up && up.x > 0.66 && up.y > 0.56 && up.x < 0.74 && up.y < 0.64, `glissement vers (+0.2, +0.1) : fin (${up ? up.x + ', ' + up.y : '—'})`);
    check(evs.every((e) => e.id === down.id), 'même identifiant de pointeur pour tout le geste');

    // Pincement : deux doigts synthétiques (PointerEvent tactiles)
    ji = js.journalFrom + js.journal.length;
    await dispatchPointer('pointerdown', 51, cx - 40, cy);
    await dispatchPointer('pointerdown', 52, cx + 40, cy);
    await sleep(70);
    await dispatchPointer('pointermove', 51, cx - 62, cy);
    await dispatchPointer('pointermove', 52, cx + 62, cy);
    await sleep(90);
    await dispatchPointer('pointermove', 51, cx - 84, cy);
    await dispatchPointer('pointermove', 52, cx + 84, cy);
    await sleep(90);
    await dispatchPointer('pointerup', 52, cx + 84, cy);
    await dispatchPointer('pointerup', 51, cx - 84, cy);
    await sleep(200);
    js = await simState(ji);
    const pinches = js.journal.filter((e) => e.type === 'pinch');
    const pDown = pinches.find((e) => e.phase === 'down');
    const pMoves = pinches.filter((e) => e.phase === 'move');
    const pUp = pinches.find((e) => e.phase === 'up');
    check(pDown && pUp && pMoves.length >= 2, `pincement reçu : ${pinches.map((e) => e.phase).join(', ')}`);
    check(pDown && pDown.ids.length === 2 && pDown.ids[0] !== pDown.ids[1], `deux identifiants distincts (${pDown ? pDown.ids.join(', ') : '—'})`);
    check(pMoves.length >= 1 && pMoves[pMoves.length - 1].scale > 1.6 && Math.abs(pMoves[pMoves.length - 1].angle) < 8, `échelle finale ${pMoves.length ? pMoves[pMoves.length - 1].scale : '—'} (attendu ~2,1), angle ~0`);
    check(Math.abs(pDown.cx - 0.5) < 0.03 && Math.abs(pDown.cy - 0.5) < 0.03, `centroïde normalisé (${pDown ? pDown.cx + ', ' + pDown.cy : '—'})`);
    const strayPointer = js.journal.filter((e) => e.type === 'pointer');
    check(strayPointer.every((e) => e.phase === 'down'), `pas de pointeur résiduel après le pincement (${strayPointer.length} événement(s) pointer)`);
    notes.push(`Pincement : ids ${pDown ? pDown.ids.join('/') : '—'}, ${pMoves.length} move, échelle ${pMoves.length ? pMoves[pMoves.length - 1].scale : '—'}`);

    /* ============================ 4. Clavier / texte ============================ */
    console.log('\n4) Clavier Tesla : saisie de texte');
    ji = (await simState()).state.journal.length;
    await wakeUI();
    await click('#btn-keyboard');
    await waitForScript(`return window.__viewer.kbdOpen === true;`, 2000, 'panneau clavier');
    await sleep(120);
    const inputEl = await find('#text-input');
    await wd('POST', `/session/${sessionId}/element/${inputEl}/click`, {});
    const phrase = 'Bonjour Tesla 123 éàü';
    await wd('POST', `/session/${sessionId}/element/${inputEl}/value`, { text: phrase, value: [...phrase] });
    await sleep(350);
    js = await simState(ji);
    let texts = js.journal.filter((e) => e.type === 'text');
    check(texts.length >= 1 && texts[texts.length - 1].mode === 'replace' && texts[texts.length - 1].value === phrase, `mode replace : « ${texts.length ? texts[texts.length - 1].value : '—'} »`);
    await wd('POST', `/session/${sessionId}/element/${inputEl}/value`, { text: '\uE007', value: ['\uE007'] });
    await sleep(250);
    js = await simState(js.journalFrom + js.journal.length);
    const commit = js.journal.filter((e) => e.type === 'text' && e.mode === 'commit');
    check(commit.length === 1 && commit[0].value === phrase, 'touche Entrée → mode commit avec la même valeur');
    const prevSeq = commit.length ? commit[0].seq : -1;
    await wakeUI();
    await click('#btn-text-clear');
    await sleep(250);
    js = await simState(ji);
    const allTexts = js.journal.filter((e) => e.type === 'text');
    check(allTexts[allTexts.length - 1].mode === 'replace' && allTexts[allTexts.length - 1].value === '' && allTexts[allTexts.length - 1].seq > prevSeq, 'bouton Effacer → replace vide, seq croissant');
    await wd('POST', `/session/${sessionId}/element/${inputEl}/value`, { text: 'ok', value: ['o', 'k'] });
    await sleep(300);
    await wakeUI();
    await click('#btn-text-enter');
    await sleep(250);
    js = await simState(ji);
    const finalCommit = js.journal.filter((e) => e.type === 'text').pop();
    check(finalCommit.mode === 'commit' && finalCommit.value === 'ok', 'bouton Entrée → commit « ok »');
    await click('#btn-kbd-close');
    await sleep(150);
    check(await run(`return window.__viewer.kbdOpen === false && document.getElementById('keyboard-panel').hidden;`), 'panneau clavier refermé');

    /* ============================ 5. Boutons système, profil ============================ */
    console.log('\n5) Boutons système et profil de qualité');
    ji = (await simState()).state.journal.length;
    await wakeUI();
    await click('[data-key="back"]');
    await sleep(120);
    await wakeUI();
    await click('[data-key="home"]');
    await sleep(120);
    await wakeUI();
    await click('[data-key="recents"]');
    await sleep(200);
    js = await simState(ji);
    check(JSON.stringify(js.journal.filter((e) => e.type === 'key').map((e) => e.action)) === JSON.stringify(['back', 'home', 'recents']), 'Retour, Accueil, Récents transmis dans l’ordre');

    await wakeUI();
    await click('.seg-btn[data-profile="quality"]');
    await waitForScript(`return document.querySelector('.seg-btn[data-profile="quality"]').getAttribute('aria-pressed') === 'true';`, 2500, 'profil quality');
    check(sim.sim.state.profile === 'quality', 'profil « Qualité » appliqué côté téléphone');
    v = await viewerState();
    check(/Profil/.test(v.toast), `toast de confirmation : « ${v.toast} »`);
    await wakeUI();
    await click('.seg-btn[data-profile="eco"]');
    await waitForScript(`return document.querySelector('.seg-btn[data-profile="eco"]').getAttribute('aria-pressed') === 'true';`, 2500, 'profil eco');
    check(sim.sim.state.profile === 'eco', 'profil « Éco » appliqué');
    await wakeUI();
    await click('.seg-btn[data-profile="balanced"]');
    await sleep(200);

    /* ============================ 6. Contrôle ON/OFF ============================ */
    console.log('\n6) Interrupteur de contrôle');
    await wakeUI();
    await click('#btn-control');
    await waitForScript(`return window.__viewer.remote.control === false;`, 2500, 'contrôle désactivé');
    v = await viewerState();
    check(v.controlPressed === 'false' && v.controlLabel === 'Désactivé', 'bouton Contrôle → « Désactivé »');
    check(sim.sim.state.control === false, 'contrôle désactivé côté téléphone');
    ji = (await simState()).state.journal.length;
    await mouseDrag(cx - 60, cy, cx + 30, cy);
    await sleep(220);
    js = await simState(ji);
    check(js.journal.filter((e) => e.type === 'pointer').length === 0, 'geste ignoré quand le contrôle est désactivé');
    v = await viewerState();
    check(v.toastShown && /Contrôle désactivé/.test(v.toast), `toast « ${v.toast} »`);
    check(js.journal.length === 0, 'aucun message de contrôle parti vers le téléphone (blocage local)');
    await wakeUI();
    await click('#btn-control');
    await waitForScript(`return window.__viewer.remote.control === true;`, 2500, 'contrôle réactivé');
    ji = (await simState()).state.journal.length;
    await mouseDrag(cx, cy, cx + 20, cy);
    await sleep(250);
    js = await simState(ji);
    check(js.journal.some((e) => e.type === 'pointer' && e.phase === 'up'), 'geste de nouveau transmis après réactivation');

    /* ============================ 7. Diagnostic + capture ============================ */
    console.log('\n7) Diagnostic et capture d’écran');
    await wakeUI();
    await click('#btn-diag');
    await sleep(450);
    v = await viewerState();
    check(v.diagOpen, 'panneau diagnostic ouvert');
    check(/MSE/.test(v.diagText) && /640×360/.test(v.diagText) && /téléphone : en direct/.test(v.diagText) && /i\/s/.test(v.diagText) && /contrôle ✓/.test(v.diagText), 'diagnostic : transport MSE, image 640×360, état, cadence, sockets');
    if (SCREENSHOT_PATH) {
      const abs = path.resolve(SCREENSHOT_PATH);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      const shotDiag = await wd('GET', `/session/${sessionId}/screenshot`);
      await fsp.writeFile(abs.replace(/\.png$/i, '-diag.png'), Buffer.from(shotDiag, 'base64'));
      await click('#diag-close');
      await sleep(300);
      const shot = await wd('GET', `/session/${sessionId}/screenshot`);
      await fsp.writeFile(abs, Buffer.from(shot, 'base64'));
      console.log(`  Capture : ${abs} (+ variante -diag.png)`);
    } else {
      await click('#diag-close');
    }
    check(await run(`return window.__viewer.diagOpen === false;`), 'diagnostic refermé');

    /* ============================ 8. Pause / reprise ============================ */
    console.log('\n8) Pause et reprise du partage');
    await simPost('pause', { paused: true });
    await waitState('paused', 2500, 'état paused');
    v = await viewerState();
    check(v.pill === 'En pause' && v.overlayTitle === 'Miroir en pause' && !v.overlayHidden, 'calque « Miroir en pause »');
    await sleep(1200);
    check((await viewerState()).state === 'paused', 'reste en pause sans fragment');
    await simPost('pause', { paused: false });
    await waitState('streaming', 4000, 'reprise streaming');
    const fPause = (await viewerState()).frames;
    await sleep(1600);
    v = await viewerState();
    check(v.frames > fPause + 15, `images revenues après reprise (+${v.frames - fPause} en 1,6 s)`);

    /* ============================ 9. Coupures réseau ============================ */
    console.log('\n9) Reconnexion automatique après coupure');
    let before = await viewerState();
    await simPost('drop', { what: 'signal' });
    await waitForScript(`return window.__viewer.metrics.connects > ${before.metrics.connects} && window.__viewer.state === 'streaming';`, 7000, 'reconnexion signal');
    v = await viewerState();
    const fRe = v.frames;
    await sleep(1500);
    const v2 = await viewerState();
    check(v2.frames > fRe + 15, `flux rétabli sans intervention (+${v2.frames - fRe} images en 1,5 s)`);
    notes.push(`Reconnexion signal : ${v.metrics.reconnects} tentative(s), ${v.metrics.connects} connexion(s) au total`);
    before = v2;
    await simPost('drop', { what: 'control' });
    await waitForScript(`return window.__viewer.controlOpen === true && window.__viewer.metrics.connects >= ${before.metrics.connects};`, 6000, 'reconnexion contrôle');
    await run(`var c = document.getElementById('toast'); c.className = ''; return true;`);
    await wakeUI();
    await click('.seg-btn[data-profile="quality"]');
    await waitForScript(`return window.__viewer.remote.profile === 'quality';`, 3000, 'contrôle opérationnel après reconnexion');
    check(sim.sim.state.profile === 'quality', 'WebSocket de contrôle rétabli (commande acceptée)');
    await wakeUI();
    await click('.seg-btn[data-profile="balanced"]');
    await sleep(200);

    /* ============================ 10. Rechargement ============================ */
    console.log('\n10) Rechargement de la page (reprise automatique ≤ 3 s)');
    await navigate('about:blank');
    await sleep(150);
    const tReload = Date.now();
    await wd('POST', `/session/${sessionId}/url`, { url: sessionUrl() });
    await waitForScript(`return !!(window.__viewer && window.__viewer.state === 'streaming' && window.__viewer.metrics.frames >= 2);`, 9000, 'reprise auto après rechargement', 80);
    const reloadMs = Date.now() - tReload;
    v = await viewerState();
    notes.push(`Reprise automatique après rechargement : ${reloadMs} ms (cible ≤ 3000 ms)`);
    check(v.started === true && v.state === 'streaming', 'reprise sans clic (jeton mémorisé en localStorage)');
    check(reloadMs <= 3000, `image revenue en ${reloadMs} ms (≤ 3000 ms)`);

    /* ============================ 11. Remplacement par un autre écran ============================ */
    console.log('\n11) Un seul spectateur : remplacement par un second écran');
    const firstHandle = await wd('GET', `/session/${sessionId}/window`);
    const newWin = await wd('POST', `/session/${sessionId}/window/new`, { type: 'tab' });
    const secondHandle = newWin.handle || newWin;
    await wd('POST', `/session/${sessionId}/window`, { handle: secondHandle });
    await wd('POST', `/session/${sessionId}/url`, { url: sessionUrl() });
    await waitForScript(`return !!(window.__viewer && window.__viewer.state === 'streaming' && window.__viewer.metrics.frames >= 2);`, 10000, 'second écran en streaming');
    await wd('POST', `/session/${sessionId}/window`, { handle: firstHandle });
    await waitState('replaced', 3000, 'premier écran remplacé');
    v = await viewerState();
    check(v.overlayTitle === 'Un autre écran a pris le relais' && v.pill === 'Remplacé', 'premier écran : calque « Un autre écran a pris le relais »');
    await sleep(200);
    await run(`var b = document.getElementById('ov-btn'); if (b) b.click(); return true;`);
    await waitState('streaming', 6000, 'premier écran reprend la main');
    await wd('POST', `/session/${sessionId}/window`, { handle: secondHandle });
    await waitState('replaced', 3000, 'second écran remplacé');
    check(true, 'reprise de la main : le second écran est remplacé à son tour');
    await wd('DELETE', `/session/${sessionId}/window`);
    await wd('POST', `/session/${sessionId}/window`, { handle: firstHandle });
    await sleep(800);
    check((await viewerState()).state === 'streaming', 'le premier écran reste en direct après fermeture du second');

    /* ============================ 12. Jeton expiré ============================ */
    console.log('\n12) Jeton expiré / révoqué');
    const rot = await simPost('rotate', {});
    token = rot.token;
    await waitState('expired', 7000, 'état expired');
    v = await viewerState();
    check(v.overlayTitle === 'Session expirée' && v.pill === 'Session expirée', 'calque « Session expirée » après révocation du jeton');
    await navigate(`${simBase}/t/ZZZZZZ/`);
    await sleep(250);
    const expiredPage = await run(`return { text: document.body ? document.body.innerText : '', title: document.title };`);
    check(/Session expirée/.test(expiredPage.text) && expiredPage.text.length < 400, 'jeton inconnu → page sobre « Session expirée » (sans détail)');
    await navigate(sessionUrl());
    await waitState('ready', 6000, 'nouvelle session prête');
    check(true, 'nouvelle URL /t/{nouveau jeton}/ → page prête (pas de reprise auto sur un jeton neuf)');

    /* ============================ Restitution ============================ */
    console.log('\nNotes :');
    for (const n of notes) console.log('  · ' + n);
    console.log(`\nSimulateur : ${sim.sim.state.journal.length} événements, compteurs ${JSON.stringify(sim.sim.state.counters)}`);
    console.log(`Vérifications : ${passed} réussies, ${problems.length} échouée(s)`);
    if (problems.length) {
      console.error('\nPROBLÈMES DÉTECTÉS :');
      for (const p of problems) console.error('  - ' + p);
      process.exitCode = 1;
    } else {
      console.log('\nE2E VIEWER OK ✔');
    }
  } catch (err) {
    console.error('E2E échoué : ' + (err && err.stack ? err.stack : err));
    if (driverErr) console.error('geckodriver stderr (fin) :\n' + driverErr.slice(-1500));
    process.exitCode = 1;
  } finally {
    if (sessionId) { try { await wd('DELETE', `/session/${sessionId}`); } catch { /* ignore */ } }
    try { driver.kill(); } catch { /* ignore */ }
    sim.sim.closeAll();
    await new Promise((resolve) => sim.close(resolve));
  }
}

main();
