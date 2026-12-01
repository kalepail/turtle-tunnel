import Foundation

// =============================================================================
// SHARED AUDIO & HAPTICS CONTRACTS (Frozen Phase 0 Interface)
// Mirrors src/audio.ts calibrated mixer + native CoreHaptics.
// =============================================================================

public enum MusicMode: String, Equatable, Sendable {
    case silent
    case playing
    case paused
    case gameover
    case space
}

public struct AudioTelemetry: Equatable, Sendable {
    public var enabled: Bool
    public var engineRunning: Bool
    public var musicMode: MusicMode
    public var backgrounded: Bool
    public var trackIndex: Int
    public var trackId: String
    public var trackTitle: String
    public var musicPlaying: Bool
    public var fallbackActive: Bool
    public var activeSfxVoices: Int

    public init(
        enabled: Bool = false,
        engineRunning: Bool = false,
        musicMode: MusicMode = .silent,
        backgrounded: Bool = false,
        trackIndex: Int = 0,
        trackId: String = "endless-bit-runner",
        trackTitle: String = "Endless Bit Runner",
        musicPlaying: Bool = false,
        fallbackActive: Bool = false,
        activeSfxVoices: Int = 0
    ) {
        self.enabled = enabled
        self.engineRunning = engineRunning
        self.musicMode = musicMode
        self.backgrounded = backgrounded
        self.trackIndex = trackIndex
        self.trackId = trackId
        self.trackTitle = trackTitle
        self.musicPlaying = musicPlaying
        self.fallbackActive = fallbackActive
        self.activeSfxVoices = activeSfxVoices
    }
}

public protocol AudioEngineProtocol: AnyObject {
    func startEngineIfNeeded()
    func isEnabled() -> Bool
    @discardableResult func toggle() -> Bool
    func setMusicMode(_ mode: MusicMode)
    func setBackgrounded(_ hidden: Bool)
    func getTelemetry() -> AudioTelemetry

    func start()
    func star(combo: Int)
    func gem(combo: Int)
    func relic()
    func powerup()
    func powerupEnd(kind: String?)
    func nearMiss()
    func turretFire()
    func missileLock()
    func missileLaunch()
    func missileBait()
    func missileKill()
    func missileFizzle()
    func smash()
    func shieldBreak()
    func zoneUp()
    func summitClear()
    func tickSpace(dt: Double)
    func crash()
    func tickMusic(dt: Double, speedMult: Double, chronoActive: Bool)
}

public enum HapticCue: Sendable {
    case uiClick
    case star(combo: Int)
    case gem
    case relic
    case powerup
    case nearMiss
    case missileLock
    case missileBait
    case missileKill
    case smash
    case shieldBreak
    case zoneUp
    case summitClear
    case crash
}

public protocol HapticsEngineProtocol: AnyObject {
    var isEnabled: Bool { get set }
    func prepare()
    func play(_ cue: HapticCue)
}
