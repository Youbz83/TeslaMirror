# TeslaMirror

Miroir d'écran téléphone → navigateur Tesla, 100 % local via le partage de connexion du téléphone.
**Android** : miroir + contrôle du téléphone depuis l'écran Tesla. **iOS** : miroir seul.

- Spécification complète : [`SPEC.md`](SPEC.md)
- État actuel : **Lot 0 — sonde de compatibilité** (page web autonome + serveur de développement local), **Lot 1 côté web** — page miroir Tesla `web/viewer/` + simulateur « téléphone » Node, testés de bout en bout —, **Lot 1 côté Android** — APK debug (Java pur, sans Gradle) : capture `MediaProjection`, encodage H.264 `MediaCodec`, muxeur fMP4, serveur embarqué, service d'accessibilité et UI — et **Lot 3 côté iOS (miroir seul)** — projet Swift `ios/` (app + Broadcast Upload Extension ReplayKit/VideoToolbox, même muxeur fMP4 et même page miroir), compilé et testé par GitHub Actions sur runner macOS. Zéro dépendance npm. **L'APK n'a pas encore été exécuté sur un téléphone réel** (voir §3) et **le projet iOS n'a pas pu être compilé ici faute de Mac** (voir §4).

---

## 1. Lancer le serveur de la sonde (Lot 0)

