/**
 * TeslaMirror — mini serveur WebSocket (RFC 6455) sans dépendance.
 *
 * Partagé par le serveur de développement (Lot 0) et le simulateur de
 * téléphone (Lot 1). Gère : handshake, trames texte/binaires (masquées côté
 * client), fragmentation, ping/pong et fermeture avec code + raison.
 */
import crypto from 'node:crypto';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_WS_PAYLOAD = 1024 * 1024;

export function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

export function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, data]);
}

/** Retourne { fin, opcode, payload, totalLength } ou null si incomplet. */
export function parseFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = buf.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    const big = buf.readBigUInt64BE(offset);
    if (big > BigInt(MAX_WS_PAYLOAD)) throw new Error('WS payload too large');
    len = Number(big);
    offset += 8;
  }
  if (len > MAX_WS_PAYLOAD) throw new Error('WS payload too large');
  if (!masked) throw new Error('Client frames must be masked');
  if (buf.length < offset + 4 + len) return null;
  const mask = buf.subarray(offset, offset + 4);
  offset += 4;
  const payload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i & 3];
  return { fin, opcode, payload, totalLength: offset + len };
}

/**
 * Refuse un upgrade WebSocket avec une réponse HTTP minimale puis ferme.
 * `body` optionnel (texte) est envoyé comme corps de la réponse.
 */
export function rejectUpgrade(socket, status = 400, statusText = 'Bad Request', body = '') {
  try {
    const payload = Buffer.from(body || '', 'utf8');
    socket.write(
      `HTTP/1.1 ${status} ${statusText}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${payload.length}\r\n\r\n` + payload,
    );
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

/**
 * Attache le protocole WebSocket à une socket déjà passée en 101.
 * handlers : { onMessage(opcode, payload, conn), onClose(code, reason, conn) }
 * Retourne la connexion : { send(opcode, payload), sendText(s), sendBinary(b), close(code, reason), get open() }.
 */
export function attachWebSocket(socket, head, handlers = {}) {
  let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [];
  let fragmentOpcode = 0;
  let closed = false;

  const send = (opcode, payload) => {
    if (closed || !socket.writable) return false;
    try { socket.write(encodeFrame(opcode, payload)); return true; } catch { return false; }
  };

  const conn = {
    get open() { return !closed; },
    send,
    sendText(text) { return send(0x1, Buffer.from(String(text), 'utf8')); },
    sendBinary(data) { return send(0x2, Buffer.isBuffer(data) ? data : Buffer.from(data)); },
    sendJson(obj) { return conn.sendText(JSON.stringify(obj)); },
    close(code = 1000, reason = '') {
      if (closed) return;
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      send(0x8, payload);
      closed = true;
      try { socket.end(); } catch { /* ignore */ }
      if (handlers.onClose) handlers.onClose(code, String(reason || ''), conn);
    },
  };

  function handleMessage(opcode, payload) {
    if (handlers.onMessage) handlers.onMessage(opcode, payload, conn);
  }

  function processBuffer() {
    for (;;) {
      let frame;
      try {
        frame = parseFrame(buffer);
      } catch {
        // 1002 = protocol error
        conn.close(1002, 'protocol error');
        return;
      }
      if (!frame) return;
      buffer = buffer.subarray(frame.totalLength);
      const { fin, opcode, payload } = frame;

      if (opcode === 0x8) { // close : renvoyer le code puis fermer
        if (!closed) {
          let code = 1000;
          let reason = '';
          if (payload.length >= 2) { code = payload.readUInt16BE(0); reason = payload.subarray(2).toString('utf8'); }
          send(0x8, payload.subarray(0, 2));
          closed = true;
          try { socket.end(); } catch { /* ignore */ }
          if (handlers.onClose) handlers.onClose(code, reason, conn);
        }
        return;
      }
      if (opcode === 0x9) { send(0xa, payload); continue; } // ping -> pong
      if (opcode === 0xa) continue; // pong

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          handleMessage(opcode, payload);
        } else {
          fragments = [payload];
          fragmentOpcode = opcode;
        }
      } else if (opcode === 0x0) {
        fragments.push(payload);
        const total = fragments.reduce((n, f) => n + f.length, 0);
        if (total > MAX_WS_PAYLOAD) { conn.close(1009, 'too large'); return; }
        if (fin) {
          handleMessage(fragmentOpcode, Buffer.concat(fragments));
          fragments = [];
          fragmentOpcode = 0;
        }
      }
    }
  }

  socket.on('data', (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    try { processBuffer(); } catch { conn.close(1011, 'internal error'); }
  });
  if (socket.on) {
    socket.on('close', () => {
      if (closed) return;
      closed = true;
      if (handlers.onClose) handlers.onClose(1006, '', conn);
    });
    socket.on('error', () => {
      if (closed) return;
      closed = true;
      if (handlers.onClose) handlers.onClose(1006, '', conn);
    });
  }

  // Les données déjà lues avec le handshake sont traitées après le retour de
  // l'appelant, qui a ainsi le temps d'enregistrer la connexion.
  if (buffer.length) {
    queueMicrotask(() => {
      try { processBuffer(); } catch { conn.close(1011, 'internal error'); }
    });
  }
  return conn;
}

/**
 * Termine le handshake HTTP 101 puis attache la connexion.
 * Retourne null (et refuse l'upgrade) si la requête n'est pas un upgrade valide.
 */
export function upgradeWebSocket(req, socket, head, handlers = {}) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${wsAccept(key)}`,
    '', '',
  ].join('\r\n'));
  return attachWebSocket(socket, head, handlers);
}
