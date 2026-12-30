#!/usr/bin/env node
// Vérifications locales du Lot 3 iOS, exécutables sans Mac ni Xcode :
//   - la page miroir embarquée dans l'extension est identique à web/viewer/ ;
//   - les plist / entitlements / project.yml / workflow sont cohérents ;
//   - les sources Swift respectent les invariants du mode miroir seul (contrôle coupé,
//     ReplayKit + VideoToolbox + serveur embarqué, pas de CIContext dans l'extension) ;
//   - équilibre grossier des délimiteurs Swift (les vrais tests de comportement sont les
//     XCTest de ios/Tests/, exécutés par .github/workflows/ios.yml sur un runner macOS).
//   node ios/test/run-tests.mjs
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const iosDir = join(here, '..');
const root = join(iosDir, '..');

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) {
    passed++;
  } else {
    failures.push(detail ? `${name} — ${detail}` : name);
  }
}
function read(relPath) {
  return readFileSync(join(iosDir, relPath), 'utf8');
}
function sha(buf) {
  return createHash('sha256').update(buf).digest('hex');
}
function walk(dir, ext, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, ext, out);
    else if (extname(name) === ext) out.push(p);
  }
  return out;
}

/* ---------------- 1. Page miroir embarquée ---------------- */
const viewerFiles = ['index.html', 'viewer.js', 'viewer.css'];
for (const name of viewerFiles) {
  const src = join(root, 'web', 'viewer', name);
  const dst = join(iosDir, 'Extension', 'Resources', 'viewer', name);
  check(`viewer/${name} présent dans web/viewer`, existsSync(src));
  check(`viewer/${name} présent dans l'extension`, existsSync(dst));
  if (existsSync(src) && existsSync(dst)) {
    check(`viewer/${name} identique à web/viewer (sync-viewer.mjs)`, sha(readFileSync(src)) === sha(readFileSync(dst)),
      'lancer node ios/sync-viewer.mjs');
  }
}
const html = read('Extension/Resources/viewer/index.html');
check('index.html sans ressource externe', !/(src|href)\s*=\s*["']https?:/i.test(html));
const viewerJs = read('Extension/Resources/viewer/viewer.js');
check('viewer.js sans URL externe', !/https?:\/\/(?!www\.w3\.org)/.test(viewerJs.replace(/\/\/[^\n]*/g, '')));
check('viewer : bouton Pivoter + libellé de rotation', html.includes('id="btn-rotate"') && html.includes('id="rotate-label"'));
check('viewer : rotation locale par pas de 90° et rotation inversée pour le tactile',
  viewerJs.includes('S.rotation = (userRotationDeg() + 90) % 360') &&
  viewerJs.includes("'translate(-50%, -50%) rotate(' + r + 'deg)'") &&
  viewerJs.includes('if (rdeg === 90) return { x: sy, y: 1 - sx, inside: inside };') &&
  viewerJs.includes('if (rdeg === 270) return { x: 1 - sy, y: sx, inside: inside };'));
check('viewer : demi-tour automatique (180°) en paysage, cumulé avec le bouton Pivoter',
  viewerJs.includes('function isLandscapeVideo()') &&
  viewerJs.includes('video.videoWidth > video.videoHeight') &&
  viewerJs.includes('return isLandscapeVideo() ? (base + 180) % 360 : base;') &&
  viewerJs.includes('if (rdeg === 180) return { x: 1 - sx, y: 1 - sy, inside: inside };'));
check('viewer : remise à zéro du compteur d’images au nouveau MSE (anti-boucle « flux figé »)',
  viewerJs.includes('S.metrics.frames = 0;\n    S.metrics.fps = 0;\n    S.fpsWin = { t: 0, n: 0 };') &&
  viewerJs.includes('if (f < S.metrics.frames) {') &&
  viewerJs.includes('S.lastProgressAt = Date.now();\n    const gen = S.mse.gen;'));

/* ---------------- 2. Fichiers attendus ---------------- */
const required = [
  'project.yml',
  'README.md',
  'sync-viewer.mjs',
  'Shared/Token.swift', 'Shared/Protocol.swift', 'Shared/Profiles.swift', 'Shared/AppConfig.swift', 'Shared/HotspotIp.swift',
  'App/TeslaMirrorApp.swift', 'App/ContentView.swift', 'App/MirrorViewModel.swift', 'App/BroadcastPickerView.swift',
  'App/LocalNetworkPermission.swift', 'App/Info.plist', 'App/TeslaMirror.entitlements', 'App/NoEntitlements.entitlements',
  'Extension/SampleHandler.swift', 'Extension/MirrorEngine.swift', 'Extension/ScreenEncoder.swift', 'Extension/Info.plist',
  'Extension/TeslaMirrorBroadcast.entitlements',
  'Extension/Core/Json.swift', 'Extension/Core/Fmp4Muxer.swift', 'Extension/Core/Session.swift',
  'Extension/Core/Socket.swift', 'Extension/Core/WsConnection.swift', 'Extension/Core/LocalServer.swift',
  'Tests/Info.plist', 'Tests/MirrorCoreTests.swift',
];
for (const rel of required) {
  check(`fichier ${rel}`, existsSync(join(iosDir, rel)));
}
check('workflow .github/workflows/ios.yml', existsSync(join(root, '.github', 'workflows', 'ios.yml')));

/* ---------------- 3. Plists ---------------- */
function checkPlist(rel, opts = {}) {
  if (!existsSync(join(iosDir, rel))) return '';
  const txt = read(rel);
  check(`${rel} : XML plist`, txt.startsWith('<?xml') && txt.includes('<plist version="1.0">') && txt.trim().endsWith('</plist>'));
  const openDict = (txt.match(/<dict>/g) || []).length;
  const closeDict = (txt.match(/<\/dict>/g) || []).length;
  const openArr = (txt.match(/<array>/g) || []).length;
  const closeArr = (txt.match(/<\/array>/g) || []).length;
  check(`${rel} : balises dict équilibrées`, openDict === closeDict, `${openDict} vs ${closeDict}`);
  check(`${rel} : balises array équilibrées`, openArr === closeArr, `${openArr} vs ${closeArr}`);
  for (const needle of opts.contains || []) {
    check(`${rel} : contient ${needle}`, txt.includes(needle));
  }
  for (const needle of opts.notContains || []) {
    check(`${rel} : ne contient pas ${needle}`, !txt.includes(needle));
  }
  return txt;
}
const appPlist = checkPlist('App/Info.plist', {
  contains: ['NSLocalNetworkUsageDescription', '$(PRODUCT_BUNDLE_IDENTIFIER)', 'UILaunchScreen'],
});
check('App/Info.plist : pas de clé NSExtension', !appPlist.includes('NSExtension'));
const extPlist = checkPlist('Extension/Info.plist', {
  contains: [
    'com.apple.broadcast-services-upload',
    '$(PRODUCT_MODULE_NAME).SampleHandler',
    'RPBroadcastProcessModeSampleBuffer',
    'NSLocalNetworkUsageDescription',
  ],
});
check('Extension/Info.plist : identifiant de bundle par variable', extPlist.includes('$(PRODUCT_BUNDLE_IDENTIFIER)'));
check('Extension/Info.plist : package XPC!', extPlist.includes('<string>XPC!</string>'));
const appEnt = checkPlist('App/TeslaMirror.entitlements', { contains: ['com.apple.security.application-groups', 'group.com.teslamirror.ios'] });
const extEnt = checkPlist('Extension/TeslaMirrorBroadcast.entitlements', { contains: ['com.apple.security.application-groups', 'group.com.teslamirror.ios'] });
check('entitlements App et extension identiques (même App Group)', appEnt === extEnt);
checkPlist('App/NoEntitlements.entitlements', { notContains: ['application-groups'] });
checkPlist('Tests/Info.plist', { contains: ['BNDL'] });

/* ---------------- 4. project.yml ---------------- */
const proj = read('project.yml');
for (const needle of [
  'name: TeslaMirror',
  'TeslaMirror:', 'TeslaMirrorBroadcast:', 'TeslaMirrorTests:',
  'type: application', 'type: app-extension', 'type: bundle.unit-test',
  'PRODUCT_BUNDLE_IDENTIFIER: com.teslamirror.ios',
  'PRODUCT_BUNDLE_IDENTIFIER: com.teslamirror.ios.broadcast',
  'INFOPLIST_FILE: App/Info.plist', 'INFOPLIST_FILE: Extension/Info.plist',
  'CODE_SIGN_ENTITLEMENTS: App/TeslaMirror.entitlements',
  'CODE_SIGN_ENTITLEMENTS: Extension/TeslaMirrorBroadcast.entitlements',
  'ReleaseFree:', 'App/NoEntitlements.entitlements',
  'path: Extension/Resources/viewer', 'type: folder',
  'embed: true', 'schemes:', 'TeslaMirrorTests: [test]',
  'path: Shared', 'Shared', 'Extension/Core', 'Tests',
]) {
  check(`project.yml contient « ${needle} »`, proj.includes(needle));
}
for (const rel of [
  'App/Info.plist', 'Extension/Info.plist', 'App/TeslaMirror.entitlements', 'Extension/TeslaMirrorBroadcast.entitlements',
  'App/NoEntitlements.entitlements', 'Tests/Info.plist', 'App', 'Shared', 'Extension', 'Extension/Core',
  'Extension/Resources/viewer', 'Extension/Resources/viewer/index.html', 'Tests',
]) {
  check(`project.yml : chemin ${rel} existe`, existsSync(join(iosDir, rel)));
}
const configsBlock = proj.match(/configs:\n((?:  \w+: \w+\n)+)/);
check('project.yml : configurations Debug / Release / ReleaseFree', !!configsBlock &&
  configsBlock[1].includes('Debug: debug') && configsBlock[1].includes('Release: release') && configsBlock[1].includes('ReleaseFree: release'));
check('project.yml : ReleaseFree sans App Group (NoEntitlements) pour l\'app et l\'extension',
  (proj.match(/CODE_SIGN_ENTITLEMENTS: App\/NoEntitlements\.entitlements/g) || []).length === 2);

/* ---------------- 5. Sources Swift : invariants ---------------- */
const swifts = [...walk(join(iosDir, 'Shared'), '.swift'), ...walk(join(iosDir, 'App'), '.swift'),
  ...walk(join(iosDir, 'Extension'), '.swift'), ...walk(join(iosDir, 'Tests'), '.swift')];
check('sources Swift trouvées', swifts.length >= 20, `${swifts.length} fichiers`);
for (const file of swifts) {
  const src = readFileSync(file, 'utf8');
  const rel = relative(iosDir, file).replace(/\\/g, '/');
  check(`${rel} non vide`, src.trim().length > 50);
  for (const [open, close, label] of [['{', '}', 'accolades'], ['(', ')', 'parenthèses'], ['[', ']', 'crochets']]) {
    const a = src.split(open).length - 1;
    const b = src.split(close).length - 1;
    check(`${rel} : ${label} équilibrées`, a === b, `${a} ${open} vs ${b} ${close}`);
  }
  check(`${rel} : fins de ligne LF (pas de CRLF)`, !src.includes('\r'), 'fichier avec CRLF');
}

const shared = ['Token.swift', 'Protocol.swift', 'Profiles.swift', 'AppConfig.swift', 'HotspotIp.swift']
  .map((f) => read(`Shared/${f}`)).join('\n');
check('Shared : App Group group.com.teslamirror.ios', shared.includes('"group.com.teslamirror.ios"'));
check('Shared : jeton dérivé déterministe (repli sans App Group)', shared.includes('static func derived(fromSeed'));
check('Shared : jeton normalise le préfixe /private', shared.includes('hasPrefix("/private/")'));
check('Shared : 6 caractères sans I, L, O, 0, 1', shared.includes('"ABCDEFGHJKMNPQRSTUVWXYZ23456789"') && shared.includes('static let length = 6'));
check('Shared : profils eco / balanced / quality', shared.includes('["eco", "balanced", "quality"]'));
check('Shared : AppConfig accepte l\'URL de repli (getifaddrs)', shared.includes('getifaddrs'));
check('Shared : AppConfig n\'utilise pas de chemin en dur', !shared.includes('/Users/') && !shared.includes('C:\\'));
check('Shared : protocole refuse un booléen numérique', shared.includes('CFBooleanGetTypeID'));

const sample = read('Extension/SampleHandler.swift');
check('SampleHandler : sous-classe RPBroadcastSampleHandler', /final class SampleHandler\s*:\s*RPBroadcastSampleHandler/.test(sample));
for (const m of ['broadcastStarted(withSetupInfo', 'broadcastPaused()', 'broadcastResumed()', 'broadcastFinished()',
  'processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType)']) {
  check(`SampleHandler : ${m}`, sample.includes(m) && sample.includes('override func ' + m));
}
check('SampleHandler : audio ignoré', sample.includes('guard sampleBufferType == .video'));
check('SampleHandler : fin sur erreur de démarrage', sample.includes('finishBroadcastWithError'));

const engine = read('Extension/MirrorEngine.swift');
check('MirrorEngine : Session en miroir seul (controlAvailable: false)', engine.includes('controlAvailable: false'));
check('MirrorEngine : jamais controlAvailable: true', !/controlAvailable\s*:\s*true/.test(engine));
check('MirrorEngine : ports de repli 8770 puis éphémère', engine.includes('8770') && engine.includes('candidates.append(0)'));
check('MirrorEngine : profil changé → encodeur + config', engine.includes('AppConfig.saveProfile(name)') && engine.includes('encoder.setProfile(name)'));
check('MirrorEngine : nouveau spectateur → redémarrage timeline', engine.includes('encoder.requestStreamRestart()'));
check('MirrorEngine : format → session.updateVideoFormat', engine.includes('session.updateVideoFormat(init:'));
check('MirrorEngine : fragments → session.pushFragment', engine.includes('session.pushFragment(fragment'));
check('MirrorEngine : assets viewer/ + repli racine', engine.includes('subdirectory: "viewer"') && engine.includes('Bundle.main.url(forResource: name, withExtension: nil)'));
check('MirrorEngine : arrêt libère serveur + encodeur + session', engine.includes('encoder.stop()') && engine.includes('session.shutdown()') && engine.includes('server.stop()'));

const encoder = read('Extension/ScreenEncoder.swift');
for (const needle of [
  'VTCompressionSessionCreate', 'VTCompressionSessionEncodeFrame', 'VTCompressionSessionPrepareToEncodeFrames',
  'VTCompressionSessionInvalidate', 'kCMVideoCodecType_H264', 'kVTCompressionPropertyKey_RealTime',
  'kVTCompressionPropertyKey_AllowFrameReordering', 'kVTCompressionPropertyKey_ProfileLevel',
  'kVTProfileLevel_H264_Main_AutoLevel', 'kVTCompressionPropertyKey_MaxKeyFrameInterval',
  'kVTCompressionPropertyKey_AverageBitRate', 'kVTCompressionPropertyKey_DataRateLimits',
  'kVTEncodeFrameOptionKey_ForceKeyFrame', 'kVTCompressionPropertyKey_ExpectedFrameRate',
  'CMVideoFormatDescriptionGetH264ParameterSetAtIndex', 'CMBlockBufferCopyDataBytes',
  'CMGetAttachment', 'RPVideoSampleOrientationKey',
  'kCVPixelFormatType_32BGRA', 'kCVPixelBufferPoolAllocationThresholdKey',
  'VTPixelTransferSessionCreate', 'CVPixelBufferPoolCreatePixelBuffer', 'CGContext(',
]) {
  check(`ScreenEncoder : ${needle}`, encoder.includes(needle));
}
check('ScreenEncoder : aucun CIContext (mémoire extension)', !encoder.includes('CIContext'));
check('ScreenEncoder : aucun UIImage/UIKit dans l\'extension', !/import UIKit/.test(encoder) && !encoder.includes('UIImage'));
check('ScreenEncoder : génération anti-images en vol après changement de format',
  encoder.includes('sourceFrameRefcon') && encoder.includes('guard gen == UInt(generation)'));
check('ScreenEncoder : pool borné à 2 images', encoder.includes('kCVPixelBufferPoolAllocationThresholdKey as String: 2') ||
  /AllocationThresholdKey as String:\s*2/.test(encoder));
check('ScreenEncoder : timeline repart de zéro (resetTimeline + awaitingKeyframe)',
  encoder.includes('muxer.resetTimeline()') && encoder.includes('awaitingKeyframe') && encoder.includes('ptsBaseUs'));
check('ScreenEncoder : profil appliqué à chaque image via Profiles.forProfile',
  encoder.includes('Profiles.forProfile(snapshotProfile(), screenW:'));
check('ScreenEncoder : rotation 6 → -π/2, 8 → +π/2, 3 → π',
  encoder.includes('case 6: ctx.rotate(by: -CGFloat.pi / 2.0)') && encoder.includes('case 8: ctx.rotate(by: CGFloat.pi / 2.0)') &&
  encoder.includes('case 3: ctx.rotate(by: CGFloat.pi)'));
check('ScreenEncoder : orientation ReplayKit lue sur le CMSampleBuffer (CMGetAttachment, pas les attachments par échantillon)',
  encoder.includes('CMGetAttachment(sb, key: RPVideoSampleOrientationKey as CFString') &&
  !encoder.includes('dict[RPVideoSampleOrientationKey]'));
check('ScreenEncoder : SPS/PPS préfixés d\'un start code Annex-B',
  encoder.includes('let sc: [UInt8] = [0, 0, 0, 1]') && encoder.includes('muxer.setCodecConfig([sc + sets[0], sc + sets[1]])'));
check('ScreenEncoder : erreur VT → journal + requête image clé', encoder.includes('requestKeyframe()') && encoder.includes('reportFailure('));

const picker = read('App/BroadcastPickerView.swift');
check('BroadcastPickerView : RPSystemBroadcastPickerView', picker.includes('RPSystemBroadcastPickerView'));
check('BroadcastPickerView : preferredExtension', picker.includes('view.preferredExtension = preferredExtension'));
check('BroadcastPickerView : sans bouton micro', picker.includes('showsMicrophoneButton = false'));
const content = read('App/ContentView.swift');
const appIdMatch = proj.match(/PRODUCT_BUNDLE_IDENTIFIER:\s*(com\.teslamirror\.ios)\s*\n/);
const extIdMatch = proj.match(/PRODUCT_BUNDLE_IDENTIFIER:\s*(com\.teslamirror\.ios\.broadcast)\s*\n/);
check('identifiants de bundle app / extension', !!appIdMatch && !!extIdMatch);
if (appIdMatch && extIdMatch) {
  check('extension id = app id + .broadcast (cohérent avec ContentView)', extIdMatch[1] === appIdMatch[1] + '.broadcast' && content.includes('+ ".broadcast"'));
}
for (const needle of ['BroadcastPickerView(preferredExtension:', 'LocalNetworkPermission.requestIfNeeded()', 'model.refreshNetwork()',
  'Miroir seul', 'Pas d\'audio', '20 min', 'Économie', 'Équilibré', 'Qualité']) {
  check(`ContentView : ${needle}`, content.includes(needle));
}
const app = read('App/TeslaMirrorApp.swift');
check('App : point d\'entrée SwiftUI @main', app.includes('@main') && app.includes('WindowGroup'));
const perm = read('App/LocalNetworkPermission.swift');
check('LocalNetworkPermission : diffusion UDP broadcast (SO_BROADCAST, 255.255.255.255)',
  perm.includes('SO_BROADCAST') && perm.includes('0xFFFF_FFFF'));
const model = read('App/MirrorViewModel.swift');
check('MirrorViewModel : URL http://<ip>:<port>/t/<jeton>/', model.includes('"http://\\(ip):\\(effectivePort)/t/\\(token)/"'));
check('MirrorViewModel : port actif si diffusion en cours', model.includes('runningPort ?? port'));

/* ---------------- 6. Cœur : pas d'API UIKit/AVFoundation dans Extension/Core + Shared ---------------- */
for (const file of [...walk(join(iosDir, 'Extension', 'Core'), '.swift'), ...walk(join(iosDir, 'Shared'), '.swift')]) {
  const src = readFileSync(file, 'utf8');
  const rel = relative(iosDir, file).replace(/\\/g, '/');
  check(`${rel} : pas d'import UIKit/SwiftUI/ReplayKit/VideoToolbox`, !/^import (UIKit|SwiftUI|ReplayKit|VideoToolbox|AVFoundation)/m.test(src));
}
check('LocalServer : CSP viewer identique à Android', read('Extension/Core/LocalServer.swift').includes(
  "\"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; \"\n    + \"media-src 'self' blob:; connect-src 'self' ws: wss:; base-uri 'none'; \"\n    + \"form-action 'none'; frame-ancestors 'none'\""));
const session = read('Extension/Core/Session.swift');
check('Session : contrôle jamais activé (private let control = false)', session.includes('private let control = false'));
check('LocalServer : start() répété renvoie actualPort (SocketFd n\'a pas de membre port)',
  !/l\.port\b/.test(read('Extension/Core/LocalServer.swift')) && read('Extension/Core/LocalServer.swift').includes('let p = actualPort'));
check('Session : profils, états, ping/pong, refus contrôle', session.includes('case "profile":') && session.includes('case "ping":') && session.includes('denyControl(h)'));
const protocol = read('Shared/Protocol.swift');
check('Protocol : nombres JSON distingués des booléens via CFBoolean (pas de `v is Bool` sur NSNumber)',
  protocol.includes('return isBoolNumber(n) ? nil : n.doubleValue') && !protocol.includes('!(v is Bool)'));
check('Protocol : asBool refuse NSNumber non booléen', protocol.includes('return isBoolNumber(n) ? n.boolValue : nil'));
check('Json.bool : passe par ControlProtocol.asBool', read('Extension/Core/Json.swift').includes('ControlProtocol.asBool(m[key])'));
check('Tests Swift : tailles/octets AVCC du fragment cohérents avec Android (15 octets, longueur 4)',
  read('Tests/MirrorCoreTests.swift').includes('XCTAssertEqual(u32(frag1, 92), 15') &&
  read('Tests/MirrorCoreTests.swift').includes('hex("00000004") + hex("41990011")'));
const muxer = read('Extension/Core/Fmp4Muxer.swift');
check('Fmp4Muxer : timescale 90000', muxer.includes('static let timescale: Int64 = 90000'));
check('Fmp4Muxer : tfdt version 1 (64 bits)', muxer.includes('fullBox("tfdt", 1, 0, [u64b(ptsTicks)])'));
check('Fmp4Muxer : default-base-is-moof 0x020000', muxer.includes('fullBox("tfhd", 0, 0x020000'));
// Les outils binaires doivent être des fonctions de portée fichier : appelés sans qualificatif depuis
// les méthodes d'instance buildInit/buildAvcC/buildFragment, des membres `static` ne compilent pas.
check('Fmp4Muxer : outils binaires hors classe (private func box)',
  muxer.includes('\nprivate func box(') && !muxer.includes('static func box(') && !muxer.includes('static func fullBox('));
check('Fmp4Muxer : plus aucun appel non qualifié de membre statique dans les méthodes d\'instance',
  !/\n  private static func (matrix|u16b|u32b|u64b|ascii|zeros|concat)\b/.test(muxer));
check('ScreenEncoder : VTPixelTransferSessionTransferImage(from:to:)', read('Extension/ScreenEncoder.swift').includes('VTPixelTransferSessionTransferImage(ts, from: src, to: dst)'));
check('Tests Swift : références SHA-256 du muxeur Android',
  read('Tests/MirrorCoreTests.swift').includes('f50dd83571e960f02aade2869b13b292a5c3234d620fe58eb65f688e683dfbb7'));

/* ---------------- 7. Workflow GitHub Actions ---------------- */
const wfPath = join(root, '.github', 'workflows', 'ios.yml');
if (existsSync(wfPath)) {
  const wf = readFileSync(wfPath, 'utf8');
  for (const needle of [
    'runs-on: macos-26-intel', 'workflow_dispatch:', 'actions/checkout@v4', 'node ios/sync-viewer.mjs',
    'xcodegen generate --spec ios/project.yml', 'releases/latest/download/xcodegen.zip', 'xcodebuild test', '-scheme TeslaMirrorTests',
    'xcodebuild build', '-scheme TeslaMirror', '-configuration Release', '-sdk iphoneos',
    'CODE_SIGNING_ALLOWED=NO', 'TeslaMirror-unsigned.ipa', 'actions/upload-artifact@v4',
    'viewer/$f', 'PlugIns/TeslaMirrorBroadcast.appex',
  ]) {
    check(`workflow ios.yml : ${needle}`, wf.includes(needle));
  }
  check('workflow ios.yml : pas de secrets requis', !wf.includes('secrets.'));
  check('workflow ios.yml : pas de signature (pas de certificat)', !wf.includes('p12') && !wf.includes('match '));
}

/* ---------------- 8. Cohérence des versions ---------------- */
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const marketing = proj.match(/MARKETING_VERSION:\s*"([^"]+)"/);
check('MARKETING_VERSION iOS = version package.json', !!marketing && !!pkg.version && marketing[1] === pkg.version,
  `iOS ${marketing && marketing[1]} vs package ${pkg.version}`);
check('Session.version iOS = version package.json', session.includes(`static let version = "${pkg.version}"`));
check('README.md : mentionne l\'application iOS', fsRead(join(root, 'README.md')).toLowerCase().includes('ios'));

function fsRead(p) {
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}

/* ---------------- Résultat ---------------- */
console.log(`iOS — vérifications locales : ${passed} réussies, ${failures.length} échec(s)`);
if (failures.length) {
  for (const f of failures) console.log('  ÉCHEC : ' + f);
  process.exit(1);
}
