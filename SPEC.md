# Spécification — Miroir téléphone → navigateur Tesla

> **Nom de travail :** TeslaMirror
> **Version :** 0.1 (brouillon de spécification)
> **Date :** 2026-12-20
> **Statut :** à valider
> **Portée :** Android (mirroir + contrôle) et iOS (mirroir seul)

---

## 1. Résumé exécutif

TeslaMirror permet d'afficher l'écran d'un smartphone dans le navigateur web de la voiture Tesla, sans câble et sans Internet :

1. L'utilisateur active le **partage de connexion** du téléphone.
2. La Tesla se connecte au **Wi-Fi du téléphone**.
3. L'application démarre un **serveur local** sur le téléphone et affiche une URL courte (ex. `http://192.168.43.1:8080`).
4. L'utilisateur saisit cette URL dans le **navigateur de la Tesla**, qui affiche l'écran du téléphone en temps réel.

Sur **Android**, l'écran de la Tesla permet aussi de **piloter le téléphone** (tactile, balayage, boutons Retour/Accueil/Récents, saisie de texte) : c'est le « contrôle à distance », la cerise sur le gâteau.
Sur **iOS**, le mirroir est possible (ReplayKit), mais le contrôle à distance du téléphone depuis la voiture **n'est pas réalisable** dans le cadre des règles d'Apple ; l'app iOS est donc « présentation seule ».

Le produit fonctionne **100 % en local** (aucun serveur cloud, aucun compte) ; l'Internet n'est nécessaire qu'à l'installation des applications.

---

## 2. Objectifs et critères de succès

### 2.1 Objectifs

| # | Objectif | Indicateur cible |
|---|----------|------------------|
| O1 | Miroir fluide et lisible sur l'écran central Tesla | ≥ 30 i/s, latence verre-à-verre P50 ≤ 150 ms (Android), P95 ≤ 250 ms sur hotspot 5 GHz |
| O2 | Mise en route simple | De l'ouverture de l'app à la première image : ≤ 30 s la première fois, ≤ 10 s ensuite |
| O3 | Contrôle du téléphone depuis l'écran Tesla (Android) | Tactile (tap, balayage, appui long, pincement), boutons système, texte ; latence perçue P95 ≤ 200 ms |
| O4 | Fonctionne sans Internet ni compte | Aucune requête sortante obligatoire pendant la session |
| O5 | Robuste | Reconnexion automatique après rechargement de la page Tesla ; session de 30 min sans crash |
| O6 | Vie privée | Aucune donnée d'écran stockée ni transmise hors du hotspot ; indicateur de partage permanent |

### 2.2 Hors périmètre (v1)

- Utilisation par le **conducteur en roulant** ; l'application ne cherche pas à contourner les restrictions du véhicule (le navigateur Tesla n'étant utilisable qu'à l'arrêt, en pratique).
- Miroir via Internet quand téléphone et voiture ne sont pas sur le même hotspot (relais cloud / TURN) → v2 éventuelle.
- **Contrôle à distance sur iOS** (impossible sans jailbreak).
- Capture des applications protégées contre la copie d'écran (banque, Netflix, Disney+, etc. — voir §10).
- Intégration native au véhicule, Android Auto / CarPlay, entrée HDMI, son via Bluetooth.
- Multi-utilisateurs, multi-spectateurs simultanés (un seul viewer à la fois en v1).

---

## 3. Contraintes et hypothèses

### 3.1 Côté Tesla (navigateur embarqué)

| Sujet | Constat | Conséquence de conception |
|-------|---------|---------------------------|
| Moteur | Navigateur basé Chromium, version et matériel variables selon la génération (MCU2 Intel / MCU3 AMD Ryzen) | Cibler du JS standard (ES2017), bundle léger, pas de framework lourd |
| WebRTC / H.264 / MSE | Support **à vérifier** sur le véhicule cible (page de diagnostic, Lot 0) | Prévoir 3 transports commutables : WebRTC → WebSocket+MSE → MJPEG |
| Mise en plein écran / autoplay | Politiques d'autoplay et API Fullscreen incertaines | Démarrage par un appui explicite (« Démarrer »), vidéo `muted` + `playsinline` |
| Clavier | Le clavier virtuel Tesla s'affiche pour les champs HTML `<input>` | Prévoir un champ texte + clavier embarqué de secours |
| Cycle de vie | La page peut être rechargée (veille du véhicule, changement d'application) | Reconnexion automatique par jeton de session, même URL |
| Réseau | Pas de mDNS fiable, pas de scan de QR code | URL = adresse IP du hotspot + port, affichée en gros sur le téléphone |

> **Point à valider en priorité (Lot 0)** : support réel de WebRTC/H.264, MSE, WebSocket binaire, Pointer Events et Fullscreen sur la Tesla cible. Tant que ce n'est pas mesuré, le transport principal reste une hypothèse.

### 3.2 Côté Android

| Sujet | Contrainte | Conséquence |
|-------|-----------|-------------|
| Version minimale | Android 10 (API 29) | MediaProjection + foreground service + capture audio interne |
| Android 14+ | Service de premier plan type `mediaProjection`, consentement utilisateur à chaque session, `MediaProjection.Callback` obligatoire | Demander l'autorisation à chaque démarrage, service dédié |
| Android 15+ | Restrictions supplémentaires sur MediaProjection | Tester sur Android 15/16 |
| Capture écran | `MediaProjection` + `VirtualDisplay` → encodeur matériel H.264 (`MediaCodec`) | Latence maîtrisée, pas de root |
| Contrôle tactile | `AccessibilityService.dispatchGesture()` (API 24+) | L'utilisateur doit activer le service dans les réglages |
| Saisie de texte | `ACTION_SET_TEXT` sur le champ focalisé, sinon IME dédié ou presse-papiers | Prévoir un repli |
| Audio interne | `AudioPlaybackCapture` (API 29+), au bon vouloir des applis sources | Optionnel, avec message clair si silencieux |

### 3.3 Côté iOS

| Sujet | Contrainte | Conséquence |
|-------|-----------|-------------|
| Capture | ReplayKit, extension « Broadcast Upload » (`RPBroadcastSampleHandler`) | Capture de tout l'écran même hors de l'app |
| Mémoire extension | Limite d'environ 50 Mo | Pas de pile WebRTC complète dans l'extension ; encodeur VideoToolbox + serveur léger |
| Serveur local | Doit tourner dans l'extension (l'app conteneur est suspendue en arrière-plan) | L'extension embarque le serveur HTTP/WS |
| Autorisation réseau local | Invite iOS 14+ | Déclencher l'invite depuis l'app avant le premier partage |
| Hotspot | Activé manuellement dans Réglages ; IP typique `172.20.10.1` | Afficher l'IP réelle ; recommandé : « Maximiser la compatibilité » |
| Audio des autres apps | Non accessible via ReplayKit | Pas d'audio système en v1 iOS |
| Contrôle à distance | Impossible (bac à sable) | Explicitement hors périmètre |

### 3.4 Réseau (hotspot du téléphone)

- Le téléphone est le point d'accès (AP) ; la Tesla est cliente. Aucune route Internet nécessaire.
- IP passerelle typiques : Android `192.168.43.1` (variable selon constructeur), iOS `172.20.10.1`.
- Bande passante : 2,4 GHz ≥ 10 Mbit/s utile, 5 GHz ≥ 50 Mbit/s. Recommander 5 GHz quand disponible.
- Le partage de connexion peut se couper sans client connecté ou après un délai ; l'app détecte l'interface AP active et guide l'utilisateur.

---

## 4. Parcours utilisateur

### 4.1 Parcours nominal — Android (avec contrôle)

