import SwiftUI

@main
struct TerrapinTunnelApp: App {
    var body: some Scene {
        WindowGroup {
            ZStack {
                Color(red: 0.031, green: 0.035, blue: 0.043).ignoresSafeArea()
                VStack(spacing: 12) {
                    Text("TT-84 // TERRAPIN TUNNEL")
                        .font(.system(size: 18, weight: .bold, design: .monospaced))
                        .foregroundStyle(Color(red: 0.30, green: 1.0, blue: 0.53))
                    Text("PHASE 0 SCAFFOLD READY")
                        .font(.system(size: 13, weight: .medium, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.75))
                }
            }
        }
    }
}
