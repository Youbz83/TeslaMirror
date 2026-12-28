#!/usr/bin/env node
/**
 * TeslaMirror — simulateur « téléphone » (Lot 1, développement sans Android).
 *
 * Émule le serveur local que l'application Android (ou iOS) embarque :
 *   GET  /t/{token}            → redirection vers /t/{token}/
 *   GET  /t/{token}/           → page miroir (web/viewer/)
 *   GET  /t/{token}/config     → configuration de session (transport, codec, téléphone, profils)
 *   WS   /t/{token}/signal     → flux vidéo MSE : segment d'init fMP4 puis fragments moof+mdat
 *   WS   /t/{token}/control    → messages de contrôle JSON (viewer → téléphone) et état/stats (téléphone → viewer)
 *   GET  /health               → { ok, name, version, uptimeSec }
 *
 * Le flux vidéo est le clip H.264 Baseline 640×360 du Lot 0, rejoué en boucle
 * avec des numéros de séquence et des horodatages tfdt continus (comme un
 * encodeur live). Simulateur uniquement : routes /t/{token}/debug/* pour
 * mettre en pause, couper les connexions, changer le profil ou révoquer le jeton.
 *
 * Usage : node tools/phone-sim.mjs [--port 8080] [--host 127.0.0.1] [--token K7M2QP] [--control-off] [--profile balanced]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { upgradeWebSocket, rejectUpgrade } from './ws.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const DEFAULT_ASSET = path.join(ROOT, 'web', 'probe', 'assets', 'sample-h264-baseline.mp4');
export const DEFAULT_ASSET_PATH = DEFAULT_ASSET;
const VIEWER_DIR = path.join(ROOT, 'web', 'viewer');

/** Alphabet base32 sans caractères ambigus (ni I, L, O, ni 0, 1). */
export const TOKEN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const TOKEN_LENGTH = 6;
export const PROFILES = ['eco', 'balanced', 'quality'];
export const PROFILE_LABELS = { eco: 'Économie', balanced: 'Équilibré', quality: 'Qualité' };
export const KEY_ACTIONS = ['back', 'home', 'recents', 'volume_up', 'volume_down', 'power'];
export const POINTER_PHASES = ['down', 'move', 'up', 'cancel'];
export const TEXT_MODES = ['replace', 'commit', 'key'];

const MAX_BODY_BYTES = 64 * 1024;
const MAX_JOURNAL = 5000;
const MAX_TEXT_LENGTH = 2000;

export function generateToken(length = TOKEN_LENGTH) {
  let out = '';
  for (let i = 0; i < length; i++) out += TOKEN_ALPHABET[crypto.randomInt(TOKEN_ALPHABET.length)];
  return out;
}

/* ------------------------------------------------------------------ */
/* Analyse fMP4 (init + fragments) et réécriture seq / tfdt            */
/* ------------------------------------------------------------------ */

