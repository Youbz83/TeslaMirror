import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPhoneSim, parseFmp4, rewriteFragment, generateToken, validateControlMessage,
  TOKEN_ALPHABET, TOKEN_LENGTH, DEFAULT_ASSET_PATH,
} from '../tools/phone-sim.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startSim(options = {}) {
  const server = createPhoneSim({ quiet: true, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const token = server.sim.token;
  return {
    server, sim: server.sim, port, token,
    base: `http://127.0.0.1:${port}`,
    ws: (kind) => `ws://127.0.0.1:${port}/t/${token}/${kind}`,
    close: async () => {
      server.sim.closeAll();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function openWs(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const timer = setTimeout(() => reject(new Error('WS open timeout')), timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(ws); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS error')); }, { once: true });
  });
}

/** File d'attente de messages texte / binaires + fermeture. */
function track(ws) {
  const texts = [];
  const bins = [];
  const textWaiters = [];
  const binWaiters = [];
  const closeWaiters = [];
  let closed = null;
  const deliver = (item, queue, waiters) => { if (waiters.length) waiters.shift()(item); else queue.push(item); };
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      let json = null;
      try { json = JSON.parse(ev.data); } catch { /* texte brut */ }
      deliver({ raw: ev.data, json }, texts, textWaiters);
    } else {
      deliver(new Uint8Array(ev.data), bins, binWaiters);
    }
  });
  ws.addEventListener('close', (ev) => {
    closed = { code: ev.code, reason: ev.reason };
    closeWaiters.splice(0).forEach((w) => w(closed));
  });
  function pull(queue, waiters, timeoutMs) {
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(fn);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error('WS message timeout'));
      }, timeoutMs);
      const fn = (item) => { clearTimeout(timer); resolve(item); };
      waiters.push(fn);
    });
  }
  return {
    nextText(timeoutMs = 3000) { return pull(texts, textWaiters, timeoutMs); },
    nextBinary(timeoutMs = 3000) { return pull(bins, binWaiters, timeoutMs); },
    async nextJson(predicate, timeoutMs = 3000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        const remain = end - Date.now();
        if (remain <= 0) throw new Error('WS JSON timeout');
        const item = await this.nextText(remain);
        if (!predicate || (item.json && predicate(item.json))) return item.json;
      }
    },
    closed(timeoutMs = 3000) {
      if (closed) return Promise.resolve(closed);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS close timeout')), timeoutMs);
        closeWaiters.push((c) => { clearTimeout(timer); resolve(c); });
      });
    },
    get isClosed() { return Boolean(closed); },
  };
}

async function connectControl(url) {
  const ws = await openWs(url);
  const tr = track(ws);
  ws.send(JSON.stringify({ t: 'hello', v: 1, role: 'viewer' }));
  const state = await tr.nextJson((m) => m.t === 'state');
  return { ws, tr, state };
}

