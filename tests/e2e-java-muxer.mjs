#!/usr/bin/env node
/**
 * Test de bout en bout du cœur Java (muxeur fMP4 + serveur embarqué) dans Firefox headless.
 *
 * Extrait les images H.264 du clip de référence (web/probe/assets/sample-h264-baseline.mp4),
 * les rejoue à travers le Fmp4Muxer et le LocalServer Java (classe de test FakePhoneMain),
 * puis vérifie dans Firefox que la page miroir (web/viewer/) décode et affiche le flux MSE
 * produit par Java, et que le contrôle (pointer, profil) atteint bien la Session Java.
 *
 * Prérequis : JDK 17 (D:\Android\jdk ou JDK_HOME), Firefox + geckodriver (GECKODRIVER ou PATH).
 * Usage : node tests/e2e-java-muxer.mjs [--screenshot docs/probe-reports/e2e-java-muxer-firefox.png]
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JDK_BIN = process.env.JDK_HOME ? path.join(process.env.JDK_HOME, 'bin') : 'D:\\Android\\jdk\\bin';
const DRIVER = process.env.GECKODRIVER || 'geckodriver';
const DRIVER_PORT = Number(process.env.WEBDRIVER_PORT || 4471);
const FIREFOX_BIN = process.env.FIREFOX_BIN || '';
const ASSET = path.join(ROOT, 'web', 'probe', 'assets', 'sample-h264-baseline.mp4');
const VIEWER_DIR = path.join(ROOT, 'web', 'viewer');
const ANDROID = path.join(ROOT, 'android');
const CORE_CLASSES = path.join(ANDROID, 'build', 'core-classes');
const TEST_CLASSES = path.join(ANDROID, 'build', 'core-test-classes');
const FRAMES_FILE = path.join(ANDROID, 'build', 'test-frames.bin');
const shotIndex = process.argv.indexOf('--screenshot');
const SCREENSHOT_PATH = shotIndex >= 0 ? process.argv[shotIndex + 1] : '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exe = (name) => path.join(JDK_BIN, process.platform === 'win32' ? name + '.exe' : name);

/* ------------------------------------------------------------------ */
/* Extraction des images H.264 du clip fMP4 de référence               */
/* ------------------------------------------------------------------ */

function readBoxes(buf, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); hdr = 16; }
    else if (size === 0) size = end - off;
    out.push({ type, start: off, size, body: off + hdr, end: off + size });
    off += size;
  }
  return out;
}
const kid = (boxes, type) => boxes.find((b) => b.type === type);

export function extractFrames(buf) {
  const top = readBoxes(buf, 0, buf.length);
  const moov = kid(top, 'moov');
  const trak = kid(readBoxes(buf, moov.body, moov.end), 'trak');
  const mdia = kid(readBoxes(buf, trak.body, trak.end), 'mdia');
  const mdiaKids = readBoxes(buf, mdia.body, mdia.end);
  const mdhd = kid(mdiaKids, 'mdhd');
  const timescale = mdhd.body && buf[mdhd.body] === 1 ? buf.readUInt32BE(mdhd.body + 20) : buf.readUInt32BE(mdhd.body + 12);
  const stbl = kid(readBoxes(buf, kid(mdiaKids, 'minf').body, kid(mdiaKids, 'minf').end), 'stbl');
  const stsd = kid(readBoxes(buf, stbl.body, stbl.end), 'stsd');
  const entry = stsd.body + 8;
  const entrySize = buf.readUInt32BE(entry);
  const width = buf.readUInt16BE(entry + 32);
  const height = buf.readUInt16BE(entry + 34);
  const avcC = kid(readBoxes(buf, entry + 86, entry + entrySize), 'avcC');
  const p = avcC.body;
  const spsLen = buf.readUInt16BE(p + 6);
  const sps = Buffer.from(buf.subarray(p + 8, p + 8 + spsLen));
  let q = p + 8 + spsLen;
  const numPps = buf[q++];
  if (numPps < 1) throw new Error('avcC sans PPS');
  const ppsLen = buf.readUInt16BE(q);
  const pps = Buffer.from(buf.subarray(q + 2, q + 2 + ppsLen));

  const samples = [];
  for (let i = 0; i < top.length; i++) {
    if (top[i].type !== 'moof') continue;
    const mdat = top[i + 1];
    if (!mdat || mdat.type !== 'mdat') throw new Error('moof sans mdat');
    const traf = kid(readBoxes(buf, top[i].body, top[i].end), 'traf');
    const trafKids = readBoxes(buf, traf.body, traf.end);
    const tfhd = kid(trafKids, 'tfhd');
    const tfdt = kid(trafKids, 'tfdt');
    let defaultFlags = 0;
    if (tfhd) {
      const fl = buf.readUInt32BE(tfhd.body) & 0xffffff;
      let t = tfhd.body + 8;
      if (fl & 0x1) t += 8;
      if (fl & 0x2) t += 4;
      if (fl & 0x8) t += 4;
      if (fl & 0x10) t += 4;
      if (fl & 0x20) { defaultFlags = buf.readUInt32BE(t); t += 4; }
    }
    const base = buf[tfdt.body] === 1 ? Number(buf.readBigUInt64BE(tfdt.body + 4)) : buf.readUInt32BE(tfdt.body + 4);
    let dataOff = mdat.body;
    let pts = base;
    for (const trun of trafKids.filter((b) => b.type === 'trun')) {
      const fl = buf.readUInt32BE(trun.body) & 0xffffff;
      const count = buf.readUInt32BE(trun.body + 4);
      let t = trun.body + 8;
      if (fl & 0x1) t += 4;
      let firstFlags = null;
      if (fl & 0x4) { firstFlags = buf.readUInt32BE(t); t += 4; }
      for (let s = 0; s < count; s++) {
        let dur = 512; let size = 0; let flags = defaultFlags;
        if (fl & 0x100) { dur = buf.readUInt32BE(t); t += 4; }
        if (fl & 0x200) { size = buf.readUInt32BE(t); t += 4; }
        if (fl & 0x400) { flags = buf.readUInt32BE(t); t += 4; }
        else if (s === 0 && firstFlags !== null) flags = firstFlags;
        if (fl & 0x800) t += 4;
        const key = ((flags >>> 16) & 1) === 0;
        samples.push({ pts, dur, key, data: Buffer.from(buf.subarray(dataOff, dataOff + size)) });
        dataOff += size;
        pts += dur;
      }
    }
    i++;
  }
  return { timescale, width, height, sps, pps, samples };
}

