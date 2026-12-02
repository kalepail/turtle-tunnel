import AVFoundation
import Darwin
import Foundation
import os

// =============================================================================
// LOCK-FREE REAL-TIME 8-BIT PROCEDURAL SFX SYNTHESIZER (SynthDSP)
// =============================================================================
//
// Real-time audio thread contract (STRICT):
//   - ZERO locks (no NSLock, no os_unfair_lock, no DispatchSemaphore)
//   - ZERO Swift ARC retain/release (render block captures only a raw
//     UnsafeMutablePointer<SynthDSPState>, never `self` or any reference type)
//   - ZERO heap allocations (all ring buffers, voice slots, and white-noise
//     tables are pre-allocated once at init and freed after engine teardown)
//   - ZERO Objective-C messaging or Foundation calls
//
// Signal chain (calibrated to match src/audio.ts):
//   Active Voices (osc + filtered noise, MAX_SFX_VOICES = 14 + priority bypass)
//     -> Warm CRT speaker biquad lowpass (8,500 Hz, Q = 0.5)
//     -> SFX Bus Gain (1.85x)
//     -> Smooth Master Gain
//     -> Transparent Master Safety Limiter (-4 dB threshold, 16:1 ratio,
//        6 dB soft knee, 2 ms attack, 200 ms release, 0.87 ceiling trim +
//        C1 soft brickwall ceiling keeping worst-case bursts < -1 dBFS)

public enum SynthWaveform: UInt8, Sendable {
    case square = 0
    case triangle = 1
    case sawtooth = 2
    case sine = 3
    case noise = 4
}

public enum SynthCommandKind: UInt8, Sendable {
    case triggerVoice = 0
    case setMasterGain = 1
    case clearAllVoices = 2
}

/// Pure POD command pushed through the lock-free SPSC ring buffer.
public struct VoiceCommand: Sendable {
    public var kind: SynthCommandKind
    public var waveform: SynthWaveform
    public var freq: Float
    public var slideTo: Float
    public var duration: Float
    public var volume: Float
    public var delay: Float
    public var priority: Bool

    public init(
        kind: SynthCommandKind = .triggerVoice,
        waveform: SynthWaveform = .square,
        freq: Float = 440,
        slideTo: Float = 0,
        duration: Float = 0.1,
        volume: Float = 0.14,
        delay: Float = 0,
        priority: Bool = false
    ) {
        self.kind = kind
        self.waveform = waveform
        self.freq = freq
        self.slideTo = slideTo
        self.duration = duration
        self.volume = volume
        self.delay = delay
        self.priority = priority
    }

    public static func tone(
        freq: Float,
        duration: Float,
        waveform: SynthWaveform = .square,
        volume: Float = 0.14,
        slideTo: Float? = nil,
        delay: Float = 0,
        priority: Bool = false
    ) -> VoiceCommand {
        VoiceCommand(
            kind: .triggerVoice,
            waveform: waveform,
            freq: freq,
            slideTo: slideTo ?? 0,
            duration: duration,
            volume: volume,
            delay: delay,
            priority: priority
        )
    }

    public static func noise(
        duration: Float,
        volume: Float = 0.24,
        cutoff: Float = 1200,
        delay: Float = 0,
        priority: Bool = false
    ) -> VoiceCommand {
        VoiceCommand(
            kind: .triggerVoice,
            waveform: .noise,
            freq: cutoff,
            slideTo: 140,
            duration: duration,
            volume: volume,
            delay: delay,
            priority: priority
        )
    }

    public static func masterGain(_ target: Float, rampSeconds: Float) -> VoiceCommand {
        VoiceCommand(
            kind: .setMasterGain,
            waveform: .sine,
            freq: 0,
            slideTo: 0,
            duration: 0,
            volume: target,
            delay: rampSeconds,
            priority: true
        )
    }

    public static func clearAllVoices() -> VoiceCommand {
        VoiceCommand(
            kind: .clearAllVoices,
            waveform: .sine,
            freq: 0,
            slideTo: 0,
            duration: 0,
            volume: 0,
            delay: 0,
            priority: true
        )
    }
}

