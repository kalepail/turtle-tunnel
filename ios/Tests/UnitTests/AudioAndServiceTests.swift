import AVFoundation
import XCTest
@testable import TerrapinTunnel

// =============================================================================
// UNIT TESTS: SynthDSP, AudioEngine, HapticsEngine, LeaderboardService
// =============================================================================

final class AudioAndServiceTests: XCTestCase {
    private var testSuiteName: String!
    private var testDefaults: UserDefaults!

    override func setUp() {
        super.setUp()
        testSuiteName = "com.tinyanvil.terrapin.tests.\(UUID().uuidString)"
        testDefaults = UserDefaults(suiteName: testSuiteName)!
        testDefaults.removePersistentDomain(forName: testSuiteName)
    }

    override func tearDown() {
        if let suite = testSuiteName {
            testDefaults?.removePersistentDomain(forName: suite)
        }
        testDefaults = nil
        testSuiteName = nil
        MockLeaderboardURLProtocol.handler = nil
        AsyncMockLeaderboardURLProtocol.handler = nil
        super.tearDown()
    }

    // MARK: - 1. SynthDSP Offline Buffer Rendering & Limiter Compliance

    func testSynthDSPAllWaveformsProduceNonZeroFiniteAudioAndDecay() {
        let waveforms: [SynthWaveform] = [.square, .triangle, .sawtooth, .sine, .noise]
        for wf in waveforms {
            let dsp = SynthDSP(sampleRate: 44100.0, initialMasterGain: 1.0)
            if wf == .noise {
                XCTAssertTrue(dsp.enqueue(.noise(duration: 0.12, volume: 0.30, cutoff: 1800, delay: 0, priority: true)))
            } else {
                XCTAssertTrue(dsp.enqueue(.tone(freq: 440, duration: 0.10, waveform: wf, volume: 0.22, slideTo: 880, delay: 0, priority: true)))
            }

            let samples = dsp.renderOffline(frameCount: 4410) // 100ms
            var peak: Float = 0.0
            var energy: Double = 0.0
            for s in samples {
                XCTAssertTrue(s.isFinite, "Waveform \(wf) produced NaN or Inf")
                let a = abs(s)
                if a > peak { peak = a }
                energy += Double(s * s)
            }
            XCTAssertGreaterThan(peak, 0.02, "Waveform \(wf) must render audible non-zero signal")
            XCTAssertGreaterThan(energy, 0.1, "Waveform \(wf) must have non-trivial signal energy")
            XCTAssertLessThanOrEqual(peak, 1.0, "Waveform \(wf) must never clip above 1.0")

            // Render additional 150ms and confirm voice completes & decays cleanly
            let tail = dsp.renderOffline(frameCount: 6615)
            for s in tail {
                XCTAssertTrue(s.isFinite)
            }
            XCTAssertEqual(dsp.activeVoiceCount, 0, "Voice \(wf) should be inactive after duration completes")
            let tailEndPeak = tail.suffix(256).map(abs).max() ?? 0
            XCTAssertLessThan(tailEndPeak, 0.001, "Waveform \(wf) must decay cleanly to silence")
        }
    }

    func testSynthDSPMaxSfxVoicesAndPriorityOverride() {
        let dsp = SynthDSP(sampleRate: 44100.0, initialMasterGain: 1.0)

        // Enqueue 18 non-priority voices; only MAX_SFX_VOICES (14) should be accepted
        for i in 0..<18 {
            XCTAssertTrue(dsp.enqueue(.tone(
                freq: Float(220 + i * 35),
                duration: 0.25,
                waveform: .square,
                volume: 0.15,
                priority: false
            )))
        }
        _ = dsp.renderOffline(frameCount: 64)
        XCTAssertEqual(dsp.activeVoiceCount, SynthDSP.maxSfxVoices, "Non-priority voices must cap at MAX_SFX_VOICES = 14")

        // Enqueue 3 priority voices; they must bypass the 14-voice cap
        for i in 0..<3 {
            XCTAssertTrue(dsp.enqueue(.tone(
                freq: Float(660 + i * 110),
                duration: 0.25,
                waveform: .sawtooth,
                volume: 0.25,
                priority: true
            )))
        }
        _ = dsp.renderOffline(frameCount: 64)
        XCTAssertEqual(dsp.activeVoiceCount, SynthDSP.maxSfxVoices + 3, "Priority voices must override MAX_SFX_VOICES")
    }

    func testSynthDSPMasterLimiterComplianceUnder14VoiceBurst() {
        let dsp = SynthDSP(sampleRate: 44100.0, initialMasterGain: 1.0)

        // Trigger a worst-case simultaneous 14-voice full-amplitude burst + 4 priority crash layers
        for i in 0..<14 {
            dsp.enqueue(.tone(
                freq: Float(180 + i * 47),
                duration: 0.25,
                waveform: i % 2 == 0 ? .square : .sawtooth,
                volume: 0.35,
                slideTo: Float(90 + i * 20),
                delay: 0,
                priority: false
            ))
        }
        dsp.enqueue(.noise(duration: 0.35, volume: 0.45, cutoff: 2400, delay: 0, priority: true))
        dsp.enqueue(.tone(freq: 220, duration: 0.35, waveform: .sawtooth, volume: 0.40, slideTo: 40, delay: 0, priority: true))
        dsp.enqueue(.tone(freq: 145, duration: 0.35, waveform: .square, volume: 0.35, slideTo: 30, delay: 0, priority: true))
        dsp.enqueue(.noise(duration: 0.25, volume: 0.45, cutoff: 3000, delay: 0, priority: true))

        let burst = dsp.renderOffline(frameCount: 11025) // 250ms
        var maxPeak: Float = 0.0
        for s in burst {
            XCTAssertTrue(s.isFinite, "Burst output must contain zero NaN/Inf")
            let a = abs(s)
            if a > maxPeak { maxPeak = a }
        }

        XCTAssertGreaterThan(maxPeak, 0.5, "14+ voice burst should produce strong output up to the limiter ceiling")
        XCTAssertLessThanOrEqual(maxPeak, 1.0, "Master safety limiter must strictly prevent clipping above 1.0")
        // Verify -1 dBFS (~0.89125) ceiling target
        XCTAssertLessThanOrEqual(maxPeak, 0.892, "Master safety limiter must keep worst-case bursts below -1 dBFS")
        XCTAssertLessThan(dsp.limiterReductionDb, -1.0, "Limiter should engage negative gain reduction during heavy burst")

        // Verify enableSafetyLimiter: false bypasses the extra 0.87 ceiling trim when AudioEngine applies master PeakLimiter
        let limited = SynthDSP(sampleRate: 44100.0, initialMasterGain: 1.0, enableSafetyLimiter: true)
        let bypassed = SynthDSP(sampleRate: 44100.0, initialMasterGain: 1.0, enableSafetyLimiter: false)
        limited.enqueue(.tone(freq: 587, duration: 0.06, waveform: .square, volume: 0.12, slideTo: 880, priority: true))
        bypassed.enqueue(.tone(freq: 587, duration: 0.06, waveform: .square, volume: 0.12, slideTo: 880, priority: true))
        let limPeak = limited.renderOffline(frameCount: 2400).map(abs).max() ?? 0
        let rawPeak = bypassed.renderOffline(frameCount: 2400).map(abs).max() ?? 0
        XCTAssertEqual(limPeak / rawPeak, 0.87, accuracy: 0.02, "Bypassed SynthDSP must avoid double 0.87 ceiling trim")
    }

