#!/usr/bin/env node
// Recopie la page miroir web/viewer/ dans les ressources de l'extension iOS.
// Le workflow GitHub Actions l'exécute avant `xcodegen generate` ; `ios/test/run-tests.mjs`
// vérifie que les copies sont identiques aux originaux.
//   node ios/sync-viewer.mjs
import { copyFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', 'web', 'viewer');
const dstDir = join(here, 'Extension', 'Resources', 'viewer');
export const VIEWER_FILES = ['index.html', 'viewer.js', 'viewer.css'];

export function syncViewer(log = () => {}) {
  mkdirSync(dstDir, { recursive: true });
  for (const name of VIEWER_FILES) {
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    if (!existsSync(src)) throw new Error(`fichier source absent : ${src}`);
    const srcBuf = readFileSync(src);
    const same = existsSync(dst) && Buffer.compare(srcBuf, readFileSync(dst)) === 0;
    if (!same) copyFileSync(src, dst);
    log(`${same ? '=' : '→'} ${name} (${srcBuf.length} o)`);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    syncViewer((line) => console.log(line));
    console.log('Ressources viewer iOS à jour.');
  } catch (e) {
    console.error('Échec sync-viewer :', e.message);
    process.exit(1);
  }
}