Prérequis : [Node.js](https://nodejs.org) ≥ 20 (aucun `npm install` nécessaire).

```powershell
cd D:\Documents\OpenCode\TeslaMirror
npm start
# ou : node tools/server.mjs      (port personnalisé : $env:PORT=9000; npm start)
```

Le serveur écoute sur `0.0.0.0:8080` et affiche les URL accessibles, par exemple :

```
Sonde Tesla : http://192.168.1.30:8080/probe/     ← PC sur le Wi-Fi / hotspot
Sonde Tesla : http://localhost:8080/probe/
```

- Sur le PC : ouvrir `http://localhost:8080/probe/` pour voir la page et les résultats.
- Sur la **Tesla** : ouvrir l'URL du réseau (ex. `http://192.168.1.30:8080/probe/`) dans le navigateur de la voiture, **à l'arrêt**, quand la Tesla et le PC sont sur le même Wi-Fi (Wi-Fi de la maison pour le Lot 0, ou hotspot du téléphone si le PC y est connecté).

### Pare-feu Windows

Au premier démarrage, Windows peut demander d'autoriser Node.js : accepter pour les **réseaux privés**.
Sinon, dans un PowerShell administrateur :

```powershell
New-NetFirewallRule -DisplayName "TeslaMirror sonde (TCP 8080)" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private
```

Vérification rapide depuis un autre appareil du réseau : `http://<IP-du-PC>:8080/health` doit renvoyer `{"ok": true, ...}`.

---

## 2. Page miroir Tesla + simulateur « téléphone » (Lot 1 web)

Le **Lot 1 côté web** est prêt et se teste sans téléphone ni Tesla : un simulateur Node joue le rôle du téléphone (flux vidéo H.264 réel en fMP4 sur WebSocket, canal de contrôle, journal des gestes et des textes reçus).

```powershell
npm run sim                      # écoute sur 0.0.0.0:8080 et affiche l'URL http://<IP>:8080/t/<jeton>/
npm run sim -- --port 9000       # port personnalisé
npm run sim -- --control-off     # démarre contrôle désactivé (par défaut : autorisé, contrairement à la spec)
npm run sim -- --profile eco     # profil de départ (eco | balanced | quality)
```

- Ouvrir l'URL affichée : `http://localhost:8080/t/<jeton>/` sur le PC, ou l'URL réseau depuis la Tesla connectée au même Wi-Fi / hotspot. `/` redirige vers la session en cours ; `POST /t/<jeton>/debug/rotate` génère un nouveau jeton et invalide l'ancien (« Session expirée »).
- **Première visite** : écran d'accueil « Prêt à diffuser » et bouton **Démarrer le miroir**. Le jeton est ensuite mémorisé (`localStorage`, clé `teslamirror.autostart`) : recharger la page reprend le miroir sans clic (mesuré entre 0,6 et 1,1 s dans Firefox headless, cible ≤ 3 s).
- **Rails** : à gauche Retour / Accueil / Récents et bascule **Contrôle** ; à droite profil de qualité (Éco / Équilibré / Qualité), **Clavier**, **Plein écran**, **Diagnostic**. Après 4,5 s sans interaction avec les commandes, la barre et les rails s'effacent au profit de la vidéo ; un onglet sur chaque bord les réaffiche.
- **Tactile** : glisser un doigt (ou la souris) sur la vidéo → messages `pointer` ; poser deux doigts → messages `pinch` (échelle, angle, centroïde). Coordonnées normalisées [0,1] dans la zone vidéo réellement affichée (bandes noires exclues). Des points colorés suivent les doigts.
- **Clavier** : le bouton Clavier ouvre un champ de saisie en bas de l'écran ; le texte part en mode `replace` (~130 ms après la frappe), Entrée (clavier ou bouton « Entrée ») envoie `commit`, « Effacer » envoie un `replace` vide.
- **Diagnostic** : bouton Diagnostic ou appui long (~650 ms) sur le logo — état, transport MSE, résolution, images décodées, cadence, débit, avance du tampon, RTT, téléphone, profil, contrôle, sockets, reconnexions.
- **Un seul spectateur** : ouvrir un second onglet sur la même URL remplace le premier (code WebSocket `4001`) ; le premier affiche « Un autre écran a pris le relais » avec un bouton « Reprendre la main ».
- **Pause / coupure** : `POST /t/<jeton>/debug/pause {"paused":true}` → calque « Miroir en pause », reprise automatique à `false` ; `POST /t/<jeton>/debug/drop {"what":"signal"}` (ou `"control"`, `"all"`) → reconnexion automatique sans intervention ; `GET /t/<jeton>/debug/state?since=n` → état et journal des messages reçus.
- Le flux MSE rejoue en boucle le clip `web/probe/assets/sample-h264-baseline.mp4` (640×360, 30 i/s, H.264 Baseline `avc1.42C01E`) : segment d'init (773 octets) puis fragments `moof+mdat` d'une seconde (1 fragment/s par défaut, `--fragment-ms` pour accélérer), numéros de séquence et horodatages `tfdt` réécrits en continu.
- Bundle de la page : 1 HTML + 1 CSS + 1 JS, aucune ressource externe, **15,9 Ko gzip** au total (cible < 50 Ko).

Protocole et décisions : [`SPEC.md`](SPEC.md) §7.1 (endpoints, config JSON, flux MSE, code `4001`, limite 120 msg/s), §7.2 (messages, dont `profile`), §7.4 (simulateur et routes de débogage).

> Le transport MSE/WebSocket est celui du Lot 1 web ; le choix final WebRTC/MSE pour l'application Android dépendra du rapport de la sonde sur la Tesla. La page isole le transport dans `viewer.js` pour faciliter l'ajout ultérieur de WebRTC. Dans l'état actuel, l'application Android implémente **MSE/WebSocket H.264** (pas WebRTC).

---

## 3. Application Android (Lot 1 Android — MSE/WS, sans libwebrtc)

Le module Android (`android/`) est écrit en **Java pur + API framework** (aucune dépendance AndroidX/Compose, pas de Gradle). Le cœur métier (`com.teslamirror.core` : session, protocole §7.2, muxeur fMP4, serveur HTTP/WebSocket) est **sans aucun import Android** et testé sur JVM ; la couche Android (`com.teslamirror`) l'enveloppe : capture `MediaProjection` → `MediaCodec` H.264 → `VirtualDisplay`, service de premier plan `mediaProjection`, service d'accessibilité, interface programmatique. La page `web/viewer/` est embarquée dans les assets de l'APK (`assets/viewer/`).

### Prérequis de build

| Outil | Emplacement attendu (ou variable) |
|-------|-----------------------------------|
| Node.js ≥ 20 | PATH |
| JDK 17 | `JAVA_HOME`, `JDK_HOME` ou `D:\Android\jdk` |
| SDK Android (plateforme `android-35` + build-tools avec `aapt2`) | `ANDROID_SDK`, `ANDROID_HOME` ou `D:\Android\sdk` |

```powershell
npm run build:android            # → android/build/out/TeslaMirror-0.2.0-debug.apk (signé debug, schéma v3)
npm run test:android             # cœur Java pur + tests JVM + build APK + vérifications de signature/contenu
npm run test:android -- --skip-apk
```

Le build enchaîne `aapt2 compile/link` → `javac -source 8 -target 8 -bootclasspath android.jar` → `d8 --min-api 29` → ajout de `classes.dex` et `assets/viewer/*` (chemins à « / ») → `zipalign` → `apksigner` (keystore debug créé au besoin dans `android/build/debug.keystore`). Version `0.2.0` (code 2), minSdk 29 (Android 10), targetSdk 35 (Android 15). APK ≈ 81 Ko.

### Mode d'emploi de l'app

1. Installer `android/build/out/TeslaMirror-0.2.0-debug.apk` (`adb install -r …` ou copie sur le téléphone).
2. Activer le **partage de connexion** du téléphone et y connecter la Tesla.
3. (Pour le contrôle) Réglages > Accessibilité > **TeslaMirror** → activer le service.
4. Ouvrir TeslaMirror, choisir le profil (Équilibré par défaut), appuyer sur **Démarrer le partage** et accepter le consentement Android à la capture d'écran (redemandé à chaque session).
5. L'app affiche l'URL `http://<IP-hotspot>:8765/t/<jeton>/` (bouton « Copier l'URL ») ; l'ouvrir dans le navigateur Tesla.
6. L'interrupteur **Autoriser le contrôle** est désactivé par défaut à chaque session ; il n'est utilisable que si le service d'accessibilité est actif (`control.available=false` sinon). La notification persistante indique « contrôle autorisé » quand c'est le cas.
7. **Nouveau jeton** invalide l'ancienne URL et coupe le spectateur en cours ; **Arrêter** coupe spectateurs, serveur et encodeur.

### Installation refusée par le téléphone (« fichier dangereux »)

L'APK est **signé avec une clé de débogage**, pas distribué par le Play Store, et demande la capture d'écran, l'accessibilité et le réseau : Google Play Protect et les surcouches constructeur l'affichent donc comme « application inconnue / potentiellement dangereuse ». C'est attendu ; il faut autoriser explicitement l'installation. Dans l'ordre :

1. **Play Protect** — messages possibles : « Application non sécurisée bloquée » (toucher **Plus de détails** → **Installer quand même** / « Installer sans analyse ») ou **« Appli bloquée pour protéger votre appareil. Cette appli peut demander l'accès à des données sensibles… »** (message sans bouton d'installation, typique d'un APK hors Play Store déclarant un service d'accessibilité qui lit le contenu des fenêtres + capture d'écran + réseau ; les APK simples sans accessibilité ne déclenchent pas ce blocage). Dans ce dernier cas, désactiver temporairement l'analyse : Play Store → icône de profil → **Play Protect** → ⚙ → désactiver **« Analyser les applications avec Play Protect »** (et « Améliorer la détection des applications dangereuses »), installer depuis Drive puis réactiver. Si l'option est grisée, l'appareil est géré (profil professionnel / contrôle parental). Réactiver l'analyse peut re-signaler l'appli déjà installée : la laisser désactivée pendant les tests, l'APK étant vérifié par son SHA-256.
2. **Sources inconnues** : autoriser l'application utilisée pour ouvrir l'APK (Fichiers, Chrome, My Files, WhatsApp…) dans Réglages → Applications → Accès spéciaux → **Installer des applications inconnues**.
3. **Android 13/14 « Paramètre restreint »** : fiche de l'app (Fichiers/Chrome) → menu ⋮ → **Autoriser les paramètres restreints**.
4. **Samsung One UI 6.1+ (Android 14)** : Réglages → Sécurité et confidentialité → **Auto Blocker** → désactiver le temps de l'installation.
5. **Xiaomi / Redmi / POCO (MIUI, HyperOS)** : autoriser « Installer des applications inconnues » pour le gestionnaire de fichiers ; à l'écran d'analyse, attendre puis **Installer quand même** ; désactiver temporairement l'antivirus constructeur s'il bloque. Huawei/EMUI : quitter le « Mode pur ».
6. **Transfert** : éviter Gmail/Drive (les `.apk` y sont filtrés ou renommés). Transférer par USB, ou vérifier que le fichier fait bien **82 776 octets** et que son SHA-256 correspond à celui affiché par `npm run build:android` (`Get-FileHash <apk> -Algorithm SHA256` sous Windows). Un fichier renommé `.apk.1` doit être renommé en `.apk`.
7. **Voie la plus fiable — USB + adb** (contourne l'interface d'installation ; débogage USB activé, `platform-tools` installé) :

   ```powershell
   adb install -r "D:\Documents\OpenCode\TeslaMirror\android\build\out\TeslaMirror-0.2.0-debug.apk"
   ```

   Sur Xiaomi, activer aussi « Installer via USB » dans Options développeur.

Si le message persiste, noter le **libellé exact** et la **marque/modèle/version Android** : la parade dépend de l'écran affiché (Play Protect, source inconnue, paramètre restreint ou antivirus).

> **Après l'installation (Android 13+)** : le service d'accessibilité d'une appli installée hors Play Store est grisé par défaut. Pour l'activer : Réglages → Applications → TeslaMirror → menu ⋮ → **Autoriser les paramètres restreints**, puis Réglages → Accessibilité → TeslaMirror.

### Ce que fait la couche Android

- `MainActivity` : UI programmatique (statut, URL, copier, Démarrer/Arrêter, profils, interrupteur contrôle + accès aux réglages d'accessibilité, statistiques spectateur/cadence/débit, nouveau jeton), rafraîchie toutes les 500 ms ; demande `POST_NOTIFICATIONS` sur Android 13+ ; `createScreenCaptureIntent()` à chaque démarrage.
- `MirrorService` (foreground service `mediaProjection`) : `startForeground()` **avant** `getMediaProjection()`, wake lock partiel, Session (contrôle désactivé, profil choisi), serveur embarqué sur l'IP du hotspot (repli `0.0.0.0`), ports 8765 puis 8766–8770 puis aléatoire, assets `viewer/` lus depuis l'APK ; rotation d'écran ou changement de profil → recréation de l'encodeur et nouvel init fMP4 ; arrêt par le système → arrêt propre. Notification : « Miroir actif — … · contrôle autorisé ».
- `ScreenEncoder` : `MediaFormat` AVC surface, dimensions du profil (paires, sans agrandissement), cadence, débit, GOP 1 s, VBR, `KEY_LOW_LATENCY` (API ≥ 30, repli sans), `KEY_REPEAT_PREVIOUS_FRAME_AFTER` 1 s ; profil Main + niveau H.264 calculé (repli minimal si l'encodeur refuse) ; à chaque nouveau spectateur (`onViewerChanged(true)`) : attente d'une image clé, `muxer.resetTimeline()`, pts rebasés → `tfdt 0` (le viewer ne se recale pas sur un tampon commençant plus tard).
- Profils (côté téléphone, `Profiles.java`) : éco 1200 px / 15 i/s / 1,2 Mbit/s ; équilibré 1600 px / 30 i/s / 3,0 Mbit/s ; qualité 2400 px (1080 px de large max en portrait) / 30 i/s / 6,0 Mbit/s.
- `HotspotIp` : détection IPv4 (préférence `ap`/`softap`/`swlan`/`rndis`, exclusion `rmnet`/`dummy`/`tun`), repli `0.0.0.0`.
- `TeslaAccessibilityService` : `dispatchGesture` (appui court 50 ms, appui long 600 ms, glissement proportionnel 100–800 ms, pincement = 2 traits simultanés, molette = balayage vertical/horizontal), `performGlobalAction` (Retour/Accueil/Récents/Verrouiller), volume via `AudioManager.adjustStreamVolume`, texte `ACTION_SET_TEXT` (+ `ACTION_IME_ENTER` pour `commit`, repli presse-papiers + `ACTION_PASTE`). Coordonnées normalisées × taille réelle de l'écran.
- `LocalServer` + `WsConnection` : mêmes routes et en-têtes que le simulateur (sans `/debug/*`), `/health` → `{ok, name:"teslamirror-android", version:"0.2.0", uptimeSec}` ; mauvais jeton → page 404 sobre et WS refusé.

### Limites actuelles

- **Non testé sur appareil réel ni émulateur** (aucun détecté sur le poste de développement) : capture `MediaProjection`, `MediaCodec`, gestes d'accessibilité, notification et comportement de l'encodeur selon les téléphones restent à valider sur cible (Android 12 et 15). Ce qui est vérifié automatiquement : compilation, DEX, signature, contenu de l'APK, cœur Java sur JVM (420 tests), protocole/muxeur/serveur dans Firefox headless (19/19).
- Pas de rapport de sonde Tesla : le transport est **MSE/WS H.264** (celui du simulateur et de la page miroir) ; WebRTC n'est pas implémenté.
- Le service d'accessibilité consulte l'arbre de la fenêtre active uniquement pour trouver le champ éditable lors d'une saisie de texte ; il n'enregistre aucun contenu. Certaines apps bloquent gestes, capture (écran noir) ou `ACTION_SET_TEXT`.
- Pas d'adaptation automatique du débit ni de passage thermique (spec §6.8) : les profils sont fixes ; l'audio n'est pas implémenté.
- L'encodeur force le profil H.264 Main avec un repli minimal si le constructeur le refuse ; l'init fMP4 est reconstruit à chaque recréation de l'encodeur.

---

## 4. Application iPhone (Lot 3 iOS — miroir seul, sans contrôle)

Le module `ios/` contient l'application iPhone : une app conteneur (SwiftUI) + une **Broadcast
Upload Extension** ReplayKit (`RPBroadcastSampleHandler`) qui capture l'écran, l'encode en H.264
avec **VideoToolbox**, l'emballe en fMP4 (portage Swift fidèle de `Fmp4Muxer.java`) et le sert
sur le même serveur HTTP/WebSocket embarqué avec la même page `web/viewer/` (copiée dans
`ios/Extension/Resources/viewer/` par `npm run sync:ios`). Le **contrôle est structurellement
indisponible** (`control.available=false`, commandes refusées) et l'audio n'est pas transmis.

**Aucun fichier iOS n'a pu être compilé ni testé ici** (poste Windows sans Mac, Xcode ni
iPhone). Ce qui est vérifié localement : `npm run test:ios` (parité des assets viewer, cohérence
plist/entitlements/project.yml/workflow, invariants Swift). La compilation, les tests XCTest du
cœur (mêmes attendus octet pour octet que le muxeur Android) et la fabrication d'un **IPA non
signé** sont confiés au workflow GitHub Actions **`.github/workflows/ios.yml`** (runner
`macos-26-intel`, XcodeGen, simulateur iPhone, `xcodebuild` iphoneos sans signature). L'IPA se signe
ensuite sur Windows avec **Sideloadly** ou **AltStore** et un **Apple ID gratuit** (7 jours).

- **Sans App Group** (Apple ID gratuit) : jeton déterministe (SHA-256 du chemin du bundle),
  port 8765, profil Équilibré au démarrage, modifiable à chaud depuis la page miroir.
- **Avec App Group** (`group.com.teslamirror.ios`, compte payant) : jeton aléatoire et profil
  partagés entre l'app et l'extension, port réellement écouté affiché.
- Limites présentées dans l'app : miroir seul, pas d'audio, ~20 min par diffusion, recalage du
  viewer après rotation.
- Mode opératoire complet (créer le dépôt GitHub, lancer le workflow, récupérer
  `TeslaMirror-unsigned.ipa`, signer avec Sideloadly/AltStore, autoriser le réseau local,
  hotspot, URL) : **[`ios/README.md`](ios/README.md)**.

```powershell
npm run test:ios                 # vérifications locales sans Mac (parité viewer, plist, workflow, invariants Swift)
npm run sync:ios                 # à relancer après toute modification de web/viewer/
```

> Si la première compilation sur le runner macOS révèle une erreur Swift (API VideoToolbox,
> SwiftUI ou ReplayKit), les journaux sont publiés dans l'artefact `ios-logs` du workflow ;
> corriger dans `ios/` puis repousser.

---

## 5. Déroulé du test sur la Tesla

1. Ouvrir `http://<IP-du-PC>:8080/probe/` dans le navigateur Tesla.
2. Les **tests automatiques** démarrent seuls (~15–30 s) : environnement, API, codecs, écho WebSocket, WebRTC H.264/VP8, lecture MSE H.264, autoplay, performances de rendu, stockage.
3. Faire les **3 tests manuels** demandés à l'écran :
   - **Tactile** : toucher, glisser, poser deux doigts dans la zone ; vérifier que les points colorés suivent les doigts.
   - **Clavier** : appuyer dans le champ, taper « Bonjour Tesla 123 éàü » avec le clavier Tesla, vérifier que le texte arrive.
   - **Plein écran** : appuyer sur « Tester le plein écran », vérifier si l'interface du navigateur disparaît, puis quitter.
4. Appuyer sur **« Envoyer le rapport final »**.
5. Les rapports sont archivés côté PC dans [`docs/probe-reports/`](docs/probe-reports/) (`probe-…-auto-….json` et `probe-…-final-….json`). Sans serveur (page ouverte autrement), utiliser « Copier le JSON ».

### Interprétation (résumé)

| Résultat de la sonde | Décision pour la suite |
|----------------------|------------------------|
| `webrtc-h264` **OK** | Transport principal validé : **WebRTC H.264** (Android). `mse` sert de repli. |
| `webrtc-h264` échec mais `mse` **OK** | Repli **WebSocket + MSE H.264** pour Android et iOS. |
| `webrtc-h264` et `mse` en échec | Repli **MJPEG** et analyse des détails (WebSocket, décodage). |
| `manual-touch` / `manual-keyboard` | Confirme la faisabilité du contrôle Android (Pointer Events, clavier virtuel Tesla dans un `<input>`). |
| `manual-fullscreen` | Indique si la page peut masquer l'interface du navigateur Tesla. |

Le rapport contient aussi la taille d'écran, le DPR, le GPU (WebGL), les codecs négociés, la latence du lien (RTT WebSocket), le débit binaire utile et les capacités de rendu de la voiture — autant de données pour calibrer les profils du Lot 1.

Un compte rendu type à remplir après le test véhicule est fourni : [`docs/compat-report-template.md`](docs/compat-report-template.md).

---

## 6. Tests

```powershell
npm test                      # tests serveur Lot 0 (7) + tests du simulateur (11) : node --test tests/server.test.mjs tests/sim.test.mjs
npm run test:android          # cœur Java pur + 420 tests JVM + APK debug + vérifications
npm run test:e2e:java         # E2E Firefox headless : flux produit par le muxeur/serveur Java (19 vérifications)
npm run test:ios              # vérifications locales du Lot 3 iOS (sans Mac) : viewer embarqué, plist, project.yml, workflow, invariants Swift
```

- `tests/server.test.mjs` : static, sécurité chemins, Range, écho WS, POST rapports.
- `tests/sim.test.mjs` : jeton base32, lecture/rewrite fMP4, validation des messages de contrôle, redirections et en-têtes de sécurité, jeton invalide (page 404, config 404, WS refusé), flux `signal` (init puis fragments à séquence et `tfdt` continus), remplacement d'un viewer (`4001`), canal de contrôle (`hello`/`state`, `ping`/`pong`, gestes, clés, texte avec doublons/désordre, hors bornes rejetés, profil, contrôle désactivé + `toast`, limite 120 msg/s), statistiques périodiques, pause/reprise, coupure, rotation du jeton.
- `android/test/run-tests.mjs` : vérifie que `com.teslamirror.core` n'importe aucune classe Android, compile le cœur et les tests, exécute `RunTests` (420 vérifications : `Json`, `Token`, `Protocol`, `Session` dont `control.available` / accessibilité, `Profiles` dimensions/cadence/débit/niveau H.264, `Fmp4Muxer` init `ftyp+moov` et fragments, serveur HTTP/WebSocket embarqué : routes, en-têtes, jeton invalide, signal, contrôle, `4001`, pause, rotation), puis construit l'APK et vérifie signature v3, `minSdkVersion 29`, `targetSdkVersion 35`, permissions et présence de `classes.dex` + `assets/viewer/{index.html,viewer.js,viewer.css}`.
- `tests/e2e-java-muxer.mjs` : extrait les images du clip de référence, rejoue le flux via le vrai `Fmp4Muxer` + `Session` + `LocalServer` Java (`FakePhoneMain`), et pilote Firefox headless : aucun WS avant clic, décodage 640×360 `avc1.42C01E`, cadence ≥ 15 i/s (≈ 30 i/s mesurés), tampon maîtrisé, lecture continue après 4 s, `pointer` down/up reçus par la Session Java avec coordonnées normalisées, changement de profil `eco` reflété dans `state`.

Tests de bout en bout dans **Firefox headless** (geckodriver requis) :

```powershell
$env:GECKODRIVER = "C:\chemin\vers\geckodriver.exe"
node tests/e2e-probe.mjs  --screenshot docs/probe-reports/e2e-desktop-firefox.png   # page sonde (Lot 0)
node tests/e2e-viewer.mjs --screenshot docs/probe-reports/e2e-viewer-firefox.png    # page miroir + simulateur (Lot 1 web)
node tests/e2e-java-muxer.mjs --screenshot docs/probe-reports/e2e-java-muxer-firefox.png  # muxeur + serveur Java (Lot 1 Android, cœur)
```

- `e2e-probe.mjs` pilote un vrai navigateur : il attend la fin des tests automatiques, simule les tests manuels (glissement souris, saisie clavier, plein écran), vérifie l'envoi des rapports automatique et final, puis contrôle les statuts.

  > Le test E2E exige `webrtc-vp8`, `mse`, `websocket`, les API, la performance, le stockage et les 3 tests manuels. `webrtc-h264` est toléré en échec si le navigateur n'a pas d'encodeur H.264 (cas de Firefox sans OpenH264) ; le harnais WebRTC est alors validé par VP8 et le H.264 par MSE.

- `ios/test/run-tests.mjs` : vérifie que `ios/Extension/Resources/viewer/` est identique octet pour octet à `web/viewer/`, que les Info.plist/entitlements/project.yml/.github/workflows/ios.yml sont cohérents (identifiants de bundle, extension `com.apple.broadcast-services-upload`, App Group, configuration `ReleaseFree` sans entitlements, ports de repli, artefacts), que les sources Swift respectent les invariants (miroir seul `controlAvailable: false`, audio ignoré, aucun `CIContext` dans l'extension, pas d'UIKit/ReplayKit dans le cœur, timeline `tfdt 0` + image clé, rotation EXIF, pool borné à 2 images, `RPSystemBroadcastPickerView` sans micro), et que les versions correspondent à `package.json`. Les tests de comportement du cœur Swift sont les XCTest de `ios/Tests/MirrorCoreTests.swift`, exécutés par le workflow iOS sur simulateur.
- `e2e-viewer.mjs` démarre le simulateur en mémoire (`fragmentMs: 1000`) et vérifie toute la page miroir : écran d'accueil et démarrage explicite, décodage MSE H.264 réel (640×360), cadence et tampon, rails escamotés et réveil, glissement souris + pincement deux doigts (journal du simulateur), clavier (`replace`/`commit`, accents, boutons Effacer/Entrée), boutons système, profil, contrôle ON/OFF, diagnostic, pause/reprise, reconnexion après coupure du flux et du contrôle, rechargement (reprise auto ≤ 3 s), remplacement par un second onglet, jeton expiré.

### Résultat de référence — page miroir (Firefox 162 headless, 20/12/2026)

| Vérification | Mesure |
|--------------|--------|
| Première image après clic « Démarrer le miroir » | 0,7–1,8 s jusqu'à 10 images décodées (3 passes, fragments d'1 s ; `loadeddata` ≈ 0,2–0,3 s) |
| Décodage MSE | 640×360, H.264 `avc1.42C01E`, 30–35 i/s sur des fenêtres de 2,6 s, avance du tampon 0,1–0,8 s, vitesse ×0,95–1,07 |
| Zones au repos | rails escamotés après 4,5 s, onglet de réveil visible, commandes revenues au clic |
| Glissement souris | appui (0,500 ; 0,501) → levée (0,700 ; 0,599), 12 messages `pointer`, même identifiant |
| Pincement deux doigts | 6 messages `pinch` (down, 4 move, up), identifiants 2/3, échelle 2,10, angle 0°, centroïde (0,5 ; 0,5), aucun `pointer` résiduel |
| Clavier | « Bonjour Tesla 123 éàü » en `replace` puis `commit` ; Effacer → `replace` vide ; bouton Entrée → `commit` « ok » ; `seq` croissant |
| Boutons système / profil | Retour, Accueil, Récents dans l'ordre ; Qualité puis Éco appliqués côté simulateur, toast « Profil : Qualité » |
| Contrôle | bascule → « Désactivé », geste bloqué localement (toast « Contrôle désactivé sur le téléphone », aucun message envoyé), réactivation → geste transmis |
| Diagnostic | MSE, image 640×360, état `streaming`, cadence, `contrôle ✓`, `signal ✓` |
| Pause / reprise | calque « Miroir en pause », aucun fragment pendant 1,2 s, +48 images en 1,6 s après reprise |
| Reconnexion | coupure `signal` → 1 nouvelle connexion, +46 images en 1,5 s ; coupure `control` → commande acceptée |
| Rechargement | reprise automatique sans clic en **577–1 097 ms** (3 passes, cible ≤ 3 000 ms) |
| Remplacement | second onglet → premier écran « Remplacé » (code 4001) → « Reprendre la main » → second écran remplacé à son tour |
| Expiration | rotation du jeton → « Session expirée » ; `/t/ZZZZZZ/` → page 404 sobre ; nouveau jeton → « Prêt à diffuser » |

Captures : [`docs/probe-reports/e2e-viewer-firefox.png`](docs/probe-reports/e2e-viewer-firefox.png) et variante diagnostic [`…-diag.png`](docs/probe-reports/e2e-viewer-firefox-diag.png).

### Résultat de référence — cœur Java (muxeur fMP4 + serveur embarqué) dans Firefox headless, 21/12/2026

| Vérification | Mesure |
|--------------|--------|
| Clip de référence découpé | 120 images, 640×360, timescale 15360, 4 images clés |
| Serveur Java | écoute sur `127.0.0.1:<port>`, `/health` → `{"ok":true,"name":"teslamirror-java-test","version":"0.2.0",…}` |
| Config | `transport=mse`, `codec=video/mp4; codecs="avc1.42C01E"`, `phone=640×360`, contrôle activé |
| Démarrage explicite | aucun WebSocket avant clic ; état `streaming`, WS `signal` + `control` ouverts |
| Décodage MSE | vidéo 640×360, ~30 i/s (78 images en 2,6 s), tampon 0,27 s, vitesse ×1,00 ; lecture continue après 4 s (+73 images) |
| Contrôle viewer → Session Java | `pointer` down/up reçus, coordonnées (0,500 ; 0,500) → (0,650 ; 0,600) ; profil `eco` reçu et renvoyé dans `state` |
| Total | **19 vérifications réussies, 0 échouée** — capture : [`docs/probe-reports/e2e-java-muxer-firefox.png`](docs/probe-reports/e2e-java-muxer-firefox.png) |

> Limite : `FakePhoneMain` rejoue un clip H.264 déjà encodé à travers `Fmp4Muxer`, `Session` et `LocalServer`. La capture réelle (`MediaProjection` + `MediaCodec`), le service d'accessibilité et l'UI ne sont couverts ni par ce test ni par les tests JVM.

### Résultat de référence (PC de développement, Firefox 162 headless, 20/12/2026)

| Test | Statut | Mesure |
|------|--------|--------|
| env | OK | fenêtre 1600×1115, 8 cœurs, ANGLE / AMD Radeon R9 200 |
| apis | OK | 25/27 API présentes (WebRTC, MSE, WebSocket, PointerEvent, WebCodecs) |
| codecs | OK | MSE H.264 Baseline/Main/High, WebRTC H.264/VP8, WebCodecs H.264 |
| websocket | OK | écho texte + binaire, RTT 1 Ko ≈ 7–17 ms, 256 Ko ≈ 60–90 Mbit/s utiles |
| webrtc-vp8 | OK | VP8 décodé (boucle locale canvas → RTCPeerConnection → vidéo) |
| webrtc-h264 | Échec attendu sous Firefox | connexion ICE établie, aucune image : pas d'encodeur H.264 WebRTC dans cet environnement |
| mse | OK | clip H.264 Baseline fMP4 lu, 640×360, 8 images en ~300 ms |
| autoplay | OK | muet autorisé, non muet bloqué sans geste, AudioContext `suspended` |
| perf | OK | rAF 61 i/s, `drawImage` 1280×720 ≈ 1,3 ms |
| storage | OK | `localStorage` opérationnel |
| manual-touch / keyboard / fullscreen | OK | glissement souris, saisie « Bonjour Tesla 123 éàü », plein écran entré puis quitté |
| Rapports | OK | fichiers `-auto-` et `-final-` écrits et relus |

Capture d'écran de référence : [`docs/probe-reports/e2e-desktop-firefox.png`](docs/probe-reports/e2e-desktop-firefox.png).

---

## 7. Structure du dépôt

```
TeslaMirror/
├─ SPEC.md                         # spécification complète (architecture, lots, exigences)
├─ README.md                       # ce fichier
├─ package.json                    # scripts npm (start, sim, test, test:e2e, test:e2e:java, test:android, build:android, sync:ios, test:ios) — aucune dépendance
├─ .github/workflows/ios.yml       # CI macOS : XcodeGen, XCTest simulateur, build iphoneos non signé → TeslaMirror-unsigned.ipa
├─ tools/
│  ├─ server.mjs                   # serveur Lot 0 : statique + écho WS /ws + rapports /api/report
│  ├─ phone-sim.mjs                # simulateur « téléphone » (Lot 1 web) : page miroir, flux fMP4, contrôle, debug
│  └─ ws.mjs                       # WebSocket RFC 6455 minimal partagé (serveur, simulateur)
├─ web/
│  ├─ probe/                       # sonde Lot 0 (page autonome)
│  │  ├─ index.html
│  │  ├─ probe.css
│  │  ├─ probe.js
│  │  └─ assets/sample-h264-baseline.mp4   # clip fMP4 H.264 Baseline 640×360, 4 s, ~250 Ko
│  └─ viewer/                      # page miroir Tesla (Lot 1) — 1 HTML + 1 CSS + 1 JS, ~16 Ko gzip
│     ├─ index.html
│     ├─ viewer.css
│     └─ viewer.js                 # MSE H.264, tactile/pincement, clavier, rails, diagnostic, reconnexion
├─ tests/
│  ├─ server.test.mjs              # tests node:test du serveur Lot 0
│  ├─ sim.test.mjs                 # tests node:test du simulateur (protocole, sécurité, flux, contrôle)
│  ├─ e2e-probe.mjs                # E2E page sonde (Firefox/geckodriver)
│  ├─ e2e-viewer.mjs               # E2E page miroir + simulateur (Firefox/geckodriver)
│  └─ e2e-java-muxer.mjs           # E2E cœur Java : muxeur fMP4 + serveur embarqué dans Firefox headless
├─ android/
│  ├─ build.mjs                    # build APK debug sans Gradle (aapt2, javac, d8, zipalign, apksigner)
│  ├─ app/
│  │  ├─ AndroidManifest.xml       # permissions, MainActivity, MirrorService (mediaProjection), service d'accessibilité
│  │  ├─ res/                      # strings, couleurs, thème, config accessibilité, icônes vectorielles
│  │  └─ src/com/teslamirror/
│  │     ├─ core/                  # cœur Java pur, testable sur JVM (aucun import Android)
│  │     │  ├─ Json.java, Token.java, Protocol.java, Profiles.java
│  │     │  ├─ Session.java        # état, protocole §7.2, contrôle, stats, jeton
│  │     │  ├─ Fmp4Muxer.java      # init ftyp+moov, fragments moof+mdat (tfdt, trun)
│  │     │  ├─ LocalServer.java    # serveur HTTP/WS embarqué, assets, en-têtes de sécurité
│  │     │  └─ WsConnection.java   # WebSocket RFC 6455 (masquage, fragmentation, ping/pong, close)
│  │     ├─ MainActivity.java      # UI programmatique
│  │     ├─ MirrorService.java     # foreground service mediaProjection + serveur + session
│  │     ├─ ScreenEncoder.java     # MediaCodec H.264 + VirtualDisplay, timeline par spectateur
│  │     ├─ TeslaAccessibilityService.java  # gestes, boutons système, volume, texte
│  │     ├─ HotspotIp.java, Mirror.java
│  ├─ test/com/teslamirror/test/   # tests JVM (CoreTests, ServerTests, TestSupport, RunTests) + FakePhoneMain (E2E)
│  └─ build/                       # artefacts de build (APK, journaux, classes) — généré
├─ docs/
│  ├─ compat-report-template.md    # compte rendu à remplir après le test véhicule
│  └─ probe-reports/               # rapports JSON collectés + captures de référence
└─ ios/                            # Lot 3 iOS — miroir seul (Swift, XcodeGen, mode opératoire : ios/README.md)
   ├─ project.yml, sync-viewer.mjs, README.md
   ├─ Shared/                      # Token, Protocol, Profiles, AppConfig, HotspotIp (app + extension)
   ├─ App/                         # app conteneur SwiftUI + RPSystemBroadcastPickerView + Info.plist/entitlements
   ├─ Extension/                   # SampleHandler, MirrorEngine, ScreenEncoder (VideoToolbox) + Core/ (portage Swift de Json, Fmp4Muxer, Session, Socket, WsConnection, LocalServer) + Resources/viewer/
   ├─ Tests/                       # XCTest du cœur (parité muxeur avec Android, profils, protocole, session, serveur)
   └─ test/run-tests.mjs           # vérifications locales sans Mac
```

### API du serveur de développement (Lot 0)

| Route | Rôle |
|-------|------|
| `GET /probe/` | Page sonde |
| `GET /health` | `{ ok, name, version, uptimeSec }` |
| `GET /api/info` | Port, URL réseau, endpoints |
| `WS /ws` (ou `/ws/echo`) | Écho WebSocket texte/binaire (mesure RTT et débit côté Tesla) |
| `POST /api/report` | Archive un rapport JSON (`schema: teslamirror.probe/1`) dans `docs/probe-reports/` |
| `GET /api/reports` | Liste des rapports reçus depuis le démarrage |

---

## 8. Suite du projet

| Lot | Contenu | Statut |
|-----|---------|--------|
| **0** | Sonde de compatibilité Tesla + serveur local | **Prêt à tester sur véhicule** |
| **1 web** | Page miroir Tesla `web/viewer/` (MSE/WS H.264) + protocole de contrôle + simulateur « téléphone » | **Fait et testé de bout en bout** |
| **1 Android** | App Android : capture d'écran, encodage H.264, serveur embarqué, UI, profil ; APK debug MSE/WS | **Écrit, compilé, APK signé, cœur testé (JVM + Firefox headless) — à valider sur téléphone réel** |
| 2 | Android : contrôle tactile, boutons système, clavier (AccessibilityService) | **Implémenté (UI + service)** ; à valider sur appareil (précision des gestes, apps tierces, latence) |
| 3 | iOS : ReplayKit + VideoToolbox + MSE (lecture seule, sans contrôle) | **Écrit** (app + extension + cœur Swift + XCTest + workflow macOS + vérifications locales) — **pas encore compilé ici (pas de Mac) ni testé sur iPhone** ; voir `ios/README.md` |
| 4 | Finition, audio Android optionnel, adaptation automatique du débit, conformité stores | Planifié |

**Prochaines actions**

1. Installer `android/build/out/TeslaMirror-0.2.0-debug.apk` sur un téléphone Android 12+ et dérouler le §3 (consentement, URL, lecture dans le navigateur d'un autre appareil du hotspot, rotation, profils, contrôle avec accessibilité, arrêt) ; corriger les éventuels écarts constructeur (encodeur, `KEY_LOW_LATENCY`, détection de l'IP hotspot).
2. Lancer `npm start`, ouvrir l'URL affichée dans le navigateur de la Tesla, exécuter la sonde (tests automatiques + 3 tests manuels), cliquer sur « Envoyer le rapport final », puis remplir `docs/compat-report-template.md` : le résultat arbitre WebRTC vs MSE pour l'application Android.
3. Selon les résultats : valider l'app avec `tests/e2e-viewer.mjs` (adapté ou non) et compléter le Lot 2 (mesures de latence de contrôle, tests WhatsApp/Chrome).
4. **iOS** : pousser le dépôt sur GitHub, lancer le workflow **ios**, corriger les éventuelles erreurs de compilation dans `ios-logs`, récupérer `TeslaMirror-unsigned.ipa`, le signer avec Sideloadly/AltStore (Apple ID gratuit, 7 jours), puis dérouler `ios/README.md` §4 et §6 sur iPhone réel (réseau local, hotspot, rotation, profil, latence, mémoire, 20 min).
