#!/usr/bin/env node
/**
 * TeslaMirror — serveur de développement du Lot 0 (zéro dépendance).
 *
 * - Sert les fichiers statiques de web/ (page /probe/, futures pages /viewer/)
 * - Fournit un écho WebSocket sur /ws (test du transport binaire côté Tesla)
 * - Reçoit et archive les rapports de diagnostic sur POST /api/report
 *
 * Usage :
 *   node tools/server.mjs                 # écoute sur 0.0.0.0:8080
 *   PORT=9000 node tools/server.mjs       # port personnalisé
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { upgradeWebSocket, rejectUpgrade } from './ws.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const DEFAULT_WEB_DIR = path.join(ROOT, 'web');
const DEFAULT_REPORT_DIR = path.join(ROOT, 'docs', 'probe-reports');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4s': 'video/iso.segment',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

const MAX_BODY_BYTES = 512 * 1024;

function log(...args) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`[${t}]`, ...args);
}

function localUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        urls.push(`http://${addr.address}:${port}/probe/`);
      }
    }
  }
  urls.push(`http://localhost:${port}/probe/`);
  return urls;
}

/* Utilitaires HTTP                                                    */
/* ------------------------------------------------------------------ */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Corps trop volumineux'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeResolve(baseDir, urlPath) {
  const decoded = decodeURIComponent(urlPath);
  if (decoded.includes('\0')) return null;
  const target = path.resolve(baseDir, '.' + path.posix.normalize('/' + decoded));
  const baseWithSep = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (target !== baseDir && !target.startsWith(baseWithSep)) return null;
  return target;
}