function readBoxes(buf, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    let hdr = 8;
    const type = buf.toString('latin1', off + 4, off + 8);
    if (size === 1) {
      if (off + 16 > end) break;
      size = Number(buf.readBigUInt64BE(off + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < hdr || off + size > end) throw new Error(`fMP4 invalide : boîte ${type} @${off} taille ${size}`);
    out.push({ type, start: off, size, body: off + hdr, end: off + size });
    off += size;
  }
  return out;
}

const child = (boxes, type) => boxes.find((b) => b.type === type);
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

/**
 * Découpe un fichier fMP4 en segment d'initialisation et fragments écrivables.
 * Chaque fragment expose les offsets de mfhd.sequence_number et tfdt.baseMediaDecodeTime.
 */
export function parseFmp4(buf) {
  const top = readBoxes(buf, 0, buf.length);
  let initEnd = 0;
  const frags = [];
  for (let i = 0; i < top.length; i++) {
    const b = top[i];
    if (b.type === 'moof') {
      const mdat = top[i + 1] && top[i + 1].type === 'mdat' ? top[i + 1] : null;
      if (!mdat) throw new Error('fMP4 invalide : moof sans mdat');
      frags.push({ moof: b, mdat });
      i++;
    } else if (b.type === 'ftyp' || b.type === 'moov' || b.type === 'free' || b.type === 'styp') {
      if (!frags.length) initEnd = b.end;
    } else if (b.type === 'mfra' || b.type === 'sidx') {
      // index final ou segment index : inutile pour un flux live
    }
  }
  if (!initEnd || !frags.length) throw new Error('fMP4 invalide : segment d’initialisation ou fragments manquants');

  // --- moov : timescale, codec, dimensions ---
  const moov = child(top, 'moov');
  const trak = moov && child(readBoxes(buf, moov.body, moov.end), 'trak');
  const mdia = trak && child(readBoxes(buf, trak.body, trak.end), 'mdia');
  const mdiaKids = mdia ? readBoxes(buf, mdia.body, mdia.end) : [];
  let timescale = 0;
  const mdhd = child(mdiaKids, 'mdhd');
  if (mdhd) timescale = buf[mdhd.body] === 1 ? buf.readUInt32BE(mdhd.body + 20) : buf.readUInt32BE(mdhd.body + 12);
  if (!timescale) throw new Error('fMP4 invalide : timescale introuvable (mdhd)');

  let width = 0;
  let height = 0;
  let codec = 'avc1.42E01E';
  const minf = child(mdiaKids, 'minf');
  const stbl = minf && child(readBoxes(buf, minf.body, minf.end), 'stbl');
  if (stbl) {
    const stsdBox = child(readBoxes(buf, stbl.body, stbl.end), 'stsd');
    if (stsdBox) {
      const entry = stsdBox.body + 8; // version/flags + entry_count
      width = buf.readUInt16BE(entry + 32);
      height = buf.readUInt16BE(entry + 34);
      const entrySize = buf.readUInt32BE(entry);
      for (const b of readBoxes(buf, entry + 86, entry + entrySize)) {
        if (b.type === 'avcC' && b.end - b.body >= 4) {
          codec = 'avc1.' + hex2(buf[b.body + 1]) + hex2(buf[b.body + 2]) + hex2(buf[b.body + 3]);
          break;
        }
      }
    }
  }

  // --- fragments : séquence, durée, horodatage ---
  const fragments = frags.map(({ moof, mdat }) => {
    const moofKids = readBoxes(buf, moof.body, moof.end);
    const mfhd = child(moofKids, 'mfhd');
    const traf = child(moofKids, 'traf');
    const trafKids = traf ? readBoxes(buf, traf.body, traf.end) : [];
    const tfdt = child(trafKids, 'tfdt');
    if (!mfhd || !tfdt) throw new Error('fMP4 invalide : mfhd ou tfdt manquant');
    const tfdtVersion = buf[tfdt.body];
    const base = tfdtVersion === 1 ? Number(buf.readBigUInt64BE(tfdt.body + 4)) : buf.readUInt32BE(tfdt.body + 4);
    let samples = 0;
    let durationTicks = 0;
    let hasDurations = false;
    const tfhd = child(trafKids, 'tfhd');
    let defDuration = 0;
    if (tfhd) {
      const flags = buf.readUInt32BE(tfhd.body) & 0xffffff;
      let p = tfhd.body + 8;
      if (flags & 0x1) p += 8;
      if (flags & 0x2) p += 4;
      if (flags & 0x8) { defDuration = buf.readUInt32BE(p); p += 4; }
    }
    for (const trun of trafKids.filter((b) => b.type === 'trun')) {
      const flags = buf.readUInt32BE(trun.body) & 0xffffff;
      const count = buf.readUInt32BE(trun.body + 4);
      samples += count;
      let p = trun.body + 8;
      if (flags & 0x1) p += 4;
      if (flags & 0x4) p += 4;
      if (flags & 0x100) {
        hasDurations = true;
        for (let s = 0; s < count; s++) {
          durationTicks += buf.readUInt32BE(p);
          p += 4 + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
        }
      }
    }
    if (!hasDurations) durationTicks = defDuration * samples;
    return {
      bytes: Buffer.from(buf.subarray(moof.start, mdat.end)),
      seqOffset: mfhd.start - moof.start + 12,
      tfdtOffset: tfdt.start - moof.start + 12,
      tfdtVersion,
      seq: buf.readUInt32BE(mfhd.start + 12),
      base,
      durationTicks,
      samples,
    };
  });
  // Complète les durées manquantes avec l'écart de tfdt vers le fragment suivant.
  for (let i = fragments.length - 1; i >= 0; i--) {
    if (!fragments[i].samples) fragments[i].samples = fragments[Math.max(0, i - 1)].samples;
    if (!fragments[i].durationTicks) {
      const next = fragments[i + 1];
      if (next && next.base > fragments[i].base) fragments[i].durationTicks = next.base - fragments[i].base;
      else if (i > 0) fragments[i].durationTicks = fragments[i - 1].durationTicks;
      else fragments[i].durationTicks = Math.round(timescale / 30 * (fragments[i].samples || 1));
    }
  }
  return {
    init: Buffer.from(buf.subarray(0, initEnd)),
    fragments,
    timescale,
    codec,
    mime: `video/mp4; codecs="${codec}"`,
    width,
    height,
    framesPerFragment: Math.max(...fragments.map((f) => f.samples)),
  };
}

/** Copie un fragment en réécrivant son numéro de séquence et son horodatage de base. */
export function rewriteFragment(tpl, seq, baseTicks) {
  const out = Buffer.from(tpl.bytes);
  out.writeUInt32BE(seq >>> 0, tpl.seqOffset);
  if (tpl.tfdtVersion === 1) out.writeBigUInt64BE(BigInt(baseTicks), tpl.tfdtOffset);
  else out.writeUInt32BE(baseTicks >>> 0, tpl.tfdtOffset);
  return out;
}

/* ------------------------------------------------------------------ */
/* Validation des messages de contrôle (SPEC §7.2)                     */
/* ------------------------------------------------------------------ */

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const in01 = (v) => isNum(v) && v >= 0 && v <= 1;
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** Retourne null si le message est valide, sinon une chaîne décrivant le refus. */
export function validateControlMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return 'objet JSON attendu';
  switch (msg.t) {
    case 'hello':
      if (msg.role !== undefined && msg.role !== 'viewer') return 'role invalide';
      return null;
    case 'ping':
      return isNum(msg.ts) ? null : 'ping.ts invalide';
    case 'pointer':
      if (!isInt(msg.id, 0, 31)) return 'pointer.id invalide';
      if (!POINTER_PHASES.includes(msg.phase)) return 'pointer.phase invalide';
      if (!in01(msg.x) || !in01(msg.y)) return 'pointer.x/y hors bornes [0,1]';
      if (msg.p !== undefined && !in01(msg.p)) return 'pointer.p hors bornes [0,1]';
      return null;
    case 'pinch':
      if (!Array.isArray(msg.ids) || msg.ids.length !== 2 || !msg.ids.every((id) => isInt(id, 0, 31)) || msg.ids[0] === msg.ids[1]) {
        return 'pinch.ids invalide (2 identifiants distincts attendus)';
      }
      if (!POINTER_PHASES.includes(msg.phase)) return 'pinch.phase invalide';
      if (!in01(msg.cx) || !in01(msg.cy)) return 'pinch.cx/cy hors bornes [0,1]';
      if (!isNum(msg.scale) || msg.scale <= 0 || msg.scale > 100) return 'pinch.scale invalide';
      if (!isNum(msg.angle) || Math.abs(msg.angle) > 36000) return 'pinch.angle invalide';
      return null;
    case 'wheel':
      if (!in01(msg.x) || !in01(msg.y)) return 'wheel.x/y hors bornes [0,1]';
      if (!isNum(msg.dx) || !isNum(msg.dy) || Math.abs(msg.dx) > 1e5 || Math.abs(msg.dy) > 1e5) return 'wheel.dx/dy invalide';
      return null;
    case 'key':
      return KEY_ACTIONS.includes(msg.action) ? null : 'key.action inconnue';
    case 'text':
      if (!isInt(msg.seq, 0, 1e9)) return 'text.seq invalide';
      if (!TEXT_MODES.includes(msg.mode)) return 'text.mode invalide';
      if (typeof msg.value !== 'string' || msg.value.length > MAX_TEXT_LENGTH) return 'text.value invalide';
      return null;
    case 'control':
      return typeof msg.enabled === 'boolean' ? null : 'control.enabled booléen attendu';
    case 'profile':
      return PROFILES.includes(msg.name) ? null : 'profile.name inconnu';
    default:
      return `type de message inconnu : ${String(msg.t).slice(0, 32)}`;
  }
}

