import AudioToolbox
import AVFoundation
import Foundation
import os

// =============================================================================
// CALIBRATED NATIVE AVAUDIOENGINE MIXER + LOOPING THEME SOUNDTRACK + 8-BIT SFX
// Exact 1:1 behavioral & mix parity with src/audio.ts.
// =============================================================================

public struct ThemeTrackSpec: Equatable, Sendable {
    public let id: String
    public let title: String
    public let resourceName: String
    public let fileExtension: String

    public init(id: String, title: String, resourceName: String, fileExtension: String) {
        self.id = id
        self.title = title
        self.resourceName = resourceName
        self.fileExtension = fileExtension
    }
}

public final class AudioEngine: AudioEngineProtocol, @unchecked Sendable {
    public static let themeTracks: [ThemeTrackSpec] = [
        ThemeTrackSpec(
            id: "endless-bit-runner",
            title: "Endless Bit Runner",
            resourceName: "theme-1-endless-bit-runner-v1",
            fileExtension: "mp3"
        ),
        ThemeTrackSpec(
            id: "magenta-panic-runner",
            title: "Magenta Panic Runner",
            resourceName: "theme-2-magenta-panic-runner-v1",
            fileExtension: "mp3"
        ),
    ]

    // Calibrated bus constants matching src/audio.ts
    public static let musicBusGain: Double = 0.56
    public static let musicHighShelfHz: Float = 6000.0
    public static let musicHighShelfDb: Float = -3.0
    public static let musicToneOpenHz: Double = 20000.0
    public static let musicToneChronoHz: Double = 2400.0
    public static let musicChronoGain: Double = 0.84
    public static let farewellMuteDelaySec: Double = 0.085

    private static let fallbackBassSeq: [Double] = [
        110, 0, 110, 130.8, 146.8, 0, 164.8, 130.8,
        98, 0, 98, 110, 130.8, 0, 146.8, 164.8,
    ]

    private static let spaceChordSeq: [Double] = [
        261.63, 329.63, 392.0, 493.88, 587.33, 392.0, 329.63, 293.66,
    ]

    // Dependencies / configuration
    private static let logger = Logger(subsystem: "com.tinyanvil.terrapintunnel", category: "AudioEngine")
    private let resourceBundle: Bundle
    private let enableHardwareAudio: Bool

    // Control-plane synchronization (NEVER acquired by the real-time audio render block!)
    private let lock = NSRecursiveLock()
    private let controlQueue = DispatchQueue(label: "com.tinyanvil.terrapin.audio.control", qos: .userInitiated)
    private let hardwareQueue = DispatchQueue(label: "com.tinyanvil.terrapin.audio.hardware", qos: .userInitiated)
    private var hardwareStartInFlight = false

    // AVAudioEngine graph
    private var engine: AVAudioEngine?
    private var graphBuilt = false
    private var graphSampleRate: Double = 44100.0
    private var synthDSP: SynthDSP
    private var sfxSourceNode: AVAudioSourceNode?

    private var musicPlayerNode: AVAudioPlayerNode?
    private var musicInputMixer: AVAudioMixerNode?
    private var musicEQ: AVAudioUnitEQ?
    private var musicBusMixer: AVAudioMixerNode?
    private var masterMixer: AVAudioMixerNode?
    private var masterLimiter: AVAudioUnitEffect?

    // Track loading & playback state
    private var trackIdx: Int = 0
    private var currentAudioFile: AVAudioFile?
    private var trackScheduled = false
    private var scheduleGen: UInt64 = 0
    private var failedTracks = Set<Int>()
    private var useProceduralFallback = false

    // Engine & mixer state (starts muted by default)
    private var enabled = false
    private var backgrounded = false
    private var interrupted = false
    private var simulatedEngineRunning = false
    private var musicMode: MusicMode = .silent
    private var musicPlayingState = false
    private var pendingEnableChirpAt: Double = 0.0
    private var pendingStartJingleAt: Double = 0.0

    // Smooth gain & filter ramp state
    private var masterGainCurrent: Double = 0.0001
    private var masterGainStart: Double = 0.0001
    private var masterGainTarget: Double = 0.0001
    private var masterRampStartTime: Double = 0
    private var masterRampDuration: Double = 0

    private var musicFadeCurrent: Double = 0.0001
    private var musicFadeStart: Double = 0.0001
    private var musicFadeTarget: Double = 0.0001
    private var musicFadeStartTime: Double = 0
    private var musicFadeDuration: Double = 0

    private var musicDuckCurrent: Double = 1.0
    private var musicDuckStart: Double = 1.0
    private var musicDuckTarget: Double = 1.0
    private var musicDuckPhaseStart: Double = 0
    private var musicDuckAttackEnd: Double = 0
    private var musicDuckHoldUntil: Double = 0
    private var musicDuckReleaseEnd: Double = 0
    private var activeDuckGain: Double = 1.0

    private var chronoFilterActive = false
    private var musicToneCurrentHz: Double = AudioEngine.musicToneOpenHz
    private var musicToneTargetHz: Double = AudioEngine.musicToneOpenHz
    private var musicChronoGainCurrent: Double = 1.0
    private var musicChronoGainTarget: Double = 1.0
    private var lastRampTickTime: Double = 0

    // Timers & cancellation tokens
    private var rampTimer: DispatchSourceTimer?
    private var pauseTimerWorkItem: DispatchWorkItem?
    private var pauseTimerGen: UInt64 = 0
    private var muteTimerWorkItem: DispatchWorkItem?
    private var muteTimerGen: UInt64 = 0

    // Rate-limit & sequencer state
    private var lastStarAt: Double = -1.0
    private var lastTurretAt: Double = -1.0
    private var lastNearMissAt: Double = -1.0
    private var beatTimer: Double = 0.0
    private var beatStep: Int = 0

    // Notification tokens
    private var notificationObservers: [NSObjectProtocol] = []

    // Internal test/diagnostic hooks
    var dsp: SynthDSP {
        lock.lock()
        defer { lock.unlock() }
        return synthDSP
    }

    var hasPendingMuteTimer: Bool {
        lock.lock()
        defer { lock.unlock() }
        return muteTimerWorkItem != nil
    }

    var currentMasterGainTarget: Double {
        lock.lock()
        defer { lock.unlock() }
        return masterGainTarget
    }

    var currentMasterGainLevel: Double {
        lock.lock()
        defer { lock.unlock() }
        return masterGainCurrent
    }

    var currentMusicFadeTarget: Double {
        lock.lock()
        defer { lock.unlock() }
        return musicFadeTarget
    }