/// Fixed-size POD voice state stored in pre-allocated raw memory.
struct SynthVoiceSlot {
    var active: Bool = false
    var priority: Bool = false
    var waveform: SynthWaveform = .square
    var age: UInt64 = 0

    var delayRemaining: Int32 = 0
    var samplesRemaining: Int32 = 0
    var attackRemaining: Int32 = 0

    // Oscillator state
    var phase: Double = 0
    var currentFreq: Double = 440
    var freqMul: Double = 1.0

    // Envelope state
    var env: Double = 0.0001
    var attackInc: Double = 0
    var decayMul: Double = 1.0

    // Noise state
    var noiseIndex: Int32 = 0
    var filterCutoff: Double = 1200
    var filterCutoffMul: Double = 1.0
    var filterState: Double = 0
}

/// Direct Form II Transposed biquad filter state (POD).
struct SynthBiquadState {
    var b0: Double = 1
    var b1: Double = 0
    var b2: Double = 0
    var a1: Double = 0
    var a2: Double = 0
    var z1: Double = 0
    var z2: Double = 0

    mutating func configureLowpass(cutoffHz: Double, q: Double, sampleRate: Double) {
        let clampedSR = max(8000.0, sampleRate)
        let clampedFc = min(max(20.0, cutoffHz), clampedSR * 0.45)
        let clampedQ = max(0.1, q)
        let w0 = 2.0 * Double.pi * clampedFc / clampedSR
        let cosW0 = cos(w0)
        let sinW0 = sin(w0)
        let alpha = sinW0 / (2.0 * clampedQ)

        let a0 = 1.0 + alpha
        let invA0 = 1.0 / a0
        b0 = ((1.0 - cosW0) * 0.5) * invA0
        b1 = (1.0 - cosW0) * invA0
        b2 = ((1.0 - cosW0) * 0.5) * invA0
        a1 = (-2.0 * cosW0) * invA0
        a2 = (1.0 - alpha) * invA0
    }

    mutating func reset() {
        z1 = 0
        z2 = 0
    }

    @inline(__always)
    mutating func process(_ x: Double) -> Double {
        let y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        return y
    }
}

/// Transparent feed-forward compressor + C1 soft brickwall ceiling limiter (POD).
struct SynthSafetyLimiter {
    var envGainDb: Double = 0.0
    var lastReductionDb: Float = 0.0
    var attackCoeff: Double = 0.0
    var releaseCoeff: Double = 0.0

    // Calibrated constants matching src/audio.ts
    static let thresholdDb: Double = -4.0
    static let kneeDb: Double = 6.0
    static let ratio: Double = 16.0
    static let attackSec: Double = 0.002
    static let releaseSec: Double = 0.20
    static let ceilingTrim: Double = 0.87

    // C1 soft ceiling knee: completely linear below 0.78 (-2.16 dBFS),
    // asymptotically capped at 0.89 (-1.01 dBFS < -1.0 dBFS < 1.0).
    static let softKneeStart: Double = 0.78
    static let softKneeHeadroom: Double = 0.11

    mutating func configure(sampleRate: Double) {
        let sr = max(8000.0, sampleRate)
        attackCoeff = exp(-1.0 / (Self.attackSec * sr))
        releaseCoeff = exp(-1.0 / (Self.releaseSec * sr))
    }

    mutating func reset() {
        envGainDb = 0.0
        lastReductionDb = 0.0
    }

