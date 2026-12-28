import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../tools/server.mjs';

async function startServer() {
  const reportDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'teslamirror-reports-'));
  const server = createServer({ reportDir, quiet: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    reportDir,
    base: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}/ws`,
    close: () => new Promise((resolve) => server.close(resolve)),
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

function echoClient(ws) {
  const queue = [];
  ws.addEventListener('message', (ev) => {
    const item = queue.shift();
    if (!item) return;
    if (typeof ev.data === 'string') item.resolve(ev.data);
    else item.resolve(new Uint8Array(ev.data));
  });
  return (payload) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('echo timeout')), 5000);
    queue.push({ resolve: (v) => { clearTimeout(timer); resolve(v); } });
    ws.send(payload);
  });
}

test('GET /health et /api/info', async () => {
  const s = await startServer();
  try {
    const health = await fetch(`${s.base}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.name, 'teslamirror-dev-server');

    const info = await fetch(`${s.base}/api/info`).then((r) => r.json());
    assert.equal(info.port, s.port);
    assert.ok(info.urls.some((u) => u.endsWith('/probe/')));
  } finally {
    await s.close();
  }
});

test('redirection racine et service de la page sonde', async () => {
  const s = await startServer();
  try {
    const root = await fetch(`${s.base}/`, { redirect: 'manual' });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), '/probe/');

    const probe = await fetch(`${s.base}/probe/`);
    assert.equal(probe.status, 200);
    assert.match(probe.headers.get('content-type'), /text\/html/);
    const html = await probe.text();
    assert.match(html, /TeslaMirror/);
    assert.match(html, /probe\.js/);

    const js = await fetch(`${s.base}/probe/probe.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);

    const css = await fetch(`${s.base}/probe/probe.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);

    const missing = await fetch(`${s.base}/probe/inexistant.html`);
    assert.equal(missing.status, 404);
  } finally {
    await s.close();
  }
});

test('traversée de chemin refusée ou neutralisée', async () => {
  const s = await startServer();
  try {
    for (const p of ['/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/SPEC.md', '/probe/..%2f..%2fSPEC.md', '/..%5c..%5cSPEC.md']) {
      const r = await fetch(`${s.base}${p}`);
      assert.ok([400, 404].includes(r.status), `${p} → ${r.status}`);
      const body = await r.text();
      assert.ok(!body.includes('"scripts"'), `${p} ne doit pas fuiter package.json`);
      assert.ok(!body.includes('Spécification — Miroir'), `${p} ne doit pas fuiter SPEC.md`);
    }
  } finally {
    await s.close();
  }
});

test('téléchargement du clip MSE avec support Range', async () => {
  const s = await startServer();
  try {
    const full = await fetch(`${s.base}/probe/assets/sample-h264-baseline.mp4`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    const buf = new Uint8Array(await full.arrayBuffer());
    assert.ok(buf.length > 10000);
    // Signature fMP4 : présence de 'ftyp' et 'moof'
    const asText = Buffer.from(buf).toString('latin1');
    assert.ok(asText.includes('ftyp'));
    assert.ok(asText.includes('moof'));
    assert.ok(asText.includes('avc1'));

    const part = await fetch(`${s.base}/probe/assets/sample-h264-baseline.mp4`, { headers: { Range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 0-99/${buf.length}`);
    const chunk = new Uint8Array(await part.arrayBuffer());
    assert.equal(chunk.length, 100);
    assert.deepEqual(chunk, buf.slice(0, 100));

    const bad = await fetch(`${s.base}/probe/assets/sample-h264-baseline.mp4`, { headers: { Range: 'bytes=999999999-' } });
    assert.equal(bad.status, 416);
  } finally {
    await s.close();
  }
});

test('écho WebSocket : texte, binaire 1 Ko et 256 Ko', async () => {
  const s = await startServer();
  try {
    const ws = await openWs(s.ws);
    const send = echoClient(ws);

    const text = 'ping-tesla-écho';
    assert.equal(await send(text), text);

    const small = new Uint8Array(1024);
    for (let i = 0; i < small.length; i++) small[i] = i & 0xff;
    const smallBack = await send(small);
    assert.deepEqual(smallBack, small);

    const big = new Uint8Array(256 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
    const t0 = performance.now();
    const bigBack = await send(big);
    const dt = performance.now() - t0;
    assert.equal(bigBack.length, big.length);
    assert.deepEqual(bigBack, big);
    assert.ok(dt < 4000, `écho 256 Ko trop lent : ${dt} ms`);

    ws.close();
  } finally {
    await s.close();
  }
});

test('WebSocket : chemin inconnu refusé, /ws/echo accepté', async () => {
  const s = await startServer();
  try {
    await assert.rejects(() => openWs(`ws://127.0.0.1:${s.port}/pas-ws`));
    const ws = await openWs(`ws://127.0.0.1:${s.port}/ws/echo`);
    const send = echoClient(ws);
    assert.equal(await send('ok'), 'ok');
    ws.close();
  } finally {
    await s.close();
  }
});

test('POST /api/report : enregistrement, validation et taille limite', async () => {
  const s = await startServer();
  try {
    const report = {
      schema: 'teslamirror.probe/1',
      final: false,
      generatedAt: new Date().toISOString(),
      environment: { userAgent: 'TestUA/1.0' },
      tests: [
        { id: 'env', status: 'pass' },
        { id: 'mse', status: 'warn' },
      ],
    };
    const res = await fetch(`${s.base}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.match(data.savedAs, /^probe-.*-auto-[0-9a-f]{4}\.json$/);
    const saved = JSON.parse(await fsp.readFile(path.join(s.reportDir, data.savedAs), 'utf8'));
    assert.equal(saved.schema, 'teslamirror.probe/1');
    assert.equal(saved.reportId, data.id);
    assert.equal(saved.tests.length, 2);
    assert.equal(saved.userAgentHeader !== undefined, true);

    const list = await fetch(`${s.base}/api/reports`).then((r) => r.json());
    assert.equal(list.count, 1);
    assert.equal(list.reports[0].summary.pass, 1);
    assert.equal(list.reports[0].summary.warn, 1);

    const finalRes = await fetch(`${s.base}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...report, final: true }),
    });
    assert.equal(finalRes.status, 201);
    assert.match((await finalRes.json()).savedAs, /-final-/);

    const badJson = await fetch(`${s.base}/api/report`, { method: 'POST', body: '{oops' });
    assert.equal(badJson.status, 400);

    const badSchema = await fetch(`${s.base}/api/report`, {
      method: 'POST',
      body: JSON.stringify({ schema: 'autre/1' }),
    });
    assert.equal(badSchema.status, 400);

    const getReport = await fetch(`${s.base}/api/report`);
    assert.equal(getReport.status, 405);

    const huge = JSON.stringify({ schema: 'teslamirror.probe/1', junk: 'x'.repeat(600 * 1024) });
    let hugeStatus = 0;
    try {
      const r = await fetch(`${s.base}/api/report`, { method: 'POST', body: huge });
      hugeStatus = r.status;
    } catch {
      hugeStatus = 413; // le serveur peut fermer la connexion avant la fin de l'envoi
    }
    assert.equal(hugeStatus, 413);
  } finally {
    await s.close();
  }
});
