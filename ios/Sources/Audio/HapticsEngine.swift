import CoreHaptics
import Foundation
import UIKit

// =============================================================================
// COREHAPTICS + UIFEEDBACKGENERATOR ENGINE (HapticsEngine)
// Rich tactile cues mapped 1:1 to Terrapin Tunnel gameplay events & cabinet
// bezel microswitches, with clean no-op on hardware without Taptic Engine
// (e.g. iPad A16, iPad Pro, Simulator).
// =============================================================================

public final class HapticsEngine: HapticsEngineProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private var _isEnabled: Bool = true

    public var isEnabled: Bool {
        get {
            lock.lock()
            defer { lock.unlock() }
            return _isEnabled
        }
        set {
            lock.lock()
            _isEnabled = newValue
            lock.unlock()
        }
    }

    public let supportsHaptics: Bool

    private var engine: CHHapticEngine?
    private var engineNeedsRestart: Bool = false
    private var lastStarAt: Double = -1.0
    private var lastNearMissAt: Double = -1.0
    private var observers: [NSObjectProtocol] = []

    // UIKit fallback generators (lazily initialized and used on MainActor only)
    @MainActor private var lightImpact: UIImpactFeedbackGenerator?
    @MainActor private var mediumImpact: UIImpactFeedbackGenerator?
    @MainActor private var heavyImpact: UIImpactFeedbackGenerator?
    @MainActor private var rigidImpact: UIImpactFeedbackGenerator?
    @MainActor private var notificationGen: UINotificationFeedbackGenerator?

    public init(isEnabled: Bool = true) {
        self._isEnabled = isEnabled
        self.supportsHaptics = CHHapticEngine.capabilitiesForHardware().supportsHaptics
        installLifecycleObservers()
    }

    deinit {
        for token in observers {
            NotificationCenter.default.removeObserver(token)
        }
        observers.removeAll()
        engine?.stop(completionHandler: nil)
    }

    public func prepare() {
        guard supportsHaptics else { return }
        lock.lock()
        let enabled = _isEnabled
        lock.unlock()
        guard enabled else { return }

        ensureEngineStarted()
        DispatchQueue.main.async { [weak self] in
            self?.prepareFallbackGeneratorsMain()
        }
    }

    public func play(_ cue: HapticCue) {
        guard supportsHaptics else { return }

        lock.lock()
        guard _isEnabled else {
            lock.unlock()
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        switch cue {
        case .star:
            if now - lastStarAt < 0.028 {
                lock.unlock()
                return
            }
            lastStarAt = now
        case .nearMiss:
            if now - lastNearMissAt < 0.055 {
                lock.unlock()
                return
            }
            lastNearMissAt = now
        default:
            break
        }
        lock.unlock()

        if playCoreHapticsPattern(for: cue) {
            return
        }

        // Graceful fallback to UIImpactFeedbackGenerator / UINotificationFeedbackGenerator
        playFallback(for: cue)
    }

    // MARK: - CoreHaptics Engine Lifecycle

    private func ensureEngineStarted() {
        guard supportsHaptics else { return }
        lock.lock()
        let existing = engine
        let needsRestart = engineNeedsRestart
        lock.unlock()

        if let existing {
            if needsRestart {
                do {
                    try existing.start()
                    lock.lock()
                    engineNeedsRestart = false
                    lock.unlock()
                } catch {
                    lock.lock()
                    engineNeedsRestart = true
                    lock.unlock()
                }
            }
            return
        }

        do {
            let newEngine = try CHHapticEngine()
            newEngine.playsHapticsOnly = true
            newEngine.isAutoShutdownEnabled = true

            newEngine.stoppedHandler = { [weak self] _ in
                guard let self else { return }
                self.lock.lock()
                self.engineNeedsRestart = true
                self.lock.unlock()
            }

            newEngine.resetHandler = { [weak self] in
                guard let self else { return }
                self.restartEngineAfterReset()
            }

            try newEngine.start()
            lock.lock()
            self.engine = newEngine
            self.engineNeedsRestart = false
            lock.unlock()
        } catch {
            lock.lock()
            self.engine = nil
            self.engineNeedsRestart = true
            lock.unlock()
        }
    }

    private func restartEngineAfterReset() {
        guard supportsHaptics else { return }
        lock.lock()
        let currentEngine = engine
        let enabled = _isEnabled
        engineNeedsRestart = true
        lock.unlock()

        guard enabled, let currentEngine else { return }
        do {
            try currentEngine.start()
            lock.lock()
            engineNeedsRestart = false
            lock.unlock()
        } catch {
            lock.lock()
            engineNeedsRestart = true
            lock.unlock()
        }
    }

    private func installLifecycleObservers() {
        guard supportsHaptics else { return }
        let nc = NotificationCenter.default

        let bgObs = nc.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.lock.lock()
            let currentEngine = self.engine
            self.engineNeedsRestart = true
            self.lock.unlock()
            currentEngine?.stop(completionHandler: nil)
        }

        let fgObs = nc.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.restartEngineAfterReset()
        }

        observers = [bgObs, fgObs]
    }

    // MARK: - CoreHaptics Pattern Synthesis

    private func playCoreHapticsPattern(for cue: HapticCue) -> Bool {
        ensureEngineStarted()

        lock.lock()
        let currentEngine = engine
        let needsRestart = engineNeedsRestart
        lock.unlock()

        guard let currentEngine, !needsRestart else {
            return false
        }

        do {
            let pattern = try buildPattern(for: cue)
            let player = try currentEngine.makePlayer(with: pattern)
            try player.start(atTime: CHHapticTimeImmediate)
            return true
        } catch {
            lock.lock()
            engineNeedsRestart = true
            lock.unlock()
            return false
        }
    }

    private func buildPattern(for cue: HapticCue) throws -> CHHapticPattern {
        var events: [CHHapticEvent] = []
        var curves: [CHHapticParameterCurve] = []

        func transient(at time: TimeInterval, intensity: Float, sharpness: Float) -> CHHapticEvent {
            CHHapticEvent(
                eventType: .hapticTransient,
                parameters: [
                    CHHapticEventParameter(parameterID: .hapticIntensity, value: max(0.0, min(1.0, intensity))),
                    CHHapticEventParameter(parameterID: .hapticSharpness, value: max(0.0, min(1.0, sharpness))),
                ],
                relativeTime: time
            )
        }

        func continuous(at time: TimeInterval, duration: TimeInterval, intensity: Float, sharpness: Float) -> CHHapticEvent {
            CHHapticEvent(
                eventType: .hapticContinuous,
                parameters: [
                    CHHapticEventParameter(parameterID: .hapticIntensity, value: max(0.0, min(1.0, intensity))),
                    CHHapticEventParameter(parameterID: .hapticSharpness, value: max(0.0, min(1.0, sharpness))),
                ],
                relativeTime: time,
                duration: duration
            )
        }

        switch cue {
        case .uiClick:
            // Crisp arcade cabinet bezel microswitch click
            events.append(transient(at: 0.0, intensity: 0.55, sharpness: 0.95))

        case .star(let combo):
            // Light sparkling pickup that escalates cleanly with combo
            let step = Float(min(max(0, combo), 14))
            let intensity = min(0.65, 0.30 + step * 0.025)
            let sharpness = min(0.95, 0.65 + step * 0.02)
            events.append(transient(at: 0.0, intensity: intensity, sharpness: sharpness))

        case .gem:
            // Dual-pulse crystalline chime
            events.append(transient(at: 0.0, intensity: 0.55, sharpness: 0.85))
            events.append(transient(at: 0.055, intensity: 0.78, sharpness: 0.95))

        case .relic:
            // 4-note ascending treasure arpeggio
            let intensities: [Float] = [0.55, 0.65, 0.78, 0.92]
            let sharpnesses: [Float] = [0.72, 0.82, 0.90, 1.0]
            for i in 0..<4 {
                events.append(transient(at: Double(i) * 0.045, intensity: intensities[i], sharpness: sharpnesses[i]))
            }

        case .powerup:
            // Rising energy swell + bright peak cap
            events.append(continuous(at: 0.0, duration: 0.21, intensity: 0.85, sharpness: 0.65))
            events.append(transient(at: 0.19, intensity: 0.90, sharpness: 0.95))
            curves.append(CHHapticParameterCurve(
                parameterID: .hapticIntensityControl,
                controlPoints: [
                    CHHapticParameterCurve.ControlPoint(relativeTime: 0.0, value: 0.35),
                    CHHapticParameterCurve.ControlPoint(relativeTime: 0.19, value: 1.0),
                    CHHapticParameterCurve.ControlPoint(relativeTime: 0.21, value: 0.2),
                ],
                relativeTime: 0.0
            ))

        case .nearMiss:
            // Sharp whisper graze
            events.append(transient(at: 0.0, intensity: 0.42, sharpness: 0.90))

        case .missileLock:
            // Urgent radar double-ping
            events.append(transient(at: 0.0, intensity: 0.72, sharpness: 0.92))
            events.append(transient(at: 0.075, intensity: 0.90, sharpness: 0.98))

        case .missileBait:
            // Deflection thump + crisp bonus pop
            events.append(transient(at: 0.0, intensity: 0.78, sharpness: 0.42))
            events.append(transient(at: 0.055, intensity: 0.58, sharpness: 0.88))

        case .missileKill:
            // Deep detonation thud + 3-tap celebratory triple chime
            events.append(transient(at: 0.0, intensity: 0.95, sharpness: 0.40))
            events.append(continuous(at: 0.0, duration: 0.14, intensity: 0.75, sharpness: 0.28))
            events.append(transient(at: 0.05, intensity: 0.62, sharpness: 0.88))
            events.append(transient(at: 0.095, intensity: 0.72, sharpness: 0.94))
            events.append(transient(at: 0.14, intensity: 0.85, sharpness: 1.0))

        case .smash:
            // Heavy turbo boulder punch + short rock rumble
            events.append(transient(at: 0.0, intensity: 0.95, sharpness: 0.38))
            events.append(continuous(at: 0.0, duration: 0.10, intensity: 0.65, sharpness: 0.25))

        case .shieldBreak:
            // Glassy shatter crack + low shockwave decay
            events.append(transient(at: 0.0, intensity: 1.0, sharpness: 0.95))
            events.append(continuous(at: 0.01, duration: 0.22, intensity: 0.85, sharpness: 0.30))
            curves.append(CHHapticParameterCurve(
                parameterID: .hapticIntensityControl,
                controlPoints: [
                    CHHapticParameterCurve.ControlPoint(relativeTime: 0.0, value: 1.0),
                    CHHapticParameterCurve.ControlPoint(relativeTime: 0.22, value: 0.1),
                ],
                relativeTime: 0.01
            ))

        case .zoneUp:
            // 4-beat uplifting cavern breach fanfare
            let times: [TimeInterval] = [0.0, 0.07, 0.14, 0.21]
            let intensities: [Float] = [0.50, 0.62, 0.76, 0.92]
            for i in 0..<4 {
                events.append(transient(at: times[i], intensity: intensities[i], sharpness: 0.78))
            }

        case .summitClear:
            // Triumphant 7-pulse victory fanfare + warm swell
            let intensities: [Float] = [0.48, 0.56, 0.64, 0.72, 0.80, 0.88, 1.0]
            for i in 0..<7 {
                events.append(transient(at: Double(i) * 0.095, intensity: intensities[i], sharpness: 0.85))
            }
            events.append(continuous(at: 0.0, duration: 0.68, intensity: 0.45, sharpness: 0.45))

        case .crash:
            // Full-weight catastrophic impact + decaying sub-rumble
            events.append(transient(at: 0.0, intensity: 1.0, sharpness: 0.55))
            events.append(transient(at: 0.045, intensity: 0.92, sharpness: 0.75))
            events.append(continuous(at: 0.0, duration: 0.42, intensity: 0.95, sharpness: 0.22))
            curves.append(CHHapticParameterCurve(
                parameterID: .hapticIntensityControl,
                controlPoints: [
                    CHHapticParameterCurve.ControlPoint(relativeTime: 0.0, value: 1.0),
                    CHHapticParameterCurve.ControlPoint(relativeTime: 0.15, value: 0.65),
                    CHHapticParameterCurve.ControlPoint(relativeTime: 0.42, value: 0.05),
                ],
                relativeTime: 0.0
            ))
        }

        return try CHHapticPattern(events: events, parameterCurves: curves)
    }

    // MARK: - UIKit Feedback Generator Fallback

    private func playFallback(for cue: HapticCue) {
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                playFallbackMain(for: cue)
            }
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.playFallbackMain(for: cue)
            }
        }
    }

    @MainActor
    private func prepareFallbackGeneratorsMain() {
        if lightImpact == nil { lightImpact = UIImpactFeedbackGenerator(style: .light) }
        if mediumImpact == nil { mediumImpact = UIImpactFeedbackGenerator(style: .medium) }
        if heavyImpact == nil { heavyImpact = UIImpactFeedbackGenerator(style: .heavy) }
        if rigidImpact == nil { rigidImpact = UIImpactFeedbackGenerator(style: .rigid) }
        if notificationGen == nil { notificationGen = UINotificationFeedbackGenerator() }

        lightImpact?.prepare()
        mediumImpact?.prepare()
        heavyImpact?.prepare()
        rigidImpact?.prepare()
        notificationGen?.prepare()
    }

    @MainActor
    private func playFallbackMain(for cue: HapticCue) {
        prepareFallbackGeneratorsMain()
        switch cue {
        case .uiClick:
            lightImpact?.impactOccurred(intensity: 0.65)
        case .star(let combo):
            let intensity = CGFloat(min(0.8, 0.35 + Double(min(max(0, combo), 14)) * 0.03))
            lightImpact?.impactOccurred(intensity: intensity)
        case .gem, .missileBait:
            mediumImpact?.impactOccurred(intensity: 0.8)
        case .nearMiss:
            rigidImpact?.impactOccurred(intensity: 0.55)
        case .relic, .powerup, .zoneUp, .summitClear:
            notificationGen?.notificationOccurred(.success)
        case .missileLock:
            notificationGen?.notificationOccurred(.warning)
        case .missileKill, .smash:
            heavyImpact?.impactOccurred(intensity: 1.0)
        case .shieldBreak, .crash:
            notificationGen?.notificationOccurred(.error)
        }
    }
}