    @inline(__always)
    mutating func process(_ input: Double) -> Float {
        if !input.isFinite {
            return 0.0
        }
        let absX = abs(input)
        // Compute desired gain reduction in dB using soft-knee compression curve
        var targetGainDb = 0.0
        if absX > 1e-6 {
            let levelDb = 20.0 * log10(absX)
            let halfKnee = Self.kneeDb * 0.5
            let overshoot = levelDb - Self.thresholdDb
            if overshoot <= -halfKnee {
                targetGainDb = 0.0
            } else if overshoot < halfKnee {
                let d = overshoot + halfKnee
                let comp = (1.0 / Self.ratio - 1.0) * (d * d) / (2.0 * Self.kneeDb)
                targetGainDb = comp
            } else {
                targetGainDb = overshoot * (1.0 / Self.ratio - 1.0)
            }
        }

        // Smooth attack / release in dB domain (negative values = attenuation)
        let coeff = targetGainDb < envGainDb ? attackCoeff : releaseCoeff
        envGainDb = coeff * envGainDb + (1.0 - coeff) * targetGainDb

        let compGain = envGainDb < -0.0001 ? pow(10.0, envGainDb * 0.05) : 1.0
        var y = input * compGain * Self.ceilingTrim

        // Instantaneous C1 soft brickwall ceiling to catch sub-2ms simultaneous burst transients
        let absY = abs(y)
        if absY > Self.softKneeStart {
            let excess = (absY - Self.softKneeStart) / Self.softKneeHeadroom
            let limited = Self.softKneeStart + Self.softKneeHeadroom * tanh(excess)
            y = y >= 0 ? limited : -limited
        }

        lastReductionDb = Float(envGainDb)
        return Float(y)
    }
}

/// Raw heap-allocated DSP engine state accessed directly by the real-time audio render block.
/// Contains ONLY POD values and raw pre-allocated buffers (zero Swift ARC/objects).
struct SynthDSPState {
    static let maxSfxVoices: Int32 = 14
    static let maxVoiceSlots: Int = 32
    static let ringCapacity: Int = 256 // power of 2
    static let ringMask: UInt32 = 255

    static let sfxBusGain: Double = 1.85
    static let crtLowpassHz: Double = 8500.0
    static let crtLowpassQ: Double = 0.5

    var sampleRate: Double
    var invSampleRate: Double

    // Pre-allocated SPSC lock-free ring buffer (producer writes writeIndex, consumer writes readIndex)
    var ringBuffer: UnsafeMutablePointer<VoiceCommand>
    var writeIndex: UInt32 = 0
    var readIndex: UInt32 = 0

    // Pre-allocated voice pool
    var voices: UnsafeMutablePointer<SynthVoiceSlot>
    var activeVoiceCount: Int32 = 0
    var voiceAgeCounter: UInt64 = 0

    // Pre-baked 1-second white noise buffer in [-1, 1]
    var noiseBuffer: UnsafeMutablePointer<Float>
    var noiseLength: Int32
    var prngState: UInt32 = 0x9E3779B9

    // Bus filter & optional standalone safety limiter (bypassed when AudioEngine applies master PeakLimiter)
    var crtFilter: SynthBiquadState
    var limiter: SynthSafetyLimiter
    var enableSafetyLimiter: Bool = true

    // Smooth master gain state (controlled via ring buffer commands)
    var masterGain: Double = 0.0
    var masterGainTarget: Double = 0.0
    var masterGainStep: Double = 0.0
    var masterGainRampSamples: Int32 = 0

    init(sampleRate: Double) {
        let sr = max(8000.0, sampleRate)
        self.sampleRate = sr
        self.invSampleRate = 1.0 / sr

        self.ringBuffer = .allocate(capacity: Self.ringCapacity)
        self.ringBuffer.initialize(repeating: VoiceCommand(), count: Self.ringCapacity)

        self.voices = .allocate(capacity: Self.maxVoiceSlots)
        self.voices.initialize(repeating: SynthVoiceSlot(), count: Self.maxVoiceSlots)

        let nLen = max(1, Int(sr.rounded()))
        self.noiseLength = Int32(nLen)
        self.noiseBuffer = .allocate(capacity: nLen)
        // Deterministic white noise in [-1.0, 1.0] via xorshift32
        var rng: UInt32 = 0x243F6A88
        for i in 0..<nLen {
            rng ^= rng << 13
            rng ^= rng >> 17
            rng ^= rng << 5
            let norm = Float(rng) * (2.0 / Float(UInt32.max)) - 1.0
            self.noiseBuffer[i] = norm
        }

        var filter = SynthBiquadState()
        filter.configureLowpass(cutoffHz: Self.crtLowpassHz, q: Self.crtLowpassQ, sampleRate: sr)
        self.crtFilter = filter

        var lim = SynthSafetyLimiter()
        lim.configure(sampleRate: sr)
        self.limiter = lim
    }

