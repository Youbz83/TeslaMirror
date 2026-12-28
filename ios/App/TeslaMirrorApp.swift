import SwiftUI

@main
struct TeslaMirrorApp: App {
  @StateObject private var model = MirrorViewModel()
  @Environment(\.scenePhase) private var scenePhase

  var body: some Scene {
    WindowGroup {
      ContentView()
        .environmentObject(model)
    }
    .onChange(of: scenePhase) { phase in
      if phase == .active { model.refresh() }
    }
  }
}