function writeFramesFile(frames, file) {
  const parts = [];
  const head = Buffer.alloc(20);
  head.writeUInt32BE(0x544d4631, 0);
  head.writeInt32BE(frames.width, 4);
  head.writeInt32BE(frames.height, 8);
  head.writeInt32BE(frames.timescale, 12);
  head.writeInt32BE(frames.samples.length, 16);
  parts.push(head);
  const spsHead = Buffer.alloc(4); spsHead.writeInt32BE(frames.sps.length, 0); parts.push(spsHead, frames.sps);
  const ppsHead = Buffer.alloc(4); ppsHead.writeInt32BE(frames.pps.length, 0); parts.push(ppsHead, frames.pps);
  for (const s of frames.samples) {
    const h = Buffer.alloc(13);
    h.writeBigInt64BE(BigInt(s.pts), 0);
    h.writeUInt8(s.key ? 1 : 0, 8);
    h.writeInt32BE(s.data.length, 9);
    parts.push(h, s.data);
  }
  fs.writeFileSync(file, Buffer.concat(parts));
}

/* ------------------------------------------------------------------ */
/* WebDriver                                                            */
/* ------------------------------------------------------------------ */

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
    throw new Error(`WebDriver ${method} ${urlPath} → ${res.status}: ${text.slice(0, 500)}`);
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

let passed = 0;
const problems = [];
const notes = [];
function check(cond, label) {
  if (cond) { passed++; console.log(`  ✔ ${label}`); }
  else { console.log(`  ✘ ${label}`); problems.push(label); }
}

