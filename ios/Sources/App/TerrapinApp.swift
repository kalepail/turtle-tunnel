import SwiftUI

// =============================================================================
// TERRAPIN TUNNEL — NATIVE iOS / iPadOS APP ENTRY
// Defers system edge gestures during active flight so bottom Touch Deck drags
// never summon iPad Dock / Home indicator.
// =============================================================================

struct CabinetContainerRepresentable: UIViewControllerRepresentable {
    let coordinator: GameCoordinator

    func makeUIViewController(context: Context) -> CabinetViewController {
        CabinetViewController(coordinator: coordinator)
    }

    func updateUIViewController(_ uiViewController: CabinetViewController, context: Context) {}
}

struct RootGameView: View {
    @StateObject private var coordinator = GameCoordinator()
    @Environment(\.scenePhase) private var scenePhase

    private var accentColor: Color {
        let a = coordinator.chrome.palette.accent
        return Color(red: Double(a.r), green: Double(a.g), blue: Double(a.b))
    }

    private var isActiveFlight: Bool {
        let st = coordinator.chrome.gameState
        return (st == .playing || st == .freeSky) && !coordinator.chrome.settingsOpen && !coordinator.chrome.pendingHighScore
    }

    var body: some View {
        ZStack {
            CabinetContainerRepresentable(coordinator: coordinator)
                .ignoresSafeArea()

            if coordinator.chrome.settingsOpen {
                SettingsModalView(
                    accentColor: accentColor,
                    activeSeedShort: coordinator.chrome.shortSeedTag,
                    autoPlayEnabled: coordinator.chrome.autoPlayEnabled,
                    phosphorLabel: coordinator.chrome.palette.label,
                    sfxEnabled: coordinator.chrome.sfxEnabled,
                    hapticsEnabled: coordinator.chrome.hapticsEnabled,
                    perfHudVisible: coordinator.chrome.perfHudVisible,
                    isPaused: coordinator.chrome.gameState == .paused,
                    onCycleSeed: { coordinator.cycleSeed() },
                    onToggleAuto: { coordinator.toggleAutoPlay() },
                    onCyclePhosphor: { coordinator.cyclePhosphor() },
                    onToggleSfx: { coordinator.toggleSfx() },
                    onToggleHaptics: { coordinator.toggleHaptics() },
                    onTogglePerfHud: { coordinator.togglePerfHud() },
                    onClose: { coordinator.closeSettings() }
                )
                .transition(.opacity)
            }

            if coordinator.chrome.pendingHighScore {
                InitialsModalView(
                    accentColor: accentColor,
                    score: coordinator.chrome.highScoreToSave,
                    initialValue: coordinator.chrome.lastInitials,
                    onSave: { coordinator.saveHighScore(initials: $0) },
                    onCancel: { coordinator.cancelHighScorePrompt() }
                )
                .transition(.opacity)
            }
        }
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .defersSystemGestures(on: isActiveFlight ? .all : [])
        .preferredColorScheme(.dark)
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                coordinator.setBackgrounded(false)
            case .inactive, .background:
                coordinator.setBackgrounded(true)
            @unknown default:
                break
            }
        }
    }
}

@main
struct TerrapinTunnelApp: App {
    var body: some Scene {
        WindowGroup {
            RootGameView()
        }
    }
}