async function serveStatic(req, res, webDir, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }
  let target;
  try {
    target = safeResolve(webDir, pathname);
  } catch {
    target = null;
  }
  if (!target) return sendText(res, 400, 'Requête invalide');

  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    return sendText(res, 404, 'Introuvable');
  }
  if (stat.isDirectory()) {
    if (!pathname.endsWith('/')) {
      res.writeHead(301, { Location: pathname + '/' });
      res.end();
      return;
    }
    target = path.join(target, 'index.html');
    try {
      stat = await fsp.stat(target);
    } catch {
      return sendText(res, 404, 'Introuvable');
    }
  }
  if (!stat.isFile()) return sendText(res, 404, 'Introuvable');

  const ext = path.extname(target).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const baseHeaders = {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
  };

  // Support Range simple (utile pour les médias)
  const range = req.headers.range;
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  if (range && stat.size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      } else {
        start = Math.max(0, stat.size - Number(m[2]));
        end = stat.size - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      status = 206;
    }
  }
  const headers = {
    ...baseHeaders,
    'Content-Length': stat.size === 0 ? 0 : end - start + 1,
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;

  res.writeHead(status, headers);
  if (req.method === 'HEAD' || stat.size === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(target, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

/* ------------------------------------------------------------------ */
/* Fabrique du serveur                                                 */
/* ------------------------------------------------------------------ */

export function createServer(options = {}) {
  const webDir = path.resolve(options.webDir || DEFAULT_WEB_DIR);
  const reportDir = path.resolve(options.reportDir || DEFAULT_REPORT_DIR);
  const quiet = Boolean(options.quiet);
  const startedAt = Date.now();
  const reportIndex = new Map(); // id -> { id, file, receivedAt, summary }

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now();
    const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    let pathname = '/';
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname;
    } catch {
      return sendText(res, 400, 'Requête invalide');
    }

    res.on('finish', () => {
      if (!quiet) log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - t0}ms ← ${remote}`);
    });

    try {
      if (pathname === '/') {
        res.writeHead(302, { Location: '/probe/' });
        res.end();
        return;
      }

      if (pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          name: 'teslamirror-dev-server',
          version: '0.1.0',
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        });
      }

      if (pathname === '/api/info') {
        const port = server.address()?.port;
        return sendJson(res, 200, {
          name: 'teslamirror-dev-server',
          port,
          urls: localUrls(port),
          reportDir,
          endpoints: { probe: '/probe/', wsEcho: '/ws', report: 'POST /api/report', reports: '/api/reports' },
        });
      }

      if (pathname === '/api/report') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST attendu' });
        const raw = await readBody(req, MAX_BODY_BYTES);
        let report;
        try {
          report = JSON.parse(raw.toString('utf8'));
        } catch {
          return sendJson(res, 400, { ok: false, error: 'JSON invalide' });
        }
        if (!report || typeof report !== 'object' || typeof report.schema !== 'string' ||
            !report.schema.startsWith('teslamirror.probe/')) {
          return sendJson(res, 400, { ok: false, error: 'Schéma de rapport inconnu' });
        }
        await fsp.mkdir(reportDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
        const kind = report.final ? 'final' : 'auto';
        const id = `${stamp}-${kind}-${crypto.randomBytes(2).toString('hex')}`;
        const file = path.join(reportDir, `probe-${id}.json`);
        const record = {
          ...report,
          receivedAt: new Date().toISOString(),
          remoteAddress: remote,
          userAgentHeader: req.headers['user-agent'] || '',
          reportId: id,
        };
        await fsp.writeFile(file, JSON.stringify(record, null, 2), 'utf8');
        const tests = Array.isArray(report.tests) ? report.tests : [];
        reportIndex.set(id, {
          id,
          file: path.basename(file),
          receivedAt: record.receivedAt,
          final: Boolean(report.final),
          summary: {
            pass: tests.filter((t) => t.status === 'pass').length,
            warn: tests.filter((t) => t.status === 'warn').length,
            fail: tests.filter((t) => t.status === 'fail').length,
            skip: tests.filter((t) => t.status === 'skip').length,
            pending: tests.filter((t) => t.status === 'pending').length,
          },
          ua: String(report.environment?.userAgent || '').slice(0, 160),
        });
        if (!quiet) log(`Rapport enregistré : ${path.basename(file)} (${remote})`);
        return sendJson(res, 201, { ok: true, id, savedAs: path.basename(file) });
      }

      if (pathname === '/api/reports') {
        return sendJson(res, 200, { ok: true, count: reportIndex.size, reports: [...reportIndex.values()].reverse() });
      }

      if (pathname === '/probe') {
        res.writeHead(301, { Location: '/probe/' });
        res.end();
        return;
      }

      return await serveStatic(req, res, webDir, pathname);
    } catch (err) {
      const status = err?.statusCode || 500;
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: status === 500 ? 'Erreur interne' : err.message });
      } else {
        res.destroy();
      }
      if (status === 500 && !quiet) console.error(err);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch { /* ignore */ }
    const wantsWs = pathname === '/ws' || pathname === '/ws/echo';
    if (!wantsWs) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    const conn = upgradeWebSocket(req, socket, head, {
      // Écho pur : le client compare l'octet près.
      onMessage: (opcode, payload, echoConn) => { echoConn.send(opcode, payload); },
      onClose: () => { if (!quiet) log('WS fermé'); },
    });
    if (conn && !quiet) log(`WS connecté ← ${(socket.remoteAddress || '').replace(/^::ffff:/, '')}`);
  });

  server.on('clientError', (err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
  });

  return server;
}

/* ------------------------------------------------------------------ */
/* Démarrage direct                                                    */
/* ------------------------------------------------------------------ */

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectRun) {
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT || 8080);
  const server = createServer();
  server.listen(port, host, () => {
    const urls = localUrls(port);
    console.log('');
    console.log('  TeslaMirror — serveur de développement (Lot 0)');
    console.log('  -----------------------------------------------');
    for (const u of urls) console.log('  Sonde Tesla : ' + u);
    console.log('');
    console.log('  Sur le PC (même réseau) : ouvrez la première URL ou http://localhost:' + port + '/probe/');
    console.log('  Rapports : ' + DEFAULT_REPORT_DIR);
    console.log('  Arrêt : Ctrl+C');
    console.log('');
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${port} déjà utilisé. Lancez avec un autre port : PORT=9000 node tools/server.mjs`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