const u32 = (v) => String.fromCharCode((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const boxType = (u8, off = 0) => String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
const readU32 = (u8, off) => ((u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3]) >>> 0;
const readU64 = (u8, off) => Number(BigInt.asUintN(64, (BigInt(readU32(u8, off)) << 32n) | BigInt(readU32(u8, off + 4))));
function findBox(u8, type) {
  let off = 0;
  while (off + 8 <= u8.length) {
    const size = readU32(u8, off);
    if (size < 8) break;
    if (boxType(u8, off) === type) return off;
    off += size;
  }
  return -1;
}

/* ================================================================== */
/* 1. Briques : jeton, fMP4, validation du protocole                    */
/* ================================================================== */

test('jeton : 6 caractères base32 sans caractères ambigus', () => {
  assert.equal(TOKEN_LENGTH, 6);
  assert.ok(!/[ILO01]/.test(TOKEN_ALPHABET));
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    const t = generateToken();
    assert.match(t, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    seen.add(t);
  }
  assert.ok(seen.size > 290, 'les jetons doivent être variés');
});

test('parseFmp4 : segment d’init et 4 fragments H.264 Baseline 640×360', async () => {
  const asset = parseFmp4(await fsp.readFile(DEFAULT_ASSET_PATH));
  assert.equal(asset.width, 640);
  assert.equal(asset.height, 360);
  assert.equal(asset.timescale, 15360);
  assert.match(asset.codec, /^avc1\.[0-9A-F]{6}$/);
  assert.equal(asset.mime, `video/mp4; codecs="${asset.codec}"`);
  assert.equal(asset.framesPerFragment, 30);
  assert.equal(boxType(asset.init, 0), 'ftyp');
  assert.ok(findBox(asset.init, 'moov') > 0);
  assert.equal(asset.fragments.length, 4);
  let last = -1;
  for (const f of asset.fragments) {
    assert.equal(boxType(f.bytes, 0), 'moof');
    assert.ok(findBox(f.bytes, 'mdat') > 0);
    assert.ok(f.base > last);
    assert.equal(f.durationTicks, 15360);
    last = f.base;
  }
  // Réécriture : numéro de séquence et horodatage continus.
  const r = rewriteFragment(asset.fragments[1], 77, 123456);
  assert.equal(boxType(r, 0), 'moof');
  assert.equal(readU32(r, asset.fragments[1].seqOffset), 77);
  assert.equal(readU64(r, asset.fragments[1].tfdtOffset), 123456);
  // Le reste du fragment est inchangé.
  const tpl = asset.fragments[1];
  assert.deepEqual(r.subarray(0, tpl.seqOffset), tpl.bytes.subarray(0, tpl.seqOffset));
  assert.deepEqual(r.subarray(tpl.seqOffset + 4, tpl.tfdtOffset), tpl.bytes.subarray(tpl.seqOffset + 4, tpl.tfdtOffset));
  assert.deepEqual(r.subarray(tpl.tfdtOffset + 8), tpl.bytes.subarray(tpl.tfdtOffset + 8));
});

test('validateControlMessage : messages valides et refus', () => {
  const ok = [
    { t: 'hello', v: 1, role: 'viewer', screen: [1920, 1080], dpr: 1 },
    { t: 'pointer', id: 1, phase: 'down', x: 0.512, y: 0.334, p: 0.5 },
    { t: 'pointer', id: 0, phase: 'up', x: 0, y: 1 },
    { t: 'pinch', ids: [1, 2], phase: 'move', cx: 0.5, cy: 0.5, scale: 1.2, angle: 2.0 },
    { t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 120 },
    { t: 'key', action: 'back' },
    { t: 'key', action: 'volume_up' },
    { t: 'text', seq: 12, mode: 'replace', value: 'bonjour' },
    { t: 'text', seq: 0, mode: 'key', value: '' },
    { t: 'control', enabled: true },
    { t: 'profile', name: 'quality' },
    { t: 'ping', ts: 1734700000000 },
  ];
  for (const m of ok) assert.equal(validateControlMessage(m), null, JSON.stringify(m));

  const bad = [
    null, [], 'x', {},
    { t: 'inconnu' },
    { t: 'pointer', id: -1, phase: 'down', x: 0.5, y: 0.5 },
    { t: 'pointer', id: 1.5, phase: 'down', x: 0.5, y: 0.5 },
    { t: 'pointer', id: 1, phase: 'tap', x: 0.5, y: 0.5 },
    { t: 'pointer', id: 1, phase: 'down', x: 1.01, y: 0.5 },
    { t: 'pointer', id: 1, phase: 'move', x: 0.5, y: -0.2 },
    { t: 'pointer', id: 1, phase: 'move', x: Number.NaN, y: 0.5 },
    { t: 'pointer', id: 1, phase: 'down', x: 0.5, y: 0.5, p: 2 },
    { t: 'pinch', ids: [1], phase: 'move', cx: 0.5, cy: 0.5, scale: 1, angle: 0 },
    { t: 'pinch', ids: [1, 1], phase: 'move', cx: 0.5, cy: 0.5, scale: 1, angle: 0 },
    { t: 'pinch', ids: [1, 2], phase: 'move', cx: 0.5, cy: 0.5, scale: 0, angle: 0 },
    { t: 'pinch', ids: [1, 2], phase: 'move', cx: 0.5, cy: 0.5, scale: 1, angle: '2' },
    { t: 'wheel', x: 2, y: 0.5, dx: 0, dy: 1 },
    { t: 'key', action: 'menu' },
    { t: 'text', seq: 1, mode: 'insert', value: 'a' },
    { t: 'text', seq: 1, mode: 'replace', value: 42 },
    { t: 'text', seq: 1, mode: 'replace', value: 'x'.repeat(2001) },
    { t: 'control', enabled: 'oui' },
    { t: 'profile', name: 'ultra' },
    { t: 'ping', ts: 'maintenant' },
  ];
  for (const m of bad) assert.ok(validateControlMessage(m), `doit être refusé : ${JSON.stringify(m)}`);
  void u32;
});

/* ================================================================== */
/* 2. HTTP : page, config, jeton invalide, en-têtes                     */
/* ================================================================== */

test('HTTP : redirections, page miroir, config et en-têtes de sécurité', async () => {
  const s = await startSim();
  try {
    const health = await fetch(`${s.base}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.name, 'teslamirror-phone-sim');

    const root = await fetch(`${s.base}/`, { redirect: 'manual' });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), `/t/${s.token}/`);

    const noSlash = await fetch(`${s.base}/t/${s.token}`, { redirect: 'manual' });
    assert.equal(noSlash.status, 302);
    assert.equal(noSlash.headers.get('location'), `/t/${s.token}/`);

    const page = await fetch(`${s.base}/t/${s.token}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /connect-src 'self' ws: wss:/);
    const html = await page.text();
    assert.match(html, /TeslaMirror/);
    assert.match(html, /viewer\.js/);
    assert.match(html, /viewer\.css/);
    assert.ok(!/https?:\/\//.test(html.replace(/http:\/\/www\.w3\.org/g, '')), 'aucune ressource externe dans la page');

    const js = await fetch(`${s.base}/t/${s.token}/viewer.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    assert.ok(js.headers.get('content-security-policy'));
    const css = await fetch(`${s.base}/t/${s.token}/viewer.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);

    const cfg = await fetch(`${s.base}/t/${s.token}/config`).then((r) => r.json());
    assert.equal(cfg.v, 1);
    assert.equal(cfg.token, s.token);
    assert.equal(cfg.transport, 'mse');
    assert.match(cfg.codec, /^video\/mp4; codecs="avc1\./);
    assert.deepEqual(cfg.phone, { w: 640, h: 360, rotation: 0 });
    assert.deepEqual(cfg.control, { available: true, enabled: true });
    assert.deepEqual(cfg.profiles, ['eco', 'balanced', 'quality']);
    assert.equal(cfg.profile, 'balanced');

    const missing = await fetch(`${s.base}/t/${s.token}/inconnu`);
    assert.equal(missing.status, 404);
    const outside = await fetch(`${s.base}/autre`);
    assert.equal(outside.status, 404);
  } finally {
    await s.close();
  }
});

test('HTTP : mauvais jeton → page « Session expirée » et config 404', async () => {
  const s = await startSim();
  try {
    const page = await fetch(`${s.base}/t/ZZZZZZ/`);
    assert.equal(page.status, 404);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(await page.text(), /Session expirée/);

    const cfg = await fetch(`${s.base}/t/ZZZZZZ/config`);
    assert.equal(cfg.status, 404);
    assert.deepEqual(await cfg.json(), { ok: false, error: 'session_expired' });

    const lower = await fetch(`${s.base}/t/${s.token.toLowerCase()}/config`);
    assert.equal(lower.status, 404, 'jeton sensible à la casse');

    await assert.rejects(() => openWs(`ws://127.0.0.1:${s.port}/t/ZZZZZZ/signal`));
    await assert.rejects(() => openWs(`ws://127.0.0.1:${s.port}/t/ZZZZZZ/control`));
    await assert.rejects(() => openWs(`ws://127.0.0.1:${s.port}/t/${s.token}/autre`));
  } finally {
    await s.close();
  }
});

/* ================================================================== */
/* 3. Flux vidéo : init puis fragments continus                         */
/* ================================================================== */

test('WS signal : segment d’init puis fragments fMP4 à séquence et tfdt continus', async () => {
  const s = await startSim({ fragmentMs: 35 });
  try {
    const ws = await openWs(s.ws('signal'));
    const tr = track(ws);
    const init = await tr.nextBinary();
    assert.equal(boxType(init, 0), 'ftyp');
    assert.ok(findBox(init, 'moov') > 0);

    let prevBase = -1;
    for (let n = 1; n <= 6; n++) {
      const frag = await tr.nextBinary();
      assert.equal(boxType(frag, 0), 'moof', `message ${n} = fragment`);
      const moofSize = readU32(frag, 0);
      assert.equal(boxType(frag, moofSize), 'mdat');
      // Disposition du moof de ce clip (vérifiée par parseFmp4) :
      // mfhd @8 (sequence_number @20), traf @24, tfhd @32, tfdt @60 (baseMediaDecodeTime @72).
      assert.equal(boxType(frag, 8), 'mfhd');
      assert.equal(boxType(frag, 60), 'tfdt');
      assert.equal(readU32(frag, 20), n, 'numéro de séquence continu');
      const base = readU64(frag, 72);
      assert.equal(base, (n - 1) * 15360, 'horodatage tfdt continu (1 s par fragment)');
      assert.ok(base > prevBase);
      prevBase = base;
    }
    assert.equal(s.sim.state.status, 'streaming');
    ws.close();
    await sleep(80);
    assert.equal(s.sim.state.status, 'waiting');
  } finally {
    await s.close();
  }
});

test('WS signal : un seul spectateur, le nouveau remplace proprement l’ancien (4001)', async () => {
  const s = await startSim({ fragmentMs: 50 });
  try {
    const a = await openWs(s.ws('signal'));
    const ta = track(a);
    await ta.nextBinary(); // init

    const b = await openWs(s.ws('signal'));
    const tb = track(b);
    const initB = await tb.nextBinary();
    assert.equal(boxType(initB, 0), 'ftyp');

    const closedA = await ta.closed();
    assert.equal(closedA.code, 4001);
    assert.equal(closedA.reason, 'replaced');
    assert.equal(s.sim.state.counters.replaced, 1);
    assert.equal(s.sim.state.status, 'streaming', 'le nouveau viewer prend le flux');
    // Le nouveau viewer reçoit bien des fragments.
    const frag = await tb.nextBinary();
    assert.equal(boxType(frag, 0), 'moof');
    b.close();
  } finally {
    await s.close();
  }
});

/* ================================================================== */
/* 4. Contrôle : état, ping, gestes, texte, profil, sécurité            */
/* ================================================================== */

test('WS contrôle : hello/state, ping/pong, gestes, clés et texte journalisés', async () => {
  const s = await startSim({ fragmentMs: 60 });
  try {
    const c = await connectControl(s.ws('control'));
    assert.equal(c.state.status, 'waiting');
    assert.equal(c.state.transport, 'mse');
    assert.equal(c.state.control, true);
    assert.deepEqual(c.state.phone, { w: 640, h: 360, rotation: 0 });
    assert.equal(c.state.profile, 'balanced');

    // Ping/pong
    c.ws.send(JSON.stringify({ t: 'ping', ts: 1734700000000 }));
    const pong = await c.tr.nextJson((m) => m.t === 'pong');
    assert.equal(pong.ts, 1734700000000);
    assert.equal(typeof pong.serverTs, 'number');

    // Gestes
    c.ws.send(JSON.stringify({ t: 'pointer', id: 1, phase: 'down', x: 0.5, y: 0.25, p: 0.5 }));
    c.ws.send(JSON.stringify({ t: 'pointer', id: 1, phase: 'move', x: 0.55, y: 0.3 }));
    c.ws.send(JSON.stringify({ t: 'pointer', id: 1, phase: 'up', x: 0.6, y: 0.35 }));
    c.ws.send(JSON.stringify({ t: 'pinch', ids: [1, 2], phase: 'move', cx: 0.5, cy: 0.5, scale: 1.2, angle: 2 }));
    c.ws.send(JSON.stringify({ t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 120 }));
    c.ws.send(JSON.stringify({ t: 'key', action: 'back' }));
    c.ws.send(JSON.stringify({ t: 'key', action: 'home' }));
    c.ws.send(JSON.stringify({ t: 'key', action: 'recents' }));

    // Texte : seq croissant, doublon ignoré
    c.ws.send(JSON.stringify({ t: 'text', seq: 1, mode: 'replace', value: 'Bonjour' }));
    c.ws.send(JSON.stringify({ t: 'text', seq: 1, mode: 'replace', value: 'Bonjour' })); // doublon
    c.ws.send(JSON.stringify({ t: 'text', seq: 3, mode: 'commit', value: 'Bonjour Tesla' }));
    c.ws.send(JSON.stringify({ t: 'text', seq: 2, mode: 'replace', value: 'retard' })); // désordonné

    // Messages invalides : ignorés et comptés
    c.ws.send('{oops');
    c.ws.send(JSON.stringify({ t: 'pointer', id: 1, phase: 'down', x: 1.5, y: 0.5 })); // hors bornes
    c.ws.send(JSON.stringify({ t: 'pointer', id: 1, phase: 'down', x: 0.5, y: -0.1 }));
    c.ws.send(JSON.stringify({ t: 'inconnu' }));
    c.ws.send(JSON.stringify({ t: 'key', action: 'format' }));
    c.ws.send(JSON.stringify({ t: 'hello', v: 1, role: 'viewer' }));
    await c.tr.nextJson((m) => m.t === 'state'); // réponse au hello final : tout ce qui précède a été traité dans l'ordre

    const st = s.sim.state;
    assert.equal(st.counters.pointers, 3);
    assert.equal(st.counters.pinches, 1);
    assert.equal(st.counters.wheels, 1);
    assert.equal(st.counters.keys, 3);
    assert.equal(st.counters.texts, 2);
    assert.equal(st.counters.duplicates, 2);
    assert.equal(st.counters.invalid, 5);

    const journal = st.journal;
    const pointers = journal.filter((e) => e.type === 'pointer');
    assert.deepEqual(pointers.map((e) => e.phase), ['down', 'move', 'up']);
    assert.deepEqual(pointers.map((e) => [e.id, e.x, e.y]), [[1, 0.5, 0.25], [1, 0.55, 0.3], [1, 0.6, 0.35]]);
    const pinch = journal.find((e) => e.type === 'pinch');
    assert.deepEqual(pinch.ids, [1, 2]);
    assert.equal(pinch.scale, 1.2);
    assert.deepEqual(journal.filter((e) => e.type === 'key').map((e) => e.action), ['back', 'home', 'recents']);
    const texts = journal.filter((e) => e.type === 'text');
    assert.deepEqual(texts.map((e) => [e.seq, e.mode, e.value]), [[1, 'replace', 'Bonjour'], [3, 'commit', 'Bonjour Tesla']]);
    c.ws.close();
  } finally {
    await s.close();
  }
});

test('WS contrôle : diffusion « state », profil, désactivation du contrôle, limitation de débit', async () => {
  const s = await startSim({ fragmentMs: 60 });
  try {
    const c = await connectControl(s.ws('control'));
    const sig = await openWs(s.ws('signal'));
    const tSig = track(sig);
    await tSig.nextBinary();

    const streaming = await c.tr.nextJson((m) => m.t === 'state' && m.status === 'streaming');
    assert.equal(streaming.status, 'streaming');

    // Changement de profil → state + toast
    c.ws.send(JSON.stringify({ t: 'profile', name: 'quality' }));
    const stQ = await c.tr.nextJson((m) => m.t === 'state' && m.profile === 'quality');
    assert.equal(stQ.profile, 'quality');
    const toastQ = await c.tr.nextJson((m) => m.t === 'toast');
    assert.match(toastQ.msg, /Qualité/);
    assert.equal(s.sim.state.profile, 'quality');

    // Profil inconnu → refusé
    c.ws.send(JSON.stringify({ t: 'profile', name: 'ultra' }));
    c.ws.send(JSON.stringify({ t: 'ping', ts: 7 }));
    await c.tr.nextJson((m) => m.t === 'pong');

    // Contrôle désactivé depuis la page
    c.ws.send(JSON.stringify({ t: 'control', enabled: false }));
    const stOff = await c.tr.nextJson((m) => m.t === 'state' && m.control === false);
    assert.equal(stOff.control, false);
    assert.equal(s.sim.state.control, false);

    // Gestes refusés + toast d'avertissement (une seule fois par fenêtre)
    c.ws.send(JSON.stringify({ t: 'pointer', id: 1, phase: 'down', x: 0.5, y: 0.5 }));
    c.ws.send(JSON.stringify({ t: 'key', action: 'home' }));
    c.ws.send(JSON.stringify({ t: 'text', seq: 1, mode: 'replace', value: 'x' }));
    const warn = await c.tr.nextJson((m) => m.t === 'toast' && m.level === 'warn');
    assert.match(warn.msg, /Contrôle désactivé/);
    assert.equal(s.sim.state.counters.denied, 3);
    assert.equal(s.sim.state.counters.pointers, 0);
    assert.equal(s.sim.state.counters.keys, 0);
    assert.equal(s.sim.state.counters.texts, 0);

    // Réactivation depuis la page
    c.ws.send(JSON.stringify({ t: 'control', enabled: true }));
    await c.tr.nextJson((m) => m.t === 'state' && m.control === true);
    c.ws.send(JSON.stringify({ t: 'pointer', id: 2, phase: 'down', x: 0.2, y: 0.2 }));
    c.ws.send(JSON.stringify({ t: 'ping', ts: 8 }));
    await c.tr.nextJson((m) => m.t === 'pong');
    assert.equal(s.sim.state.counters.pointers, 1);

    // Désactivation côté téléphone (interrupteur de l'app)
    await fetch(`${s.base}/t/${s.token}/debug/control`, { method: 'POST', body: JSON.stringify({ enabled: false }) });
    const stPhoneOff = await c.tr.nextJson((m) => m.t === 'state' && m.control === false);
    assert.equal(stPhoneOff.control, false);

    // Limitation de débit : au-delà de 120 messages/s, les suivants sont ignorés
    const before = s.sim.state.counters.rateLimited;
    for (let i = 0; i < 260; i++) c.ws.send(JSON.stringify({ t: 'ping', ts: i }));
    await sleep(80);
    assert.ok(s.sim.state.counters.rateLimited - before >= 100, `rateLimited=${s.sim.state.counters.rateLimited - before}`);
    sig.close();
    c.ws.close();
  } finally {
    await s.close();
  }
});

test('WS contrôle : un seul viewer (4001) et statistiques périodiques', async () => {
  const s = await startSim({ fragmentMs: 60 });
  try {
    const a = await connectControl(s.ws('control'));
    const b = await connectControl(s.ws('control'));
    const closedA = await a.tr.closed();
    assert.equal(closedA.code, 4001);
    const stats = await b.tr.nextJson((m) => m.t === 'stats', 2500);
    assert.equal(typeof stats.fps, 'number');
    assert.equal(typeof stats.bitrate, 'number');
    assert.equal(typeof stats.keyframe, 'number');
    assert.equal(stats.keyframe, 0, 'aucun flux vidéo sans viewer signal');
    b.ws.close();

    // Avec un flux : fps et débit non nuls (fragmentMs=60 → 30 images toutes les 60 ms).
    const sig = await openWs(s.ws('signal'));
    track(sig);
    const d = await connectControl(s.ws('control'));
    const st2 = await d.tr.nextJson((m) => m.t === 'stats' && m.fps > 0, 2500);
    assert.ok(st2.fps > 0);
    assert.ok(st2.bitrate > 0);
    assert.equal(st2.viewers, 1);
    sig.close();
    d.ws.close();
  } finally {
    await s.close();
  }
});

/* ================================================================== */
/* 5. Débogage : pause/reprise, coupure, rotation du jeton              */
/* ================================================================== */

test('debug : pause/reprise du flux, coupure des viewers, rotation du jeton', async () => {
  const s = await startSim({ fragmentMs: 60 });
  try {
    const c = await connectControl(s.ws('control'));
    const sig = await openWs(s.ws('signal'));
    const tSig = track(sig);
    await tSig.nextBinary(); // init
    await tSig.nextBinary(); // 1er fragment
    await c.tr.nextJson((m) => m.t === 'state' && m.status === 'streaming');

    // Pause : plus aucun fragment, état « paused » diffusé
    await fetch(`${s.base}/t/${s.token}/debug/pause`, { method: 'POST', body: JSON.stringify({ paused: true }) });
    const stPaused = await c.tr.nextJson((m) => m.t === 'state' && m.status === 'paused');
    assert.equal(stPaused.status, 'paused');
    // Vide les fragments déjà en vol puis vérifie le silence.
    let extra = 0;
    for (;;) { try { await tSig.nextBinary(120); extra++; } catch { break; } }
    assert.ok(extra <= 2, `fragments en vol après pause : ${extra}`);
    await assert.rejects(() => tSig.nextBinary(260), 'aucun fragment pendant la pause');

    // Reprise : état « streaming » et fragments de nouveau envoyés
    await fetch(`${s.base}/t/${s.token}/debug/pause`, { method: 'POST', body: JSON.stringify({ paused: false }) });
    await c.tr.nextJson((m) => m.t === 'state' && m.status === 'streaming');
    const frag = await tSig.nextBinary(400);
    assert.equal(boxType(frag, 0), 'moof');

    // Coupure du flux : le signal se ferme, l'état passe à « waiting »
    await fetch(`${s.base}/t/${s.token}/debug/drop`, { method: 'POST', body: JSON.stringify({ what: 'signal' }) });
    const closed = await tSig.closed();
    assert.equal(closed.code, 1011);
    const stWaiting = await c.tr.nextJson((m) => m.t === 'state' && m.status === 'waiting');
    assert.equal(stWaiting.status, 'waiting');

    // Journal incrémental
    const st1 = await fetch(`${s.base}/t/${s.token}/debug/state`).then((r) => r.json());
    assert.ok(st1.ok && st1.state);
    assert.ok(Array.isArray(st1.journal) && st1.journal.length >= 1);
    const since = st1.state.journal.length;
    await fetch(`${s.base}/t/${s.token}/debug/control`, { method: 'POST', body: JSON.stringify({ enabled: false }) });
    const st2 = await fetch(`${s.base}/t/${s.token}/debug/state?since=${since}`).then((r) => r.json());
    assert.equal(st2.journalFrom, since);
    assert.ok(st2.journal.length >= 1);
    assert.ok(st2.journal.every((e) => e.type === 'control'));

    // Rotation du jeton : l'ancien devient expiré, le contrôle est coupé
    const rot = await fetch(`${s.base}/t/${s.token}/debug/rotate`, { method: 'POST' }).then((r) => r.json());
    assert.equal(rot.ok, true);
    assert.match(rot.token, /^[A-Z2-9]{6}$/);
    assert.notEqual(rot.token, s.token);
    const closedCtl = await c.tr.closed();
    assert.equal(closedCtl.code, 1001);
    assert.equal((await fetch(`${s.base}/t/${s.token}/config`)).status, 404);
    const newCfg = await fetch(`${s.base}/t/${rot.token}/config`).then((r) => r.json());
    assert.equal(newCfg.token, rot.token);
    assert.equal(newCfg.transport, 'mse');
  } finally {
    await s.close();
  }
});
