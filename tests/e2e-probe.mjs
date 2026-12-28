#!/usr/bin/env node
/**
 * Test de bout en bout de la page /probe/ dans un navigateur headless (Firefox ou Chrome/Chromium).
 *
 * Prérequis :
 *   - BROWSER=firefox (défaut) : Firefox installé (ou FIREFOX_BIN) + geckodriver (PATH ou GECKODRIVER)
 *   - BROWSER=chrome : Chrome/Chromium (CHROME_BIN) + chromedriver (PATH ou CHROMEDRIVER)
 *   - Le test vérifie les tests automatiques, simule les tests manuels (souris, clavier, plein écran),
 *     l'envoi des rapports et, sous Firefox, la capture d'écran pleine page.
 *   - webrtc-h264 est toléré en échec si le navigateur n'a pas d'encodeur H.264 (cas de Firefox sans
 *     OpenH264) : le harnais WebRTC est alors validé par webrtc-vp8 et le repli MSE H.264.
 *
 * Usage : node tests/e2e-probe.mjs [--screenshot docs/probe-reports/e2e-desktop-firefox.png]
 */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../tools/server.mjs';

const BROWSER = (process.env.BROWSER || 'firefox').toLowerCase();
const GECKO_PORT = Number(process.env.WEBDRIVER_PORT || 4466);
const GECKO = BROWSER === 'chrome'
  ? (process.env.CHROMEDRIVER || 'chromedriver')
  : (process.env.GECKODRIVER || 'geckodriver');
const CHROME_BIN = process.env.CHROME_BIN || '';
const FIREFOX_BIN = process.env.FIREFOX_BIN || '';
const shotArgIndex = process.argv.indexOf('--screenshot');
const SCREENSHOT_PATH = shotArgIndex >= 0 ? process.argv[shotArgIndex + 1] : '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wd(method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${GECKO_PORT}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { value: text }; }
  if (!res.ok || (json.value && json.value.error)) {
    throw new Error(`WebDriver ${method} ${urlPath} → ${res.status}: ${text.slice(0, 500)}`);
  }
  return json.value;
}

