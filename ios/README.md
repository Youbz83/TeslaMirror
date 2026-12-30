# TeslaMirror pour iPhone (Lot 3 iOS — miroir seul)

Application iPhone qui diffuse l'écran vers la page miroir Tesla (`web/viewer/` dans le
navigateur de la voiture), **sans contrôle** (iOS interdit d'injecter des touchers depuis une
autre app) et **sans audio**. Même protocole que la version Android : fMP4 H.264 sur
WebSocket + MSE dans le navigateur.

> **Important — état de vérification.** Ce projet a été écrit et relu sans Mac, sans Xcode et
> sans iPhone : **aucun fichier Swift n'a encore été compilé ici** et **rien n'a été testé sur
> appareil réel**. Ce qui est vérifié localement sur le poste Windows :
>
> ```powershell
> npm run test:ios        # node ios/test/run-tests.mjs : parité des assets, plist, workflow, invariants Swift
> ```
>
> Le reste (compilation Swift, XCTest du cœur, production de l'IPA) est fait par le workflow
> GitHub Actions `.github/workflows/ios.yml` sur un runner macOS hébergé (voir §2). Les tests
> XCTest (`Tests/MirrorCoreTests.swift`) reprennent les attendus du cœur Android : le muxeur
> fMP4 doit produire **les mêmes octets** (SHA-256 du segment d'init et de chaque fragment).

---

## 1. Architecture

```
ios/
├─ project.yml                  # projet XcodeGen (3 cibles : app, extension, tests)
├─ sync-viewer.mjs              # copie web/viewer/ → Extension/Resources/viewer/
├─ Shared/                      # compilé dans l'app ET l'extension
│  ├─ Token.swift               # génération + jeton dérivé SHA-256 (repli sans App Group)
│  ├─ Protocol.swift            # validation des messages §7.2 (comme Protocol.java)
│  ├─ Profiles.swift            # eco / balanced / quality + niveau H.264 (comme Profiles.java)
│  ├─ AppConfig.swift           # config partagée App Group, repli UserDefaults + port éphémère
│  └─ HotspotIp.swift           # détection IPv4 (getifaddrs, 172.20.10.x prioritaire)
├─ App/                         # application conteneur (SwiftUI)
│  ├─ TeslaMirrorApp.swift, ContentView.swift, MirrorViewModel.swift
│  ├─ BroadcastPickerView.swift # RPSystemBroadcastPickerView (pré-configuré pour l'extension)
│  ├─ LocalNetworkPermission.swift  # déclenche l'invite « réseau local » (UDP broadcast)
│  └─ Info.plist, *.entitlements
├─ Extension/                   # Broadcast Upload Extension (ReplayKit)
│  ├─ SampleHandler.swift       # RPBroadcastSampleHandler → MirrorEngine
│  ├─ MirrorEngine.swift        # Session (controlAvailable=false) + LocalServer + ScreenEncoder
│  ├─ ScreenEncoder.swift       # VideoToolbox H.264, redimensionnement/pivot CoreGraphics, timeline MSE
│  ├─ Core/                     # portage Swift du cœur Java (aucun import UIKit/ReplayKit)
│  │  ├─ Json.swift, Fmp4Muxer.swift, Session.swift, Socket.swift, WsConnection.swift, LocalServer.swift
│  ├─ Resources/viewer/         # page miroir (copie de web/viewer/, générée par sync-viewer.mjs)
│  └─ Info.plist, TeslaMirrorBroadcast.entitlements
└─ Tests/MirrorCoreTests.swift  # XCTest : muxeur (parité Android), profils, protocole, jeton, session, serveur
```

Fonctionnement :

- L'app conteneur affiche l'URL `http://<IP-hotspot>:<port>/t/<jeton>/`, un sélecteur de profil
  et le bouton système de diffusion (`RPSystemBroadcastPickerView`). Elle présente aussi
  clairement les limites (miroir seul, pas d'audio, ~20 min).
- L'extension démarre quand l'utilisateur lance la diffusion (bouton de l'app ou Centre de
  contrôle). `broadcastStarted` démarre `LocalServer` (ports 8765, puis 8770, puis éphémère) et
  `ScreenEncoder`. Chaque image ReplayKit (BGRA) est redimensionnée au profil, encodée en
  H.264 (Main AutoLevel, GOP 1 s, temps réel, sans réordonnancement), empaquetée en fMP4
  (`Fmp4Muxer`) et poussée aux spectateurs. Un nouveau spectateur reçoit l'init puis une
  image clé avec `tfdt = 0` (le viewer ne se recale pas sur un tampon qui commence plus tard).
- Le contrôle est **structurellement indisponible** : `Session(controlAvailable: false)`,
  `control.available=false` dans `/config`, toute commande de contrôle est refusée
  (`denied` + `toast`), l'interrupteur de la page miroir est grisé. Le sélecteur de profil
  (« Qualité ») reste actif et reconstruit l'encodeur + l'init fMP4.
- Rotation : l'orientation ReplayKit (`RPVideoSampleOrientationKey`) est appliquée dans
  l'extension ; quand elle change (ou quand le profil change), une nouvelle configuration est
  envoyée au viewer, qui se recale automatiquement.

### App Group et repli sans compte payant

| | Compte développeur payant (App Group `group.com.teslamirror.ios`) | Apple ID gratuit (pas d'App Group) |
|---|---|---|
| Jeton | aléatoire, stocké dans UserDefaults partagé | **déterministe** : SHA-256 du chemin du bundle `.app` (identique pour l'app et l'extension tant que l'app n'est pas réinstallée) |
| Port | 8765 (écouté réellement affiché dans l'app) | 8765 (repli 8770 / éphémère), non affiché à l'avance |
| Profil | choisi dans l'app, partagé avec l'extension | Équilibré au démarrage ; modifiable à chaud depuis la page miroir |
| Validité de l'installation | 1 an (certificat payant) | **7 jours** (re-signer avec Sideloadly/AltStore) |

Le repli est automatique : `AppConfig` teste `FileManager.default.containerURL(forSecurityApplicationGroupIdentifier:)`
et bascule sur UserDefaults/chemin dérivé si l'App Group n'est pas signé. La configuration Xcode
`ReleaseFree` retire les entitlements (`App/NoEntitlements.entitlements`) pour les comptes gratuits.

---

## 2. Construire l'IPA sans Mac (GitHub Actions)

Le workflow `.github/workflows/ios.yml` (runner `macos-26-intel`) fait tout :

1. `node ios/sync-viewer.mjs` (recopie la page miroir dans `Extension/Resources/viewer/`) ;
2. `xcodegen generate --spec ios/project.yml` ;
3. `xcodebuild test -scheme TeslaMirrorTests` sur un simulateur iPhone (XCTest du cœur) ;
4. `xcodebuild build -scheme TeslaMirror -configuration Release -sdk iphoneos CODE_SIGNING_ALLOWED=NO` ;
5. vérifie que `viewer/{index.html,viewer.js,viewer.css}` sont dans `PlugIns/TeslaMirrorBroadcast.appex`,
   empaquette `Payload/TeslaMirror.app` en **`TeslaMirror-unsigned.ipa`** ;
6. publie l'IPA (artefact `TeslaMirror-ios-unsigned`, 30 jours) et les journaux (`ios-logs`).

Mode opératoire (une seule fois pour créer le dépôt, puis à chaque mise à jour du code) :

1. Créer un dépôt (privé ou public) sur GitHub, par exemple `TeslaMirror`.
2. Depuis Windows, pousser le dossier `TeslaMirror/` (avec `.github/workflows/ios.yml`, `ios/`,
   `web/viewer/`) : GitHub Desktop, `git push`, ou l'interface web « Add file → Upload files ».
3. Onglet **Actions** → workflow **ios** → **Run workflow** (ou un simple push sur `ios/`,
   `web/viewer/` ou le workflow). Attendre la fin (~5–10 min la première fois : installation
   de XcodeGen et démarrage du simulateur).
4. Télécharger l'artefact **TeslaMirror-ios-unsigned** → `TeslaMirror-unsigned.ipa`.
   Si une étape échoue : télécharger l'artefact **ios-logs** (`build-tests.log`,
   `build-app.log`) pour voir l'erreur de compilation Swift.

Le workflow ne demande aucun secret, aucun certificat, aucun compte Apple : l'IPA produit
n'est **pas signé**, il doit l'être sur le PC avec son propre Apple ID (étape suivante).

### Si le job ne démarre pas (erreur de runner)

- `The configuration 'macos-XX-…' is not supported` : l'image demandée a été retirée par GitHub
  (les images macOS ne sont supportées que 2 versions). Labels valables fin 2026 : `macos-15`
  (arm64), `macos-26` (= `macos-latest`, arm64), `macos-15-intel` et `macos-26-intel` (x64).
  Modifier `runs-on:` dans `.github/workflows/ios.yml` puis pousser.
- `The job was not acquired by Runner…` (job annulé après ~15 min de file) : aucun runner
  hébergé n'a été attribué au job. Constaté le 29/12/2026 sur un dépôt public sans moyen de
  paiement : `macos-26-intel` démarre en quelques secondes, alors que `macos-15-intel` et les
  runners arm64 (`macos-15`, `macos-26`) restaient en file puis étaient annulés. Le workflow
  utilise donc `macos-26-intel`. Pour tester les labels, pousser
  `.github/workflows/runner-smoke.yml` (jobs `ubuntu-latest`, `macos-26`, `macos-15-intel`,
  `macos-26-intel`) puis supprimer ce fichier de diagnostic.

### Si la compilation échoue

Le code Swift n'ayant pas pu être compilé lors de l'écriture, il est possible qu'une erreur de
signature d'API ou de type apparaisse dans `build-app.log` / `build-tests.log` (le reste du
projet — plist, assets, structure XcodeGen, workflow — est cohérent). Les causes les plus
probables : variante de nom d'une constante VideoToolbox/CoreMedia récente, ou signature
d'une API `RPSystemBroadcastPickerView`/SwiftUI selon la version de Xcode du runner. Corriger
dans `ios/` puis repousser : le workflow reconstruit tout.

---

## 3. Installer sur l'iPhone avec un Apple ID gratuit (sans Mac)

Prérequis : Windows, câble Lightning/USB-C, l'IPA non signé, et Sideloadly (ou AltStore) avec
son Apple ID gratuit. Un Apple ID gratuit signe **7 jours** maximum, 3 apps maximum, et
**sans App Group** : l'app fonctionne en mode repli (jeton déterministe, port 8765, profil
Équilibré au départ, modifiable depuis la page miroir).

1. Installer [Sideloadly](https://sideloadly.io/) sur le PC (ou AltStore). Sideloadly propose
   d'installer aussi le service `iTunes`/`Apple Mobile Device Support` si nécessaire.
2. Brancher l'iPhone, déverrouiller, répondre « Faire confiance » à l'ordinateur.
3. Dans Sideloadly : glisser `TeslaMirror-unsigned.ipa` (le `.ipa` peut être renommé en `.zip`
   si l'extension n'est pas reconnue — c'est un zip contenant `Payload/TeslaMirror.app`),
   saisir son Apple ID (Sideloadly génère une app-specific password), cliquer **Start**.
   À la première connexion Sideloadly enregistre l'appareil et crée un certificat de
   développement gratuit.
4. Si Sideloadly demande un identifiant de bundle, garder `com.teslamirror.ios` et l'extension
   `com.teslamirror.ios.broadcast` (les identifiants sont déjà dans l'IPA).
5. Sur l'iPhone : **Réglages → Général → VPN et gestion de l'appareil** → faire confiance au
   certificat « Apple Development: votre Apple ID ».
6. Lancer l'app **TeslaMirror**. Accepter l'invite **« Autoriser l'accès au réseau local »**
   (obligatoire : c'est ce qui permet à l'extension d'écouter sur le partage de connexion).
   Sans cette autorisation, la page miroir est inaccessible.
7. Au bout de 7 jours l'app ne démarre plus : rebrancher et refaire l'étape 3 (Sideloadly
   réutilise le certificat ; les réglages repartent à zéro si l'app est réinstallée).

> Variante AltStore : installer AltServer sur le PC, AltStore sur l'iPhone (même Apple ID), puis
> « My Apps → + » avec l'IPA. AltStore rafraîchit automatiquement tant que le PC et l'iPhone
> sont sur le même Wi-Fi (sinon 7 jours comme Sideloadly).

---

## 4. Utilisation

1. **Partage de connexion** : Réglages → Partage de connexion → activer, puis connecter le
   Wi-Fi de la Tesla à l'iPhone (l'IP de l'iPhone est en général `172.20.10.x`). Pour le
   profil **Économie** sur hotspot 2,4 GHz, activer « Maximiser la compatibilité » si nécessaire.
2. Ouvrir l'app TeslaMirror : elle affiche `http://172.20.10.x:8765/t/<JETON>/`. Le bouton
   **« Copier l'URL »** la copie.
3. Appuyer sur le **bouton rouge** (sélecteur système ReplayKit, pré-configuré sur
   l'extension TeslaMirror), puis **« Démarrer la diffusion »**. On peut ensuite quitter l'app :
   la diffusion continue tant que le voyant rouge est allumé. Elle reste aussi lançable depuis
   le **Centre de contrôle** (appui long sur l'enregistreur d'écran → choisir TeslaMirror).
4. Dans le navigateur de la Tesla (à l'arrêt), ouvrir l'URL. Appuyer sur **« Démarrer le
   miroir »** : l'image arrive en quelques secondes.
5. **Profil** : depuis la page miroir, rail de droite « Qualité » → Économie / Équilibré /
   Qualité. En mode App Group le choix est aussi possible dans l'app conteneur. Un changement
   de profil ou une rotation d'écran renvoie un nouveau format vidéo ; la page se recale seule
   en 1 à 2 s.
6. **Fin** : arrêter la diffusion depuis le Centre de contrôle ou l'app (bouton rouge → « Arrêter
   la diffusion »). La page miroir passe en attente puis se reconnecte quand une diffusion
   reprend avec le même jeton.

### Limites à connaître sur iPhone

- **Miroir seul** : aucun geste, aucune touche de retour/accueil, aucun clavier vers l'iPhone.
  Le bouton « Contrôle » de la page miroir est désactivé et affiche « Contrôle indisponible
  sur ce téléphone ».
- **Pas d'audio** : l'extension demande uniquement la vidéo (`showsMicrophoneButton = false`,
  échantillons audio ignorés).
- **≈ 20 minutes par diffusion** : ReplayKit arrête la diffusion (appel entrant, verrouillage,
  sortie mémoire…). Relancer depuis le Centre de contrôle ; le viewer se reconnecte ou
  recharge l'URL pour reprendre.
- **Jeton déterministe sans App Group** : l'URL change si l'app est réinstallée (même si
  l'iPhone n'est pas redémarré) ; avec un Apple ID gratuit, réinstaller = re-générer l'URL.
- **Rotation** : l'extension applique l'orientation ReplayKit et envoie un nouveau format ;
  si l'image paraît tournée à l'envers sur un modèle, c'est le seul point d'orientation à
  vérifier en premier (`ScreenEncoder.swift`, fonction `scale`).
- **Non testé sur appareil** : latence P50/P95, pic mémoire de l'extension (< 45 Mo visé),
  session de 20 min, reconnexion ≤ 3 s sont les critères du Lot 3 qui restent à mesurer sur
  iPhone réel avec la page de diagnostic du viewer.

---

## 5. Tests et maintenance

| Commande / fichier | Ce qui est vérifié | Où |
|---|---|---|
| `npm run test:ios` (`ios/test/run-tests.mjs`) | assets viewer identiques à `web/viewer/`, plist/entitlements/project.yml/workflow cohérents, invariants Swift (miroir seul, pas de CIContext, timeline, rotation, génération), équilibre des délimiteurs Swift, versions alignées | PC local, sans Mac |
| `npm run sync:ios` (`ios/sync-viewer.mjs`) | recopie `web/viewer/{index.html,viewer.js,viewer.css}` vers `ios/Extension/Resources/viewer/` | PC local (à relancer après toute modification du viewer) |
| `Tests/MirrorCoreTests.swift` (XCTest) | muxeur fMP4 octet pour octet vs Android (init 678 o, fragments SHA-256, `resetTimeline`, profils), profils 6 tailles d'écran, protocole/JSON, jeton, session (miroir seul, refus contrôle, ping/pong, profil, pause, rotation du jeton, arrêt), clé d'acceptation WebSocket, chemins/CSP du serveur | runner macOS du workflow iOS |
| `.github/workflows/ios.yml` | compilation de l'app + de l'extension + tests + IPA non signé | GitHub Actions |

Après toute modification de `web/viewer/` : `npm run sync:ios`, puis `npm run test:ios`, puis
pousser (le workflow reconstruit l'IPA).

### Journaux utiles sur l'iPhone

Brancher l'iPhone au PC et ouvrir **Consoler** (macOS) ou utiliser les journaux de l'appareil :
les messages de l'extension sont préfixés `TeslaMirror` / `TeslaMirror encoder` (port, jeton,
profil, format vidéo, erreurs VideoToolbox).

---

## 6. Points à vérifier en priorité sur iPhone réel

1. La diffusion démarre et le serveur écoute bien **malgré l'écran verrouillé / l'app en
   arrière-plan** (l'extension ReplayKit reste active jusqu'à ~20 min).
2. L'invite « réseau local » est bien demandée **par l'app conteneur** et couvre l'extension
   (hypothèse TCC à confirmer) ; sinon autoriser dans Réglages → TeslaMirror → Réseau local.
3. La Tesla (connectée au hotspot) atteint `http://172.20.10.x:8765/t/<jeton>/` et le viewer
   affiche l'image (décodage H.264 MSE).
4. Orientation portrait → paysage → portrait : l'image reste droite (sinon inverser les signes
   de rotation dans `ScreenEncoder.scale`). En paysage, le viewer applique par défaut un
   demi-tour (180°) pour compenser le montage du téléphone ; le bouton **Pivoter** reste
   disponible pour ajuster par pas de 90° (le réglage local est conservé en revenant en portrait).
5. Changement de profil depuis la page miroir : l'image reprend en 1–2 s au nouveau format.
6. Mesures : latence (P50/P95), mémoire de l'extension, durée de session, reconnexion après
   coupure Wi-Fi (page Diagnostic du viewer).
