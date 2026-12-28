#!/usr/bin/env node
/**
 * Construction de l'APK debug TeslaMirror sans Gradle (outils du SDK Android uniquement) :
 *   aapt2 compile/link → javac (cœur + couche Android) → d8 → ajout de classes.dex →
 *   zipalign → signature apksigner (keystore debug créé au besoin) → vérification.
 *
 * Prérequis :
 *   - JDK 17 (JAVA_HOME, JDK_HOME ou D:\Android\jdk)
 *   - SDK Android avec platforms/android-35/android.jar et build-tools (ANDROID_SDK,
 *     ANDROID_HOME ou D:\Android\sdk)
 *   - page miroir web/viewer/ (index.html, viewer.js, viewer.css) embarquée dans assets/viewer/
 *
 * Sortie : android/build/out/TeslaMirror-0.2.0-debug.apk
 * Usage  : node android/build.mjs
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ANDROID_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(ANDROID_DIR, '..');
const APP_DIR = path.join(ANDROID_DIR, 'app');
const BUILD_DIR = path.join(ANDROID_DIR, 'build');
const OUT_DIR = path.join(BUILD_DIR, 'out');
const GEN_DIR = path.join(BUILD_DIR, 'gen');
const CLASSES_DIR = path.join(BUILD_DIR, 'classes');
const DEX_DIR = path.join(BUILD_DIR, 'dex');
const STAGE_DIR = path.join(BUILD_DIR, 'stage');
const VIEWER_DIR = path.join(ROOT, 'web', 'viewer');
const VIEWER_FILES = ['index.html', 'viewer.js', 'viewer.css'];
const VERSION_NAME = '0.2.0';
const VERSION_CODE = '2';
const MIN_SDK = '29';
const TARGET_SDK = '35';
const APK_NAME = `TeslaMirror-${VERSION_NAME}-debug.apk`;

function fail(message) {
  console.error('\n✘ ' + message);
  process.exit(1);
}

function findJdk() {
  const candidates = [process.env.JAVA_HOME, process.env.JDK_HOME, 'D:\\Android\\jdk'].filter(Boolean);
  for (const home of candidates) {
    const javac = path.join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac');
    if (fs.existsSync(javac)) return home;
  }
  fail('JDK introuvable (JAVA_HOME, JDK_HOME ou D:\\Android\\jdk).');
}

function findSdk() {
  const candidates = [process.env.ANDROID_SDK, process.env.ANDROID_HOME, 'D:\\Android\\sdk'].filter(Boolean);
  for (const sdk of candidates) {
    if (fs.existsSync(path.join(sdk, 'platforms'))) return sdk;
  }
  fail('SDK Android introuvable (ANDROID_SDK, ANDROID_HOME ou D:\\Android\\sdk).');
}

function findBuildTools(sdk) {
  const base = path.join(sdk, 'build-tools');
  if (!fs.existsSync(base)) fail('Dossier build-tools absent du SDK : ' + base);
  const dirs = fs.readdirSync(base).map((d) => path.join(base, d)).filter((d) => fs.statSync(d).isDirectory());
  const exe = process.platform === 'win32' ? 'aapt2.exe' : 'aapt2';
  const withTools = dirs.filter((d) => fs.existsSync(path.join(d, exe)));
  if (!withTools.length) fail('Aucun build-tools avec aapt2 dans ' + base);
  // Préfère la révision la plus élevée (source.properties : Pkg.Revision=35.0.0).
  const rev = (d) => {
    try {
      const props = fs.readFileSync(path.join(d, 'source.properties'), 'utf8');
      const m = props.match(/^Pkg\.Revision=(\d+(?:\.\d+)*)/m);
      return m ? parseFloat(m[1]) : 0;
    } catch { return 0; }
  };
  withTools.sort((a, b) => rev(b) - rev(a) || a.localeCompare(b));
  return withTools[0];
}

function findPlatformJar(sdk) {
  const platforms = path.join(sdk, 'platforms');
  const preferred = path.join(platforms, 'android-' + TARGET_SDK, 'android.jar');
  if (fs.existsSync(preferred)) return preferred;
  const dirs = fs.readdirSync(platforms).filter((d) => d.startsWith('android-'))
    .sort((a, b) => parseInt(b.slice(8), 10) - parseInt(a.slice(8), 10));
  for (const d of dirs) {
    const jar = path.join(platforms, d, 'android.jar');
    if (fs.existsSync(jar)) return jar;
  }
  fail('android.jar introuvable dans ' + platforms);
}

const JDK = findJdk();
const SDK = findSdk();
const BT = findBuildTools(SDK);
const ANDROID_JAR = findPlatformJar(SDK);
const ENV = { ...process.env, JAVA_HOME: JDK, ANDROID_HOME: SDK, ANDROID_SDK_ROOT: SDK };
const exe = (name) => path.join(BT, name + (process.platform === 'win32' ? '.exe' : ''));
const jdkExe = (name) => path.join(JDK, 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
const isWin = process.platform === 'win32';

function quoteWin(s) {
  s = String(s);
  return /[\s"&|<>^()]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function run(tool, args, opts = {}) {
  let res;
  if (isWin && /\.(bat|cmd)$/i.test(tool)) {
    const line = [quoteWin(tool), ...args.map(quoteWin)].join(' ');
    res = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + line + '"'], {
      windowsVerbatimArguments: true, encoding: 'utf8', env: ENV, ...opts,
    });
  } else {
    res = spawnSync(tool, args, { encoding: 'utf8', env: ENV, ...opts });
  }
  if (res.error) fail(`Échec de lancement de ${path.basename(tool)} : ${res.error.message}`);
  if (res.status !== 0) {
    const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    fail(`${path.basename(tool)} a échoué (code ${res.status}) :\n${out}`);
  }
  return res;
}

function listFiles(dir, ext, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) listFiles(p, ext, out);
    else if (p.endsWith(ext)) out.push(p);
  }
  return out;
}

function step(n, label) {
  console.log(`\n[${n}] ${label}`);
}

const t0 = Date.now();
console.log('TeslaMirror — construction APK debug (sans Gradle)');
console.log('  JDK          : ' + JDK);
console.log('  SDK          : ' + SDK);
console.log('  Build-tools  : ' + BT);

step(1, 'Préparation des dossiers et des assets web (web/viewer → assets/viewer)');
for (const d of [OUT_DIR, GEN_DIR, CLASSES_DIR, DEX_DIR, STAGE_DIR]) {
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d, { recursive: true });
}
// Les assets sont ajoutés à l'APK avec des chemins à « / » (l'option -A d'aapt2 sous
// Windows écrit des « \ » dans le zip, qu'AssetManager ne sait pas ouvrir).
fs.mkdirSync(path.join(STAGE_DIR, 'assets', 'viewer'), { recursive: true });
for (const f of VIEWER_FILES) {
  const src = path.join(VIEWER_DIR, f);
  if (!fs.existsSync(src)) fail('Fichier de la page miroir manquant : ' + src);
  fs.copyFileSync(src, path.join(STAGE_DIR, 'assets', 'viewer', f));
}
console.log('  assets/viewer : ' + VIEWER_FILES.join(', '));

step(2, 'aapt2 compile (ressources)');
const resZip = path.join(BUILD_DIR, 'res.zip');
fs.rmSync(resZip, { force: true });
run(exe('aapt2'), ['compile', '--dir', path.join(APP_DIR, 'res'), '-o', resZip]);

step(3, 'aapt2 link (manifeste, ressources, assets, R.java)');
const unsignedApk = path.join(BUILD_DIR, 'unsigned.apk');
fs.rmSync(unsignedApk, { force: true });
run(exe('aapt2'), [
  'link',
  '-o', unsignedApk,
  '-I', ANDROID_JAR,
  '--manifest', path.join(APP_DIR, 'AndroidManifest.xml'),
  '-R', resZip,
  '--java', GEN_DIR,
  '--min-sdk-version', MIN_SDK,
  '--target-sdk-version', TARGET_SDK,
  '--version-code', VERSION_CODE,
  '--version-name', VERSION_NAME,
  '--auto-add-overlay',
]);

step(4, 'javac (cœur + couche Android, source/target 8, android.jar)');
const javaSources = [
  ...listFiles(path.join(APP_DIR, 'src'), '.java'),
  ...listFiles(GEN_DIR, '.java'),
];
if (!javaSources.length) fail('Aucune source Java trouvée.');
const sourcesFile = path.join(BUILD_DIR, 'sources.txt');
fs.writeFileSync(sourcesFile, javaSources.map((f) => `"${f.replace(/\\/g, '/')}"`).join('\n'), 'utf8');
const javac = run(jdkExe('javac'), [
  '-encoding', 'UTF-8',
  '-source', '8', '-target', '8',
  '-Xlint:-options',
  '-bootclasspath', ANDROID_JAR,
  '-classpath', ANDROID_JAR,
  '-d', CLASSES_DIR,
  '@' + sourcesFile,
]);
if (javac.stderr && /warning: \[options\]/.test(javac.stderr) === false && javac.stderr.trim()) {
  // Les avertissements restants sont affichés sans faire échouer la compilation.
  console.log(javac.stderr.trim().split('\n').slice(0, 12).map((l) => '  ' + l).join('\n'));
}
const classCount = listFiles(CLASSES_DIR, '.class').length;
console.log(`  ${javaSources.length} fichiers Java → ${classCount} classes`);

step(5, 'd8 (dex, min-api ' + MIN_SDK + ')');
const classesJar = path.join(BUILD_DIR, 'classes.jar');
fs.rmSync(classesJar, { force: true });
run(jdkExe('jar'), ['cf', classesJar, '-C', CLASSES_DIR, '.']);
run(path.join(BT, 'd8.bat'), [
  '--lib', ANDROID_JAR,
  '--min-api', MIN_SDK,
  '--output', DEX_DIR,
  classesJar,
]);
if (!fs.existsSync(path.join(DEX_DIR, 'classes.dex'))) fail('classes.dex non produit par d8.');
console.log('  classes.dex : ' + fs.statSync(path.join(DEX_DIR, 'classes.dex')).size + ' octets');

step(6, 'Ajout de classes.dex et des assets à l\'APK (chemins à « / »)');
const appApk = path.join(BUILD_DIR, 'app-unsigned.apk');
fs.copyFileSync(unsignedApk, appApk);
fs.copyFileSync(path.join(DEX_DIR, 'classes.dex'), path.join(STAGE_DIR, 'classes.dex'));
const stageEntries = ['classes.dex', ...VIEWER_FILES.map((f) => 'assets/viewer/' + f)];
run(jdkExe('jar'), ['uf', appApk, ...stageEntries], { cwd: STAGE_DIR });

step(7, 'zipalign (4 octets)');
const alignedApk = path.join(BUILD_DIR, 'app-aligned.apk');
fs.rmSync(alignedApk, { force: true });
run(exe('zipalign'), ['-f', '4', appApk, alignedApk]);

step(8, 'Signature apksigner (keystore debug)');
const keystore = path.join(BUILD_DIR, 'debug.keystore');
if (!fs.existsSync(keystore)) {
  run(jdkExe('keytool'), [
    '-genkeypair', '-v',
    '-keystore', keystore,
    '-storepass', 'android', '-keypass', 'android',
    '-alias', 'androiddebugkey',
    '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000',
    '-dname', 'CN=Android Debug,O=Android,C=US',
  ]);
  console.log('  keystore debug créé : ' + keystore);
} else {
  console.log('  keystore debug existant : ' + keystore);
}
const finalApk = path.join(OUT_DIR, APK_NAME);
run(path.join(BT, 'apksigner.bat'), [
  'sign',
  '--ks', keystore,
  '--ks-key-alias', 'androiddebugkey',
  '--ks-pass', 'pass:android',
  '--key-pass', 'pass:android',
  '--out', finalApk,
  alignedApk,
]);

step(9, 'Vérifications (signature, badging, contenu)');
const verify = run(path.join(BT, 'apksigner.bat'), ['verify', '--verbose', '--print-certs', finalApk]);
const verified = (verify.stdout || '').split('\n').filter((l) => /Verifies|Verified using|Signer #1 certificate DN/.test(l));
for (const l of verified) console.log('  ' + l.trim());
if (!/Verifies/.test(verify.stdout || '')) fail('apksigner verify : signature non vérifiée.');
const badging = run(exe('aapt2'), ['dump', 'badging', finalApk]);
const interesting = (badging.stdout || '').split('\n').filter((l) =>
  /^package:|^minSdkVersion:|^sdkVersion:|^targetSdkVersion:|^application-label:|^launchable-activity:|uses-permission:/.test(l));
for (const l of interesting) console.log('  ' + l.trim());
const entries = run(jdkExe('jar'), ['tf', finalApk]).stdout.split(/\r?\n/);
const needed = ['classes.dex', 'AndroidManifest.xml', 'resources.arsc', 'assets/viewer/index.html', 'assets/viewer/viewer.js', 'assets/viewer/viewer.css'];
for (const n of needed) {
  if (!entries.includes(n)) fail('Entrée absente de l\'APK : ' + n);
}
console.log('  contenu vérifié : ' + needed.join(', '));

const size = fs.statSync(finalApk).size;
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(finalApk)).digest('hex').toUpperCase();
console.log(`\n✔ APK produit : ${finalApk}`);
console.log(`  Taille : ${(size / 1024).toFixed(1)} Ko — durée ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(`  SHA-256 : ${sha256}`);
console.log(`  Version ${VERSION_NAME} (${VERSION_CODE}), minSdk ${MIN_SDK}, targetSdk ${TARGET_SDK}`);