/* ------------------------------------------------------------------ */
/* Simulateur                                                          */
/* ------------------------------------------------------------------ */

const VIEWER_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function securityHeaders(extra = {}) {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    ...extra,
  };
}

function expiredPage(token) {
  const safe = String(token).replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><title>TeslaMirror — Session expirée</title>
<style>
html,body{height:100%;margin:0;background:#05080f;color:#e9eff9;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;display:flex;align-items:center;justify-content:center;text-align:center}
main{max-width:560px;padding:32px}
h1{font-size:2rem;margin:0 0 12px;color:#fbbf24}
p{color:#94a6c2;font-size:1.15rem;line-height:1.5;margin:0 0 10px}
code{color:#22d3ee;font-family:ui-monospace,Consolas,monospace}
</style></head><body><main>
<h1>Session expirée</h1>
<p>Le jeton <code>${safe}</code> n’est plus valide.</p>
<p>Chaque partage crée une nouvelle adresse. Ouvrez l’application sur le téléphone et saisissez l’URL affichée à l’écran dans le navigateur de la Tesla.</p>
</main></body></html>`;
}

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, securityHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  }));
  res.end(body);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8', headers = {}) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, securityHeaders({
    'Content-Type': type,
    'Content-Length': body.length,
    ...headers,
  }));
  res.end(body);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Corps trop volumineux'), { statusCode: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch { throw Object.assign(new Error('JSON invalide'), { statusCode: 400 }); }
}

function networkUrls(port, token, host) {
  const urls = [];
  if (host === '0.0.0.0' || host === '::') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const addr of list || []) {
        if (addr.family === 'IPv4' && !addr.internal) urls.push(`http://${addr.address}:${port}/t/${token}/`);
      }
    }
  }
  urls.push(`http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/t/${token}/`);
  return urls;
}

/**
 * Crée le serveur du simulateur. Le serveur expose `server.sim` :
 *   state (état observable), token(), setPaused(bool), setControl(bool), setProfile(name),
 *   dropViewers(what), rotateToken(), closeAll().
 */
export function createPhoneSim(options = {}) {
  const asset = options.asset || parseFmp4(fs.readFileSync(options.assetPath || DEFAULT_ASSET));
  const fragmentMs = Math.max(20, Number(options.fragmentMs ?? 1000));
  const rateLimit = Number(options.rateLimit ?? 120);
  const quiet = Boolean(options.quiet);
  const startedAt = Date.now();
  let token = options.token || generateToken();
  const log = (...a) => { if (!quiet) console.log(`[${new Date().toTimeString().slice(0, 8)}]`, ...a); };

  const state = {
    token,
    status: 'waiting', // waiting | streaming | paused | stopped
    transport: 'mse',
    codec: asset.mime,
    control: options.control !== false,
    controlAvailable: true,
    profile: PROFILES.includes(options.profile) ? options.profile : 'balanced',
    phone: { w: asset.width, h: asset.height, rotation: 0, ...(options.phone || {}) },
    journal: [],
    counters: {
      connections: 0, replaced: 0, pointers: 0, pinches: 0, wheels: 0, keys: 0, texts: 0,
      profileChanges: 0, controlChanges: 0, invalid: 0, rateLimited: 0, denied: 0, duplicates: 0,
    },
    lastTextSeq: -1,
    stats: { fps: 0, bitrate: 0, keyframe: 0, viewers: 0 },
  };

  /** @type {{signal: any, control: any}} */
  const viewers = { signal: null, control: null };
  let windowBytes = 0;
  let windowFrags = 0;
  const timers = new Set();

  function record(ev) {
    state.journal.push({ at: Date.now(), ...ev });
    if (state.journal.length > MAX_JOURNAL) state.journal.splice(0, state.journal.length - MAX_JOURNAL);
  }

  function stateMessage() {
    return {
      t: 'state', v: 1, status: state.status, transport: state.transport,
      control: state.control, phone: { ...state.phone }, profile: state.profile,
    };
  }

  function sendToControl(viewer, obj) {
    if (viewer && viewer.conn && viewer.conn.open) viewer.conn.sendJson(obj);
  }

  function broadcastState() {
    if (viewers.control) sendToControl(viewers.control, stateMessage());
  }

  function refreshStatus() {
    const next = state.paused ? 'paused' : (viewers.signal ? 'streaming' : 'waiting');
    if (next === state.status) return;
    state.status = next;
    broadcastState();
  }

  /* ---------------- Flux vidéo (signal) ---------------- */

  function attachSignal(conn) {
    const prev = viewers.signal;
    if (prev) {
      state.counters.replaced++;
      prev.close(4001, 'replaced');
    }
    const v = {
      conn, closed: false, seq: 0, base: 0, fi: 0, timer: null,
      close(code, reason) { if (!v.closed) conn.close(code, reason); },
      kick() { if (!v.closed) { clearTimeout(v.timer); sendNext(); } },
    };
    viewers.signal = v;
    state.counters.connections++;
    conn.sendBinary(asset.init);

    function sendNext() {
      if (v.closed || !conn.open) return;
      if (!state.paused) {
        const tpl = asset.fragments[v.fi % asset.fragments.length];
        const bytes = rewriteFragment(tpl, ++v.seq, v.base);
        v.base += tpl.durationTicks;
        v.fi++;
        conn.sendBinary(bytes);
        windowBytes += bytes.length;
        windowFrags += 1;
        state.stats.keyframe = v.seq;
      }
      v.timer = setTimeout(sendNext, fragmentMs);
      if (v.timer.unref) v.timer.unref();
    }

    conn.onCloseCb = () => {
      v.closed = true;
      clearTimeout(v.timer);
      if (viewers.signal === v) viewers.signal = null;
      refreshStatus();
    };
    refreshStatus();
    sendNext();
  }

  /* ---------------- Contrôle ---------------- */

  function attachControl(conn) {
    const prev = viewers.control;
    if (prev) {
      state.counters.replaced++;
      prev.close(4001, 'replaced');
    }
    const v = {
      conn, closed: false, rateStart: 0, rateCount: 0, lastDenyToast: 0,
      close(code, reason) { if (!v.closed) conn.close(code, reason); },
    };
    viewers.control = v;

    conn.onMessageCb = (opcode, payload) => {
      if (opcode !== 0x1) { state.counters.invalid++; return; }
      handleControl(v, payload.toString('utf8'));
    };
    conn.onCloseCb = () => {
      v.closed = true;
      if (viewers.control === v) viewers.control = null;
    };
  }

  function denyControl(v) {
    state.counters.denied++;
    record({ type: 'denied' });
    const now = Date.now();
    if (now - v.lastDenyToast > 800) {
      v.lastDenyToast = now;
      sendToControl(v, { t: 'toast', level: 'warn', msg: 'Contrôle désactivé sur le téléphone' });
    }
  }

  function handleControl(v, raw) {
    const now = Date.now();
    if (now - v.rateStart >= 1000) { v.rateStart = now; v.rateCount = 0; }
    v.rateCount++;
    if (v.rateCount > rateLimit) { state.counters.rateLimited++; return; }

    let msg;
    try { msg = JSON.parse(raw); } catch { state.counters.invalid++; return; }
    const problem = validateControlMessage(msg);
    if (problem) {
      state.counters.invalid++;
      record({ type: 'invalid', error: problem });
      return;
    }

    switch (msg.t) {
      case 'hello':
        sendToControl(v, stateMessage());
        record({ type: 'hello', screen: Array.isArray(msg.screen) ? msg.screen.slice(0, 2) : null });
        break;
      case 'ping':
        sendToControl(v, { t: 'pong', ts: msg.ts, serverTs: now });
        break;
      case 'pointer':
        if (!state.control) { denyControl(v); break; }
        state.counters.pointers++;
        record({ type: 'pointer', id: msg.id, phase: msg.phase, x: msg.x, y: msg.y, ...(msg.p !== undefined ? { p: msg.p } : {}) });
        break;
      case 'pinch':
        if (!state.control) { denyControl(v); break; }
        state.counters.pinches++;
        record({ type: 'pinch', ids: msg.ids.slice(0, 2), phase: msg.phase, cx: msg.cx, cy: msg.cy, scale: msg.scale, angle: msg.angle });
        break;
      case 'wheel':
        if (!state.control) { denyControl(v); break; }
        state.counters.wheels++;
        record({ type: 'wheel', x: msg.x, y: msg.y, dx: msg.dx, dy: msg.dy });
        break;
      case 'key':
        if (!state.control) { denyControl(v); break; }
        state.counters.keys++;
        record({ type: 'key', action: msg.action });
        break;
      case 'text':
        if (!state.control) { denyControl(v); break; }
        if (msg.seq <= state.lastTextSeq) { state.counters.duplicates++; break; }
        state.lastTextSeq = msg.seq;
        state.counters.texts++;
        record({ type: 'text', seq: msg.seq, mode: msg.mode, value: msg.value });
        break;
      case 'control':
        state.control = msg.enabled;
        state.counters.controlChanges++;
        record({ type: 'control', enabled: state.control });
        broadcastState();
        break;
      case 'profile':
        state.profile = msg.name;
        state.counters.profileChanges++;
        record({ type: 'profile', name: msg.name });
        broadcastState();
        sendToControl(v, { t: 'toast', level: 'info', msg: `Profil : ${PROFILE_LABELS[msg.name]}` });
        break;
      default:
        state.counters.invalid++;
    }
  }

  /* ---------------- Statistiques périodiques ---------------- */

  const statsTimer = setInterval(() => {
    state.stats.fps = state.paused ? 0 : windowFrags * asset.framesPerFragment;
    state.stats.bitrate = state.paused ? 0 : windowBytes * 8;
    state.stats.viewers = viewers.signal ? 1 : 0;
    windowBytes = 0;
    windowFrags = 0;
    if (viewers.control) {
      sendToControl(viewers.control, {
        t: 'stats', fps: state.stats.fps, bitrate: state.stats.bitrate,
        keyframe: state.stats.keyframe, viewers: state.stats.viewers,
      });
    }
  }, 1000);
  if (statsTimer.unref) statsTimer.unref();
  timers.add(statsTimer);

  /* ---------------- HTTP ---------------- */

  function configJson() {
    return {
      v: 1, token, transport: state.transport, codec: state.codec, transports: ['mse'],
      phone: { ...state.phone }, control: { available: state.controlAvailable, enabled: state.control },
      profiles: PROFILES.slice(), profile: state.profile,
      app: { name: 'TeslaMirror Simulateur', version: '0.2.0' }, serverTime: Date.now(),
    };
  }

  async function serveViewerFile(res, name, type) {
    const file = path.join(VIEWER_DIR, name);
    let data;
    try { data = await fs.promises.readFile(file); } catch { return sendText(res, 404, 'Introuvable'); }
    res.writeHead(200, { ...VIEWER_HEADERS, 'Content-Type': type, 'Content-Length': data.length });
    res.end(data);
  }

  const server = http.createServer(async (req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { return sendText(res, 400, 'Requête invalide'); }
    const method = req.method || 'GET';

    try {
      if (pathname === '/health') {
        return sendJson(res, 200, { ok: true, name: 'teslamirror-phone-sim', version: '0.2.0', uptimeSec: Math.round((Date.now() - startedAt) / 1000) });
      }
      if (pathname === '/') {
        res.writeHead(302, securityHeaders({ Location: `/t/${token}/` }));
        res.end();
        return;
      }

      const m = /^\/t\/([A-Za-z0-9]+)(\/.*)?$/.exec(pathname);
      if (!m) return sendText(res, 404, 'Introuvable');
      const tok = m[1];
      const rest = m[2] || '';

      if (tok !== token) {
        if (rest === '/config' || rest.startsWith('/debug')) return sendJson(res, 404, { ok: false, error: 'session_expired' });
        if (method === 'GET' || method === 'HEAD') return sendText(res, 404, expiredPage(tok), 'text/html; charset=utf-8');
        return sendText(res, 404, 'Introuvable');
      }

      // --- Routes de session ---
      if (rest === '') {
        res.writeHead(302, securityHeaders({ Location: `/t/${tok}/` }));
        res.end();
        return;
      }
      if (rest === '/') {
        if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'GET attendu');
        return serveViewerFile(res, 'index.html', 'text/html; charset=utf-8');
      }
      if (rest === '/viewer.js') return serveViewerFile(res, 'viewer.js', 'text/javascript; charset=utf-8');
      if (rest === '/viewer.css') return serveViewerFile(res, 'viewer.css', 'text/css; charset=utf-8');
      if (rest === '/config') {
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'GET attendu' });
        return sendJson(res, 200, configJson());
      }

      // --- Routes de débogage du simulateur ---
      if (rest === '/debug/state' && method === 'GET') {
        const since = Number(new URL(req.url, 'http://localhost').searchParams.get('since') ?? 0);
        const from = Number.isFinite(since) && since >= 0 ? Math.floor(since) : 0;
        return sendJson(res, 200, {
          ok: true, state: { ...state, phone: { ...state.phone }, stats: { ...state.stats }, counters: { ...state.counters } },
          journalFrom: Math.min(from, state.journal.length), journal: state.journal.slice(from),
        });
      }
      if (rest === '/debug/pause' && method === 'POST') {
        const body = await readJsonBody(req);
        sim.setPaused(body.paused !== false);
        return sendJson(res, 200, { ok: true, paused: state.paused, status: state.status });
      }
      if (rest === '/debug/drop' && method === 'POST') {
        const body = await readJsonBody(req);
        sim.dropViewers(body.what || 'all');
        return sendJson(res, 200, { ok: true });
      }
      if (rest === '/debug/control' && method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'enabled booléen attendu' });
        sim.setControl(body.enabled);
        return sendJson(res, 200, { ok: true, enabled: state.control });
      }
      if (rest === '/debug/profile' && method === 'POST') {
        const body = await readJsonBody(req);
        if (!PROFILES.includes(body.name)) return sendJson(res, 400, { ok: false, error: 'profil inconnu' });
        sim.setProfile(body.name);
        return sendJson(res, 200, { ok: true, profile: state.profile });
      }
      if (rest === '/debug/rotate' && method === 'POST') {
        const next = sim.rotateToken();
        return sendJson(res, 200, { ok: true, token: next, url: `/t/${next}/` });
      }
      return sendText(res, 404, 'Introuvable');
    } catch (err) {
      const status = err?.statusCode || 500;
      if (!res.headersSent) sendJson(res, status, { ok: false, error: status === 500 ? 'Erreur interne' : err.message });
      else res.destroy();
      if (status === 500 && !quiet) console.error(err);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { /* ignore */ }
    const m = /^\/t\/([A-Za-z0-9]+)\/(signal|control)$/.exec(pathname);
    if (!m) return rejectUpgrade(socket, 404, 'Not Found');
    if (m[1] !== token) return rejectUpgrade(socket, 404, 'Not Found', 'session_expired');
    const kind = m[2];
    const remote = (socket.remoteAddress || '').replace(/^::ffff:/, '');
    const conn = upgradeWebSocket(req, socket, head, {
      onMessage: (opcode, payload, c) => { if (c.onMessageCb) c.onMessageCb(opcode, payload); },
      onClose: (code, reason, c) => {
        if (c.onCloseCb) c.onCloseCb(code, reason);
        log(`WS ${kind} fermé (${code})`);
      },
    });
    if (!conn) return;
    if (kind === 'signal') attachSignal(conn);
    else attachControl(conn);
    log(`WS ${kind} connecté ← ${remote}`);
  });

  server.on('clientError', (_err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
  });

  const sim = {
    server,
    state,
    get token() { return token; },
    get asset() { return asset; },
    url(host = '127.0.0.1') { return `http://${host}:${server.address()?.port ?? 0}/t/${token}/`; },
    /** Change le jeton de session (l'ancien devient « expiré », les viewers sont coupés). */
    rotateToken(next) {
      token = next || generateToken();
      state.token = token;
      if (viewers.signal) viewers.signal.close(1001, 'session ended');
      if (viewers.control) viewers.control.close(1001, 'session ended');
      state.paused = true;
      refreshStatus();
      return token;
    },
    /** Met le flux en pause ou le reprend (état « paused » / « streaming »). */
    setPaused(paused) {
      const next = Boolean(paused);
      if (state.paused === next) return;
      state.paused = next;
      refreshStatus();
      if (!next && viewers.signal) viewers.signal.kick();
    },
    /** Interrupteur « Autoriser le contrôle » côté téléphone. */
    setControl(enabled) {
      state.control = Boolean(enabled);
      state.counters.controlChanges++;
      record({ type: 'control', enabled: state.control, source: 'phone' });
      broadcastState();
    },
    setProfile(name) {
      if (!PROFILES.includes(name)) return;
      state.profile = name;
      state.counters.profileChanges++;
      record({ type: 'profile', name, source: 'phone' });
      broadcastState();
      sendToControl(viewers.control, { t: 'toast', level: 'info', msg: `Profil : ${PROFILE_LABELS[name]}` });
    },
    /** Coupe les WebSockets ouverts (simulation de coupure réseau). */
    dropViewers(what = 'all') {
      if ((what === 'all' || what === 'signal') && viewers.signal) viewers.signal.close(1011, 'dropped');
      if ((what === 'all' || what === 'control') && viewers.control) viewers.control.close(1011, 'dropped');
    },
    /** Ferme toutes les connexions et timers (pour les tests). */
    closeAll() {
      for (const t of timers) clearInterval(t);
      timers.clear();
      if (viewers.signal) viewers.signal.close(1001, 'shutdown');
      if (viewers.control) viewers.control.close(1001, 'shutdown');
    },
  };
  server.sim = sim;
  return server;
}