function compileJava() {
  for (const dir of [CORE_CLASSES, TEST_CLASSES]) fs.mkdirSync(dir, { recursive: true });
  const coreSrc = fs.readdirSync(path.join(ANDROID, 'app', 'src', 'com', 'teslamirror', 'core'))
    .filter((f) => f.endsWith('.java')).map((f) => path.join(ANDROID, 'app', 'src', 'com', 'teslamirror', 'core', f));
  const testSrc = fs.readdirSync(path.join(ANDROID, 'test', 'com', 'teslamirror', 'test'))
    .filter((f) => f.endsWith('.java')).map((f) => path.join(ANDROID, 'test', 'com', 'teslamirror', 'test', f));
  let r = spawnSync(exe('javac'), ['-encoding', 'UTF-8', '-d', CORE_CLASSES, ...coreSrc], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('javac cœur :\n' + r.stderr);
  r = spawnSync(exe('javac'), ['-encoding', 'UTF-8', '-cp', CORE_CLASSES, '-d', TEST_CLASSES, ...testSrc], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('javac tests :\n' + r.stderr);
}

/* ------------------------------------------------------------------ */
/* Scénario                                                             */
/* ------------------------------------------------------------------ */

async function main() {
  console.log('1) Préparation : images de référence et classes Java');
  const frames = extractFrames(fs.readFileSync(ASSET));
  writeFramesFile(frames, FRAMES_FILE);
  notes.push(`Clip de référence : ${frames.samples.length} images, ${frames.width}×${frames.height}, timescale ${frames.timescale}, ${frames.samples.filter((s) => s.key).length} images clés`);
  check(frames.samples.length >= 120 && frames.width === 640 && frames.height === 360, `clip découpé : ${frames.samples.length} images 640×360`);
  compileJava();

  const java = spawn(exe('java'), ['-Dfile.encoding=UTF-8', '-cp', `${CORE_CLASSES};${TEST_CLASSES}`, 'com.teslamirror.test.FakePhoneMain', FRAMES_FILE, VIEWER_DIR, 'K7M2QP'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const events = [];
  let javaErr = '';
  let port = 0;
  let buf = '';
  java.stderr.on('data', (d) => { javaErr += d.toString(); });
  const listening = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('FakePhoneMain ne démarre pas : ' + javaErr)), 10000);
    java.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.startsWith('LISTENING ')) { port = Number(line.slice(10)); clearTimeout(timer); resolve(); }
        else if (line.startsWith('EVENT ')) { try { events.push(JSON.parse(line.slice(6))); } catch { /* ignore */ } }
      }
    });
    java.on('exit', (code) => { clearTimeout(timer); reject(new Error('FakePhoneMain arrêté (code ' + code + ') : ' + javaErr)); });
  });

  const driver = spawn(DRIVER, ['--port', String(DRIVER_PORT), '--log', 'fatal'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let sessionId = null;
  try {
    await listening;
    check(port > 0, `serveur Java en écoute sur 127.0.0.1:${port}`);
    const base = `http://127.0.0.1:${port}`;
    const health = await (await fetch(`${base}/health`)).json();
    check(health.ok === true && health.name === 'teslamirror-java-test', `GET /health → ${JSON.stringify(health)}`);
    const cfg = await (await fetch(`${base}/t/K7M2QP/config`)).json();
    check(cfg.transport === 'mse' && cfg.codec === 'video/mp4; codecs="avc1.42C01E"' && cfg.phone.w === 640 && cfg.phone.h === 360,
      `config : transport=${cfg.transport}, codec=${cfg.codec}, phone=${cfg.phone.w}×${cfg.phone.h}`);
    check(cfg.control && cfg.control.enabled === true && cfg.control.available === true, 'config : contrôle activé');

    await waitForDriver();
    const firefoxOptions = { args: ['-headless', '-no-remote', '-width=1600', '-height=1200'] };
    if (FIREFOX_BIN) firefoxOptions.binary = FIREFOX_BIN;
    const created = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': firefoxOptions } } });
    sessionId = created.sessionId;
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
    async function waitFor(script, timeoutMs, label, intervalMs = 150) {
      const t0 = Date.now();
      for (;;) {
        const v = await run(script);
        if (v) return v;
        if (Date.now() - t0 > timeoutMs) throw new Error(`Délai dépassé (${label || script.slice(0, 60)})`);
        await sleep(intervalMs);
      }
    }
    const viewerState = () => run(`var v = window.__viewer; if (!v) return null; return {
      state: v.state, metrics: JSON.parse(JSON.stringify(v.metrics)), remote: JSON.parse(JSON.stringify(v.remote)),
      signalOpen: v.signalOpen, controlOpen: v.controlOpen, rtt: v.rtt,
      frames: v.video.getVideoPlaybackQuality ? v.video.getVideoPlaybackQuality().totalVideoFrames : -1,
      currentTime: v.video.currentTime, videoWidth: v.video.videoWidth, videoHeight: v.video.videoHeight,
      paused: v.video.paused, playbackRate: v.video.playbackRate,
      pill: document.getElementById('pill').textContent, pillClass: document.getElementById('pill').className,
    };`);
    const waitEvents = async (pred, timeoutMs) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (events.some(pred)) return true;
        await sleep(50);
      }
      return events.some(pred);
    };

    console.log('2) Lecture du flux produit par le muxeur Java (MSE H.264)');
    await navigate(`${base}/t/K7M2QP/`);
    await waitFor(`return !!(window.__viewer && window.__viewer.state === 'ready');`, 8000, 'état ready');
    let v = await viewerState();
    check(v.signalOpen === false && v.controlOpen === false, 'aucun WebSocket ouvert avant le démarrage explicite');
    const t0 = Date.now();
    await click('#ov-btn');
    await waitFor(`return window.__viewer && window.__viewer.state === 'streaming';`, 15000, 'streaming');
    await waitFor(`return window.__viewer.metrics.frames >= 10;`, 12000, '10 images décodées');
    v = await viewerState();
    notes.push(`Lecture : ${Date.now() - t0} ms jusqu'à 10 images décodées, ${v.frames} images, t=${v.currentTime.toFixed(2)} s`);
    check(v.state === 'streaming' && v.signalOpen && v.controlOpen, 'état streaming, WebSockets signal + contrôle ouverts');
    check(v.videoWidth === 640 && v.videoHeight === 360, `vidéo 640×360 décodée (${v.videoWidth}×${v.videoHeight})`);
    check(v.frames >= 10 && v.currentTime > 0.15 && !v.paused, `lecture en cours : ${v.frames} images, t=${v.currentTime.toFixed(2)} s, ×${v.playbackRate.toFixed(2)}`);
    check(v.pill === 'En direct', `pastille « ${v.pill} »`);

    const f1 = v.frames;
    await sleep(2600);
    v = await viewerState();
    const fps = (v.frames - f1) / 2.6;
    notes.push(`Après 2,6 s : +${v.frames - f1} images (${fps.toFixed(1)} i/s), tampon ${v.metrics.bufferedAhead.toFixed(2)} s, vitesse ×${v.playbackRate.toFixed(2)}`);
    check(v.frames - f1 >= 40, `cadence ≥ 15 i/s (${(v.frames - f1)} images en 2,6 s)`);
    check(v.metrics.bufferedAhead > -0.3 && v.metrics.bufferedAhead < 2.6, `avance du tampon maîtrisée (${v.metrics.bufferedAhead.toFixed(2)} s)`);

    // Continuité au bouclage de la boucle (le clip dure 4 s) : on attend > 2 s de plus
    const f2 = v.frames;
    await sleep(2400);
    v = await viewerState();
    check(v.frames - f2 >= 35 && v.videoWidth === 640 && !v.paused, `lecture continue après 4 s (${v.frames - f2} images de plus, total ${v.frames})`);

    console.log('3) Contrôle viewer → Session Java');
    await run(`(function(){
      var r = window.__viewer.contentRect(); var el = document.getElementById('touch');
      var x = r.left + r.width / 2, y = r.top + r.height / 2;
      el.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, bubbles: true, cancelable: true, pressure: 0.5 }));
      return true;
    })()`);
    await sleep(80);
    await run(`(function(){
      var r = window.__viewer.contentRect(); var el = document.getElementById('touch');
      var x = r.left + r.width * 0.65, y = r.top + r.height * 0.6;
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, bubbles: true, cancelable: true, pressure: 0.5 }));
      el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, bubbles: true, cancelable: true, pressure: 0 }));
      return true;
    })()`);
    check(await waitEvents((e) => e.type === 'pointer' && e.phase === 'down', 2000), 'pointer down reçu par la Session Java');
    check(await waitEvents((e) => e.type === 'pointer' && e.phase === 'up', 2000), 'pointer up reçu par la Session Java');
    const pdown = events.find((e) => e.type === 'pointer' && e.phase === 'down');
    const pup = events.filter((e) => e.type === 'pointer' && e.phase === 'up').pop();
    check(pdown && Math.abs(pdown.x - 0.5) < 0.04 && Math.abs(pdown.y - 0.5) < 0.04, `coordonnées normalisées du down : (${pdown ? pdown.x.toFixed(3) + ', ' + pdown.y.toFixed(3) : '—'})`);
    check(pup && pup.x > 0.59 && pup.y > 0.54, `coordonnées normalisées du up : (${pup ? pup.x.toFixed(3) + ', ' + pup.y.toFixed(3) : '—'})`);

    await run(`var app = document.getElementById('app'); if (app.classList.contains('ui-idle')) document.getElementById('edge-left').click(); return true;`);
    await sleep(150);
    await click('.seg-btn[data-profile="eco"]');
    check(await waitEvents((e) => e.type === 'profile' && e.name === 'eco', 2000), 'changement de profil « eco » reçu par la Session Java');
    await sleep(400);
    v = await viewerState();
    check(v && v.remote && v.remote.profile === 'eco', `state renvoyé au viewer : profil ${v && v.remote ? v.remote.profile : '—'}`);

    if (SCREENSHOT_PATH) {
      const shot = await wd('GET', `/session/${sessionId}/screenshot`);
      fs.mkdirSync(path.dirname(SCREENSHOT_PATH), { recursive: true });
      fs.writeFileSync(SCREENSHOT_PATH, Buffer.from(shot, 'base64'));
      console.log(`  capture : ${SCREENSHOT_PATH}`);
    }
  } finally {
    if (sessionId) { try { await wd('DELETE', `/session/${sessionId}`); } catch { /* ignore */ } }
    try { driver.kill(); } catch { /* ignore */ }
    try { java.kill(); } catch { /* ignore */ }
  }
}

main().then(() => {
  console.log('\nRésumé :');
  for (const n of notes) console.log('  · ' + n);
  console.log(`\nVérifications : ${passed} réussies, ${problems.length} échouée(s)`);
  if (problems.length) { console.log('Échecs : ' + problems.join(' | ')); process.exit(1); }
}).catch((err) => {
  console.error('Échec E2E Java :', err && err.message ? err.message : err);
  process.exit(1);
});