    mutating func deallocateBuffers() {
        ringBuffer.deinitialize(count: Self.ringCapacity)
        ringBuffer.deallocate()
        voices.deinitialize(count: Self.maxVoiceSlots)
        voices.deallocate()
        noiseBuffer.deallocate()
    }

    /// Producer-side SPSC enqueue (caller must serialize concurrent producers if any).
    /// Returns false only if ring buffer is completely full.
    @discardableResult
    mutating func enqueue(_ command: VoiceCommand) -> Bool {
        let w = tt_atomic_load_u32_relaxed(&writeIndex)
        let r = tt_atomic_load_u32_acquire(&readIndex)
        let nextW = w &+ 1
        if (w &- r) >= UInt32(Self.ringCapacity) {
            return false
        }
        ringBuffer[Int(w & Self.ringMask)] = command
        tt_atomic_store_u32_release(&writeIndex, nextW)
        return true
    }

    // MARK: - Real-Time Audio Thread Functions (ZERO locks, ZERO allocs, ZERO ARC, ZERO ObjC)

    @inline(__always)
    mutating func nextRandomUInt32() -> UInt32 {
        var x = prngState
        x ^= x << 13
        x ^= x >> 17
        x ^= x << 5
        prngState = x
        return x
    }

    @inline(__always)
    static func polyBlep(_ t: Double, dt: Double) -> Double {
        if dt <= 0.0 || dt >= 0.5 { return 0.0 }
        if t < dt {
            let u = t / dt
            return u + u - u * u - 1.0
        } else if t > 1.0 - dt {
            let u = (t - 1.0) / dt
            return u * u + u + u + 1.0
        }
        return 0.0
    }

    mutating func drainCommands() {
        var r = tt_atomic_load_u32_relaxed(&readIndex)
        let w = tt_atomic_load_u32_acquire(&writeIndex)
        while r != w {
            let cmd = ringBuffer[Int(r & Self.ringMask)]
            r = r &+ 1
            handleCommand(cmd)
        }
        tt_atomic_store_u32_release(&readIndex, r)
    }

    mutating func handleCommand(_ cmd: VoiceCommand) {
        switch cmd.kind {
        case .setMasterGain:
            let rawVol = Double(cmd.volume)
            let rawDelay = Double(cmd.delay)
            let target = rawVol.isFinite ? min(2.0, max(0.0, rawVol)) : 0.0
            let rampSec = rawDelay.isFinite ? min(10.0, max(0.0, rawDelay)) : 0.0
            if rampSec <= 0.0005 {
                masterGain = target
                masterGainTarget = target
                masterGainStep = 0.0
                masterGainRampSamples = 0
            } else {
                let steps = max(1, Int32(min(Double(Int32.max - 1), (rampSec * sampleRate).rounded())))
                masterGainTarget = target
                masterGainStep = (target - masterGain) / Double(steps)
                masterGainRampSamples = steps
            }

        case .clearAllVoices:
            for i in 0..<Self.maxVoiceSlots {
                voices[i].active = false
            }
            activeVoiceCount = 0
            crtFilter.reset()
            limiter.reset()

        case .triggerVoice:
            if !cmd.priority && activeVoiceCount >= Self.maxSfxVoices {
                return
            }
            guard let slotIdx = acquireVoiceSlot(priority: cmd.priority) else {
                return
            }
            initializeVoice(at: slotIdx, command: cmd)
        }
    }