1. **Préparation (une seule fois)** : installer l'app, activer le service d'accessibilité TeslaMirror, autoriser les notifications.
2. **Activer le hotspot** du téléphone (depuis les réglages Android ou le raccourci de l'app).
3. **Connecter la Tesla** au Wi-Fi du téléphone (une seule fois : le réseau est mémorisé).
4. Ouvrir l'app → un tableau de bord affiche : hotspot actif, IP, **URL en gros caractères** (ex. `http://192.168.43.1:8080/t/K7M2QP`), bouton « Démarrer le partage ».
5. Appuyer sur « Démarrer le partage » → accepter la boîte de dialogue Android « Démarrer l'enregistrement ou la diffusion ? ».
6. Saisir l'URL dans le navigateur Tesla → la page affiche « En attente du téléphone » puis le miroir.
7. Interagir : toucher l'écran Tesla pilote le téléphone ; les boutons latéraux de la page Tesla envoient Retour / Accueil / Récents, ouvrent le clavier.
8. Terminer : bouton « Arrêter » dans la notification ou dans l'app (ou depuis la page Tesla).

### 4.2 Parcours nominal — iOS (présentation seule)

1. Installer l'app, accepter « Réseau local ».
2. Activer le partage de connexion, connecter la Tesla.
3. Ouvrir l'app → URL affichée (ex. `http://172.20.10.1:8080/t/K7M2QP`).
4. Appuyer sur « Démarrer la diffusion » → centre de contrôle iOS / `RPSystemBroadcastPickerView` → « Diffusion d'écran ».
5. Ouvrir l'URL dans le navigateur Tesla → miroir (lecture seule).

### 4.3 Cas d'erreur à couvrir

| Situation | Comportement attendu |
|-----------|----------------------|
| La Tesla n'arrive pas sur la page | Écran d'aide : vérifier Wi-Fi connecté au hotspot, URL exacte, partage démarré, pare-feu |
| Le téléphone n'a pas de hotspot actif | Bandeau d'alerte + bouton vers les réglages ; le serveur reste à l'écoute |
| La page Tesla est rechargée | Reconnexion automatique en < 3 s sur la même URL |
| Le partage est arrêté côté téléphone | La page affiche « Miroir en pause — relancez le partage » et se reconnecte dès reprise |
| L'appel entrant / l'écran se verrouille | La diffusion continue si l'OS l'autorise ; sinon reprise manuelle documentée |
| Surchauffe du téléphone | Passage automatique en profil « Économie » + message |
| Contrôle désactivé mais la page envoie des gestes | Gestes ignorés, code d'erreur renvoyé, journalisé |

---

## 5. Architecture

### 5.1 Vue d'ensemble

```mermaid
flowchart LR
    subgraph Phone["Téléphone (hotspot Wi-Fi)"]
        CAP["Capture écran<br/>MediaProjection (Android)<br/>ReplayKit (iOS)"]
        ENC["Encodeur H.264<br/>MediaCodec / VideoToolbox"]
        SRV["Serveur local HTTP + WS<br/>(+ WebRTC pour Android)"]
        CTL["Contrôle tactile<br/>AccessibilityService (Android)"]
        UI["App : tableau de bord,<br/>réglages, notification"]
        CAP --> ENC --> SRV
        UI --> SRV
        SRV -- "événements de contrôle" --> CTL
    end

    subgraph Car["Tesla (navigateur, mode Stationné)"]
        PAGE["Page miroir web<br/>vidéo + rails de commande"]
        PAGE -- "pointer / texte / boutons" --> NET((Wi-Fi<br/>hotspot))
    end

    NET -- "HTTP page + vidéo + contrôle" --> SRV
```

### 5.2 Composants

| Composant | Rôle | Techno proposée |
|-----------|------|-----------------|
| **App Android** | Tableau de bord, demande de consentement, service de partage, notification, réglages | Kotlin, Jetpack Compose, minSdk 29 |
| **Service de partage Android** | Foreground service `mediaProjection`, gère la session et le cycle de vie | Kotlin, coroutines |
| **Moteur média Android** | Capture + encodage + transport (WebRTC en principal, WS+MSE en repli, MJPEG en dernier recours) | `ScreenCapturerAndroid` + libwebrtc, ou MediaCodec + muxer fMP4 |
| **Service d'accessibilité** | Injection des gestes et du texte | `AccessibilityService`, `dispatchGesture`, `ACTION_SET_TEXT` |
| **Serveur local Android** | Sert la page web, le signaling WebRTC, le WS de contrôle | Ktor/NanoHTTPD + WebSocket |
| **Extension iOS** | Capture ReplayKit + encodage + serveur local | Swift, VideoToolbox, Network.framework |
| **App iOS** | Tableau de bord, configuration, déclenchement de la diffusion, permission réseau local | SwiftUI |
| **Page Tesla** | Lecture vidéo, capture des gestes, clavier, rails de commande, diagnostic | TypeScript sans framework, bundle < 50 Ko gzip |

### 5.3 Découpage des dépôts (proposé)

```
TeslaMirror/
├─ SPEC.md                  # ce document
├─ docs/                    # rapports de test, guide utilisateur
├─ web/                     # page Tesla (la même servie par Android et iOS)
│  ├─ viewer/               # page miroir + messages de contrôle
│  └─ probe/                # page de diagnostic Lot 0
├─ android/                 # app + service + accessibilité
└─ ios/                     # app + Broadcast Upload Extension
```

---

## 6. Conception détaillée

### 6.1 Découverte, URL et appairage

- Le serveur écoute **uniquement sur l'interface du hotspot** (AP), jamais sur le Wi-Fi client ni la data cellulaire.
- Port par défaut **8080** (non-root oblige) ; possibilité de choisir 8000–8100.
- URL de session : `http://<ip-hotspot>:<port>/t/<jeton>` avec jeton de **6 caractères** base32 (sans caractères ambigus), régénéré à chaque démarrage du partage, affiché en gros sur le téléphone.
- La page Tesla mémorise le jeton dans `localStorage` pour permettre la reconnexion/rechargement ; un jeton invalide renvoie une page « Session expirée » avec l'URL à ressaisir.
- L'app détecte l'IP du hotspot en énumérant les interfaces réseau (recherche d'adresses de type `192.168.43.1`, `172.20.10.1`, etc.) et vérifie que le port est bien en écoute.
- Pas de QR code (la Tesla n'a pas de caméra accessible au navigateur) ; en revanche l'URL est copiable depuis l'app (presse-papiers).

### 6.2 Capture et encodage — Android

1. L'utilisateur appuie sur « Démarrer le partage » → `MediaProjectionManager.createScreenCaptureIntent()` (consentement à chaque session, exigence Android 14+).
2. Le foreground service démarre **avant** `getMediaProjection()` et appelle `startForeground()` avec le type `mediaProjection`.
3. `VirtualDisplay` en mode miroir vers la surface d'entrée de l'encodeur H.264 (`MediaCodec`, `COLOR_FormatSurface`).
4. Paramètres d'encodage : H.264 Baseline/Main, `KEY_LOW_LATENCY` si API ≥ 30, `KEY_REPEAT_PREVIOUS_FRAME_AFTER` = 1 s, GOP = 1 s, débit selon profil (§6.8).
5. **Voie recommandée pour le MVP (WebRTC)** : `ScreenCapturerAndroid` + `HardwareVideoEncoderFactory` de libwebrtc, qui gèrent capture, encodage matériel et congestion.
6. **Repli WS+MSE (et iOS)** : `MediaCodec` → extracteur NAL → muxeur fMP4 minimal (ou bibliothèque) → WebSocket binaire ; segment d'initialisation renvoyé à chaque nouveau viewer.
7. **Repli MJPEG** : capture des images à 10–15 i/s, JPEG qualité 60–70, envoi de trames binaires ; simple mais gourmand (réservé au dépannage).

**Implémentation retenue (Lot 1 Android, `android/app/src/com/teslamirror/ScreenEncoder.java`)** : pas de libwebrtc (aucun rapport de sonde Tesla, zéro dépendance hors ligne) — voie **WS + MSE H.264** du point 6, en Java pur + API framework. Consentement `createScreenCaptureIntent()` à chaque démarrage ; foreground service `mediaProjection` avec `startForeground()` avant `getMediaProjection()` ; `VirtualDisplay` → `MediaCodec` AVC `COLOR_FormatSurface` ; `MediaFormat` : dimensions du profil (paires, sans agrandissement), cadence, débit, `KEY_I_FRAME_INTERVAL` 1 s, VBR, profil Main + niveau H.264 minimal calculé, `KEY_LOW_LATENCY` (API ≥ 30), `KEY_REPEAT_PREVIOUS_FRAME_AFTER` 1 s ; repli sur un format minimal si l'encodeur refuse ces clés. Le muxeur fMP4 maison (`Fmp4Muxer`) produit un init `ftyp+moov` (consacré à chaque recréation d'encodeur / changement de profil / rotation) et un fragment `moof+mdat` par image ; à chaque nouveau spectateur, l'encodeur attend une image clé, appelle `muxer.resetTimeline()` et rebase les pts pour que le premier fragment ait `tfdt = 0` (le viewer MSE ne se recale pas sur un tampon ultérieur). Rotation d'écran ou changement de profil → encodeur recréé et nouvel init envoyé au viewer connecté. Limite : non exécuté sur appareil réel à ce stade.

### 6.3 Capture et encodage — iOS

1. L'app conteneur prépare la configuration (port, jeton, profil) dans un **App Group** partagé et déclenche l'invite « Réseau local ».
2. L'utilisateur lance la diffusion via `RPSystemBroadcastPickerView` (ou le centre de contrôle).
3. Dans l'extension (`RPBroadcastSampleHandler`) : réception des `CMSampleBuffer` vidéo → `VTCompressionSession` H.264 matériel (low-latency, GOP 1 s) → muxeur fMP4 → serveur WebSocket local (`NWListener`) → page Tesla en MSE.
4. Pas de libwebrtc dans l'extension (budget mémoire ~50 Mo) ; objectif de pic mémoire < 45 Mo mesuré avec Instruments.
5. L'audio système des autres apps n'est pas capté (limite ReplayKit) ; seule la voix micro peut être ajoutée plus tard.
6. L'app conteneur peut être fermée/suspendue pendant la diffusion : toute la logique de service vit dans l'extension.

### 6.4 Transports vidéo

| Priorité | Transport | Avantages | Limites | Utilisé quand |
|----------|-----------|-----------|---------|---------------|
| 1 | **WebRTC** (H.264, DataChannel pour le contrôle) | Latence minimale, contrôle de congestion, jitter buffer adaptatif, stats | Pile native lourde côté Android ; support Tesla à confirmer | Android, si le Lot 0 valide WebRTC sur la Tesla |
| 2 | **WebSocket + MSE** (fMP4 H.264) | Fonctionne sur tout Chromium ; léger ; même code pour Android et iOS | Latence +100 à 200 ms ; gestion manuelle du tampon | iOS ; Android si WebRTC indisponible |
| 3 | **WebSocket + images JPEG** | Universel, débogage facile | Bande passante, qualité moyenne | Dépannage uniquement |

- **WebRTC** : signaling par le serveur local (HTTP/WS), ICE en candidats « host » uniquement, filtrés sur l'interface hotspot (pas de STUN/TURN, pas de fuite d'IP). Un seul spectateur ; un nouveau spectateur remplace proprement le précédent.
- **MSE** : flux fragmenté continu ; le viewer chasse la fin du tampon (`seekable.end`) et applique une petite accélération de lecture pour tenir la latence ; lissage en cas de rafale. Reconnexion = nouvel `SourceBuffer` + segment d'init.
- **Adaptation** : si la perte dépasse 5 % ou si le spectateur décroche, réduire débit puis résolution puis i/s (WebRTC : `setParameters` / `setMaxBitrate` ; MSE : commande « qualité » au téléphone).

### 6.5 Page miroir Tesla

**Mise en page (paysage, ~1920×1080/1200) :**

```
┌──────────────────────────────────────────────────────────────────────┐
│ [Retour] [Accueil] [Récents]        (bandeau discret, masquable)       │
│                                                                        │
│  ┌──────────┐   ┌────────────────────────────┐   ┌──────────────────┐  │
│  │  rail    │   │                            │   │  rail / clavier  │  │
│  │  gauche  │   │   vidéo du téléphone       │   │  qualité, plein  │  │
│  │          │   │   (object-fit: contain)    │   │  écran, stats    │  │
│  └──────────┘   └────────────────────────────┘   └──────────────────┘  │
│                                                                        │
└──────────────────────────────────────────────────────────────────────┘
```

- Téléphone en portrait (ex. 1080×2400) → vidéo centrée avec bandes latérales occupées par les rails de commande, ce qui évite les faux touchers et les gestes de bord captés par Tesla.
- Téléphone en paysage → vidéo plein cadre, rails escamotables (appui sur un bord).
- **Démarrage** : écran d'accueil avec bouton « Démarrer le miroir » (débloque l'autoplay et éventuellement l'audio), puis masquage des contrôles après 4 s d'inactivité.
- **Mise à l'échelle tactile** : normaliser les coordonnées `pointer` dans le rectangle réellement affiché de la vidéo (`rect` moins les bandes), puis appliquer la rotation/le miroir éventuel. Les événements hors vidéo sont ignorés.
- **Événements tactiles** : Pointer Events (`pointerdown/move/up/cancel`, `setPointerCapture`, `touch-action: none` sur la zone vidéo), gestion multi-points pour le pincement.
- **Clavier** : champ texte masqué ou panneau « Saisie » ; le clavier Tesla s'ouvre ; envoi à la validation ou à chaque frappe (mode composition compatible avec les claviers prédictifs). Repli : clavier AZERTY/QWERTY dessiné dans la page, pour les cas où le clavier Tesla pose problème.
- **Diagnostic** : superposition activable (appui long sur le logo) affichant codec, résolution, i/s, débit, RTT, perte, transport — indispensable pour les tests terrain.
- **Contraintes techniques** : un seul bundle JS/CSS, aucune ressource externe (CSP `default-src 'self'`), pas de service worker nécessaire, chargement < 1 s sur le réseau local.

### 6.6 Contrôle du téléphone depuis la Tesla (Android uniquement)

#### 6.6.1 Activation et sécurité

- Le contrôle n'est possible que si le service d'accessibilité TeslaMirror est activé (écran de configuration guidé, avec test intégré).
- Interrupteur « Autoriser le contrôle depuis la Tesla » dans l'app, **désactivé par défaut**, réarmé à chaque nouvelle session (option « se souvenir » possible).
- Une notification persistante indique « Miroir actif — contrôle autorisé » ; l'arrêt du partage coupe immédiatement le contrôle.
- Toute commande est vérifiée (jeton de session, spectateur actif, contrôle autorisé, coordonnées bornées, débit limité).

#### 6.6.2 Injection des gestes

| Geste Tesla | Traduction Android |
|-------------|--------------------|
| Appui court | `dispatchGesture` : trait d'un point, durée 50 ms |
| Appui long | Trait d'un point, durée 600 ms (seuil configurable) |
| Balayage / glissement | Trait de `down` à `up` avec durée proportionnelle à la distance (min 100 ms) ; pour les glissements continus, envoi par segments ou à la fin du geste |
| Pincement | Deux traits simultanés dans une même `GestureDescription` (2 pointeurs) |
| Molette / défilement | Balayage vertical |
| Boutons système | `performGlobalAction` : Retour, Accueil, Récents |
| Volume | `AudioManager.adjustStreamVolume` |
| Texte | Voir 6.6.3 |

- Les gestes sont d'abord appliqués localement (retour visuel immédiat sur la page : point/curseur) puis transmis.
- Un mode « pavé tactile » optionnel (déplacement relatif + clic) peut compléter le mode « tactile direct » pour les petites cibles.

#### 6.6.3 Saisie de texte

1. **Voie principale** : le champ texte de la page Tesla envoie la valeur au fil de l'eau ; côté Android, le service d'accessibilité retrouve le nœud focalisé éditable et applique `ACTION_SET_TEXT` (remplacement de la valeur complète, plus fiable que l'insertion caractère par caractère).
2. **Repli** : copie dans le presse-papiers + collage, ou activation ponctuelle d'un IME TeslaMirror dédié si l'appli cible refuse `ACTION_SET_TEXT`.
3. Les champs mot de passe ne sont pas pré-remplis ; l'utilisateur tape au clavier Tesla, chaque caractère étant envoyé comme événement clé ou via la valeur du champ (à tester selon les apps).

#### 6.6.4 Limites connues

- `dispatchGesture` ajoute ~30–80 ms ; les gestes sont discrets (pas de flux continu « doigt posé » parfait pour les jeux d'action).
- Certaines apps ignorent les gestes d'accessibilité ou masquent leur contenu (fenêtres `FLAG_SECURE`).
- Les gestes système de bord (retour arrière gestuel) peuvent entrer en conflit avec la navigation Tesla : les rails de boutons sont la voie recommandée.

### 6.7 Audio

| Plateforme | Capture | Transport | Remarques |
|------------|---------|-----------|-----------|
| Android | `AudioPlaybackCapture` (API 29+) avec la session MediaProjection | Piste audio WebRTC (Opus) ou flux séparé WS | Les apps peuvent refuser (`allowAudioPlaybackCapture=false`) ; l'audio protégé DRM est muet ; prévoir un message « aucun audio capté » |
| iOS | Non supporté en v1 | — | Limite ReplayKit (pas d'audio des autres apps) |

- L'audio est **désactivé par défaut** (économie de batterie, évite de couper la musique de la voiture) ; activation explicite dans la page Tesla ou l'app.
- En WebRTC, l'audio voyage dans la même `RTCPeerConnection` ; en repli MSE, second WebSocket + Web Audio API (Opus ou PCM 48 kHz, latence < 200 ms).

### 6.8 Qualité, performance et profils

| Profil | Résolution (grand côté) | i/s | Débit vidéo | Usage |
|--------|------------------------|-----|-------------|-------|
| Économie | 1200 px | 15 | 1,0–1,5 Mbit/s | Batterie, 2,4 GHz, téléphone chaud |
| Équilibré (défaut) | 1600 px | 30 | 2,5–4 Mbit/s | Cas nominal |
| Qualité | 2400 px (plafonné à 1080 px de large en portrait) | 30 | 5–8 Mbit/s | 5 GHz, texte petit, vidéo |

- **Adaptation automatique** : mesure de la perte, du RTT et des images décodées côté viewer (rapportées par la page ; WebRTC fournit `getStats`). Si la perte > 5 % pendant 2 s : −20 % de débit ; si les images sautées > 10 % : passage au profil inférieur. Retour progressif après 10 s stables.
- **Thermique** : surveillance de `PowerManager.getThermalStatus()` (Android) → passage en « Économie » et bandeau d'information.
- **Écran verrouillé** : comportement testé et documenté (poursuite ou arrêt de la capture selon l'appareil).
- **Implémentation Android actuelle** (`Profiles.java`) : Économie 1200 px / 15 i/s / 1,2 Mbit/s ; Équilibré (défaut) 1600 px / 30 i/s / 3,0 Mbit/s ; Qualité 2400 px / 30 i/s / 6,0 Mbit/s, plafonnée à 1080 px de large en portrait. L'adaptation automatique du débit et le passage thermique ne sont pas encore implémentés ; le changement de profil se fait depuis l'app (message `profile` du viewer accepté et répercuté).

---

## 7. Protocoles et contrats d'interface

### 7.1 Endpoints du serveur local

| Méthode | Chemin | Rôle |
|---------|--------|------|
| GET | `/t/{token}` | Redirection 302 vers `/t/{token}/` |
| GET | `/t/{token}/` | Page miroir (HTML) ; charge `viewer.css` et `viewer.js` (mêmes origine, relatifs) |
| GET | `/t/{token}/config` | JSON de session (voir ci-dessous) |
| WS | `/t/{token}/signal` | Signaling WebRTC (offer/answer/ICE) ou flux vidéo MSE (fMP4 binaire) |
| WS | `/t/{token}/control` | Événements de contrôle (Android) |
| GET | `/health` | `{ok:true, name, version, uptimeSec}` (sans jeton, pour diagnostics) |
| GET | `/probe/` | Page de diagnostic Lot 0 (serveur de développement `tools/server.mjs`) |

- Toute réponse hors session (mauvais jeton, ou chemin inconnu sous `/t/{token}/…`) renvoie 404 sans détail : page HTML sobre « Session expirée » pour les navigations, `{"ok":false,"error":"session_expired"}` pour `/config` et les routes JSON, refus HTTP de l'upgrade pour les WebSockets. Les jetons sont sensibles à la casse.
- En-têtes de toutes les réponses de session : `Cache-Control: no-store`, CSP stricte (`default-src 'self'`, `connect-src 'self' ws: wss:`, aucun script inline), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
- **Un seul viewer à la fois** : la connexion d'un second viewer (signal ou contrôle) ferme la précédente avec le code WebSocket **`4001`** (raison `replaced`). La page affiche alors « Un autre écran a pris le relais » avec un bouton « Reprendre la main ».
- Débit du canal de contrôle limité à **120 messages/s** par viewer ; au-delà les messages sont ignorés et comptés.

**`GET /t/{token}/config`** (exemple) :

```json
{
  "v": 1,
  "token": "K7M2QA",
  "transport": "mse",
  "codec": "video/mp4; codecs=\"avc1.42C01E\"",
  "transports": ["mse"],
  "phone": { "w": 640, "h": 360, "rotation": 0 },
  "control": { "available": true, "enabled": false },
  "profiles": ["eco", "balanced", "quality"],
  "profile": "balanced",
  "app": { "name": "TeslaMirror", "version": "0.2.0" },
  "serverTime": 1734700000000
}
```

- `control.enabled` reflète l'état effectif côté téléphone (le téléphone a le dernier mot) ; si `control.available` est `false` (iOS), le bouton Contrôle est désactivé dans la page.

**Flux `WS /t/{token}/signal` en transport `mse`** :

1. À l'ouverture, le téléphone envoie un **segment d'init fMP4** (`ftyp` + `moov`, config `avc1…`, timescale, dimensions) sous forme d'un message WebSocket binaire.
2. Puis il envoie des **fragments** `moof` + `mdat` (un ou plusieurs par seconde, chaque message est un fragment complet). `mfhd.sequence_number` et `tfdt.baseMediaDecodeTime` sont **continus** sur toute la session.
3. Un nouveau segment d'init (changement de profil ou de résolution) remplace la session MSE côté viewer. Toute autre trame avant l'init est ignorée.
4. Le viewer maintient un tampon court (chasse à la latence : saut vers la fin du tampon au-delà de ~2 s d'avance, léger ajustement de vitesse entre 0,18 s et 0,8 s), purge les données anciennes et se reconnecte automatiquement (délai 0,4 s → 3 s max) si le flux se fige plus de ~6 s.

### 7.2 Messages de contrôle (JSON, DataChannel ou WebSocket texte)

**Viewer → Téléphone**

```json
{ "t": "hello", "v": 1, "role": "viewer", "screen": [1920, 1080], "dpr": 1 }
{ "t": "pointer", "id": 1, "phase": "down|move|up|cancel", "x": 0.512, "y": 0.334, "p": 0.5 }
{ "t": "pinch", "ids": [1, 2], "phase": "move", "cx": 0.5, "cy": 0.5, "scale": 1.2, "angle": 2.0 }
{ "t": "wheel", "x": 0.5, "y": 0.5, "dx": 0, "dy": 120 }
{ "t": "key", "action": "back|home|recents|volume_up|volume_down|power" }
{ "t": "text", "seq": 12, "mode": "replace|commit|key", "value": "bonjour" }
{ "t": "control", "enabled": true }
{ "t": "profile", "name": "eco|balanced|quality" }
{ "t": "ping", "ts": 1734700000000 }
```

- `x`, `y` : coordonnées normalisées [0,1] dans la surface de l'écran du téléphone, origine en haut à gauche, dans l'orientation courante (le téléphone indique sa rotation dans `config`). Hors de [0,1] (ou `NaN`), le message est rejeté.
- `pointer` : `id` entier ≥ 0 propre à un doigt pour toute la durée du geste (down → move… → up/cancel), `p` pression normalisée [0,1] (0,5 par défaut). Quand un second doigt se pose, le viewer cesse d'envoyer des `pointer` individuels et passe en `pinch` : `ids` = les deux identifiants, `cx`/`cy` centroïde normalisé, `scale` = distance courante / distance initiale (> 0), `angle` = rotation en degrés depuis le début du pincement. À la levée d'un des deux doigts : `pinch` `up` (ou `cancel`), puis plus aucun `pointer` pour le doigt restant.
- `wheel` : `dx`, `dy` en pixels de molette ; seuil conseillé ~40 ms entre deux envois.
- `profile` : demande de changement de profil de qualité (le téléphone applique et répond par `state` + `toast`).
- `text` : `seq` croissant à partir de 1 pour l'ordre et la déduplication (un `seq` déjà vu ou inférieur au dernier est ignoré) ; `replace` = contenu courant du champ (envoyé ~130 ms après la dernière frappe), `commit` = validation (touche Entrée), `value` ≤ 2000 caractères.
- Si `control` est désactivé côté téléphone, le viewer bloque localement les gestes, clés et textes (toast « Contrôle désactivé sur le téléphone ») ; s'il en arrive malgré tout, le téléphone les refuse, les compte (`denied`) et répond par un `toast` `warn` au plus une fois par seconde.

**Téléphone → Viewer**

```json
{ "t": "state", "status": "waiting|capturing|streaming|paused|stopped", "transport": "webrtc|mse|mjpeg",
  "control": true, "phone": { "w": 1080, "h": 2400, "rotation": 0 }, "profile": "balanced" }
{ "t": "stats", "fps": 29.7, "bitrate": 3100000, "keyframe": 42 }
{ "t": "toast", "level": "info|warn|error", "msg": "Contrôle désactivé sur le téléphone" }
{ "t": "pong", "ts": 1734700000000, "serverTs": 1734700000004 }
```

- `state` est envoyé à chaque `hello` (le viewer se présente avec `hello` dès l'ouverture du WebSocket de contrôle), à chaque changement d'état et lors des changements de profil ou de contrôle. `waiting` = aucun flux vidéo connecté ; `capturing` = capture démarrée, premier fragment pas encore prêt ; `streaming` = flux actif ; `paused` = partage suspendu (plus aucun fragment) ; `stopped` = partage arrêté.
- `stats` : émis environ une fois par seconde quand un viewer de contrôle est connecté (`keyframe` = numéro de séquence du dernier fragment clé envoyé).
- `pong` renvoie le `ts` du `ping` (le viewer en déduit le RTT) ; `serverTs` est optionnel.
- Le viewer envoie un `ping` toutes les 2 s et se reconnecte automatiquement (0,35 s → 3 s max) si le WebSocket de contrôle tombe ; un rechargement de page réutilise le jeton mémorisé (`localStorage`, clé `teslamirror.autostart`) pour reprendre le miroir sans clic.

### 7.3 Machine à états de session

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Consent: "Démarrer le partage"
    Consent --> Starting: autorisation accordée
    Consent --> Idle: refus
    Starting --> WaitingViewer: serveur prêt (jeton)
    WaitingViewer --> Streaming: viewer connecté + média prêt
    Streaming --> Paused: partage interrompu / app en arrière-plan non autorisé
    Paused --> Streaming: reprise
    Streaming --> WaitingViewer: viewer déconnecté (grâce 10 s)
    Streaming --> Idle: "Arrêter"
    WaitingViewer --> Idle: "Arrêter"
    Paused --> Idle: "Arrêter"
    Idle --> [*]
```

- Le jeton reste valable tant que la session n'est pas arrêtée ; « Arrêter » invalide le jeton et coupe les WebSockets (fermeture `1001`, puis 404 pour toute nouvelle requête).
- `WaitingViewer` et `Streaming` sont les seuls états où le contrôle peut être actif.
- Correspondance avec le champ `status` du message `state` : `Idle` → arrêt (plus de WS), `WaitingViewer` → `waiting`, `Starting` → `capturing`, `Streaming` → `streaming`, `Paused` → `paused`.
- Un seul viewer à la fois (§7.1) : le remplacement ferme l'ancien viewer avec `4001`, sans changer l'état de la session.

### 7.4 Simulateur « téléphone » (développement, Lot 1 web)

`tools/phone-sim.mjs` implémente les endpoints ci-dessus sans Android : il rejoue en boucle le clip fMP4 H.264 Baseline `web/probe/assets/sample-h264-baseline.mp4` (640×360, 30 i/s : init 773 octets puis fragments `moof+mdat` de 30 images/1 s, `mfhd` et `tfdt` réécrits en continu), sert la page `web/viewer/` et journalise les messages de contrôle reçus.

```powershell
npm run sim                      # http://localhost:8080/t/<jeton>/ (+ URL réseau affichées)
npm run sim -- --fragment-ms 40  # fragments accélérés (stress / tests)
npm run sim -- --control-off     # contrôle désactivé dès le départ (défaut : activé)
```

| Route de débogage (même jeton) | Rôle |
|--------------------------------|------|
| `GET /t/{token}/debug/state?since=n` | État complet + journal des messages reçus depuis l'index `n` |
| `POST /t/{token}/debug/pause` `{paused}` | Simule la pause / reprise du partage |
| `POST /t/{token}/debug/control` `{enabled}` | Interrupteur de contrôle « côté téléphone » |
| `POST /t/{token}/debug/profile` `{name}` | Change le profil côté téléphone |
| `POST /t/{token}/debug/drop` `{what:"signal"\|"control"\|"all"}` | Coupe les WebSockets (test de reconnexion) |
| `POST /t/{token}/debug/rotate` | Invalide le jeton et en génère un nouveau |

Options : `--port` (défaut 8080, ou `PORT`), `--host` (défaut `0.0.0.0`, ou `HOST`), `--token` (6 caractères, ou `TOKEN`), `--profile eco|balanced|quality`, `--fragment-ms` (défaut 1000), `--rate-limit` (défaut 120 msg/s), `--control-off`, `--quiet`. Le serveur de développement Lot 0 (`tools/server.mjs`, `npm start`) reste disponible pour la sonde `/probe/`.

### 7.5 Serveur embarqué Android (Lot 1 Android)

`com.teslamirror.core.LocalServer` + `WsConnection` implémentent les mêmes endpoints et contrats que §7.1–7.2, sans les routes `/debug/*` du simulateur :

- écoute sur l'IP de l'interface hotspot si elle est identifiable (`ap*`, `softap*`, `swlan*`, `wlan*`, `rndis*`, `usb*`…), sinon sur `0.0.0.0` ; ports 8765, puis 8766–8770, puis port aléatoire attribué par l'OS ; URL affichée `http://<IP>:<port>/t/<jeton>/` ;
- page miroir servie depuis les assets de l'APK (`assets/viewer/index.html`, `viewer.js`, `viewer.css`), mêmes en-têtes de sécurité et CSP que le simulateur ;
- `GET /health` → `{"ok":true,"name":"teslamirror-android","version":"0.2.0","uptimeSec":…}` ; `/` redirige vers la session en cours ; mauvais jeton → page 404 sobre, `/t/<jeton>/config` et WS refusés ;
- un seul spectateur (remplacement `4001`), contrôle désactivé par défaut et réarmé à chaque session ; `control.available` reflète l'activation du service d'accessibilité TeslaMirror ; tentative d'activation du contrôle quand `available=false` refusée (`denied`, `toast` d'avertissement) ;
- flux `signal` : init fMP4 puis fragments `moof+mdat` (`mfhd`/`tfdt` continus) ; à chaque nouvelle connexion signal, l'encodeur repart d'une image clé avec `tfdt = 0`.

### 7.6 Application iOS (Lot 3 iOS, miroir seul)

`ios/` contient l'application iPhone (Swift, projet XcodeGen `ios/project.yml`) : app conteneur
`TeslaMirror` + extension de diffusion `TeslaMirrorBroadcast` (`RPBroadcastSampleHandler`,
point d'entrée `NSExtensionPrincipalClass = $(PRODUCT_MODULE_NAME).SampleHandler`).

- Mêmes endpoints et contrats que §7.1–7.2 (`LocalServer.swift` / `WsConnection.swift` /
  `Session.swift`, portage du cœur Java) ; page miroir embarquée dans l'extension
  (`Extension/Resources/viewer/`, copie de `web/viewer/` synchronisée par `ios/sync-viewer.mjs`).
- Ports : 8765 (App Group), repli 8770 puis port éphémère ; en repli sans App Group (Apple ID
  gratuit), la config est locale (UserDefaults standard) et le jeton est **déterministe**
  (`Token.derived(fromSeed:)` : SHA-256 tronqué du chemin du bundle `.app`, préfixe `/private`
  normalisé, alphabet §7.1) pour que l'app et l'extension calculent le même jeton ; profil
  `balanced` au démarrage, modifiable ensuite depuis la page miroir (`profile` → reconstruction
  de l'encodeur → nouvel init fMP4).
- Miroir seul : `Session(controlAvailable: false)` en dur ; `/config` publie
  `control.available=false` (le viewer grise l'interrupteur) ; toute commande de contrôle est
  refusée (`denied` + `toast`) ; audio ignoré.
- Encodage : `VTCompressionSession` temps réel, H.264 Main AutoLevel, `AllowFrameReordering=false`,
  `AverageBitRate` + `DataRateLimits`, image clé toutes les `fps` images (GOP 1 s) et sur
  demande (`kVTEncodeFrameOptionKey_ForceKeyFrame`) ; image ReplayKit BGRA redimensionnée et
  pivotée (orientations 1/3/6/8) via CoreGraphics dans un pool borné à 2 images ; conversion
  secours par `VTPixelTransferSession` ; à chaque nouveau spectateur, reprise ou changement de
  format : attente d'une image clé, `muxer.resetTimeline()`, pts rebasés → `tfdt = 0`.
- Réseau local : `NSLocalNetworkUsageDescription` + `NSBonjourServices` dans les deux Info.plist ;
  l'app conteneur déclenche l'invite par un datagramme UDP broadcast (hypothèse TCC : la
  permission accordée à l'app s'applique à l'extension — à confirmer sur appareil).
- Entitlements : App Group `group.com.teslamirror.ios` (configurations `Debug`/`Release`) ;
  configuration `ReleaseFree` sans aucun entitlement pour la signature avec un Apple ID gratuit.
- Construction sans Mac : `.github/workflows/ios.yml` (GitHub Actions `macos-15-intel`) synchronise
  le viewer, lance XcodeGen, `xcodebuild test` (XCTest sur simulateur iPhone) puis
  `xcodebuild build -sdk iphoneos CODE_SIGNING_ALLOWED=NO` et publie un IPA non signé
  (`TeslaMirror-unsigned.ipa`), signé ensuite sur Windows avec Sideloadly/AltStore.
  **Le projet iOS n'a pas pu être compilé sur le poste de développement (Windows, sans Mac ni
  iPhone) : les critères du Lot 3 restent à mesurer sur appareil** (latence, mémoire, 20 min,
  reconnexion, hotspot 2,4 GHz, rotation).

---

## 8. Exigences non fonctionnelles

| Domaine | Exigence | Vérification |
|---------|----------|--------------|
| Latence Android (WebRTC) | P50 ≤ 150 ms, P95 ≤ 250 ms verre-à-verre, hotspot 5 GHz | Vidéo ralenti 240 i/s des deux écrans |
| Latence iOS (MSE) | P50 ≤ 250 ms, P95 ≤ 400 ms | Idem |
| Contrôle | P95 ≤ 200 ms entre le relâchement du doigt sur Tesla et la réaction visible | Mesure par horodatage page + journal téléphone |
| Fluidité | ≥ 28 i/s moyens à 30 i/s cible ; aucune image perdue > 2 % en 5 GHz | Statistiques viewer + logs |
| Démarrage | ≤ 10 s (partage → première image) après la première fois ; ≤ 30 s avec consentements la première fois | Chronométrage |
| Reconnexion | ≤ 3 s après rechargement de la page Tesla | Test automatisé + manuel |
| Stabilité | 30 min de session sans crash ni fuite ; reprise après 3 coupures réseau | Tests de soak |
| Batterie / thermique | Consommation mesurée et documentée par profil ; alerte à partir du statut thermique `MODERATE` | Battery Historian / Instruments |
| Mémoire iOS | Pic extension < 45 Mo (limite ~50 Mo) | Instruments |
| Taille | APK < 40 Mo (WebRTC inclus) ; page web < 50 Ko gzip | CI |
| Sécurité | Aucune écoute hors interface hotspot ; jeton obligatoire ; contrôle désactivé par défaut | Revue + tests d'intrusion locaux |
| Vie privée | Zéro télémétrie par défaut ; aucune donnée d'écran sur disque ou réseau externe | Analyse réseau |
| Accessibilité | Contraste élevé, cibles tactiles ≥ 44 px sur la page Tesla, textes lisibles à distance | Revue UI |
| Langues | Français (v1), anglais (v1.1) | Revue |

---

## 9. Sécurité et vie privée

### 9.1 Menaces et parades

| Menace | Parade |
|--------|--------|
| Un autre appareil du hotspot ouvre l'URL | Jeton de session 6 caractères régénéré à chaque partage + limitation à 5 échecs/min puis blocage 60 s ; un seul viewer à la fois |
| Hotspot sans mot de passe | Avertissement dans l'app et dans l'aide ; recommandation WPA2/WPA3 |
| Écoute passive | WPA2 chiffre le lien AP↔client ; le contenu n'est jamais envoyé hors du hotspot ; pas de TLS auto-signé (avertissements navigateur contre-productifs) |
| Fuite du serveur sur le réseau Wi-Fi domestique /cellulaire | Socket lié explicitement à l'interface AP ; vérification par test (connexion depuis un autre appareil du Wi-Fi client refusée) |
| Contrôle non désiré du téléphone | Contrôle OFF par défaut, réarmé par session, notification permanente, journal des commandes, coupure immédiate à l'arrêt |
| Commandes malveillantes (coordonnées hors bornes, flood) | Validation stricte, bornage [0,1], limitation de débit (ex. 120 événements/s), rejet silencieux + statistiques |
| Accès à la page de diagnostic | `/probe` ne divulgue aucune donnée de session ; pas de jeton affiché |
| Persistance de données | Aucune capture enregistrée ; journaux locaux limités aux événements techniques, purge à 24 h, désactivables |

### 9.2 Vie privée par conception

- Indicateur système Android de partage d'écran + notification TeslaMirror visibles en permanence.
- Aucun compte, aucun analytics tiers, aucun appel réseau hors hotspot.
- L'utilisateur est averti que **tout le contenu affiché sur le téléphone est visible dans la voiture** (notifications, mots de passe, messages) ; l'app propose un mode « Ne pas déranger » à activer avant le partage (option).

### 9.3 Aspects légaux et conditions d'utilisation

- Respect des conditions d'utilisation du véhicule et du navigateur embarqué : aucun contournement des restrictions, aucune modification du véhicule.
- Usage prévu **à l'arrêt** ou par un passager, dans le respect du code de la route local ; la responsabilité de l'utilisateur est rappelée à la première utilisation.
- Ne contourne aucune protection DRM/HDCP ; les contenus protégés restent noirs ou muets (limite assumée).
- Conformité RGPD : aucune donnée personnelle collectée côté serveur ; politique de confidentialité obligatoire pour les stores.

---

## 10. Limitations connues et parades

| Limitation | Effet | Parade / message |
|------------|-------|------------------|
| Applications avec `FLAG_SECURE` (banques, Netflix, Disney+, etc.) | Écran noir ou fenêtre noire dans le miroir | Message « Contenu protégé non partageable » ; limite documentée |
| DRM audio | Silence | Message « Audio protégé non capturable » |
| Apps refusant la capture audio | Silence | Idem |
| Contrôle sur iOS | Impossible | Fonction absente de l'app iOS, expliquée dans l'aide |
| Latence des gestes discrets | Pas de glisser-déposer continu parfait | Mode pavé tactile, segmentation des glissements |
| Navigateur Tesla occupé ou indisponible | Pas de miroir | Rappel : navigateur utilisable uniquement à l'arrêt |
| Coupure du hotspot / veille du véhicule | Flux interrompu | Reconnexion automatique, jeton conservé |
| Surchauffe du téléphone | Images saccadées | Profil Économie automatique, conseil de brancher le chargeur et d'aérer |
| Constructeurs Android tuant les services | Arrêt du partage | Foreground service + demande d'exemption d'optimisation de batterie (guide) |

---

## 11. Plan de livraison

### Lot 0 — Sonde de compatibilité Tesla (1 à 2 jours)

- **Livrable** : page `/probe` statique, servie depuis un PC ou un téléphone sur hotspot, testée sur la Tesla cible.
- **Contenu** : user-agent, résolution/DPR, WebGL, support `RTCPeerConnection` et codecs (`H264`, `VP8`, `AV1`), `MediaSource.isTypeSupported` (profils H.264), WebSocket binaire, Pointer Events, `requestFullscreen`, lecture autoplay muette, saisie clavier dans un `<input>`, test MSE H.264 court.
- **Critère de sortie** : rapport `docs/compat-report.md` avec le transport principal validé (WebRTC ou MSE) et les dimensions d'écran utiles.

### Lot 1 — Android, miroir seul (2 à 3 semaines)

- App + foreground service + page Tesla + WebRTC (ou MSE selon Lot 0) + reconnexion + profils.
- **État d'avancement** : la **page Tesla** (`web/viewer/`, transport MSE/WS H.264, protocole §7.2 dont contrôle et clavier) et un **simulateur téléphone** Node (`tools/phone-sim.mjs`) sont prêts et testés de bout en bout dans Firefox headless. L'**application Android** (module `android/`, Java pur + API framework, sans Gradle) est écrite et l'**APK debug signé** est produit : capture `MediaProjection` → `MediaCodec` H.264 → `VirtualDisplay`, muxeur fMP4, serveur embarqué (§7.5), foreground service `mediaProjection`, profils, UI programmatique, service d'accessibilité (Lot 2) et page `web/viewer/` embarquée. **Vérifié automatiquement** : cœur Java pur (0 import Android, 420 tests JVM : protocole, session, contrôle/accessibilité, profils, muxeur, serveur HTTP/WS), E2E Firefox headless du muxeur + serveur Java réels (19/19 : décodage MSE 640×360 ~30 i/s, contrôle `pointer`, profil), compilation/DEX/signature v3/contenu de l'APK. **Non vérifié** : exécution sur téléphone réel ou émulateur (aucun disponible) — consentement, capture/encodage matériel, IP hotspot, notification, gestes d'accessibilité ; latence réelle, soak 30 min et test Tesla restent à faire. WebRTC n'est pas implémenté (MSE/WS retenu en attendant le rapport de sonde).
- **Critères d'acceptation** :
  - 10 démarrages successifs sans échec ; démarrage → première image ≤ 10 s ;
  - latence P50 ≤ 150 ms / P95 ≤ 250 ms en 5 GHz, ≥ 28 i/s ;
  - rechargement de la page Tesla → image en ≤ 3 s ;
  - session de 30 min sans crash ; aucun écouteur hors AP ;
  - test sur au moins 2 téléphones (Android 12 et 15) et la Tesla cible.

### Lot 2 — Android, contrôle (2 semaines)

- Service d'accessibilité, gestes, boutons système, texte, rails de la page Tesla, interrupteur de contrôle.
- **État d'avancement** : implémenté dans l'APK (`TeslaAccessibilityService` : `dispatchGesture` appui court/appui long/glissement/pincement/molette, `performGlobalAction` Retour/Accueil/Récents/Verrouiller, volume `AudioManager`, texte `ACTION_SET_TEXT` + `ACTION_IME_ENTER`/repli collage ; interrupteur « Autoriser le contrôle » désactivé par défaut à chaque nouvelle session (nouvelle `Session` à chaque démarrage du partage ; il se réactive à la main ou par le message `control` du viewer si `available=true`), notification persistante « Miroir actif — … · contrôle autorisé » quand il est actif, arrêt du partage qui coupe contrôle et spectateurs ; `control.available` lié au service d'accessibilité). **À valider sur appareil réel** : précision des gestes, apps tierces, latence P95.
- **Critères d'acceptation** :
  - 20/20 appuis atteignent la cible sur 3 tailles de cibles ;
  - balayage, appui long et pincement (Photos) fonctionnels ;
  - texte saisi dans WhatsApp et Chrome (champ de recherche) ;
  - Retour/Accueil/Récents opérationnels ;
  - contrôle OFF → aucun geste appliqué (test avec 50 commandes) ;
  - latence de contrôle P95 ≤ 200 ms ;
  - tests de sécurité : mauvais jeton refusé, flood rejeté, accès hors AP refusé.

### Lot 3 — iOS, miroir seul (3 à 4 semaines)

- App + Broadcast Upload Extension + VideoToolbox + WS/fMP4 + MSE.
- **Avancement** : code écrit (`ios/`, voir §7.6 et `ios/README.md`) — app conteneur SwiftUI,
  extension ReplayKit, encodeur VideoToolbox, portage Swift du cœur (muxeur, session, serveur
  HTTP/WS), assets viewer, XCTest (parité octet pour octet du muxeur avec Android), workflow
  GitHub Actions macOS produisant un IPA non signé, vérifications locales `npm run test:ios`.
  **Non compilé ni exécuté sur le poste de développement (Windows, sans Mac/Xcode/iPhone)** :
  la compilation, les XCTest et la validation sur iPhone réel (y compris App Group avec Apple
  ID gratuit, non confirmé) restent à faire.
- **Critères d'acceptation** :
  - latence P50 ≤ 250 ms / P95 ≤ 400 ms ;
  - pic mémoire de l'extension < 45 Mo ;
  - session de 20 min sans terminaison par l'OS ;
  - reconnexion ≤ 3 s ; hotspot 2,4 GHz fonctionnel en profil Économie ;
  - limite « pas de contrôle » clairement présentée dans l'app.

### Lot 4 — Finition et diffusion

- Onboarding illustré (FR), aide intégrée, diagnostic, i18n EN, tests automatisés, dossier de conformité stores, politique de confidentialité.
- Option : audio Android, mode paysage fin, profiles avancés.

### Estimation d'ensemble

≈ **8 à 10 semaines** pour une personne expérimentée sur Android + iOS + web, hors délais de validation des stores. Le Lot 0 est un prérequis bloquant pour le choix WebRTC/MSE.

---

## 12. Stratégie de test

### 12.1 Matrice minimale

| Élément | Cibles |
|---------|--------|
| Tesla | Véhicule cible (MCU à préciser) ; si possible comparer MCU2 et MCU3 |
| Android | Android 12 (milieu de gamme), Android 15/16 (Pixel ou Samsung), un constructeur à surcouche (Xiaomi/Oppo) |
| iOS | iPhone récent sous iOS 18 ou 26, plus un modèle d'entrée de gamme |
| Réseau | Hotspot 5 GHz et 2,4 GHz, avec et sans « Maximiser la compatibilité » (iOS) |
| Applis testées | Photos, Chrome, YouTube, WhatsApp, Maps, une app bancaire (écran noir attendu), Netflix (test DRM) |

### 12.2 Types de tests

- **Latence** : caméra 240 i/s filmant téléphone + écran Tesla ; compteur de millisecondes sur le téléphone ; dépouillement sur 30 mesures (P50/P95).
- **Contrôle** : horodatage dans la page Tesla à l'appui et journal Android à la réception du geste + capture de l'écran téléphone.
- **Soak** : 30 min (Android) / 20 min (iOS), surveillance mémoire, batterie, température, coupures Wi-Fi forcées.
- **Sécurité** : accès depuis un autre client du hotspot, mauvais jeton répété, requêtes malformées, flood.
- **Compatibilité** : page `/probe` sur chaque navigateur/Matériel ; rapport versionné.
- **Automatisation** : tests unitaires protocole/muxeur, test d'intégration-end-to-end avec navigateur headless (Chromium) simulant la page Tesla sur un réseau local.

### 12.3 Journal de bord des mesures

Chaque livraison produit un tableau : appareil, OS, Tesla, transport, profil, P50/P95 latence, i/s, batterie (%/10 min), mémoire, incidents.

---

## 13. Risques et parades

| # | Risque | Prob. | Impact | Parade |
|---|--------|-------|--------|--------|
| R1 | Le navigateur Tesla ne gère pas WebRTC (ou mal H.264) | Moyenne | Élevé | Lot 0 ; repli WS+MSE, puis MJPEG ; le protocole est abstrait |
| R2 | Décodage insuffisant sur MCU2 (Intel) | Moyenne | Moyen | Profil 720p/30 H.264 Baseline, i/s adaptatifs, mesure au Lot 0 |
| R3 | L'extension iOS dépasse 50 Mo | Moyenne | Élevé | Pas de WebRTC côté iOS, encodeur matériel, zéro allocation par image, profilage précoce |
| R4 | Politique Google Play sur l'API Accessibilité | Moyenne | Élevé | Usage déclaré et démontrable (contrôle de SON propre téléphone par l'utilisateur), vidéo de démonstration, formulaire ; sinon distribution TestFlight/APK directe en secours |
| R5 | Restrictions Android 14/15 sur MediaProjection | Faible | Moyen | Consentement par session, foreground service correct, tests sur Android 15/16 |
| R6 | IP du hotspot variable selon constructeur | Élevée | Faible | Détection des interfaces + affichage de l'IP réelle + aide manuelle |
| R7 | Le hotspot iOS se coupe (veille, mode économie) | Moyenne | Moyen | Guide : chargeur branché, « Maximiser la compatibilité », verrouillage auto désactivé |
| R8 | Applications DRM noires | Certaine | Faible | Documenté, message clair, hors périmètre |
| R9 | Surchauffe / batterie | Moyenne | Moyen | Profils, alerte thermique, conseils d'usage |
| R10 | Rechargement intempestif de la page Tesla | Moyenne | Faible | Reconnexion automatique par jeton, session persistante côté téléphone |
| R11 | Concurrence d'apps existantes (TesDisplay, Car Cast…) | — | — | Se différencier par : 100 % local sans compte, contrôle tactile complet Android, transparence et open-source éventuel |

---

## 14. Distribution et conformité

- **Android** : Play Store avec déclarations « Foreground Service (mediaProjection) », formulaire Sécurité des données (aucune collecte), politique de confidentialité, justification de l'usage de l'API Accessibilité. Prévoir un canal bêta (test interne/fermé). MinSdk 29, targetSdk à jour.
- **iOS** : App Store, justification ReplayKit « diffusion d'écran vers le navigateur de la voiture », pas de contournement de limites, App Privacy « Données non collectées ». TestFlight pour la bêta. Prévoir l'icône et la description mentionnant « lecture seule ».
- **Web** : page servie uniquement par le téléphone ; pas de site public nécessaire en v1.
- **Licence** : à décider (propriétaire ou open source, par ex. MIT/Apache 2.0 pour la page web et le protocole).

---

## 15. Décisions ouvertes (à arbitrer avant le Lot 1)

| # | Question | Proposition par défaut |
|---|----------|------------------------|
| D1 | Nom définitif de l'application, identifiants (`com.…`) | TeslaMirror, à confirmer |
| D2 | Transport principal si le Lot 0 montre que WebRTC fonctionne | WebRTC (Android) / MSE (iOS) |
| D3 | WebRTC côté Android : libwebrtc tierce (~15–25 Mo d'APK) acceptée ? | Oui, pour le MVP |
| D4 | Contrôle : réarmé à chaque session ou mémorisé ? | Réarmé à chaque session, option « se souvenir » |
| D5 | Distribution : stores publics ou usage personnel/APK ? | Bêta TestFlight + Play closed testing d'abord |
| D6 | Audio Android dès le Lot 1 ou en Lot 4 ? | Lot 4 (option) |
| D7 | Relais cloud (hors hotspot) en v2 ? | Non prioritaire |
| D8 | Version anglaise dès la v1 ? | FR en v1, EN en v1.1 |
| D9 | Open source ? | À décider (recommandé pour la confiance : pas de compte, pas de cloud) |

---

## Annexe A — Budget de latence (Android, WebRTC, 30 i/s)

| Étape | Durée typique |
|-------|---------------|
| Capture de la trame (moyenne) | 16 ms |
| Encodage matériel H.264 | 10–20 ms |
| Wi-Fi hotspot local | 3–10 ms |
| Tampon de gigue / décodage | 20–40 ms |
| Décodage + affichage Tesla (60 Hz) | 16–33 ms |
| **Total verre-à-verre visé** | **~80–150 ms (P50 ≤ 150 ms)** |
| Contrôle : événement → dispatchGesture → réaction visible | 40–120 ms supplémentaires |

## Annexe B — Glossaire

- **Hotspot / AP** : point d'accès Wi-Fi créé par le téléphone.
- **MediaProjection** : API Android de capture d'écran (avec consentement).
- **ReplayKit** : framework Apple de capture/diffusion d'écran.
- **MSE** : Media Source Extensions, lecture de flux segmenté dans le navigateur.
- **fMP4** : MP4 fragmenté, conteneur du flux H.264.
- **WebRTC** : pile de communication temps réel (vidéo, audio, données).
- **dispatchGesture** : API Android d'injection de gestes via un service d'accessibilité.
- **FLAG_SECURE** : indicateur empêchant la capture d'une fenêtre.
- **P50 / P95** : médiane / 95e centile d'une distribution de mesures.