async function waitForGecko() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${GECKO_PORT}/status`);
      if (r.ok) return;
    } catch { /* pas prêt */ }
    await sleep(200);
  }
  throw new Error('geckodriver ne répond pas');
}

async function main() {
  const reportDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'teslamirror-e2e-'));
  const server = createServer({ reportDir, quiet: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const probeUrl = `http://127.0.0.1:${port}/probe/`;

  const driverArgs = BROWSER === 'chrome'
    ? [`--port=${GECKO_PORT}`, '--log-level=OFF']
    : ['--port', String(GECKO_PORT), '--log', 'fatal'];
  const gecko = spawn(GECKO, driverArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  let geckoErr = '';
  gecko.stderr.on('data', (d) => { geckoErr += d.toString(); });
  let sessionId = null;

  try {
    await waitForGecko();

    let alwaysMatch;
    if (BROWSER === 'chrome') {
      const chromeOptions = {
        args: [
          '--headless=new',
          '--window-size=1600,1200',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--autoplay-policy=document-user-activation-required',
        ],
      };
      if (CHROME_BIN) chromeOptions.binary = CHROME_BIN;
      alwaysMatch = { browserName: 'chrome', acceptInsecureCerts: true, 'goog:chromeOptions': chromeOptions };
    } else {
      const firefoxOptions = {
        args: ['-headless', '-no-remote', '-width=1600', '-height=1200'],
        prefs: {
          // Autorise la boucle locale WebRTC en headless (candidats ICE non obfusqués + loopback).
          'media.peerconnection.ice.obfuscate_host_addresses': false,
          'media.peerconnection.ice.loopback': true,
          'media.peerconnection.ice.link_local': true,
        },
      };
      if (FIREFOX_BIN) firefoxOptions.binary = FIREFOX_BIN;
      alwaysMatch = { browserName: 'firefox', acceptInsecureCerts: true, 'moz:firefoxOptions': firefoxOptions };
    }
    const created = await wd('POST', '/session', { capabilities: { alwaysMatch } });
    sessionId = created.sessionId;
    if (!sessionId) throw new Error('Session WebDriver sans identifiant : ' + JSON.stringify(created));

    const run = (script, args = []) => wd('POST', `/session/${sessionId}/execute/sync`, { script, args });
    const find = async (selector) => {
      const el = await wd('POST', `/session/${sessionId}/element`, { using: 'css selector', value: selector });
      return el['element-6066-11e4-a52e-4f735466cecf'];
    };

    await wd('POST', `/session/${sessionId}/url`, { url: probeUrl });

    // Attendre la fin des tests automatiques (autonomes)
    const t0 = Date.now();
    let finished = false;
    while (Date.now() - t0 < 90000) {
      finished = await run('return !!(window.__probe && window.__probe.isFinished());');
      if (finished) break;
      await sleep(400);
    }
    if (!finished) throw new Error('Les tests automatiques ne se sont pas terminés en 90 s');
    const elapsedAuto = ((Date.now() - t0) / 1000).toFixed(1);

    // Attendre l'envoi automatique du rapport
    let saveStatus = '';
    for (let i = 0; i < 30; i++) {
      saveStatus = await run('return document.getElementById("save-status").textContent;');
      if (/enregistré/i.test(saveStatus)) break;
      await sleep(200);
    }

    const autoReport = JSON.parse(await run('return JSON.stringify(window.__probe.getReport());'));

    // --- Tests manuels simulés (souris + clavier) ---
    // 1) Tactile : glissement dans la zone
    const padEl = await find('#touchpad');
    const scrollInfo = await run(`var el = document.getElementById('touchpad');
      var r = el.getBoundingClientRect();
      var targetY = window.pageYOffset + r.top - 240;
      window.scrollTo(0, targetY);
      return { before: [r.left, r.top], targetY: targetY, scrollY: window.scrollY, innerHeight: window.innerHeight, docHeight: document.documentElement.scrollHeight };`);
    await sleep(300);
    const rect = await run(`var r = document.getElementById('touchpad').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, scrollY: window.scrollY };`);
    console.log('Défilement tactile :', JSON.stringify(scrollInfo), 'rect=', JSON.stringify(rect));
    const cx = Math.round(rect.x + rect.width / 2);
    const cy = Math.round(rect.y + rect.height / 2);
    const pointerActions = [
      { type: 'pointerMove', duration: 0, origin: 'viewport', x: cx, y: cy },
      { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: 60 },
      { type: 'pointerMove', duration: 120, origin: 'viewport', x: cx + 60, y: cy + 25 },
      { type: 'pointerMove', duration: 120, origin: 'viewport', x: cx + 120, y: cy + 50 },
      { type: 'pointerUp', button: 0 },
    ];
    await wd('POST', `/session/${sessionId}/actions`, {
      actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: pointerActions }],
    });
    await wd('DELETE', `/session/${sessionId}/actions`);
    await sleep(200);

    // 2) Clavier
    const inputEl = await find('#kbd-input');
    await wd('POST', `/session/${sessionId}/element/${inputEl}/click`, {});
    await wd('POST', `/session/${sessionId}/element/${inputEl}/value`, { text: 'Bonjour Tesla 123 éàü', value: [...'Bonjour Tesla 123 éàü'] });
    await sleep(200);

    // 3) Plein écran (entrée puis sortie)
    const fsBtn = await find('#btn-fs');
    await wd('POST', `/session/${sessionId}/element/${fsBtn}/click`, {});
    await sleep(700);
    const fsBadgeDuring = await run('return document.getElementById("badge-fullscreen").textContent;');
    const fsBadge = await run('return document.getElementById("badge-fullscreen").textContent;');
    const fsEl = await run('return (document.fullscreenElement || document.webkitFullscreenElement) ? (document.fullscreenElement || document.webkitFullscreenElement).id : null;');
    if (fsEl) {
      // En plein écran, le clic WebDriver ne peut pas défiler jusqu'au bouton : clic DOM direct.
      await run('var b = document.getElementById("btn-fs-exit"); if (b) b.click(); return true;');
      await sleep(600);
    }

    const manualBadges = await run(`return {
      touch: document.getElementById('badge-touch').textContent,
      keyboard: document.getElementById('badge-keyboard').textContent,
      fullscreen: document.getElementById('badge-fullscreen').textContent,
      fullscreenTestedActive: ${JSON.stringify(fsBadgeDuring)},
      fullscreenElementSeen: ${JSON.stringify(fsEl)},
      summaryTouch: document.getElementById('summary-touch').textContent,
      summaryKeyboard: document.getElementById('summary-keyboard').textContent,
      summaryFullscreen: document.getElementById('summary-fullscreen').textContent
    };`);

    // Envoi du rapport final
    const sendBtn = await find('#btn-send-final');
    await wd('POST', `/session/${sessionId}/element/${sendBtn}/click`, {});
    let finalStatus = '';
    for (let i = 0; i < 30; i++) {
      finalStatus = await run('return document.getElementById("save-status").textContent;');
      if (/Rapport final enregistré/i.test(finalStatus)) break;
      await sleep(200);
    }

    const finalReport = JSON.parse(await run('return JSON.stringify(window.__probe.getReport());'));
    await run('document.getElementById("report-json").closest("details").open = true; return true;');

    // Capture d'écran
    if (SCREENSHOT_PATH) {
      let shotB64 = '';
      try {
        shotB64 = await wd('GET', `/session/${sessionId}/moz/screenshot/full`);
      } catch {
        shotB64 = await wd('GET', `/session/${sessionId}/screenshot`);
      }
      const abs = path.resolve(SCREENSHOT_PATH);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, Buffer.from(shotB64, 'base64'));
      console.log(`Capture d'écran : ${abs}`);
    }

    // --- Restitution ---
    console.log(`\nTests automatiques terminés en ${elapsedAuto} s — ${saveStatus}`);
    for (const t of autoReport.tests.filter((x) => x.group === 'auto')) {
      console.log(`  [${t.status.toUpperCase().padEnd(4)}] ${t.id.padEnd(12)} ${t.summary}`);
    }
    console.log('\nTests manuels simulés :');
    for (const k of ['touch', 'keyboard', 'fullscreen']) {
      console.log(`  ${k.padEnd(11)} badge="${manualBadges[k]}"`);
      console.log(`              ${manualBadges[k === 'touch' ? 'summaryTouch' : k === 'keyboard' ? 'summaryKeyboard' : 'summaryFullscreen']}`);
    }
    console.log(`\n${finalStatus}`);
    console.log('Rapport final (statuts) :');
    for (const t of finalReport.tests) {
      console.log(`  [${t.status.toUpperCase().padEnd(7)}] ${t.id.padEnd(16)} ${String(t.summary).slice(0, 120)}`);
    }

    const files = (await fsp.readdir(reportDir)).sort();
    console.log('\nFichiers de rapport écrits : ' + files.join(', '));
    const savedFinal = JSON.parse(await fsp.readFile(path.join(reportDir, files.find((f) => f.includes('-final-'))), 'utf8'));
    console.log(`Rapport final relu : schema=${savedFinal.schema} final=${savedFinal.final} tests=${savedFinal.tests.length} hint="${savedFinal.transportHint?.title || ''}"`);

    // Assertions
    const problems = [];
    // webrtc-h264 dépend de l'encodeur H.264 disponible dans le navigateur testé :
    // sous Firefox sans encodeur H.264, l'échec est attendu (le harnais WebRTC est validé par webrtc-vp8).
    const mustPass = ['env', 'apis', 'codecs', 'websocket', 'webrtc-vp8', 'mse', 'autoplay', 'storage'];
    for (const id of mustPass) {
      const t = autoReport.tests.find((x) => x.id === id);
      if (!t || t.status !== 'pass') problems.push(`test auto ${id} : ${t ? t.status + ' — ' + t.summary : 'absent'}`);
    }
    const h264 = autoReport.tests.find((x) => x.id === 'webrtc-h264');
    if (!h264 || !['pass', 'fail'].includes(h264.status)) {
      problems.push('test webrtc-h264 ni réussi ni en échec mesuré : ' + (h264 ? h264.status : 'absent'));
    } else if (h264.status === 'fail') {
      console.log('\nNote : WebRTC H.264 non décodé dans cet environnement (' + (h264.details?.connectionState || '?') + '). ' +
        'Le harnais WebRTC fonctionne (VP8 OK) ; le H.264 dépend de l\'encodeur du navigateur.');
    }
    if (manualBadges.touch !== 'OK') problems.push('test tactile manuel non validé : ' + manualBadges.touch);
    if (manualBadges.keyboard !== 'OK') problems.push('test clavier manuel non validé : ' + manualBadges.keyboard);
    const hint = autoReport.transportHint;
    const hintOk = hint && (hint.level === 'good' || (hint.level === 'warn' && /MSE H\.264/.test(hint.title)));
    if (!hintOk) problems.push('transportHint inattendu : ' + JSON.stringify(hint));
    if (!files.some((f) => f.includes('-auto-'))) problems.push('rapport automatique non enregistré');
    if (!files.some((f) => f.includes('-final-'))) problems.push('rapport final non enregistré');
    if (savedFinal.tests.filter((t) => t.group === 'manual' && t.status === 'pass').length < 3) problems.push('moins de 3 tests manuels passés dans le rapport final');

    if (problems.length) {
      console.error('\nPROBLÈMES DÉTECTÉS :');
      for (const p of problems) console.error('  - ' + p);
      process.exitCode = 1;
    } else {
      console.log('\nE2E OK ✔');
    }
  } catch (err) {
    console.error('E2E échoué : ' + (err && err.stack ? err.stack : err));
    if (geckoErr) console.error('geckodriver stderr (fin) :\n' + geckoErr.slice(-1500));
    process.exitCode = 1;
  } finally {
    if (sessionId) {
      try { await wd('DELETE', `/session/${sessionId}`); } catch { /* ignore */ }
    }
    try { gecko.kill(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

main();