    mutating func acquireVoiceSlot(priority: Bool) -> Int? {
        for i in 0..<Self.maxVoiceSlots {
            if !voices[i].active {
                return i
            }
        }
        guard priority else { return nil }

        // Steal oldest non-priority voice first, otherwise oldest active voice
        var bestIdx: Int = -1
        var bestAge: UInt64 = UInt64.max
        for i in 0..<Self.maxVoiceSlots {
            if !voices[i].priority && voices[i].age < bestAge {
                bestAge = voices[i].age
                bestIdx = i
            }
        }
        if bestIdx >= 0 {
            return bestIdx
        }
        for i in 0..<Self.maxVoiceSlots {
            if voices[i].age < bestAge {
                bestAge = voices[i].age
                bestIdx = i
            }
        }
        return bestIdx >= 0 ? bestIdx : nil
    }

    mutating func initializeVoice(at index: Int, command: VoiceCommand) {
        let rawDur = Double(command.duration)
        let rawDel = Double(command.delay)
        let rawVol = Double(command.volume)
        let durSec = rawDur.isFinite ? min(10.0, max(0.004, rawDur)) : 0.05
        let delaySec = rawDel.isFinite ? min(10.0, max(0.0, rawDel)) : 0.0
        let durSamples = max(1, Int32(min(Double(Int32.max - 1), (durSec * sampleRate).rounded())))
        let delaySamples = max(0, Int32(min(Double(Int32.max - 1), (delaySec * sampleRate).rounded())))
        let vol = rawVol.isFinite ? min(1.5, max(0.0001, rawVol)) : 0.1

        voiceAgeCounter &+= 1
        var slot = SynthVoiceSlot()
        slot.active = true
        slot.priority = command.priority
        slot.waveform = command.waveform
        slot.age = voiceAgeCounter
        slot.delayRemaining = delaySamples
        slot.samplesRemaining = durSamples

        if command.waveform == .noise {
            let startCutoff = min(sampleRate * 0.45, max(140.0, Double(command.freq)))
            let endCutoff = max(60.0, Double(command.slideTo > 0 ? command.slideTo : 140.0))
            slot.filterCutoff = startCutoff
            slot.filterCutoffMul = pow(endCutoff / startCutoff, 1.0 / Double(durSamples))
            slot.filterState = 0.0
            slot.attackRemaining = 0
            slot.env = vol
            slot.attackInc = 0.0
            slot.decayMul = pow(0.0001 / vol, 1.0 / Double(durSamples))
            let rand = nextRandomUInt32()
            slot.noiseIndex = Int32(rand % UInt32(max(1, noiseLength)))
        } else {
            let f0 = min(sampleRate * 0.45, max(20.0, Double(command.freq)))
            slot.phase = 0.0
            slot.currentFreq = f0
            if command.slideTo > 0 {
                let f1 = min(sampleRate * 0.45, max(20.0, Double(command.slideTo)))
                slot.freqMul = pow(f1 / f0, 1.0 / Double(durSamples))
            } else {
                slot.freqMul = 1.0
            }

            let attackSec = min(0.008, durSec * 0.45)
            let attackSamples = max(1, Int32((attackSec * sampleRate).rounded()))
            let decaySamples = max(1, durSamples - attackSamples)
            slot.attackRemaining = attackSamples
            slot.env = 0.0001
            slot.attackInc = (vol - 0.0001) / Double(attackSamples)
            slot.decayMul = pow(0.0001 / vol, 1.0 / Double(decaySamples))
        }

        let wasActive = voices[index].active
        voices[index] = slot
        if !wasActive {
            activeVoiceCount += 1
        }
    }