    var currentChronoActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return chronoFilterActive
    }

    var currentDuckTarget: Double {
        lock.lock()
        defer { lock.unlock() }
        return activeDuckGain
    }

    public init(
        bundle: Bundle = Bundle(for: AudioEngine.self),
        enableHardwareAudio: Bool = true
    ) {
        self.resourceBundle = bundle
        self.enableHardwareAudio = enableHardwareAudio
        self.synthDSP = SynthDSP(sampleRate: 44100.0, initialMasterGain: 0.0)
        self.lastRampTickTime = Self.monotonicNow()
        // Pre-probe theme MP3 availability without starting hardware audio
        preloadCurrentTrackMetadataOnly()
        installSessionObservers()
    }

    deinit {
        for token in notificationObservers {
            NotificationCenter.default.removeObserver(token)
        }
        notificationObservers.removeAll()
        rampTimer?.cancel()
        rampTimer = nil
        pauseTimerWorkItem?.cancel()
        muteTimerWorkItem?.cancel()
        musicPlayerNode?.stop()
        engine?.stop()
        engine?.reset()
    }

    // MARK: - AudioEngineProtocol

    public func startEngineIfNeeded() {
        lock.lock()
        defer { lock.unlock() }
        guard enabled else { return }
        ensureEngineRunningLocked()
        if shouldPlayMusicLocked() {
            startMusicPlaybackLocked(fadeInSec: 0.03)
        }
    }

    public func isEnabled() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return enabled
    }

    @discardableResult
    public func toggle() -> Bool {
        lock.lock()
        defer { lock.unlock() }

        if !enabled {
            clearPendingMuteLocked()
            enabled = true
            ensureEngineRunningLocked()
            // Unmute master gain immediately on enable so the 55ms enable chirp's 8ms attack is never
            // swallowed by a 16ms rampTimer tick when re-enabling after a previous mute (music stays
            // click-free via its own 30ms fade-in and the chirp starts from 0 with an 8ms attack).
            setSmoothMasterGainLocked(target: backgrounded ? 0.0001 : 1.0, rampSec: 0.0)

            if shouldPlayMusicLocked() {
                pendingEnableChirpAt = 0.0
                startMusicPlaybackLocked(fadeInSec: 0.03)
            } else if !backgrounded {
                if isEngineRunningLocked() {
                    pendingEnableChirpAt = 0.0
                    playEnableChirpLocked()
                } else {
                    pendingEnableChirpAt = Self.monotonicNow()
                }
            }
        } else {
            let playFarewell = !backgrounded && isEngineRunningLocked()
            if playFarewell {
                playDisableChirpLocked()
            }
            enabled = false
            pendingEnableChirpAt = 0.0
            pendingStartJingleAt = 0.0
            clearPendingMuteLocked()
            fadeOutAndPauseMusicLocked(fadeSec: 0.04)

            if playFarewell {
                muteTimerGen &+= 1
                let gen = muteTimerGen
                let item = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    self.lock.lock()
                    defer { self.lock.unlock() }
                    guard gen == self.muteTimerGen else { return }
                    self.muteTimerWorkItem = nil
                    if !self.enabled {
                        self.setSmoothMasterGainLocked(target: 0.0001, rampSec: 0.03)
                    }
                }
                muteTimerWorkItem = item
                controlQueue.asyncAfter(deadline: .now() + Self.farewellMuteDelaySec, execute: item)
            } else {
                setSmoothMasterGainLocked(target: 0.0001, rampSec: 0.04)
            }
        }
        return enabled
    }

    public func setMusicMode(_ mode: MusicMode) {
        lock.lock()
        defer { lock.unlock() }

        let prev = musicMode
        musicMode = mode

        if mode != .playing {
            pendingStartJingleAt = 0.0
            resetChronoFilterLocked(immediate: mode == .silent)
        }

        if mode == .playing {
            if shouldPlayMusicLocked() {
                ensureEngineRunningLocked()
                startMusicPlaybackLocked(fadeInSec: prev == .paused ? 0.035 : 0.03)
            }
        } else if backgrounded {
            clearPendingPauseLocked()
            setSmoothMusicFadeLocked(target: 0.0001, rampSec: 0.0)
            pauseMusicPlayerLocked()
        } else {
            switch mode {
            case .paused:
                fadeOutAndPauseMusicLocked(fadeSec: 0.06)
            case .gameover:
                fadeOutAndPauseMusicLocked(fadeSec: 0.45)
            case .space:
                fadeOutAndPauseMusicLocked(fadeSec: 1.1)
            case .silent:
                fadeOutAndPauseMusicLocked(fadeSec: 0.05)
            case .playing:
                break
            }
        }
    }

    public func setBackgrounded(_ hidden: Bool) {
        lock.lock()
        defer { lock.unlock() }

        guard backgrounded != hidden else { return }
        backgrounded = hidden

        if hidden {
            pendingEnableChirpAt = 0.0
            pendingStartJingleAt = 0.0
            clearPendingPauseLocked()
            clearPendingMuteLocked()
            stopRampTimerLocked()
            // Synchronous silence on background/lock
            setSmoothMasterGainLocked(target: 0.0001, rampSec: 0.0)
            setSmoothMusicFadeLocked(target: 0.0001, rampSec: 0.0)
            synthDSP.clearAllVoices()
            pauseMusicPlayerLocked()
            if let engine, engine.isRunning {
                engine.pause()
            }
            simulatedEngineRunning = false
        } else {
            // Clear potentially stale interruption latch on foreground resume (iOS may not deliver .ended if suspended during call)
            interrupted = false
            if enabled {
                ensureEngineRunningLocked()
                setSmoothMasterGainLocked(target: 1.0, rampSec: 0.03)
                if shouldPlayMusicLocked() {
                    startMusicPlaybackLocked(fadeInSec: 0.05)
                }
            } else {
                setSmoothMasterGainLocked(target: 0.0001, rampSec: 0.0)
            }
        }
    }

    public func getTelemetry() -> AudioTelemetry {
        lock.lock()
        defer { lock.unlock() }

        let spec = Self.themeTracks.indices.contains(trackIdx) ? Self.themeTracks[trackIdx] : Self.themeTracks[0]
        return AudioTelemetry(
            enabled: enabled,
            engineRunning: isEngineRunningLocked(),
            musicMode: musicMode,
            backgrounded: backgrounded,
            trackIndex: trackIdx,
            trackId: spec.id,
            trackTitle: spec.title,
            musicPlaying: shouldPlayMusicLocked() && musicPlayingState,
            fallbackActive: useProceduralFallback,
            activeSfxVoices: synthDSP.activeVoiceCount
        )
    }

    // MARK: - Gameplay SFX Cues (Exact Parity with src/audio.ts)

    public func start() {
        lock.lock()
        defer { lock.unlock() }

        beatTimer = 0
        beatStep = 0
        setMusicModeLocked(.playing)
        guard enabled else { return }
        ensureEngineRunningLocked()
        if isEngineRunningLocked() {
            pendingStartJingleAt = 0.0
            playLaunchJingleLocked()
        } else {
            // Defer launch jingle until AVAudioEngine is actually running after session activation
            pendingStartJingleAt = Self.monotonicNow()
        }
    }

    public func star(combo: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        let now = Self.monotonicNow()
        if now - lastStarAt < 0.028 { return }
        lastStarAt = now
        let clampedCombo = min(max(0, combo), 14)
        let base = Float(520 + clampedCombo * 34)
        toneLocked(base, 0.065, .square, 0.115, slideTo: base * 1.25)
    }

    public func gem(combo: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        let clampedCombo = min(max(0, combo), 12)
        let base = Float(660 + clampedCombo * 30)
        toneLocked(base, 0.07, .square, 0.14)
        toneLocked(base * 1.5, 0.11, .triangle, 0.20, slideTo: nil, delay: 0.055)
    }

    public func relic() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        duckMusicLocked(gainTarget: 0.68, holdSec: 0.18, releaseSec: 0.30)
        let notes: [Float] = [523, 659, 784, 1046]
        for (i, f) in notes.enumerated() {
            toneLocked(f, 0.09, .square, 0.16, slideTo: nil, delay: Float(i) * 0.045, priority: true)
        }
    }

    public func powerup() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        duckMusicLocked(gainTarget: 0.68, holdSec: 0.18, releaseSec: 0.32)
        let notes: [Float] = [392, 523, 659, 784, 1046]
        for (i, f) in notes.enumerated() {
            toneLocked(f, 0.10, .square, 0.16, slideTo: f * 1.05, delay: Float(i) * 0.042, priority: true)
        }
    }

    public func powerupEnd(kind: String?) {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        switch kind {
        case "TURBO":
            noiseLocked(0.16, vol: 0.16, cutoff: 950)
            toneLocked(520, 0.20, .sawtooth, 0.15, slideTo: 155)
        case "CHRONO":
            toneLocked(240, 0.15, .triangle, 0.18, slideTo: 540)
            toneLocked(620, 0.06, .square, 0.10, slideTo: 580, delay: 0.12)
        case "MAGNET":
            toneLocked(680, 0.07, .triangle, 0.16, slideTo: 440, delay: 0.00)
            toneLocked(440, 0.10, .sine, 0.16, slideTo: 250, delay: 0.065)
        default:
            toneLocked(740, 0.07, .square, 0.12, slideTo: nil, delay: 0.00)
            toneLocked(494, 0.11, .square, 0.12, slideTo: 440, delay: 0.07)
        }
    }

    public func nearMiss() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        let now = Self.monotonicNow()
        if now - lastNearMissAt < 0.055 { return }
        lastNearMissAt = now
        toneLocked(880, 0.05, .triangle, 0.16, slideTo: 1320)
    }

    public func turretFire() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        let now = Self.monotonicNow()
        if now - lastTurretAt < 0.045 { return }
        lastTurretAt = now
        toneLocked(760, 0.085, .square, 0.13, slideTo: 220)
    }

    public func missileLock() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        toneLocked(960, 0.055, .square, 0.15, slideTo: 1180, delay: 0.00, priority: true)
        toneLocked(1180, 0.065, .square, 0.17, slideTo: 1440, delay: 0.07, priority: true)
    }

    public func missileLaunch() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        noiseLocked(0.15, vol: 0.24, cutoff: 1800)
        toneLocked(250, 0.14, .sawtooth, 0.16, slideTo: 520)
    }

    public func missileBait() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        noiseLocked(0.15, vol: 0.26, cutoff: 1500)
        toneLocked(310, 0.12, .triangle, 0.18, slideTo: 95)
        toneLocked(740, 0.08, .square, 0.12, slideTo: 980, delay: 0.05)
    }

    public func missileKill() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        duckMusicLocked(gainTarget: 0.62, holdSec: 0.18, releaseSec: 0.32)
        noiseLocked(0.24, vol: 0.34, cutoff: 2200, delay: 0, priority: true)
        toneLocked(210, 0.17, .sawtooth, 0.20, slideTo: 55, delay: 0, priority: true)
        let notes: [Float] = [587, 880, 1175]
        for (i, f) in notes.enumerated() {
            toneLocked(f, 0.09, .square, 0.15, slideTo: nil, delay: 0.04 + Float(i) * 0.04, priority: true)
        }
    }

    public func missileFizzle() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        toneLocked(260, 0.11, .triangle, 0.13, slideTo: 105)
    }

    public func smash() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        noiseLocked(0.14, vol: 0.28, cutoff: 1600)
        toneLocked(180, 0.11, .sawtooth, 0.19, slideTo: 65)
    }

    public func shieldBreak() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        duckMusicLocked(gainTarget: 0.50, holdSec: 0.22, releaseSec: 0.38)
        noiseLocked(0.22, vol: 0.34, cutoff: 2200, delay: 0, priority: true)
        toneLocked(480, 0.22, .sawtooth, 0.22, slideTo: 110, delay: 0, priority: true)
    }

    public func zoneUp() {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked() else { return }
        duckMusicLocked(gainTarget: 0.60, holdSec: 0.26, releaseSec: 0.40)
        let notes: [Float] = [440, 554, 659, 880]
        for (i, f) in notes.enumerated() {
            toneLocked(f, 0.13, .triangle, 0.24, slideTo: nil, delay: Float(i) * 0.07, priority: true)
        }
    }

    public func summitClear() {
        lock.lock()
        defer { lock.unlock() }
        setMusicModeLocked(.space)
        guard canPlaySfxLocked() else { return }
        let notes: [Float] = [392, 493.88, 587.33, 739.99, 783.99, 987.77, 1174.66]
        for (i, f) in notes.enumerated() {
            toneLocked(f, 0.28, .triangle, 0.24, slideTo: nil, delay: Float(i) * 0.095, priority: true)
        }
    }

    public func tickSpace(dt: Double) {
        lock.lock()
        defer { lock.unlock() }
        guard canPlaySfxLocked(), dt > 0 else { return }
        beatTimer += dt
        if beatTimer >= 1.65 {
            beatTimer -= 1.65
            let note = Float(Self.spaceChordSeq[beatStep % Self.spaceChordSeq.count])
            toneLocked(note, 1.35, .sine, 0.068)
            beatStep += 1
        }
    }

    public func crash() {
        lock.lock()
        defer { lock.unlock() }
        duckMusicLocked(gainTarget: 0.32, holdSec: 0.35, releaseSec: 0.35)
        setMusicModeLocked(.gameover)
        guard canPlaySfxLocked() else { return }
        noiseLocked(0.48, vol: 0.42, cutoff: 1400, delay: 0, priority: true)
        toneLocked(220, 0.42, .sawtooth, 0.24, slideTo: 36, delay: 0, priority: true)
        toneLocked(145, 0.46, .square, 0.16, slideTo: 28, delay: 0.04, priority: true)
    }

    public func tickMusic(dt: Double, speedMult: Double, chronoActive: Bool) {
        lock.lock()
        defer { lock.unlock() }
        guard enabled && !backgrounded && isEngineRunningLocked() else { return }

        if !useProceduralFallback {
            if chronoActive != chronoFilterActive {
                chronoFilterActive = chronoActive
                musicToneTargetHz = chronoActive ? Self.musicToneChronoHz : Self.musicToneOpenHz
                musicChronoGainTarget = chronoActive ? Self.musicChronoGain : 1.0
                ensureRampTimerLocked()
            }
            stepRampsLocked(now: Self.monotonicNow())
            return
        }

        // Procedural bassline fallback when bundled theme MP3s fail to load
        guard dt > 0 else { return }
        let clampedSpeed = min(1.45, max(0.85, speedMult * 0.9))
        let stepTime = (chronoActive ? 0.24 : 0.145) / clampedSpeed
        beatTimer += dt
        if beatTimer >= stepTime {
            beatTimer -= stepTime
            let note = Self.fallbackBassSeq[beatStep % Self.fallbackBassSeq.count]
            if note > 0 {
                toneLocked(Float(note), Float(stepTime * 0.72), .triangle, 0.085, slideTo: Float(note * 0.98))
            }
            beatStep += 1
        }
    }

    // MARK: - Internal Audio Graph & Session Management

    private func setMusicModeLocked(_ mode: MusicMode) {
        let prev = musicMode
        musicMode = mode

        if mode != .playing {
            pendingStartJingleAt = 0.0
            resetChronoFilterLocked(immediate: mode == .silent)
        }

        if mode == .playing {
            if shouldPlayMusicLocked() {
                ensureEngineRunningLocked()
                startMusicPlaybackLocked(fadeInSec: prev == .paused ? 0.035 : 0.03)
            }
        } else if backgrounded {
            clearPendingPauseLocked()
            setSmoothMusicFadeLocked(target: 0.0001, rampSec: 0.0)
            pauseMusicPlayerLocked()
        } else {
            switch mode {
            case .paused:
                fadeOutAndPauseMusicLocked(fadeSec: 0.06)
            case .gameover:
                fadeOutAndPauseMusicLocked(fadeSec: 0.45)
            case .space:
                fadeOutAndPauseMusicLocked(fadeSec: 1.1)
            case .silent:
                fadeOutAndPauseMusicLocked(fadeSec: 0.05)
            case .playing:
                break
            }
        }
    }

    private func isEngineRunningLocked() -> Bool {
        if enableHardwareAudio {
            if let engine {
                return engine.isRunning
            }
            return simulatedEngineRunning
        }
        return simulatedEngineRunning
    }

    private func shouldPlayMusicLocked() -> Bool {
        enabled && !backgrounded && !interrupted && musicMode == .playing && !useProceduralFallback
    }

    private func canPlaySfxLocked() -> Bool {
        enabled && !backgrounded && !interrupted && isEngineRunningLocked()
    }

    private func configureAudioSessionOnHardwareQueue() {
        let session = AVAudioSession.sharedInstance()
        do {
            // Audio defaults OFF and only activates on explicit user opt-in.
            // .playback ignores the hardware Silent Mode switch (iPhone) and Control Center
            // Silent Mode (iPad), while .mixWithOthers lets background music/podcasts keep playing.
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        } catch {
            Self.logger.error("AVAudioSession setCategory(.playback) failed: \(error.localizedDescription, privacy: .public)")
        }
        do {
            try session.setPreferredIOBufferDuration(0.005)
        } catch {
            Self.logger.debug("AVAudioSession setPreferredIOBufferDuration failed: \(error.localizedDescription, privacy: .public)")
        }
        do {
            try session.setActive(true)
        } catch {
            Self.logger.error("AVAudioSession setActive(true) failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func teardownGraphNodesLocked() {
        musicPlayerNode?.stop()
        musicPlayerNode = nil
        musicInputMixer = nil
        musicEQ = nil
        musicBusMixer = nil
        masterMixer = nil
        masterLimiter = nil
        sfxSourceNode = nil
        engine = nil
        graphBuilt = false
        trackScheduled = false
        musicPlayingState = false
        lastAppliedMasterVol = -1
        lastAppliedMusicBusVol = -1
        lastAppliedEqFreq = -1
    }

    private func flushPendingStartupCuesLocked() {
        let now = Self.monotonicNow()
        if pendingEnableChirpAt > 0.0 {
            let age = now - pendingEnableChirpAt
            pendingEnableChirpAt = 0.0
            if enabled && !backgrounded && !interrupted && musicMode != .playing && age <= 0.8 {
                playEnableChirpLocked()
            }
        }
        if pendingStartJingleAt > 0.0 {
            let age = now - pendingStartJingleAt
            pendingStartJingleAt = 0.0
            if enabled && !backgrounded && !interrupted && musicMode == .playing && age <= 1.2 {
                playLaunchJingleLocked()
            }
        }
    }

    private func ensureEngineRunningLocked() {
        guard !backgrounded && !interrupted else { return }

        if !enableHardwareAudio {
            simulatedEngineRunning = true
            return
        }

        if let engine, engine.isRunning {
            return
        }

        guard !hardwareStartInFlight else { return }
        hardwareStartInFlight = true
        hardwareQueue.async { [weak self] in
            guard let self else { return }

            // Configure & activate AVAudioSession BEFORE building AVAudioEngine so outputNode
            // reports the real post-activation hardware format (e.g. 48 kHz on iPhone/iPad).
            self.configureAudioSessionOnHardwareQueue()

            self.lock.lock()
            guard self.enabled && !self.backgrounded && !self.interrupted else {
                self.hardwareStartInFlight = false
                self.lock.unlock()
                return
            }
            if !self.graphBuilt {
                self.buildAudioGraphLocked()
            }
            guard let eng = self.engine else {
                self.hardwareStartInFlight = false
                self.simulatedEngineRunning = false
                self.lock.unlock()
                return
            }
            self.lock.unlock()

            eng.prepare()
            let started: Bool
            do {
                try eng.start()
                started = true
            } catch {
                started = false
                Self.logger.error("AVAudioEngine.start() failed: \(error.localizedDescription, privacy: .public)")
            }

            self.lock.lock()
            var failedEngineToReset: AVAudioEngine?
            var staleEngineToReset: AVAudioEngine?
            self.hardwareStartInFlight = false
            if self.engine !== eng {
                staleEngineToReset = eng
            } else if !started {
                // Reset broken graph so the next retry rebuilds cleanly instead of reusing it.
                failedEngineToReset = eng
                self.teardownGraphNodesLocked()
                self.simulatedEngineRunning = false
            } else if !self.enabled || self.backgrounded || self.interrupted {
                if eng.isRunning { eng.pause() }
                self.simulatedEngineRunning = false
            } else {
                self.simulatedEngineRunning = true
                self.stepRampsLocked(now: Self.monotonicNow())
                self.applyNodeParametersLocked()
                self.flushPendingStartupCuesLocked()
                if self.shouldPlayMusicLocked() {
                    self.startMusicPlaybackLocked(fadeInSec: 0.03)
                }
            }
            self.lock.unlock()

            if let staleEngineToReset, staleEngineToReset.isRunning {
                staleEngineToReset.stop()
                staleEngineToReset.reset()
            }
            if let failedEngineToReset {
                failedEngineToReset.stop()
                failedEngineToReset.reset()
            }
        }
    }

    private func buildAudioGraphLocked() {
        let now = Self.monotonicNow()
        stepRampsLocked(now: now)

        let newEngine = AVAudioEngine()
        let outFormat = newEngine.outputNode.outputFormat(forBus: 0)
        let sessionSR = AVAudioSession.sharedInstance().sampleRate
        let sr: Double
        if outFormat.sampleRate > 0 {
            sr = outFormat.sampleRate
        } else if sessionSR > 0 {
            sr = sessionSR
        } else {
            sr = 48000.0
        }
        graphSampleRate = sr

        guard let graphFormat = AVAudioFormat(standardFormatWithSampleRate: sr, channels: 2) else {
            return
        }

        // Rebuild SynthDSP at exact post-activation hardware sample rate and sync any active master ramp.
        let initialDspGain: Float = masterGainCurrent <= 0.0002 ? 0.0 : Float(masterGainCurrent)
        let newDSP = SynthDSP(sampleRate: sr, initialMasterGain: initialDspGain)
        if masterRampDuration > 0.0 {
            let remaining = max(0.0, masterRampDuration - (now - masterRampStartTime))
            let targetDspGain: Float = masterGainTarget <= 0.0002 ? 0.0 : Float(masterGainTarget)
            newDSP.setMasterGain(targetDspGain, rampSeconds: Float(remaining))
        }
        synthDSP = newDSP

        // Lock-free SFX source node (render block captures only raw UnsafeMutablePointer<SynthDSPState>)
        let sfxNode = AVAudioSourceNode(format: graphFormat, renderBlock: newDSP.makeRenderBlock())

        // Calibrated Music Bus:
        // AVAudioPlayerNode -> musicInputMixer (SR/ch conversion) -> AVAudioUnitEQ (-3 dB @ 6kHz high-shelf + Chrono LP)
        //   -> musicBusMixer (0.56 * chrono * duck * fade) -> masterMixer
        let player = AVAudioPlayerNode()
        let inputMixer = AVAudioMixerNode()
        let eq = AVAudioUnitEQ(numberOfBands: 2)

        // Band 0: Chrono lowpass (20 kHz open <-> 2400 Hz chrono)
        let lpBand = eq.bands[0]
        lpBand.filterType = .lowPass
        lpBand.frequency = clampedEQFrequency(musicToneCurrentHz)
        lpBand.bandwidth = 1.0
        lpBand.bypass = false

        // Band 1: Gentle -3.0 dB high-shelf @ 6,000 Hz
        let shelfBand = eq.bands[1]
        shelfBand.filterType = .highShelf
        shelfBand.frequency = Self.musicHighShelfHz
        shelfBand.gain = Self.musicHighShelfDb
        shelfBand.bypass = false

        let busMixer = AVAudioMixerNode()
        busMixer.outputVolume = Float(Self.musicBusGain * musicFadeCurrent * musicDuckCurrent * musicChronoGainCurrent)

        // Master bus + Apple PeakLimiter safety stage
        let mMixer = AVAudioMixerNode()
        mMixer.outputVolume = masterGainCurrent <= 0.0002 ? 0.0 : Float(masterGainCurrent)

        let limiterDesc = AudioComponentDescription(
            componentType: kAudioUnitType_Effect,
            componentSubType: kAudioUnitSubType_PeakLimiter,
            componentManufacturer: kAudioUnitManufacturer_Apple,
            componentFlags: 0,
            componentFlagsMask: 0
        )
        let limiter = AVAudioUnitEffect(audioComponentDescription: limiterDesc)

        newEngine.attach(sfxNode)
        newEngine.attach(player)
        newEngine.attach(inputMixer)
        newEngine.attach(eq)
        newEngine.attach(busMixer)
        newEngine.attach(mMixer)
        newEngine.attach(limiter)

        // Connect SFX branch
        newEngine.connect(sfxNode, to: mMixer, format: graphFormat)

        // Connect Music branch (player -> inputMixer uses nil/file format so AVAudioMixerNode converts 48kHz MP3 cleanly)
        let playerFormat = currentAudioFile?.processingFormat
        newEngine.connect(player, to: inputMixer, format: playerFormat)
        newEngine.connect(inputMixer, to: eq, format: graphFormat)
        newEngine.connect(eq, to: busMixer, format: graphFormat)
        newEngine.connect(busMixer, to: mMixer, format: graphFormat)

        // Connect Master branch with -1.2 dB (0.87) post-limiter ceiling trim covering BOTH Music + SFX
        newEngine.connect(mMixer, to: limiter, format: graphFormat)
        newEngine.connect(limiter, to: newEngine.mainMixerNode, format: graphFormat)
        newEngine.mainMixerNode.outputVolume = 0.87

        // Configure Apple PeakLimiter parameters (2 ms attack, 60 ms max valid decay, 0 dB pre-gain)
        AudioUnitSetParameter(limiter.audioUnit, kLimiterParam_AttackTime, kAudioUnitScope_Global, 0, 0.002, 0)
        AudioUnitSetParameter(limiter.audioUnit, kLimiterParam_DecayTime, kAudioUnitScope_Global, 0, 0.06, 0)
        AudioUnitSetParameter(limiter.audioUnit, kLimiterParam_PreGain, kAudioUnitScope_Global, 0, 0.0, 0)

        self.engine = newEngine
        self.sfxSourceNode = sfxNode
        self.musicPlayerNode = player
        self.musicInputMixer = inputMixer
        self.musicEQ = eq
        self.musicBusMixer = busMixer
        self.masterMixer = mMixer
        self.masterLimiter = limiter
        self.lastAppliedMasterVol = mMixer.outputVolume
        self.lastAppliedMusicBusVol = busMixer.outputVolume
        self.lastAppliedEqFreq = lpBand.frequency
        self.graphBuilt = true
    }

    private func clampedEQFrequency(_ hz: Double) -> Float {
        let nyquistSafe = max(2400.0, graphSampleRate * 0.45)
        return Float(min(nyquistSafe, max(100.0, hz)))
    }

    // MARK: - Track Loading & Cycling

    private func findTrackURL(_ spec: ThemeTrackSpec) -> URL? {
        resourceBundle.url(forResource: spec.resourceName, withExtension: spec.fileExtension)
    }

    private func preloadCurrentTrackMetadataOnly() {
        loadTrackFileLocked(index: trackIdx)
    }

    @discardableResult
    private func loadTrackFileLocked(index: Int) -> Bool {
        let count = Self.themeTracks.count
        guard count > 0 else {
            useProceduralFallback = true
            return false
        }
        trackIdx = ((index % count) + count) % count
        let spec = Self.themeTracks[trackIdx]

        if let url = findTrackURL(spec) {
            do {
                let file = try AVAudioFile(forReading: url)
                currentAudioFile = file
                trackScheduled = false
                return true
            } catch {
                // Fall through to mark failed
            }
        }

        failedTracks.insert(trackIdx)
        if failedTracks.count >= count {
            currentAudioFile = nil
            useProceduralFallback = true
            return false
        }

        for offset in 1..<count {
            let candidate = (trackIdx + offset) % count
            if !failedTracks.contains(candidate) {
                return loadTrackFileLocked(index: candidate)
            }
        }

        currentAudioFile = nil
        useProceduralFallback = true
        return false
    }

    private func scheduleCurrentTrackIfNeededLocked() {
        guard !useProceduralFallback, enableHardwareAudio else { return }
        guard let player = musicPlayerNode else { return }
        if currentAudioFile == nil {
            guard loadTrackFileLocked(index: trackIdx) else { return }
        }
        guard let file = currentAudioFile else { return }
        if trackScheduled { return }

        scheduleGen &+= 1
        let gen = scheduleGen
        trackScheduled = true

        player.scheduleFile(file, at: nil, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self else { return }
            self.controlQueue.async {
                self.handleTrackEnded(expectedGen: gen)
            }
        }
    }

    private func handleTrackEnded(expectedGen: UInt64) {
        lock.lock()
        defer { lock.unlock() }
        guard expectedGen == scheduleGen, !useProceduralFallback else { return }
        trackScheduled = false
        musicPlayingState = false
        let nextIdx = (trackIdx + 1) % Self.themeTracks.count
        if loadTrackFileLocked(index: nextIdx), shouldPlayMusicLocked() {
            startMusicPlaybackLocked(fadeInSec: 0.04)
        }
    }

    private func startMusicPlaybackLocked(fadeInSec: Double) {
        guard shouldPlayMusicLocked() else { return }
        clearPendingPauseLocked()
        setSmoothMusicFadeLocked(target: 1.0, rampSec: fadeInSec)

        if !enableHardwareAudio {
            musicPlayingState = true
            return
        }

        ensureEngineRunningLocked()
        guard let engine, engine.isRunning, let player = musicPlayerNode else {
            return
        }
        scheduleCurrentTrackIfNeededLocked()
        if trackScheduled && !player.isPlaying {
            player.play()
        }
        musicPlayingState = player.isPlaying
    }

    private func pauseMusicPlayerLocked() {
        if let player = musicPlayerNode, player.isPlaying {
            player.pause()
        }
        musicPlayingState = false
    }

    private func fadeOutAndPauseMusicLocked(fadeSec: Double) {
        clearPendingPauseLocked()
        setSmoothMusicFadeLocked(target: 0.0001, rampSec: fadeSec)

        guard musicPlayingState || (musicPlayerNode?.isPlaying == true) else {
            musicPlayingState = false
            return
        }

        pauseTimerGen &+= 1
        let gen = pauseTimerGen
        let delaySec = max(0.02, fadeSec + 0.015)
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.lock.lock()
            defer { self.lock.unlock() }
            guard gen == self.pauseTimerGen else { return }
            self.pauseTimerWorkItem = nil
            if !self.shouldPlayMusicLocked() {
                self.pauseMusicPlayerLocked()
            }
        }
        pauseTimerWorkItem = item
        controlQueue.asyncAfter(deadline: .now() + delaySec, execute: item)
    }

    private func clearPendingPauseLocked() {
        pauseTimerGen &+= 1
        pauseTimerWorkItem?.cancel()
        pauseTimerWorkItem = nil
    }

    private func clearPendingMuteLocked() {
        muteTimerGen &+= 1
        muteTimerWorkItem?.cancel()
        muteTimerWorkItem = nil
    }

    // MARK: - Smooth Gain, Ducking & Chrono Filter Ramps

    private func setSmoothMasterGainLocked(target: Double, rampSec: Double) {
        let clamped = max(0.0001, min(1.0, target))
        let now = Self.monotonicNow()
        stepRampsLocked(now: now)

        masterGainStart = masterGainCurrent
        masterGainTarget = clamped
        masterRampStartTime = now
        masterRampDuration = max(0.0, rampSec)

        // Drive SynthDSP's sample-accurate master gain via lock-free SPSC ring buffer
        let dspTarget: Float = clamped <= 0.0002 ? 0.0 : Float(clamped)
        synthDSP.setMasterGain(dspTarget, rampSeconds: Float(max(0.0, rampSec)))

        if rampSec <= 0.004 {
            masterGainCurrent = clamped
            masterRampDuration = 0.0
            applyNodeParametersLocked()
        } else {
            ensureRampTimerLocked()
        }
    }

    private func setSmoothMusicFadeLocked(target: Double, rampSec: Double) {
        let clamped = max(0.0001, min(1.0, target))
        let now = Self.monotonicNow()
        stepRampsLocked(now: now)

        musicFadeStart = musicFadeCurrent
        musicFadeTarget = clamped
        musicFadeStartTime = now
        musicFadeDuration = max(0.0, rampSec)

        if rampSec <= 0.004 {
            musicFadeCurrent = clamped
            musicFadeDuration = 0.0
            applyNodeParametersLocked()
        } else {
            ensureRampTimerLocked()
        }
    }

    private func duckMusicLocked(gainTarget: Double, holdSec: Double, releaseSec: Double) {
        guard enabled && !backgrounded && isEngineRunningLocked() else { return }
        let now = Self.monotonicNow()
        stepRampsLocked(now: now)

        // Never let a shallower duck cut short a deeper active duck
        if now < musicDuckHoldUntil && gainTarget > activeDuckGain {
            return
        }
        let clamped = max(0.18, min(1.0, gainTarget))
        let attackSec = 0.035

        musicDuckStart = musicDuckCurrent
        musicDuckTarget = clamped
        activeDuckGain = clamped
        musicDuckPhaseStart = now
        musicDuckAttackEnd = now + attackSec
        musicDuckHoldUntil = musicDuckAttackEnd + max(0.0, holdSec)
        musicDuckReleaseEnd = musicDuckHoldUntil + max(0.01, releaseSec)
        ensureRampTimerLocked()
    }

    private func resetChronoFilterLocked(immediate: Bool) {
        chronoFilterActive = false
        musicToneTargetHz = Self.musicToneOpenHz
        musicChronoGainTarget = 1.0
        if immediate {
            musicToneCurrentHz = Self.musicToneOpenHz
            musicChronoGainCurrent = 1.0
            applyNodeParametersLocked()
        } else {
            ensureRampTimerLocked()
        }
    }

    private func ensureRampTimerLocked() {
        guard rampTimer == nil else { return }
        lastRampTickTime = Self.monotonicNow()
        let timer = DispatchSource.makeTimerSource(queue: controlQueue)
        timer.schedule(deadline: .now() + .milliseconds(16), repeating: .milliseconds(16))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock()
            defer { self.lock.unlock() }
            let active = self.stepRampsLocked(now: Self.monotonicNow())
            if !active {
                self.stopRampTimerLocked()
            }
        }
        rampTimer = timer
        timer.resume()
    }

    private func stopRampTimerLocked() {
        rampTimer?.cancel()
        rampTimer = nil
    }

    @discardableResult
    private func stepRampsLocked(now: Double) -> Bool {
        let dt = max(0.0, min(0.1, now - lastRampTickTime))
        lastRampTickTime = now
        var anyActive = false

        // 1. Master gain linear ramp
        if masterRampDuration > 0.0 {
            let elapsed = now - masterRampStartTime
            if elapsed >= masterRampDuration {
                masterGainCurrent = masterGainTarget
                masterRampDuration = 0.0
            } else {
                let t = max(0.0, min(1.0, elapsed / masterRampDuration))
                masterGainCurrent = masterGainStart + (masterGainTarget - masterGainStart) * t
                anyActive = true
            }
        }

        // 2. Music fade linear ramp
        if musicFadeDuration > 0.0 {
            let elapsed = now - musicFadeStartTime
            if elapsed >= musicFadeDuration {
                musicFadeCurrent = musicFadeTarget
                musicFadeDuration = 0.0
            } else {
                let t = max(0.0, min(1.0, elapsed / musicFadeDuration))
                musicFadeCurrent = musicFadeStart + (musicFadeTarget - musicFadeStart) * t
                anyActive = true
            }
        }

        // 3. Transient music duck envelope (linear attack -> hold -> exponential release)
        if now < musicDuckReleaseEnd {
            if now < musicDuckAttackEnd {
                let span = max(0.001, musicDuckAttackEnd - musicDuckPhaseStart)
                let t = max(0.0, min(1.0, (now - musicDuckPhaseStart) / span))
                musicDuckCurrent = musicDuckStart + (musicDuckTarget - musicDuckStart) * t
            } else if now < musicDuckHoldUntil {
                musicDuckCurrent = musicDuckTarget
            } else {
                let span = max(0.001, musicDuckReleaseEnd - musicDuckHoldUntil)
                let t = max(0.0, min(1.0, (now - musicDuckHoldUntil) / span))
                // Exponential ramp from musicDuckTarget -> 1.0
                let safeStart = max(0.18, musicDuckTarget)
                musicDuckCurrent = safeStart * pow(1.0 / safeStart, t)
            }
            anyActive = true
        } else if musicDuckCurrent < 0.9999 {
            musicDuckCurrent = 1.0
            activeDuckGain = 1.0
        }

        // 4. Chrono filter & gain exponential smoothing (tau = 0.08s matching Web Audio setTargetAtTime)
        if abs(musicToneCurrentHz - musicToneTargetHz) > 2.0 || abs(musicChronoGainCurrent - musicChronoGainTarget) > 0.0005 {
            let alpha = dt > 0 ? (1.0 - exp(-dt / 0.08)) : 0.0
            musicToneCurrentHz += (musicToneTargetHz - musicToneCurrentHz) * alpha
            musicChronoGainCurrent += (musicChronoGainTarget - musicChronoGainCurrent) * alpha
            if abs(musicToneCurrentHz - musicToneTargetHz) <= 2.0 {
                musicToneCurrentHz = musicToneTargetHz
            }
            if abs(musicChronoGainCurrent - musicChronoGainTarget) <= 0.0005 {
                musicChronoGainCurrent = musicChronoGainTarget
            }
            if musicToneCurrentHz != musicToneTargetHz || musicChronoGainCurrent != musicChronoGainTarget {
                anyActive = true
            }
        }

        applyNodeParametersLocked()
        return anyActive
    }

    private var lastAppliedMasterVol: Float = -1
    private var lastAppliedMusicBusVol: Float = -1
    private var lastAppliedEqFreq: Float = -1

    private func applyNodeParametersLocked() {
        if let masterMixer {
            let vol: Float = masterGainCurrent <= 0.0002 ? 0.0 : Float(masterGainCurrent)
            if abs(vol - lastAppliedMasterVol) > 0.0005 {
                masterMixer.outputVolume = vol
                lastAppliedMasterVol = vol
            }
        }
        if let musicBusMixer {
            let raw = Self.musicBusGain * musicFadeCurrent * musicDuckCurrent * musicChronoGainCurrent
            let vol: Float = musicFadeCurrent <= 0.0002 ? 0.0 : Float(raw)
            if abs(vol - lastAppliedMusicBusVol) > 0.0005 {
                musicBusMixer.outputVolume = vol
                lastAppliedMusicBusVol = vol
            }
        }
        if let eq = musicEQ, eq.bands.indices.contains(0) {
            let freq = clampedEQFrequency(musicToneCurrentHz)
            if abs(freq - lastAppliedEqFreq) > 1.0 {
                eq.bands[0].frequency = freq
                lastAppliedEqFreq = freq
            }
        }
    }

    // MARK: - Low-Level SFX Voice Trigger Helpers

    private func playLaunchJingleLocked() {
        duckMusicLocked(gainTarget: 0.63, holdSec: 0.24, releaseSec: 0.32)
        toneLocked(330, 0.08, .square, 0.16, slideTo: nil, delay: 0.00, priority: true)
        toneLocked(440, 0.08, .square, 0.16, slideTo: nil, delay: 0.07, priority: true)
        toneLocked(554, 0.08, .square, 0.16, slideTo: nil, delay: 0.14, priority: true)
        toneLocked(659, 0.18, .square, 0.18, slideTo: nil, delay: 0.21, priority: true)
    }

    private func playEnableChirpLocked() {
        toneLocked(587, 0.055, .square, 0.12, slideTo: 880, delay: 0.00, priority: true)
    }

    private func playDisableChirpLocked() {
        toneLocked(660, 0.065, .square, 0.12, slideTo: 330, delay: 0.00, priority: true)
    }

    private func toneLocked(
        _ freq: Float,
        _ dur: Float,
        _ type: SynthWaveform = .square,
        _ vol: Float = 0.14,
        slideTo: Float? = nil,
        delay: Float = 0,
        priority: Bool = false
    ) {
        _ = synthDSP.enqueue(.tone(
            freq: freq,
            duration: dur,
            waveform: type,
            volume: vol,
            slideTo: slideTo,
            delay: delay,
            priority: priority
        ))
    }

    private func noiseLocked(
        _ dur: Float,
        vol: Float = 0.24,
        cutoff: Float = 1200,
        delay: Float = 0,
        priority: Bool = false
    ) {
        _ = synthDSP.enqueue(.noise(
            duration: dur,
            volume: vol,
            cutoff: cutoff,
            delay: delay,
            priority: priority
        ))
    }

    // MARK: - AVAudioSession Interruption, Route-Change & Engine Configuration Observers

    private func installSessionObservers() {
        guard enableHardwareAudio else { return }
        let nc = NotificationCenter.default

        let interruptionObs = nc.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: nil
        ) { [weak self] note in
            guard let self else { return }
            self.handleInterruption(note)
        }

        let routeObs = nc.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: nil
        ) { [weak self] note in
            guard let self else { return }
            self.handleRouteChange(note)
        }

        let configObs = nc.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: nil,
            queue: nil
        ) { [weak self] note in
            guard let self else { return }
            let senderId = (note.object as? AVAudioEngine).map(ObjectIdentifier.init)
            self.hardwareQueue.async { [weak self] in
                self?.handleEngineConfigurationChange(senderId: senderId)
            }
        }

        let resetObs = nc.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: nil
        ) { [weak self] _ in
            self?.hardwareQueue.async { [weak self] in
                self?.handleMediaServicesReset()
            }
        }

        notificationObservers = [interruptionObs, routeObs, configObs, resetObs]
    }

    private func handleInterruption(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let typeRaw = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else {
            return
        }
        let optionsRaw = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0

        hardwareQueue.async { [weak self] in
            guard let self else { return }
            self.lock.lock()
            defer { self.lock.unlock() }

            switch type {
            case .began:
                self.interrupted = true
                self.clearPendingPauseLocked()
                self.pauseMusicPlayerLocked()
                self.setSmoothMasterGainLocked(target: 0.0001, rampSec: 0.0)
                if let engine = self.engine, engine.isRunning {
                    engine.pause()
                }
                self.simulatedEngineRunning = false

            case .ended:
                self.interrupted = false
                let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
                if self.enabled && !self.backgrounded && (options.contains(.shouldResume) || optionsRaw == 0) {
                    self.ensureEngineRunningLocked()
                    self.setSmoothMasterGainLocked(target: 1.0, rampSec: 0.03)
                    if self.shouldPlayMusicLocked() {
                        self.startMusicPlaybackLocked(fadeInSec: 0.05)
                    }
                }

            @unknown default:
                break
            }
        }
    }

    private func handleRouteChange(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let reasonRaw = userInfo[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else {
            return
        }
        // Ignore .categoryChange to prevent re-entrant double-start when we ourselves call setCategory(.playback)
        switch reason {
        case .oldDeviceUnavailable, .newDeviceAvailable, .override:
            hardwareQueue.async { [weak self] in
                guard let self else { return }
                self.lock.lock()
                defer { self.lock.unlock() }
                guard self.enabled && !self.backgrounded && !self.interrupted else { return }
                self.ensureEngineRunningLocked()
                if self.shouldPlayMusicLocked() {
                    self.startMusicPlaybackLocked(fadeInSec: 0.04)
                }
            }
        default:
            break
        }
    }

    private func handleEngineConfigurationChange(senderId: ObjectIdentifier?) {
        // Executed asynchronously on serial hardwareQueue (never synchronously inside notification callback)
        lock.lock()
        guard let currentEngine = engine else {
            lock.unlock()
            return
        }
        if let senderId, senderId != ObjectIdentifier(currentEngine) {
            lock.unlock()
            return
        }
        let wasPlaying = musicPlayingState
        teardownGraphNodesLocked()
        simulatedEngineRunning = false
        let shouldRestart = enabled && !backgrounded && !interrupted
        lock.unlock()

        currentEngine.stop()
        currentEngine.reset()

        if shouldRestart {
            lock.lock()
            ensureEngineRunningLocked()
            setSmoothMasterGainLocked(target: 1.0, rampSec: 0.02)
            if wasPlaying || shouldPlayMusicLocked() {
                startMusicPlaybackLocked(fadeInSec: 0.04)
            }
            lock.unlock()
        }
    }

    private func handleMediaServicesReset() {
        lock.lock()
        let oldEngine = engine
        teardownGraphNodesLocked()
        interrupted = false
        simulatedEngineRunning = false
        let shouldRestart = enabled && !backgrounded
        lock.unlock()

        oldEngine?.stop()
        oldEngine?.reset()

        if shouldRestart {
            lock.lock()
            ensureEngineRunningLocked()
            setSmoothMasterGainLocked(target: 1.0, rampSec: 0.03)
            lock.unlock()
        }
    }

    private static func monotonicNow() -> Double {
        ProcessInfo.processInfo.systemUptime
    }
}
