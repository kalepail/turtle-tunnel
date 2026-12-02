import SwiftUI

// =============================================================================
// PURE ASCII CRT SYSTEM SETTINGS MODAL (Outer-Cabinet Overlay)
// Matches index.html / styles.css .settings-overlay (keeps menu open on seed cycle).
// =============================================================================

struct SettingsModalView: View {
    let accentColor: Color
    let activeSeedShort: String
    let autoPlayEnabled: Bool
    let phosphorLabel: String
    let sfxEnabled: Bool
    let hapticsEnabled: Bool
    let perfHudVisible: Bool
    let isPaused: Bool

    let onCycleSeed: () -> Void
    let onToggleAuto: () -> Void
    let onCyclePhosphor: () -> Void
    let onToggleSfx: () -> Void
    let onToggleHaptics: () -> Void
    let onTogglePerfHud: () -> Void
    let onClose: () -> Void

    var body: some View {
        ZStack {
            Color(red: 2.0 / 255.0, green: 5.0 / 255.0, blue: 4.0 / 255.0)
                .opacity(0.86)
                .ignoresSafeArea()
                .onTapGesture { onClose() }

            ViewThatFits(in: .vertical) {
                sheetCard
                ScrollView(.vertical, showsIndicators: false) {
                    sheetCard
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settingsOverlay")
    }

    private var sheetCard: some View {
        VStack(spacing: 10) {
                Text("+==============================+")
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(accentColor.opacity(0.78))
                    .lineLimit(1)

                HStack {
                    Text("== TT-84 SYSTEM MENU ==")
                        .font(.system(size: 12, weight: .bold, design: .monospaced))
                        .tracking(1.6)
                        .foregroundStyle(Color(red: 0.94, green: 1.0, blue: 0.96))
                        .shadow(color: accentColor.opacity(0.7), radius: 6)
                    Spacer()
                    Circle()
                        .fill(accentColor)
                        .frame(width: 8, height: 8)
                        .shadow(color: accentColor, radius: 5)
                }
                .padding(.bottom, 6)
                .overlay(alignment: .bottom) {
                    Rectangle()
                        .fill(accentColor.opacity(0.32))
                        .frame(height: 1)
                }

                LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                    sheetButton(label: "SEED: \(activeSeedShort)", isOn: true, id: "sysBtnSeed", action: onCycleSeed)
                    sheetButton(label: "AI: \(autoPlayEnabled ? "ON" : "OFF")", isOn: autoPlayEnabled, id: "sysBtnAuto", action: onToggleAuto)
                    sheetButton(label: phosphorLabel, isOn: true, id: "sysBtnPhosphor", action: onCyclePhosphor)
                    sheetButton(label: "SFX: \(sfxEnabled ? "ON" : "OFF")", isOn: sfxEnabled, id: "sysBtnSfx", action: onToggleSfx)
                    sheetButton(label: "HAPTIC: \(hapticsEnabled ? "ON" : "OFF")", isOn: hapticsEnabled, id: "sysBtnHaptics", action: onToggleHaptics)
                    sheetButton(label: "PERF: \(perfHudVisible ? "ON" : "OFF")", isOn: perfHudVisible, id: "sysBtnPerf", action: onTogglePerfHud)
                }

                Button(action: onClose) {
                    Text(isPaused ? "[ RESUME FLIGHT ]" : "[ CLOSE MENU ]")
                        .font(.system(size: 12, weight: .bold, design: .monospaced))
                        .tracking(1.5)
                        .foregroundStyle(Color(red: 0.94, green: 1.0, blue: 0.96))
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(accentColor.opacity(0.14), ignoresSafeAreaEdges: [])
                        .overlay(Rectangle().stroke(accentColor, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("sysBtnClose")
                .padding(.top, 4)

                Text("+==============================+")
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(accentColor.opacity(0.78))
                    .lineLimit(1)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(maxWidth: 360)
            .background {
                Rectangle()
                    .fill(Color(red: 3.0 / 255.0, green: 8.0 / 255.0, blue: 5.0 / 255.0).opacity(0.97))
                    .shadow(color: accentColor.opacity(0.28), radius: 18)
            }
            .overlay(Rectangle().stroke(accentColor, lineWidth: 1))
            .padding(16)
    }

    @ViewBuilder
    private func sheetButton(label: String, isOn: Bool, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Circle()
                    .fill(isOn ? accentColor : Color(red: 0.28, green: 0.31, blue: 0.35))
                    .frame(width: 6, height: 6)
                    .shadow(color: isOn ? accentColor : .clear, radius: 4)
                Text(label)
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .tracking(0.8)
                    .foregroundStyle(isOn ? accentColor : Color(red: 0.68, green: 0.72, blue: 0.76).opacity(0.72))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .padding(.horizontal, 8)
            .background(Color(red: 4.0 / 255.0, green: 10.0 / 255.0, blue: 7.0 / 255.0).opacity(0.92), ignoresSafeAreaEdges: [])
            .overlay(
                Rectangle().stroke(
                    isOn ? accentColor.opacity(0.42) : Color(red: 0.68, green: 0.72, blue: 0.76).opacity(0.25),
                    lineWidth: 1
                )
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }
}