    @inline(__always)
    mutating func renderSample() -> Float {
        // Update smooth master gain
        if masterGainRampSamples > 0 {
            masterGain += masterGainStep
            masterGainRampSamples -= 1
            if masterGainRampSamples == 0 {
                masterGain = masterGainTarget
            }
        }

        var sum: Double = 0.0
        var activeCount: Int32 = 0
        let twoPi = 2.0 * Double.pi
        let invSR = invSampleRate
        let nLen = noiseLength

        for i in 0..<Self.maxVoiceSlots {
            if !voices[i].active { continue }

            if voices[i].delayRemaining > 0 {
                voices[i].delayRemaining -= 1
                activeCount += 1
                continue
            }

            if voices[i].samplesRemaining <= 0 {
                voices[i].active = false
                continue
            }

            let raw: Double
            switch voices[i].waveform {
            case .square:
                let p = voices[i].phase
                let dt = voices[i].currentFreq * invSR
                var sq = p < 0.5 ? 1.0 : -1.0
                sq += Self.polyBlep(p, dt: dt)
                let shifted = p + 0.5
                sq -= Self.polyBlep(shifted >= 1.0 ? shifted - 1.0 : shifted, dt: dt)
                raw = sq

                var nextP = p + dt
                if nextP >= 1.0 { nextP -= floor(nextP) }
                voices[i].phase = nextP
                voices[i].currentFreq *= voices[i].freqMul

            case .triangle:
                let p = voices[i].phase
                let dt = voices[i].currentFreq * invSR
                raw = 4.0 * abs(p - 0.5) - 1.0

                var nextP = p + dt
                if nextP >= 1.0 { nextP -= floor(nextP) }
                voices[i].phase = nextP
                voices[i].currentFreq *= voices[i].freqMul

            case .sawtooth:
                let p = voices[i].phase
                let dt = voices[i].currentFreq * invSR
                var saw = 2.0 * p - 1.0
                saw -= Self.polyBlep(p, dt: dt)
                raw = saw

                var nextP = p + dt
                if nextP >= 1.0 { nextP -= floor(nextP) }
                voices[i].phase = nextP
                voices[i].currentFreq *= voices[i].freqMul

            case .sine:
                let p = voices[i].phase
                let dt = voices[i].currentFreq * invSR
                raw = sin(twoPi * p)

                var nextP = p + dt
                if nextP >= 1.0 { nextP -= floor(nextP) }
                voices[i].phase = nextP
                voices[i].currentFreq *= voices[i].freqMul

            case .noise:
                let idx = voices[i].noiseIndex
                let sample = Double(noiseBuffer[Int(idx)])
                var nextIdx = idx + 1
                if nextIdx >= nLen { nextIdx = 0 }
                voices[i].noiseIndex = nextIdx

                // Sweeping 1-pole RC lowpass filter (unconditionally stable, zero exp() per sample)
                let wc = twoPi * voices[i].filterCutoff * invSR
                let alpha = wc / (1.0 + wc)
                let filtered = voices[i].filterState + alpha * (sample - voices[i].filterState)
                voices[i].filterState = filtered
                voices[i].filterCutoff *= voices[i].filterCutoffMul
                raw = filtered
            }

            let env = voices[i].env
            sum += raw * env

            if voices[i].attackRemaining > 0 {
                voices[i].env += voices[i].attackInc
                voices[i].attackRemaining -= 1
            } else {
                voices[i].env *= voices[i].decayMul
            }

            voices[i].samplesRemaining -= 1
            if voices[i].samplesRemaining <= 0 {
                voices[i].active = false
            } else {
                activeCount += 1
            }
        }

        activeVoiceCount = activeCount

        // Warm 8.5 kHz CRT speaker lowpass -> 1.85x SFX bus gain -> master gain (-> optional safety limiter)
        let filteredSfx = crtFilter.process(sum)
        let scaled = filteredSfx * Self.sfxBusGain * masterGain
        if enableSafetyLimiter {
            return limiter.process(scaled)
        }
        return scaled.isFinite ? Float(scaled) : 0.0
    }

