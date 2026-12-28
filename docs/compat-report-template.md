# Compte rendu — Lot 0 : compatibilité du navigateur Tesla

> À remplir après avoir exécuté la sonde `http://<IP-du-PC>:8080/probe/` dans la voiture.
> Les rapports JSON bruts sont dans `docs/probe-reports/probe-…-final-….json`.

## 1. Contexte du test

| Champ | Valeur |
|-------|--------|
| Date et heure | |
| Véhicule / année | |
| Écran / MCU (ex. MCU3 Ryzen, MCU2 Intel) | |
| Version logicielle du véhicule | |
| Navigateur (user-agent, visible dans le rapport) | |
| Téléphone ou PC servant la sonde | |
| Réseau (Wi-Fi maison, hotspot 5 GHz / 2,4 GHz) | |
| Fichier de rapport final | `docs/probe-reports/` |

## 2. Synthèse du rapport

| Test | Statut | Mesure / remarque |
|------|--------|-------------------|
| env (écran, DPR, GPU, cœurs) | | |
| apis | | |
| codecs (MSE / WebRTC / WebCodecs) | | |
| websocket (écho, RTT, débit) | | |
| webrtc-h264 | | |
| webrtc-vp8 | | |
| mse (H.264 Baseline fMP4) | | |
| autoplay | | |
| perf (rAF, drawImage) | | |
| storage | | |
| manual-touch (Pointer Events, multi-touch) | | |
| manual-keyboard (clavier Tesla dans `<input>`) | | |
| manual-fullscreen | | |

## 3. Observations manuelles

- Réactivité perçue de la page (chargement, fluidité) :
- Comportement du clavier Tesla (apparition, accents, majuscules, touche Entrée) :
- Comportement tactile (précision, glissement, deux doigts, zones de bord) :
- Plein écran (interface du navigateur masquée ou non) :
- Incidents, lenteurs, rechargements :

## 4. Décision pour le Lot 1

| Question | Réponse |
|----------|---------|
| Transport principal retenu | ☐ WebRTC H.264 (Android) ☐ WebSocket + MSE H.264 (Android + iOS) ☐ MJPEG |
| Repli retenu | |
| Profil par défaut recommandé (Économie / Équilibré / Qualité) | |
| Contrôle tactile viable depuis l'écran Tesla ? | ☐ oui ☐ non — précisions : |
| Clavier Tesla utilisable pour la saisie de texte ? | ☐ oui ☐ non — précisions : |
| Points de vigilance pour le Lot 1 | |

## 5. Actions

- [ ] Mettre à jour `SPEC.md` si une hypothèse est infirmée (support WebRTC, MSE, plein écran…).
- [ ] Archiver le rapport JSON final avec ce compte rendu.
- [ ] Lancer le Lot 1 avec le transport et le profil retenus.