/* ------------------------------------------------------------------ */
/* Démarrage direct                                                    */
/* ------------------------------------------------------------------ */

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectRun) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
  };
  const host = arg('host', process.env.HOST || '0.0.0.0');
  const port = Number(arg('port', process.env.PORT || 8080));
  const token = arg('token', process.env.TOKEN || '') || undefined;
  const profile = arg('profile', 'balanced');
  const fragmentMs = Number(arg('fragment-ms', process.env.FRAGMENT_MS || 1000));
  const rateLimit = Number(arg('rate-limit', process.env.RATE_LIMIT || 120));
  const controlOff = process.argv.includes('--control-off');
  const server = createPhoneSim({
    token, profile, fragmentMs, rateLimit,
    control: !controlOff,
    quiet: process.argv.includes('--quiet'),
  });
  server.listen(port, host, () => {
    const actualPort = server.address().port;
    console.log('');
    console.log('  TeslaMirror — simulateur téléphone (Lot 1)');
    console.log('  ------------------------------------------');
    for (const u of networkUrls(actualPort, server.sim.token, host)) {
      console.log('  Page miroir Tesla : ' + u);
    }
    console.log('');
    console.log('  Contrôle : ' + (server.sim.state.control ? 'autorisé' : 'désactivé') + ' · profil : ' + server.sim.state.profile + ' · flux : ' + server.sim.asset.width + '×' + server.sim.asset.height + ' ' + server.sim.asset.codec);
    console.log('  Debug : POST /t/<jeton>/debug/pause {paused} · /debug/drop · /debug/rotate · /debug/control {enabled}');
    console.log('  Arrêt : Ctrl+C');
    console.log('');
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') console.error(`Port ${port} déjà utilisé. Essayez : node tools/phone-sim.mjs --port 9000`);
    else console.error(err);
    process.exit(1);
  });
  const stop = () => {
    server.sim.closeAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
