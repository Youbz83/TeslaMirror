#!/usr/bin/env node
/**
 * Vérification complète du Lot 1 Android :
 *   1. compilation du cœur Java pur (com.teslamirror.core, sans import Android) ;
 *   2. tests JVM du cœur et du serveur embarqué (RunTests : Json, Token, Protocol, Session,
 *      Profiles, Fmp4Muxer, HTTP/WebSocket) ;
 *   3. construction de l'APK debug (android/build.mjs) + vérification de signature et de contenu.
 *
 * Prérequis : JDK 17, SDK Android (android-35 + build-tools), Node ≥ 20.
 * Usage : node android/test/run-tests.mjs [--skip-apk]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ANDROID_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(ANDROID_DIR, '..');
const APP_SRC = path.join(ANDROID_DIR, 'app', 'src');
const CORE_SRC = path.join(APP_SRC, 'com', 'teslamirror', 'core');
const TEST_SRC = path.join(ANDROID_DIR, 'test', 'com', 'teslamirror', 'test');
const CORE_CLASSES = path.join(ANDROID_DIR, 'build', 'core-classes');
const TEST_CLASSES = path.join(ANDROID_DIR, 'build', 'core-test-classes');
const SKIP_APK = process.argv.includes('--skip-apk');

function findJdk() {
  for (const home of [process.env.JAVA_HOME, process.env.JDK_HOME, 'D:\\Android\\jdk'].filter(Boolean)) {
    if (fs.existsSync(path.join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac'))) return home;
  }
  throw new Error('JDK introuvable (JAVA_HOME, JDK_HOME ou D:\\Android\\jdk).');
}
const JDK = findJdk();
const jdkExe = (name) => path.join(JDK, 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
const ENV = { ...process.env, JAVA_HOME: JDK };

function run(exe, args, opts = {}) {
  const res = spawnSync(exe, args, { encoding: 'utf8', env: ENV, ...opts });
  if (res.error) throw res.error;
  return res;
}

function fail(message) {
  console.error('\n✘ ' + message);
  process.exit(1);
}

const t0 = Date.now();
console.log('TeslaMirror — tests JVM du cœur Android');

// 0) Le cœur métier ne doit dépendre d'aucune classe Android (testable sur JVM).
const coreSources = fs.readdirSync(CORE_SRC).filter((f) => f.endsWith('.java')).map((f) => path.join(CORE_SRC, f));
const androidImports = coreSources.filter((f) => /^\s*import\s+android\./m.test(fs.readFileSync(f, 'utf8')));
if (androidImports.length) fail('Le cœur importe des classes Android : ' + androidImports.map((f) => path.basename(f)).join(', '));
console.log(`  cœur Java pur : ${coreSources.length} fichiers, aucun import Android`);

// 1) Compilation du cœur puis des tests.
for (const dir of [CORE_CLASSES, TEST_CLASSES]) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}
const testSources = fs.readdirSync(TEST_SRC).filter((f) => f.endsWith('.java')).map((f) => path.join(TEST_SRC, f));
let r = run(jdkExe('javac'), ['-encoding', 'UTF-8', '-d', CORE_CLASSES, ...coreSources]);
if (r.status !== 0) fail('javac (cœur) :\n' + r.stderr);
r = run(jdkExe('javac'), ['-encoding', 'UTF-8', '-cp', CORE_CLASSES, '-d', TEST_CLASSES, ...testSources]);
if (r.status !== 0) fail('javac (tests) :\n' + r.stderr);
console.log(`  compilation OK : ${coreSources.length} sources cœur, ${testSources.length} sources de test`);

// 2) Exécution des tests (depuis la racine pour retrouver web/viewer/).
r = run(jdkExe('java'), ['-Dfile.encoding=UTF-8', '-cp', `${CORE_CLASSES}${path.delimiter}${TEST_CLASSES}`, 'com.teslamirror.test.RunTests'], { cwd: ROOT });
const testOut = (r.stdout || '') + (r.stderr || '');
const logFile = path.join(ANDROID_DIR, 'build', 'tests-core.log');
fs.mkdirSync(path.dirname(logFile), { recursive: true });
fs.writeFileSync(logFile, testOut, 'utf8');
const summary = testOut.split(/\r?\n/).filter((l) => /^Tests JVM|^\s*FAIL|^\s+attendu=/.test(l));
for (const l of summary.slice(0, 40)) console.log('  ' + l.trim());
if (r.status !== 0) fail('Tests JVM en échec (voir android/build/tests-core.log).');
console.log(`  journal complet : ${path.relative(ROOT, logFile)}`);

// 3) APK debug + signature.
if (!SKIP_APK) {
  console.log('\nConstruction de l\'APK debug et vérification…');
  r = run(process.execPath, [path.join(ANDROID_DIR, 'build.mjs')], { cwd: ROOT });
  if (r.status !== 0) fail('build.mjs a échoué :\n' + (r.stdout || '') + (r.stderr || ''));
  const apkPath = path.join(ANDROID_DIR, 'build', 'out', 'TeslaMirror-0.2.0-debug.apk');
  if (!fs.existsSync(apkPath)) fail('APK introuvable : ' + apkPath);
  const buildLog = path.join(ANDROID_DIR, 'build', 'build.log');
  fs.writeFileSync(buildLog, r.stdout || '', 'utf8');
  const lastLines = (r.stdout || '').split(/\r?\n/).filter((l) => /✔|Taille|SHA-256|Version|Verifies|Verified using v3|package:|minSdkVersion|targetSdkVersion|contenu vérifié/.test(l));
  for (const l of lastLines) console.log('  ' + l.trim());
  console.log(`  journal de build : ${path.relative(ROOT, buildLog)}`);
} else {
  console.log('\n  (--skip-apk : construction de l\'APK ignorée)');
}

console.log(`\n✔ Tout est vert — ${((Date.now() - t0) / 1000).toFixed(1)} s`);