    mutating func renderFrames(
        frameCount: Int,
        into audioBufferList: UnsafeMutablePointer<AudioBufferList>
    ) {
        drainCommands()
        let abl = UnsafeMutableAudioBufferListPointer(audioBufferList)
        let bufferCount = abl.count
        guard bufferCount > 0, frameCount > 0 else { return }

        if bufferCount == 1 {
            guard let ptr = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return }
            for f in 0..<frameCount {
                ptr[f] = renderSample()
            }
        } else {
            guard let ptr0 = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return }
            let ptr1 = abl[1].mData?.assumingMemoryBound(to: Float.self)
            for f in 0..<frameCount {
                let s = renderSample()
                ptr0[f] = s
                ptr1?[f] = s
            }
            if bufferCount > 2 {
                for ch in 2..<bufferCount {
                    if let chPtr = abl[ch].mData?.assumingMemoryBound(to: Float.self) {
                        for f in 0..<frameCount {
                            chPtr[f] = ptr0[f]
                        }
                    }
                }
            }
        }
    }
}

/// Manages the pre-allocated `SynthDSPState` and provides a zero-ARC `AVAudioSourceNode` render block
/// plus offline buffer rendering for unit tests.
public final class SynthDSP: @unchecked Sendable {
    public static let maxSfxVoices: Int = Int(SynthDSPState.maxSfxVoices)
    public static let sfxBusGain: Double = SynthDSPState.sfxBusGain
    public static let crtLowpassHz: Double = SynthDSPState.crtLowpassHz

    private let statePtr: UnsafeMutablePointer<SynthDSPState>
    /// Producer-only lock so multiple non-RT threads safely share the SPSC producer side.
    /// NEVER acquired on the audio render thread!
    private let producerLock = OSAllocatedUnfairLock()

    public let sampleRate: Double

    public init(
        sampleRate: Double = 44100.0,
        initialMasterGain: Float = 0.0,
        enableSafetyLimiter: Bool = true
    ) {
        let clampedSR = max(8000.0, sampleRate)
        self.sampleRate = clampedSR
        self.statePtr = .allocate(capacity: 1)
        self.statePtr.initialize(to: SynthDSPState(sampleRate: clampedSR))
        self.statePtr.pointee.enableSafetyLimiter = enableSafetyLimiter
        let g = Double(min(2.0, max(0.0, initialMasterGain)))
        self.statePtr.pointee.masterGain = g
        self.statePtr.pointee.masterGainTarget = g
    }

    deinit {
        statePtr.pointee.deallocateBuffers()
        statePtr.deinitialize(count: 1)
        statePtr.deallocate()
    }

    /// Enqueues a `VoiceCommand` into the lock-free SPSC ring buffer.
    @discardableResult
    public func enqueue(_ command: VoiceCommand) -> Bool {
        producerLock.withLock {
            statePtr.pointee.enqueue(command)
        }
    }

    public func setMasterGain(_ target: Float, rampSeconds: Float = 0.015) {
        _ = enqueue(.masterGain(target, rampSeconds: rampSeconds))
    }

    public func clearAllVoices() {
        _ = enqueue(.clearAllVoices())
    }

    /// Lock-free telemetry snapshot of currently active SFX voices.
    public var activeVoiceCount: Int {
        Int(tt_atomic_load_i32_relaxed(&statePtr.pointee.activeVoiceCount))
    }

    /// Lock-free telemetry snapshot of current master limiter gain reduction in dB (<= 0).
    public var limiterReductionDb: Float {
        statePtr.pointee.limiter.lastReductionDb
    }

    /// Creates a real-time-safe `AVAudioSourceNodeRenderBlock`.
    /// IMPORTANT: Captures ONLY the raw pointer `statePtr` (no `self`, zero Swift ARC, zero locks, zero allocations).
    public func makeRenderBlock() -> AVAudioSourceNodeRenderBlock {
        let ptr = self.statePtr
        return { _, _, frameCount, audioBufferList -> OSStatus in
            ptr.pointee.renderFrames(frameCount: Int(frameCount), into: audioBufferList)
            return noErr
        }
    }

    /// Offline render helper for deterministic DSP unit tests (NOT called on real-time audio thread).
    public func renderOffline(frameCount: Int) -> [Float] {
        guard frameCount > 0 else { return [] }
        var output = [Float](repeating: 0, count: frameCount)
        statePtr.pointee.drainCommands()
        for i in 0..<frameCount {
            output[i] = statePtr.pointee.renderSample()
        }
        return output
    }
}
