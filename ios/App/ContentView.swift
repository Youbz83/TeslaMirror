import SwiftUI
import UIKit

/// Écran unique de l'application : URL à ouvrir dans la Tesla, profil, bouton de diffusion
/// ReplayKit, marche à suivre et limites du miroir iOS (miroir seul, sans contrôle ni audio).
struct ContentView: View {
  @EnvironmentObject private var model: MirrorViewModel
  @State private var copied = false

  private var extensionId: String {
    return (Bundle.main.bundleIdentifier ?? "com.teslamirror.ios") + ".broadcast"
  }

  private let accent = Color(red: 0.13, green: 0.83, blue: 0.93)
  private let muted = Color(red: 0.58, green: 0.65, blue: 0.76)

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          statusCard
          urlCard
          profileCard
          broadcastCard
          stepsCard
          limitsCard
        }
        .padding(18)
        .frame(maxWidth: 620, alignment: .leading)
        .frame(maxWidth: .infinity)
      }
      .background(Color(red: 0.02, green: 0.03, blue: 0.06).ignoresSafeArea())
      .navigationTitle("TeslaMirror")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .navigationBarTrailing) {
          Button("Actualiser") { model.refresh() }
        }
      }
    }
    .preferredColorScheme(.dark)
    .onAppear {
      LocalNetworkPermission.requestIfNeeded()
      model.refresh()
    }
    .onReceive(model.networkTimer) { _ in
      model.refreshNetwork()
    }
  }

  /* ================================================================ */
  /* Cartes                                                           */
  /* ================================================================ */

  private var statusCard: some View {
    card("Miroir téléphone → navigateur Tesla") {
      HStack(spacing: 10) {
        Circle()
          .fill(model.runningPort != nil ? Color.green : muted)
          .frame(width: 10, height: 10)
        Text(model.runningPort != nil ? "Diffusion en cours · port \(model.effectivePort)" : "Diffusion arrêtée")
          .font(.headline)
      }
      Text(model.shared
           ? "Réglages partagés avec l'extension (App Group)."
           : "Mode sans App Group : jeton déterministe, port 8765, profil Équilibré au démarrage. Le profil reste modifiable à chaud depuis la page miroir.")
        .font(.footnote)
        .foregroundColor(muted)
    }
  }

  private var urlCard: some View {
    card("Adresse à ouvrir dans la Tesla") {
      Text(model.url)
        .font(.system(.title3, design: .monospaced).weight(.semibold))
        .foregroundColor(accent)
        .textSelection(.enabled)
        .minimumScaleFactor(0.6)
        .lineLimit(2)
      HStack(spacing: 12) {
        Button {
          UIPasteboard.general.string = model.url
          copied = true
        } label: {
          Label(copied ? "Copié" : "Copier l'URL", systemImage: copied ? "checkmark" : "doc.on.doc")
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .tint(Color(red: 0.05, green: 0.55, blue: 0.65))
      }
      Text("Jeton \(model.token) · écoute sur \(model.ip):\(model.effectivePort). L'adresse change si le partage de connexion est relancé ou l'app réinstallée.")
        .font(.footnote)
        .foregroundColor(muted)
    }
  }

  private var profileCard: some View {
    card("Profil d'encodage") {
      Picker("Profil", selection: Binding(
        get: { model.profile },
        set: { model.setProfile($0) }
      )) {
        Text("Économie").tag("eco")
        Text("Équilibré").tag("balanced")
        Text("Qualité").tag("quality")
      }
      .pickerStyle(.segmented)
      .disabled(!model.shared)
      .opacity(model.shared ? 1 : 0.55)

      Text(profileSummary(model.profile))
        .font(.footnote)
        .foregroundColor(muted)
      if !model.shared {
        Text("Le choix est verrouillé ici sans App Group : le profil par défaut est Équilibré au démarrage, et il reste modifiable à tout moment depuis la page miroir (rail de droite « Qualité »).")
          .font(.footnote)
          .foregroundColor(muted)
      }
    }
  }

  private func profileSummary(_ name: String) -> String {
    switch name {
    case "eco":
      return "Économie : 1200 px de grand côté, 15 i/s, 1,2 Mbit/s. Recommandé en partage de connexion / Wi-Fi 2,4 GHz."
    case "quality":
      return "Qualité : 2400 px de grand côté (1080 px de large max en portrait), 30 i/s, 6 Mbit/s. Pour un bon Wi-Fi 5 GHz."
    default:
      return "Équilibré : 1600 px de grand côté, 30 i/s, 3 Mbit/s. Bon compromis netteté / débit."
    }
  }

  private var broadcastCard: some View {
    card("Démarrer la diffusion") {
      HStack(spacing: 14) {
        BroadcastPickerView(preferredExtension: extensionId)
          .frame(width: 56, height: 56)
        VStack(alignment: .leading, spacing: 4) {
          Text("Appuyez sur le bouton rouge").font(.headline)
          Text("Puis « Démarrer la diffusion ». Vous pouvez quitter l'app : le partage continue tant que le voyant rouge est actif.")
            .font(.footnote)
            .foregroundColor(muted)
        }
      }
    }
  }

  private var stepsCard: some View {
    card("Marche à suivre") {
      step(1, "Activez le partage de connexion de l'iPhone (Réglages › Partage de connexion) et connectez le Wi-Fi de la Tesla à cet iPhone.")
      step(2, "Démarrez la diffusion avec le bouton ci-dessus. La page miroir est alors servie par l'extension sur le port 8765 (ou 8770 s'il est occupé).")
      step(3, "Dans le navigateur de la Tesla, ouvrez l'adresse affichée ci-dessus (l'IP est en général 172.20.10.x côté Tesla).")
      step(4, "Dans la page, appuyez sur « Démarrer » : le miroir s'affiche en quelques secondes. En paysage, tournez l'iPhone pour passer en plein écran.")
    }
  }

  private var limitsCard: some View {
    card("Limites sur iPhone") {
      bullet("Miroir seul : iOS interdit d'injecter des touchers vers le téléphone. La page miroir affiche l'image, le bouton de contrôle y est désactivé, et seuls le choix du profil (« Qualité ») et l'agrandissement local restent actifs côté Tesla.")
      bullet("Pas d'audio : ReplayKit n'expose le son des apps qu'avec des restrictions ; TeslaMirror ne transmet que la vidéo.")
      bullet("Environ 20 min par diffusion : ReplayKit arrête la diffusion au bout d'environ 20 minutes ou si vous répondez à un appel ; relancez-la depuis le Centre de contrôle.")
      bullet("Après une rotation de l'écran, un nouveau format vidéo est envoyé : la page miroir se recale automatiquement en une à deux secondes.")
    }
  }

  /* ================================================================ */
  /* Composants                                                       */
  /* ================================================================ */

  private func card<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(title.uppercased())
        .font(.caption.weight(.semibold))
        .foregroundColor(muted)
      content()
    }
    .padding(16)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color(red: 0.07, green: 0.10, blue: 0.16)))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.06), lineWidth: 1))
  }

  private func step(_ n: Int, _ text: String) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Text("\(n)")
        .font(.footnote.weight(.bold))
        .foregroundColor(Color(red: 0.02, green: 0.03, blue: 0.06))
        .frame(width: 22, height: 22)
        .background(Circle().fill(accent))
      Text(text)
        .font(.subheadline)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func bullet(_ text: String) -> some View {
    HStack(alignment: .top, spacing: 8) {
      Text("•").foregroundColor(accent)
      Text(text)
        .font(.footnote)
        .foregroundColor(muted)
        .fixedSize(horizontal: false, vertical: true)
    }
  }
}
