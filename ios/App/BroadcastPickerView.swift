import SwiftUI
import UIKit
import ReplayKit

/// Bouton système de diffusion ReplayKit (`RPSystemBroadcastPickerView`) configuré pour
/// n'afficher que l'extension TeslaMirror : un appui ouvre la feuille « Diffuser ».
struct BroadcastPickerView: UIViewRepresentable {
  /// Identifiant de bundle de l'extension de diffusion (INFO : `com.teslamirror.ios.broadcast`).
  let preferredExtension: String

  func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
    let view = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 56, height: 56))
    view.preferredExtension = preferredExtension
    view.showsMicrophoneButton = false
    view.backgroundColor = .clear
    if let button = view.subviews.compactMap({ $0 as? UIButton }).first {
      button.tintColor = .white
    }
    return view
  }

  func updateUIView(_ uiView: RPSystemBroadcastPickerView, context: Context) {
    uiView.preferredExtension = preferredExtension
  }
}
