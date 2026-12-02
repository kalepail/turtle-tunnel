import SwiftUI

// =============================================================================
// PURE ASCII CRT HIGH-SCORE 3-LETTER INITIALS MODAL
// =============================================================================

struct InitialsModalView: View {
    let accentColor: Color
    let score: Int
    @State private var initials: String
    @FocusState private var isFocused: Bool

    let onSave: (String) -> Void
    let onCancel: () -> Void

    init(accentColor: Color, score: Int, initialValue: String, onSave: @escaping (String) -> Void, onCancel: @escaping () -> Void) {
        self.accentColor = accentColor
        self.score = score
        self._initials = State(initialValue: initialValue)
        self.onSave = onSave
        self.onCancel = onCancel
    }

    private var sanitizedInitials: String {
        let allowed = initials.uppercased().unicodeScalars.filter {
            ($0.value >= 65 && $0.value <= 90) || ($0.value >= 48 && $0.value <= 57)
        }
        return String(String.UnicodeScalarView(allowed.prefix(3)))
    }

    var body: some View {
        ZStack {
            Color(red: 2.0 / 255.0, green: 5.0 / 255.0, blue: 4.0 / 255.0)
                .opacity(0.80)
                .ignoresSafeArea()

            ScrollView(.vertical, showsIndicators: false) {
                cardContent
                    .containerRelativeFrame(.vertical, alignment: .center)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .onAppear { isFocused = true }
        .accessibilityIdentifier("initialsOverlay")
    }

    private var cardContent: some View {
        VStack(spacing: 10) {
                Text("+==========================+")
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(accentColor.opacity(0.78))

                Text("*** NEW HIGH SCORE ***")
                    .font(.system(size: 13, weight: .bold, design: .monospaced))
                    .tracking(1.6)
                    .foregroundStyle(Color(red: 0.94, green: 1.0, blue: 0.96))
                    .shadow(color: accentColor.opacity(0.7), radius: 6)

                Text("SCORE: \(score)")
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(accentColor)

                TextField("AAA", text: $initials)
                    .font(.system(size: 24, weight: .bold, design: .monospaced))
                    .multilineTextAlignment(.center)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled(true)
                    .foregroundStyle(Color(red: 0.94, green: 1.0, blue: 0.96))
                    .frame(width: 140, height: 48)
                    .background(Color(red: 2.0 / 255.0, green: 5.0 / 255.0, blue: 3.0 / 255.0))
                    .overlay(Rectangle().stroke(accentColor, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
                    .focused($isFocused)
                    .onChange(of: initials) { _, newValue in
                        let filtered = String(newValue.uppercased().unicodeScalars.filter {
                            ($0.value >= 65 && $0.value <= 90) || ($0.value >= 48 && $0.value <= 57)
                        }.prefix(3))
                        if filtered != newValue {
                            initials = filtered
                        }
                    }
                    .onSubmit {
                        let clean = sanitizedInitials
                        onSave(clean.isEmpty ? "AAA" : clean)
                    }
                    .accessibilityIdentifier("initialsInput")

                Text("ENTER 3 INITIALS")
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .foregroundStyle(accentColor.opacity(0.78))

                HStack(spacing: 10) {
                    Button(action: onCancel) {
                        Text("[ SKIP ]")
                            .font(.system(size: 11, weight: .bold, design: .monospaced))
                            .foregroundStyle(Color(red: 0.68, green: 0.72, blue: 0.76))
                            .frame(minWidth: 88, minHeight: 44)
                            .overlay(Rectangle().stroke(Color(red: 0.68, green: 0.72, blue: 0.76).opacity(0.4), lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("initialsSkip")

                    Button(action: {
                        let clean = sanitizedInitials
                        onSave(clean.isEmpty ? "AAA" : clean)
                    }) {
                        Text("[ SAVE SCORE ]")
                            .font(.system(size: 11.5, weight: .bold, design: .monospaced))
                            .tracking(1.2)
                            .foregroundStyle(Color(red: 0.94, green: 1.0, blue: 0.96))
                            .frame(minWidth: 140, minHeight: 44)
                            .background(accentColor.opacity(0.14))
                            .overlay(Rectangle().stroke(accentColor, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("initialsSave")
                }

                Text("+==========================+")
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(accentColor.opacity(0.78))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: 330)
            .background(Color(red: 3.0 / 255.0, green: 8.0 / 255.0, blue: 5.0 / 255.0).opacity(0.97))
            .overlay(Rectangle().stroke(accentColor, lineWidth: 1))
            .shadow(color: accentColor.opacity(0.32), radius: 20)
            .padding(16)
    }
}