    func testSynthDSPRenderBlockStereoAudioBufferList() {
        let dsp = SynthDSP(sampleRate: 48000.0, initialMasterGain: 1.0)
        dsp.enqueue(.tone(freq: 587, duration: 0.08, waveform: .square, volume: 0.16, slideTo: 880, priority: true))

        let frameCount = 512
        let format = AVAudioFormat(standardFormatWithSampleRate: 48000.0, channels: 2)!
        let pcmBuffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameCount))!
        pcmBuffer.frameLength = AVAudioFrameCount(frameCount)

        let renderBlock = dsp.makeRenderBlock()
        var isSilence: ObjCBool = false
        var timestamp = AudioTimeStamp()
        let status = renderBlock(&isSilence, &timestamp, AVAudioFrameCount(frameCount), pcmBuffer.mutableAudioBufferList)
        XCTAssertEqual(status, noErr)

        let left = pcmBuffer.floatChannelData![0]
        let right = pcmBuffer.floatChannelData![1]
        var peak: Float = 0
        for i in 0..<frameCount {
            XCTAssertTrue(left[i].isFinite)
            XCTAssertEqual(left[i], right[i], accuracy: 1e-6, "Mono synth output should mirror cleanly to stereo channels")
            peak = max(peak, abs(left[i]))
        }
        XCTAssertGreaterThan(peak, 0.02)
        XCTAssertLessThanOrEqual(peak, 1.0)
    }

    func testSynthDSPClearAllVoicesAndMasterMute() {
        let dsp = SynthDSP(sampleRate: 44100.0, initialMasterGain: 1.0)
        dsp.enqueue(.tone(freq: 440, duration: 0.5, waveform: .square, volume: 0.20, priority: true))
        _ = dsp.renderOffline(frameCount: 256)
        XCTAssertEqual(dsp.activeVoiceCount, 1)

        dsp.clearAllVoices()
        dsp.setMasterGain(0.0, rampSeconds: 0.0)
        let silent = dsp.renderOffline(frameCount: 256)
        XCTAssertEqual(dsp.activeVoiceCount, 0)
        let peak = silent.map(abs).max() ?? 0
        XCTAssertEqual(peak, 0.0, accuracy: 1e-6)
    }

    // MARK: - 2. AudioEngine State Machine, Farewell Chirp, Music Modes & Fallback

    func testAudioEngineStartsMutedByDefaultAndFindsBundledTracks() {
        let audio = AudioEngine(enableHardwareAudio: false)
        XCTAssertFalse(audio.isEnabled(), "Audio must start muted by default")

        let telemetry = audio.getTelemetry()
        XCTAssertFalse(telemetry.enabled)
        XCTAssertFalse(telemetry.engineRunning)
        XCTAssertEqual(telemetry.musicMode, .silent)
        XCTAssertFalse(telemetry.backgrounded)
        XCTAssertEqual(telemetry.trackIndex, 0)
        XCTAssertEqual(telemetry.trackId, "endless-bit-runner")
        XCTAssertEqual(telemetry.trackTitle, "Endless Bit Runner")
        XCTAssertFalse(telemetry.musicPlaying)
        XCTAssertFalse(telemetry.fallbackActive, "Bundled MP3 tracks should load cleanly from app bundle")

        // Calling startEngineIfNeeded while disabled must remain a no-op
        audio.startEngineIfNeeded()
        XCTAssertFalse(audio.getTelemetry().engineRunning)
    }

    func testAudioEngineToggleOnEnableChirpAndToggleOffFarewellChirp() {
        let audio = AudioEngine(enableHardwareAudio: false)

        // Toggle OFF -> ON in .silent mode triggers enable chirp (587 -> 880 Hz)
        let nowEnabled = audio.toggle()
        XCTAssertTrue(nowEnabled)
        XCTAssertTrue(audio.isEnabled())
        XCTAssertTrue(audio.getTelemetry().engineRunning)
        XCTAssertEqual(audio.currentMasterGainTarget, 1.0, accuracy: 1e-4)

        let enableSamples = audio.dsp.renderOffline(frameCount: 2400)
        let firstEnablePeak = enableSamples.map(abs).max() ?? 0
        XCTAssertGreaterThan(firstEnablePeak, 0.01, "Enable chirp must render audible waveform")
        XCTAssertEqual(audio.currentMasterGainLevel, 1.0, accuracy: 1e-4)

        // Let enable chirp finish
        _ = audio.dsp.renderOffline(frameCount: 4000)

        // Toggle ON -> OFF triggers farewell chirp (660 -> 330 Hz) + 85ms delayed mute ramp
        let nowDisabled = audio.toggle()
        XCTAssertFalse(nowDisabled)
        XCTAssertFalse(audio.isEnabled())
        XCTAssertTrue(audio.hasPendingMuteTimer, "Farewell chirp must schedule 85ms delayed mute ramp")
        XCTAssertEqual(audio.currentMasterGainTarget, 1.0, accuracy: 1e-4, "Master stays open during 85ms farewell chirp")

        let farewellSamples = audio.dsp.renderOffline(frameCount: 2800)
        XCTAssertGreaterThan(farewellSamples.map(abs).max() ?? 0, 0.01, "Farewell chirp must render audible waveform")

        // Wait past 85ms + 30ms mute ramp and verify delayed mute ramp executed
        let exp = expectation(description: "Farewell mute ramp fires after 85ms")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) {
            exp.fulfill()
        }
        wait(for: [exp], timeout: 1.0)

        XCTAssertFalse(audio.hasPendingMuteTimer)
        XCTAssertLessThan(audio.currentMasterGainTarget, 0.001, "Master gain must mute after 85ms farewell delay")
        _ = audio.dsp.renderOffline(frameCount: 4000)
        XCTAssertLessThan(audio.currentMasterGainLevel, 0.01, "Master level must settle at silence after farewell mute")

        // Toggle OFF -> ON a second time: master must open immediately so the re-enable chirp matches toggle #1
        XCTAssertTrue(audio.toggle())
        XCTAssertEqual(audio.currentMasterGainLevel, 1.0, accuracy: 1e-4, "Re-enable must open master immediately without 16ms silence hole")
        let reEnableSamples = audio.dsp.renderOffline(frameCount: 2400)
        let secondEnablePeak = reEnableSamples.map(abs).max() ?? 0
        XCTAssertGreaterThanOrEqual(
            secondEnablePeak,
            firstEnablePeak * 0.95,
            "Re-enable chirp peak (\(secondEnablePeak)) must match initial enable chirp peak (\(firstEnablePeak))"
        )
    }

    func testAudioEngineFarewellMuteCancelledWhenReEnabledOrBackgrounded() {
        let audio = AudioEngine(enableHardwareAudio: false)
        XCTAssertTrue(audio.toggle()) // ON

        // Case A: Re-enabling within 85ms cancels the pending mute ramp
        XCTAssertFalse(audio.toggle()) // OFF (starts 85ms timer)
        XCTAssertTrue(audio.hasPendingMuteTimer)

        XCTAssertTrue(audio.toggle()) // Re-ON immediately
        XCTAssertFalse(audio.hasPendingMuteTimer, "Re-enabling must cancel pending farewell mute timer")
        XCTAssertEqual(audio.currentMasterGainTarget, 1.0, accuracy: 1e-4)

        let expA = expectation(description: "Stale farewell timer must not mute re-enabled engine")
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.13) {
            expA.fulfill()
        }
        wait(for: [expA], timeout: 1.0)
        XCTAssertTrue(audio.isEnabled())
        XCTAssertEqual(audio.currentMasterGainTarget, 1.0, accuracy: 1e-4)

        // Case B: Backgrounding within 85ms cancels the pending mute timer and silences synchronously
        XCTAssertFalse(audio.toggle()) // OFF (starts 85ms timer)
        XCTAssertTrue(audio.hasPendingMuteTimer)

        audio.setBackgrounded(true)
        XCTAssertFalse(audio.hasPendingMuteTimer, "Backgrounding must cancel pending farewell mute timer")
        XCTAssertTrue(audio.getTelemetry().backgrounded)
        XCTAssertLessThan(audio.currentMasterGainTarget, 0.001, "Backgrounding must silence master synchronously")
    }

    func testAudioEngineMusicModesChronoDuckingAndBackgrounding() {
        let audio = AudioEngine(enableHardwareAudio: false)
        audio.toggle() // ON

        // start() switches to .playing and plays launch jingle
        audio.start()
        XCTAssertEqual(audio.getTelemetry().musicMode, .playing)
        XCTAssertTrue(audio.getTelemetry().musicPlaying)
        XCTAssertEqual(audio.currentMusicFadeTarget, 1.0, accuracy: 1e-4)

        // Chrono filter sweep engages smoothly
        audio.tickMusic(dt: 1.0 / 60.0, speedMult: 1.0, chronoActive: true)
        XCTAssertTrue(audio.currentChronoActive)
        audio.tickMusic(dt: 1.0 / 60.0, speedMult: 1.0, chronoActive: false)
        XCTAssertFalse(audio.currentChronoActive)

        // Ducking priority: shieldBreak (0.50) must NOT be overwritten by shallower relic (0.68)
        audio.shieldBreak()
        XCTAssertEqual(audio.currentDuckTarget, 0.50, accuracy: 1e-4)
        audio.relic()
        XCTAssertEqual(audio.currentDuckTarget, 0.50, accuracy: 1e-4, "Shallower duck must not cut short deeper active duck")

        // Music mode transitions
        audio.setMusicMode(.paused)
        XCTAssertEqual(audio.getTelemetry().musicMode, .paused)
        XCTAssertLessThan(audio.currentMusicFadeTarget, 0.001)

        audio.setMusicMode(.playing)
        XCTAssertEqual(audio.getTelemetry().musicMode, .playing)
        XCTAssertEqual(audio.currentMusicFadeTarget, 1.0, accuracy: 1e-4)

        audio.summitClear()
        XCTAssertEqual(audio.getTelemetry().musicMode, .space)
        XCTAssertLessThan(audio.currentMusicFadeTarget, 0.001)

        audio.setMusicMode(.playing)
        audio.crash()
        XCTAssertEqual(audio.getTelemetry().musicMode, .gameover)
        XCTAssertLessThan(audio.currentMusicFadeTarget, 0.001)

        // Backgrounding & returning to foreground
        audio.setMusicMode(.playing)
        XCTAssertTrue(audio.getTelemetry().musicPlaying)
        audio.setBackgrounded(true)
        XCTAssertTrue(audio.getTelemetry().backgrounded)
        XCTAssertFalse(audio.getTelemetry().musicPlaying)
        XCTAssertLessThan(audio.currentMasterGainTarget, 0.001)

        audio.setBackgrounded(false)
        XCTAssertFalse(audio.getTelemetry().backgrounded)
        XCTAssertTrue(audio.getTelemetry().musicPlaying)
        XCTAssertEqual(audio.currentMasterGainTarget, 1.0, accuracy: 1e-4)
    }

    func testAudioEngineAllGameplaySfxAndProceduralFallback() {
        // Use test bundle (which does NOT contain theme MP3s) to exercise procedural bassline fallback
        let testBundle = Bundle(for: AudioAndServiceTests.self)
        let audio = AudioEngine(bundle: testBundle, enableHardwareAudio: false)
        XCTAssertTrue(audio.getTelemetry().fallbackActive, "Missing MP3s must activate procedural bassline fallback")

        audio.toggle()
        audio.start()

        // Step procedural fallback bassline and verify audio is synthesized
        for _ in 0..<20 {
            audio.tickMusic(dt: 0.05, speedMult: 1.1, chronoActive: false)
        }
        let bassSamples = audio.dsp.renderOffline(frameCount: 4096)
        XCTAssertGreaterThan(bassSamples.map(abs).max() ?? 0, 0.01, "Procedural bassline fallback must produce audible output")

        // Exercise every single gameplay SFX cue
        audio.star(combo: 5)
        audio.gem(combo: 3)
        audio.relic()
        audio.powerup()
        audio.powerupEnd(kind: "TURBO")
        audio.powerupEnd(kind: "CHRONO")
        audio.powerupEnd(kind: "MAGNET")
        audio.powerupEnd(kind: "DOUBLE")
        audio.nearMiss()
        audio.turretFire()
        audio.missileLock()
        audio.missileLaunch()
        audio.missileBait()
        audio.missileKill()
        audio.missileFizzle()
        audio.smash()
        audio.shieldBreak()
        audio.zoneUp()
        audio.summitClear()
        audio.tickSpace(dt: 1.7)
        audio.crash()

        let mixed = audio.dsp.renderOffline(frameCount: 8192)
        var peak: Float = 0
        for s in mixed {
            XCTAssertTrue(s.isFinite)
            peak = max(peak, abs(s))
        }
        XCTAssertGreaterThan(peak, 0.05)
        XCTAssertLessThanOrEqual(peak, 1.0)
    }

    func testAudioEngineHardwareGraphSmokeTest() {
        let audio = AudioEngine(enableHardwareAudio: true)
        XCTAssertFalse(audio.isEnabled())
        XCTAssertFalse(audio.getTelemetry().fallbackActive)

        // Toggle ON and wait for async AVAudioSession activation + AVAudioEngine startup
        XCTAssertTrue(audio.toggle())
        let startDeadline = Date().addingTimeInterval(2.0)
        while !audio.getTelemetry().engineRunning && Date() < startDeadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertTrue(audio.getTelemetry().engineRunning, "Hardware AVAudioEngine must reach running state after toggle ON")

        let session = AVAudioSession.sharedInstance()
        XCTAssertEqual(session.category, .playback, "Audio session must use .playback so explicit SFX opt-in ignores Silent Mode")
        XCTAssertTrue(session.categoryOptions.contains(.mixWithOthers), "Audio session should preserve .mixWithOthers")

        audio.start()
        audio.star(combo: 2)
        audio.tickMusic(dt: 1.0 / 60.0, speedMult: 1.0, chronoActive: true)
        audio.setBackgrounded(true)
        XCTAssertTrue(audio.getTelemetry().backgrounded)
        audio.setBackgrounded(false)
        XCTAssertFalse(audio.getTelemetry().backgrounded)
        XCTAssertFalse(audio.toggle())
    }

    // MARK: - 3. HapticsEngine Smoke & No-Op Verification

    func testHapticsEngineGracefulPlaybackAndDisable() {
        let haptics = HapticsEngine()
        haptics.prepare()
        let allCues: [HapticCue] = [
            .uiClick, .star(combo: 0), .star(combo: 10), .gem, .relic,
            .powerup, .nearMiss, .missileLock, .missileBait, .missileKill,
            .smash, .shieldBreak, .zoneUp, .summitClear, .crash,
        ]
        for cue in allCues {
            haptics.play(cue)
        }
        haptics.isEnabled = false
        XCTAssertFalse(haptics.isEnabled)
        for cue in allCues {
            haptics.play(cue)
        }
    }

    // MARK: - 4. LeaderboardService Local Cache, Sanitization & Offline/Remote API

    func testLeaderboardDefaultsAndLocalCacheSanitization() {
        let service = LeaderboardService(userDefaults: testDefaults)

        // Empty cache returns 5 default scores
        let initial = service.loadLocalHighScores()
        XCTAssertEqual(initial, LeaderboardService.defaultScores)
        XCTAssertEqual(initial.count, 5)

        // Corrupted JSON falls back cleanly to defaults
        testDefaults.set(Data("not-json{{{".utf8), forKey: LeaderboardService.highScoresKey)
        XCTAssertEqual(service.loadLocalHighScores(), LeaderboardService.defaultScores)

        // Save 7 entries with dirty names, negative score, negative depth, and dirty seed
        let dirty: [HighScoreEntry] = [
            HighScoreEntry(name: "k@l!", score: 99000, depth: 3780, seed: "terrapin-09!@#"),
            HighScoreEntry(name: "   ", score: 50000, depth: -40, seed: nil),
            HighScoreEntry(name: "BAD", score: -100, depth: 500, seed: "TERRAPIN-01"), // rejected
            HighScoreEntry(name: "ab1234", score: 12000, depth: 1800, seed: "SEED_42"),
            HighScoreEntry(name: "x", score: 8000, depth: 900, seed: "TERRAPIN-02"),
            HighScoreEntry(name: "zz", score: 4000, depth: 400, seed: "TERRAPIN-03"),
            HighScoreEntry(name: "ovr", score: 1000, depth: 100, seed: "TERRAPIN-04"), // truncated by 5-cap
        ]
        service.saveLocalHighScores(dirty)

        let loaded = service.loadLocalHighScores()
        XCTAssertEqual(loaded.count, 6, "Local global cache keeps up to 10 valid entries (dropping the 1 negative score)")
        XCTAssertEqual(loaded[0].name, "KL")
        XCTAssertEqual(loaded[0].score, 99000)
        XCTAssertEqual(loaded[0].depth, 3780)
        XCTAssertEqual(loaded[0].seed, "TERRAPIN-09")

        XCTAssertEqual(loaded[1].name, "AAA", "Empty/invalid name must fallback to AAA")
        XCTAssertEqual(loaded[1].depth, 0, "Negative depth must clamp to 0")
        XCTAssertEqual(loaded[1].seed, "TERRAPIN-01")

        XCTAssertEqual(loaded[2].name, "AB1", "Names must uppercase and slice to 3 alphanumeric chars")
        XCTAssertEqual(loaded[2].seed, "SEED_42")
        XCTAssertEqual(loaded[3].name, "X")
        XCTAssertEqual(loaded[4].name, "ZZ")
        XCTAssertEqual(loaded[5].name, "OVR")
        XCTAssertEqual(LeaderboardService.mergeLeaderboardDisplay(globalScores: loaded, pendingRuns: []).count, 5, "CRT display merge must cap at 5 entries")
    }

    func testLeaderboardLastInitialsPersistenceAndSanitization() {
        let service = LeaderboardService(userDefaults: testDefaults)
        XCTAssertEqual(service.loadLastInitials(), "AAA")

        service.saveLastInitials("t!")
        XCTAssertEqual(service.loadLastInitials(), "T")

        service.saveLastInitials("ty")
        XCTAssertEqual(service.loadLastInitials(), "TY")

        service.saveLastInitials("abc99")
        XCTAssertEqual(service.loadLastInitials(), "ABC")

        service.saveLastInitials("   $$$  ")
        XCTAssertEqual(service.loadLastInitials(), "AAA")

        service.saveLastInitials("k7z")
        XCTAssertEqual(service.loadLastInitials(), "K7Z")
    }

    func testLeaderboardRemoteFetchAndPostWithMockSession() async {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockLeaderboardURLProtocol.self]
        let mockSession = URLSession(configuration: config)
        let service = LeaderboardService(
            endpointURL: URL(string: "https://terrapin.tyler.link/api/scores")!,
            session: mockSession,
            userDefaults: testDefaults
        )

        // 1. Valid GET response with dirty/overflowing scores
        MockLeaderboardURLProtocol.handler = { req in
            XCTAssertEqual(req.httpMethod, "GET")
            let body = """
            {
              "global": true,
              "scores": [
                {"name": "t!y9", "score": 88420.9, "depth": 3780, "seed": "TERRAPIN-07"},
                {"name": "bad", "score": -5, "depth": 100},
                {"name": "", "score": 4200, "depth": -10, "seed": "terrapin-01"},
                {"name": "aaa", "score": 3000, "depth": 500},
                {"name": "bbb", "score": 2000, "depth": 400},
                {"name": "ccc", "score": 1000, "depth": 300},
                {"name": "ddd", "score": 500, "depth": 200}
              ]
            }
            """
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data(body.utf8))
        }

        let fetched = await service.fetchGlobalScores()
        XCTAssertNotNil(fetched)
        XCTAssertTrue(fetched?.isGlobal == true)
        XCTAssertEqual(fetched?.scores.count, 6, "Top-10 remote cache keeps all 6 valid entries")
        XCTAssertEqual(fetched?.scores[0].name, "TY9")
        XCTAssertEqual(fetched?.scores[0].score, 88420)
        XCTAssertEqual(fetched?.scores[0].depth, 3780)
        XCTAssertEqual(fetched?.scores[1].name, "AAA")
        XCTAssertEqual(fetched?.scores[1].depth, 0)

        // 2. Valid POST response
        MockLeaderboardURLProtocol.handler = { req in
            XCTAssertEqual(req.httpMethod, "POST")
            XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")
            let body = """
            {
              "global": true,
              "accepted": true,
              "scores": [
                {"name": "K", "score": 12345, "depth": 1500, "seed": "TERRAPIN-01"}
              ]
            }
            """
            let resp = HTTPURLResponse(url: req.url!, statusCode: 201, httpVersion: nil, headerFields: nil)!
            return (resp, Data(body.utf8))
        }

        let posted = await service.postGlobalScore(HighScoreEntry(name: "k", score: 12345, depth: 1500, seed: "terrapin-01"))
        XCTAssertNotNil(posted)
        XCTAssertTrue(posted?.isGlobal == true)
        XCTAssertEqual(posted?.scores.first?.name, "K")
        XCTAssertEqual(posted?.scores.first?.score, 12345)

        // 3. HTTP 500 returns nil gracefully
        MockLeaderboardURLProtocol.handler = { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
            return (resp, Data("{\"error\":\"write_failed\"}".utf8))
        }
        let serverError = await service.fetchGlobalScores()
        XCTAssertNil(serverError)

        // 4. Network offline error returns nil gracefully
        MockLeaderboardURLProtocol.handler = { _ in
            throw URLError(.notConnectedToInternet)
        }
        let offlineFetch = await service.fetchGlobalScores()
        XCTAssertNil(offlineFetch)
        let offlinePost = await service.postGlobalScore(HighScoreEntry(name: "TER", score: 5000, depth: 800))
        XCTAssertNil(offlinePost)
    }

    // MARK: - 5. Release-Stability Regressions (Leaderboard Race, Audio Background Race, Seed Persistence)

    @MainActor
    func testCoordinatorLeaderboardSeqGuardNonGlobalNoClobberAndLocalSave() async {
        let localSeeded = [
            HighScoreEntry(name: "LOC", score: 77777, depth: 2100, seed: "TERRAPIN-01"),
            HighScoreEntry(name: "AAA", score: 5000, depth: 400, seed: "TERRAPIN-01"),
        ]
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [AsyncMockLeaderboardURLProtocol.self]
        let mockSession = URLSession(configuration: config)
        let service = LeaderboardService(
            endpointURL: URL(string: "https://terrapin.tyler.link/api/scores")!,
            session: mockSession,
            userDefaults: testDefaults
        )
        service.saveLocalHighScores(localSeeded)

        let coordinator = GameCoordinator(
            userDefaults: testDefaults,
            leaderboard: service,
            audio: AudioEngine(enableHardwareAudio: false),
            autoFetchGlobalScores: false
        )
        XCTAssertEqual(coordinator.highScores.first?.name, "LOC")
        XCTAssertEqual(coordinator.highScores.first?.score, 77777)
        XCTAssertFalse(coordinator.leaderboardGlobal)

        // 1. Non-global response (global: false) must NEVER clobber local scores
        AsyncMockLeaderboardURLProtocol.handler = { @Sendable req, complete in
            let body = """
            {
              "global": false,
              "scores": [
                {"name": "DEF", "score": 4200, "depth": 820, "seed": "TERRAPIN-01"}
              ]
            }
            """
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            complete(.success((resp, Data(body.utf8))))
        }

        await coordinator.refreshGlobalScoresAsync().value
        XCTAssertEqual(coordinator.highScores.first?.name, "LOC", "global:false must never overwrite real local scores")
        XCTAssertEqual(coordinator.highScores.first?.score, 77777)
        XCTAssertFalse(coordinator.leaderboardGlobal)
        XCTAssertEqual(service.loadLocalHighScores().first?.name, "LOC")

        // 2. Stale out-of-order GET response must be ignored after a newer POST (saveHighScore) wins,
        //    and accepted global response must persist to local high-score cache.
        let getEntered = AtomicTestFlag()
        let releaseStaleGet = DispatchSemaphore(value: 0)
        AsyncMockLeaderboardURLProtocol.handler = { @Sendable req, complete in
            if req.httpMethod == "GET" {
                getEntered.set()
                DispatchQueue.global(qos: .userInitiated).async {
                    _ = releaseStaleGet.wait(timeout: .now() + 5.0)
                    let body = """
                    {
                      "global": true,
                      "scores": [
                        {"name": "OLD", "score": 11111, "depth": 500, "seed": "TERRAPIN-01"}
                      ]
                    }
                    """
                    let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    complete(.success((resp, Data(body.utf8))))
                }
            } else {
                let body = """
                {
                  "global": true,
                  "accepted": true,
                  "scores": [
                    {"name": "NEW", "score": 99999, "depth": 3780, "seed": "TERRAPIN-01"}
                  ]
                }
                """
                let resp = HTTPURLResponse(url: req.url!, statusCode: 201, httpVersion: nil, headerFields: nil)!
                complete(.success((resp, Data(body.utf8))))
            }
        }

        let seqBefore = coordinator.leaderboardSeq
        let staleGetTask = coordinator.refreshGlobalScoresAsync()
        XCTAssertEqual(coordinator.leaderboardSeq, seqBefore + 1)

        // Yield MainActor so staleGetTask actually dispatches its GET request
        let getDeadline = Date().addingTimeInterval(2.0)
        while Date() < getDeadline && !getEntered.isSet {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(getEntered.isSet, "Stale GET should be in flight")

        // Trigger a newer saveHighScore POST while the GET is still pending
        coordinator.openHighScorePrompt()
        coordinator.saveHighScore(initials: "NEW")
        XCTAssertEqual(coordinator.leaderboardSeq, seqBefore + 2)

        // Wait for the newer POST response to land on MainActor
        let postDeadline = Date().addingTimeInterval(2.0)
        while !(coordinator.leaderboardGlobal && coordinator.highScores.first?.name == "NEW") && Date() < postDeadline {
            try? await Task.sleep(nanoseconds: 15_000_000)
        }
        XCTAssertTrue(coordinator.leaderboardGlobal)
        XCTAssertEqual(coordinator.highScores.first?.name, "NEW")
        XCTAssertEqual(coordinator.highScores.first?.score, 99999)
        XCTAssertEqual(service.loadLocalHighScores().first?.name, "NEW", "Accepted global response must persist locally")
        XCTAssertEqual(service.loadLocalHighScores().first?.score, 99999)

        // Now release the stale GET and confirm it is dropped by the monotonic sequence guard
        releaseStaleGet.signal()
        await staleGetTask.value

        XCTAssertTrue(coordinator.leaderboardGlobal)
        XCTAssertEqual(coordinator.highScores.first?.name, "NEW", "Stale GET response must not overwrite newer leaderboard state")
        XCTAssertEqual(coordinator.highScores.first?.score, 99999)
        XCTAssertEqual(service.loadLocalHighScores().first?.name, "NEW")
    }

    func testAudioEngineRapidEnableBackgroundForegroundSafety() {
        // Case A: Rapid enable -> immediate background -> immediate foreground while hardwareStartInFlight
        let audio = AudioEngine(enableHardwareAudio: true)
        XCTAssertFalse(audio.isEnabled())

        for _ in 0..<3 {
            if !audio.isEnabled() {
                XCTAssertTrue(audio.toggle())
            }
            audio.setMusicMode(.playing)
            audio.setBackgrounded(true)
            audio.setMusicMode(.paused)
            XCTAssertTrue(audio.getTelemetry().backgrounded)
            XCTAssertFalse(audio.getTelemetry().musicPlaying)

            audio.setBackgrounded(false)
            audio.setMusicMode(.playing)
            XCTAssertFalse(audio.getTelemetry().backgrounded)
        }

        let startDeadline = Date().addingTimeInterval(2.5)
        while !audio.getTelemetry().engineRunning && Date() < startDeadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertTrue(audio.isEnabled())
        XCTAssertFalse(audio.getTelemetry().backgrounded)
        XCTAssertTrue(audio.getTelemetry().engineRunning, "Audio engine should recover cleanly after rapid bg/fg churn")
        XCTAssertFalse(audio.toggle())

        // Case B: Enable -> immediate background (stay backgrounded) -> hardwareQueue pauses safely after eng.start()
        let bgAudio = AudioEngine(enableHardwareAudio: true)
        XCTAssertTrue(bgAudio.toggle())
        bgAudio.setBackgrounded(true)
        XCTAssertTrue(bgAudio.getTelemetry().backgrounded)

        RunLoop.current.run(until: Date().addingTimeInterval(0.45))
        XCTAssertTrue(bgAudio.getTelemetry().backgrounded)
        XCTAssertFalse(bgAudio.getTelemetry().engineRunning, "Backgrounded engine must remain paused once hardwareQueue finishes")
        XCTAssertFalse(bgAudio.getTelemetry().musicPlaying)

        bgAudio.setBackgrounded(false)
        let resumeDeadline = Date().addingTimeInterval(2.5)
        while !bgAudio.getTelemetry().engineRunning && Date() < resumeDeadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertTrue(bgAudio.getTelemetry().engineRunning, "Audio engine must start cleanly when foregrounded again")
        XCTAssertFalse(bgAudio.toggle())
    }

    @MainActor
    func testCoordinatorSelectedSeedPersistenceAcrossReinit() {
        let bank = SeedBank.shared
        let expectedFirst = bank.seedIDs.contains("TERRAPIN-01") ? "TERRAPIN-01" : (bank.seedIDs.first ?? "TERRAPIN-01")
        XCTAssertGreaterThanOrEqual(bank.seedIDs.count, 3)

        let coord1 = GameCoordinator(
            userDefaults: testDefaults,
            audio: AudioEngine(enableHardwareAudio: false),
            autoFetchGlobalScores: false
        )
        XCTAssertEqual(coord1.chrome.activeSeed, expectedFirst)
        XCTAssertEqual(coord1.sim.seedLabel, expectedFirst)

        // Cycle twice and verify persisted value in isolated UserDefaults suite
        coord1.cycleSeed()
        coord1.cycleSeed()
        let expectedCycled = bank.seedIDs[2]
        XCTAssertEqual(coord1.chrome.activeSeed, expectedCycled)
        XCTAssertEqual(testDefaults.string(forKey: GameCoordinator.selectedSeedKey), expectedCycled)

        // Re-init coordinator against same isolated UserDefaults: must restore persisted seed
        let coord2 = GameCoordinator(
            userDefaults: testDefaults,
            audio: AudioEngine(enableHardwareAudio: false),
            autoFetchGlobalScores: false
        )
        XCTAssertEqual(coord2.chrome.activeSeed, expectedCycled)
        XCTAssertEqual(coord2.sim.seedLabel, expectedCycled)

        // Invalid persisted seed must safely fall back to TERRAPIN-01
        testDefaults.set("BOGUS-SEED-999", forKey: GameCoordinator.selectedSeedKey)
        let coord3 = GameCoordinator(
            userDefaults: testDefaults,
            audio: AudioEngine(enableHardwareAudio: false),
            autoFetchGlobalScores: false
        )
        XCTAssertEqual(coord3.chrome.activeSeed, "TERRAPIN-01")
        XCTAssertEqual(coord3.sim.seedLabel, "TERRAPIN-01")
    }

    func testOfflinePendingQueueDurabilityAndReceiptFlushGuarantees() async throws {
        let suiteName = "com.tinyanvil.terrapintunnel.offline.\(UUID().uuidString)"
        let testDefaults = UserDefaults(suiteName: suiteName)!
        defer { testDefaults.removePersistentDomain(forName: suiteName) }

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("terrapin-offline-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockLeaderboardURLProtocol.self]
        let mockSession = URLSession(configuration: config)
        let service = LeaderboardService(
            endpointURL: URL(string: "https://terrapin.tyler.link/api/scores")!,
            session: mockSession,
            userDefaults: testDefaults,
            storageDirectory: tempDir
        )

        // 1. Record a real deterministic run via RunRecorder
        let sim = TerrapinSim(options: SimOptions(seed: "TERRAPIN-01", initialState: .playing, emitEvents: false, ignorePowerups: false))
        let rec = RunRecorder()
        rec.start(seed: "TERRAPIN-01")
        for t in 0..<2000 {
            if sim.state != .playing { break }
            let raw = SimInput(left: t % 30 < 15, right: false, up: false, down: false)
            let inp = rec.captureAndCanonicalize(raw)
            sim.step(dt: SimConst.fixedDt, input: inp)
        }
        let snap = try XCTUnwrap(rec.snapshot())
        let endKind: ReplayEndKind = sim.state == .freeSky ? .summit : .crash
        let runScore = max(1, Int(floor(sim.score)))
        let runDepth = Int(floor(sim.distance))

        // 2. Persist synchronously before initials modal (simulating crash-safe terminal save)
        let persisted = try XCTUnwrap(service.persistCompletedRunSync(
            runId: rec.runId,
            seed: rec.seed,
            simV: rec.simV,
            score: runScore,
            depth: runDepth,
            end: endKind,
            snapshot: snap,
            defaultName: "AAA"
        ))
        XCTAssertEqual(persisted.state, .awaitingInitials)
        XCTAssertEqual(service.listPendingRuns().count, 1)

        // 3. Finalize initials -> queued with immutable requestDigest
        let queued = try XCTUnwrap(service.finalizePendingRunForUpload(runId: rec.runId, initials: "KLP"))
        XCTAssertEqual(queued.state, .queued)
        XCTAssertFalse(queued.requestDigest.isEmpty)
        XCTAssertEqual(service.loadPersonalBest()?.score, runScore)

        // 4. Display merge keeps pending run visible even when global cache is loaded
        let merged = LeaderboardService.mergeLeaderboardDisplay(
            globalScores: [HighScoreEntry(name: "BOT", score: 1, depth: 1, seed: "TERRAPIN-01")],
            pendingRuns: service.listPendingRuns()
        )
        XCTAssertTrue(merged.contains(where: { $0.name == "KLP" && $0.pending == true }))

        // 5. Network failure -> MUST NOT flush
        MockLeaderboardURLProtocol.handler = { _ in throw URLError(.notConnectedToInternet) }
        await service.syncPendingRuns(forceRetryDue: true)
        XCTAssertEqual(service.listPendingRuns().count, 1, "Network error must keep run queued")
        XCTAssertEqual(service.getPendingRun(rec.runId)?.attempts, 1)

        // 6. Bare 201 without proto v2 receipt (e.g. captive portal / old server) -> MUST NOT flush
        MockLeaderboardURLProtocol.handler = { req in
            let body = Data("{\"global\":true,\"accepted\":true,\"scores\":[]}".utf8)
            return (HTTPURLResponse(url: req.url!, statusCode: 201, httpVersion: nil, headerFields: nil)!, body)
        }
        await service.syncPendingRuns(forceRetryDue: true)
        XCTAssertEqual(service.listPendingRuns().count, 1, "Bare 2xx without matching v2 receipt must NOT flush")

        // 7. Mismatched requestDigest in receipt -> MUST NOT flush
        MockLeaderboardURLProtocol.handler = { req in
            let body = """
            {"proto":2,"global":true,"boardRevision":2,"scores":[{"name":"KLP","score":\(runScore),"depth":\(runDepth),"seed":"TERRAPIN-01"}],"ack":{"runId":"\(rec.runId)","requestDigest":"deadbeef","canonicalRunId":"\(rec.runId)","disposition":"ranked_at_commit","score":\(runScore),"depth":\(runDepth),"name":"KLP","rank":1,"boardRevision":2}}
            """
            return (HTTPURLResponse(url: req.url!, statusCode: 201, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        await service.syncPendingRuns(forceRetryDue: true)
        XCTAssertEqual(service.listPendingRuns().count, 1, "Mismatched requestDigest must NOT flush")

        // 8. Matching proto v2 final receipt -> GUARANTEED SAFE TO FLUSH
        MockLeaderboardURLProtocol.handler = { req in
            let body = """
            {"proto":2,"global":true,"boardRevision":5,"scores":[{"name":"KLP","score":\(runScore),"depth":\(runDepth),"seed":"TERRAPIN-01","verified":true,"rid":"\(String(rec.runId.prefix(8)))"}],"ack":{"runId":"\(rec.runId)","requestDigest":"\(queued.requestDigest)","proofDigest":"abc123","canonicalRunId":"\(rec.runId)","disposition":"ranked_at_commit","score":\(runScore),"depth":\(runDepth),"name":"KLP","rank":1,"boardRevision":5}}
            """
            return (HTTPURLResponse(url: req.url!, statusCode: 201, httpVersion: nil, headerFields: ["X-TT-Verifier": "v2-test"])!, Data(body.utf8))
        }
        await service.syncPendingRuns(forceRetryDue: true)
        XCTAssertEqual(service.listPendingRuns().count, 0, "Matching final v2 receipt must flush pending file")
        XCTAssertEqual(service.loadLocalHighScores().first?.name, "KLP")
        XCTAssertEqual(service.loadGlobalCacheMeta().boardRevision, 5)
    }

    @MainActor
    func testSeedChangeWhilePausedKeepsRecorderActiveAndDepthTiebreakQualifies() {
        let suiteName = "com.tinyanvil.terrapintunnel.seedpause.\(UUID().uuidString)"
        let testDefaults = UserDefaults(suiteName: suiteName)!
        defer { testDefaults.removePersistentDomain(forName: suiteName) }

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("terrapin-seedpause-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let service = LeaderboardService(userDefaults: testDefaults, storageDirectory: tempDir)
        let top10 = (0..<10).map { i in
            HighScoreEntry(name: "P\(i)A", score: 50_000 - i * 1_000, depth: 500, seed: "TERRAPIN-01")
        }
        service.saveLocalHighScores(top10)
        service.saveGlobalCacheMeta(GlobalCacheMeta(
            boardRevision: 3,
            fetchedAt: Int64(Date().timeIntervalSince1970 * 1000.0)
        ))
        service.updatePersonalBest(PersonalBestRecord(
            name: "ME1",
            score: 99_999,
            depth: 3780,
            seed: "TERRAPIN-01",
            playedAt: Int64(Date().timeIntervalSince1970 * 1000.0)
        ))

        let coord = GameCoordinator(
            userDefaults: testDefaults,
            leaderboard: service,
            audio: AudioEngine(enableHardwareAudio: false),
            autoFetchGlobalScores: false
        )

        // 1. Seed change while paused must arm the RunRecorder for the resumed run
        coord.resetGame(targetState: .paused, seed: "TERRAPIN-04")
        XCTAssertTrue(coord.recorder.active, "Paused reset must keep RunRecorder armed")
        XCTAssertEqual(coord.recorder.seed, "TERRAPIN-04")

        // 2. Depth tiebreak at 10th-place score (41,000 pts, depth 500)
        XCTAssertFalse(coord.qualifiesForHighScorePrompt(scoreVal: 41_000, depthVal: 500))
        XCTAssertTrue(coord.qualifiesForHighScorePrompt(scoreVal: 41_000, depthVal: 501), "Tying 10th place on score with greater depth must qualify")
    }

    @MainActor
    func testToggleAutoPlayFromSettingsClosesMenuAndStartsOrResumesFlight() {
        let suiteName = "com.tinyanvil.terrapintunnel.test.aiToggle.\(UUID().uuidString)"
        let testDefaults = UserDefaults(suiteName: suiteName)!
        defer { testDefaults.removePersistentDomain(forName: suiteName) }

        let service = LeaderboardService(userDefaults: testDefaults)
        let coord = GameCoordinator(
            userDefaults: testDefaults,
            leaderboard: service,
            audio: AudioEngine(enableHardwareAudio: false),
            autoFetchGlobalScores: false
        )

        // 1. From ATTRACT -> SYS -> AI: ON must close SYS and start flying immediately
        XCTAssertEqual(coord.sim.state, .attract)
        coord.openSettings()
        XCTAssertTrue(coord.chrome.settingsOpen)

        coord.toggleAutoPlay()
        XCTAssertTrue(coord.chrome.autoPlayEnabled)
        XCTAssertFalse(coord.chrome.settingsOpen, "Enabling AI from SYS on ATTRACT must dismiss SYS")
        XCTAssertEqual(coord.sim.state, .playing, "Enabling AI from SYS on ATTRACT must launch autopilot flight")
        XCTAssertFalse(coord.recorder.active, "Autopilot runs must never record for leaderboard submission")

        // 2. Disabling AI from SYS keeps SYS open so the player can adjust other toggles
        coord.openSettings()
        XCTAssertTrue(coord.chrome.settingsOpen)
        XCTAssertEqual(coord.sim.state, .paused)
        coord.toggleAutoPlay()
        XCTAssertFalse(coord.chrome.autoPlayEnabled)
        XCTAssertTrue(coord.chrome.settingsOpen, "Disabling AI inside SYS should keep SYS open")
        coord.closeSettings()
        XCTAssertEqual(coord.sim.state, .playing)

        // 3. Mid-flight -> SYS -> AI: ON resumes from the current distance instead of resetting to 0m
        for _ in 0..<30 {
            coord.sim.step(dt: SimConst.fixedDt, input: SimInput())
        }
        let midFlightDistance = coord.sim.distance
        XCTAssertGreaterThan(midFlightDistance, 0)

        coord.openSettings()
        XCTAssertEqual(coord.sim.state, .paused)
        coord.toggleAutoPlay()
        XCTAssertTrue(coord.chrome.autoPlayEnabled)
        XCTAssertFalse(coord.chrome.settingsOpen)
        XCTAssertEqual(coord.sim.state, .playing)
        XCTAssertEqual(coord.sim.distance, midFlightDistance, accuracy: 1e-9, "Mid-flight AI takeover should resume seamlessly from current altitude")

        // 4. From GAME OVER -> SYS -> AI: ON closes SYS and starts a fresh run at 0m
        coord.toggleAutoPlay() // turn off
        coord.sim.state = .gameOver
        coord.openSettings()
        coord.toggleAutoPlay()
        XCTAssertTrue(coord.chrome.autoPlayEnabled)
        XCTAssertFalse(coord.chrome.settingsOpen)
        XCTAssertEqual(coord.sim.state, .playing)
        XCTAssertEqual(coord.sim.distance, 0, accuracy: 1e-9)
    }

    @MainActor
    func testSpaceKeyMatchesWebStartPauseResumeBehavior() {
        let suiteName = "com.tinyanvil.terrapintunnel.test.spaceKey.\(UUID().uuidString)"
        let testDefaults = UserDefaults(suiteName: suiteName)!
        defer { testDefaults.removePersistentDomain(forName: suiteName) }

        let service = LeaderboardService(userDefaults: testDefaults)
        let coord = GameCoordinator(
            userDefaults: testDefaults,
            leaderboard: service,
            audio: AudioEngine(enableHardwareAudio: false),
            autoFetchGlobalScores: false
        )

        XCTAssertEqual(coord.sim.state, .attract)
        coord.handleSpaceKey()
        XCTAssertEqual(coord.sim.state, .playing, "Space from ATTRACT must start flight")

        coord.handleSpaceKey()
        XCTAssertEqual(coord.sim.state, .paused, "Space while PLAYING must pause flight")

        coord.handleSpaceKey()
        XCTAssertEqual(coord.sim.state, .playing, "Space while PAUSED must resume flight")

        // Must ignore Space while SYS menu is open
        coord.openSettings()
        XCTAssertEqual(coord.sim.state, .paused)
        coord.handleSpaceKey()
        XCTAssertTrue(coord.chrome.settingsOpen, "Space must not dismiss SYS settings sheet")
        XCTAssertEqual(coord.sim.state, .paused)
    }
}

// MARK: - Async Mock URLProtocol for Concurrent Out-of-Order Request Tests

private final class AtomicTestFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false

    func set() {
        lock.withLock { value = true }
    }

    var isSet: Bool {
        lock.withLock { value }
    }
}

private final class AsyncMockLeaderboardURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: (@Sendable (URLRequest, @escaping @Sendable (Result<(HTTPURLResponse, Data), Error>) -> Void) -> Void)?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        handler(request) { [weak self] result in
            guard let self else { return }
            switch result {
            case let .success((response, data)):
                self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                self.client?.urlProtocol(self, didLoad: data)
                self.client?.urlProtocolDidFinishLoading(self)
            case let .failure(error):
                self.client?.urlProtocol(self, didFailWithError: error)
            }
        }
    }

    override func stopLoading() {}
}

// MARK: - Mock URLProtocol for Deterministic Offline/Remote Tests

private final class MockLeaderboardURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
