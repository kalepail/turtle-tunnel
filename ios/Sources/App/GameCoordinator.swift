import Foundation
import MetalKit
import UIKit

// =============================================================================
// TERRAPIN TUNNEL — NATIVE GAME COORDINATOR
// Owns TerrapinSim, HumanAutopilot, MetalRenderer, AudioEngine, HapticsEngine,
// LeaderboardService, PerfTelemetry, GamepadController, unified coalesced
// multi-touch locked-anchor relative steering, and the 1/60s fixed-step loop.
// =============================================================================

public struct CabinetChromeState: Equatable {
    public var gameState: GameState = .attract
    public var activeSeed: String = "TERRAPIN-01"
    public var autoPlayEnabled: Bool = false
    public var phosphorIdx: Int = 0
    public var sfxEnabled: Bool = false
    public var hapticsEnabled: Bool = true
    public var perfHudVisible: Bool = false
    public var settingsOpen: Bool = false
    public var pendingHighScore: Bool = false
    public var highScoreToSave: Int = 0
    public var lastInitials: String = "AAA"
    public var layoutMode: LayoutMode = .tablet
    public var touchDeckVisible: Bool = false
    public var deckPuckVisible: Bool = false
    public var deckAnchorPoint: CGPoint = .zero
    public var deckPuckPoint: CGPoint = .zero
    public var debugSummary: String = ""

    public var palette: PhosphorPalette {
        Palettes.modes[phosphorIdx % Palettes.modes.count]
    }

    public var shortSeedTag: String {
        activeSeed.replacingOccurrences(of: "TERRAPIN-", with: "")
    }
}

private struct TouchRecord {
    var pointInStage: CGPoint
    var isTouch: Bool
}

@MainActor
public final class GameCoordinator: NSObject, ObservableObject, MTKViewDelegate {
    @Published public private(set) var chrome = CabinetChromeState()

    public let seedBank: SeedBank
    public let sim: TerrapinSim
    public let autopilot: HumanAutopilot
    public let audio: AudioEngine
    public let haptics: HapticsEngine
    public let leaderboard: LeaderboardService
    public let perf: PerfTelemetry
    public let gamepad: GamepadController
    public private(set) var renderer: MetalRenderer?

    public let frameState: RenderFrameState

    // Keyboard directional inputs
    public var keyLeft = false
    public var keyRight = false
    public var keyUp = false
    public var keyDown = false

    // Geometry & layout metrics (updated by CabinetViewController)
    public private(set) var canvasCssW: Double = 648
    public private(set) var canvasCssH: Double = 722
    public private(set) var cellW: Double = 12
    public private(set) var cellH: Double = 19
    public private(set) var dpr: Double = 2.0
    public private(set) var glyphFontSize: Double = 16
    public private(set) var glowScale: Double = 1.0
    public private(set) var layoutMode: LayoutMode = .tablet
    public private(set) var touchDeckVisible: Bool = false
    public var canvasFrameInStage: CGRect = .zero
    public var touchDeckFrameInStage: CGRect = .zero

    // Callback so CabinetViewController updates edge gesture deferral / layout
    public var onActiveFlightChanged: ((Bool) -> Void)?

    // Fixed-timestep loop state
    private var lastFrameTs: CFTimeInterval = 0
    private var accumulator: Double = 0
    private var lastIdleRenderTs: CFTimeInterval = 0
    private var renderDirty: Bool = true
    private var lastRenderedState: GameState = .attract
    private var probePublishCounter: Int = 0
    private var isBackgrounded: Bool = false

    // Run / modal / high-score state
    private var verifiedSeeds: [String]
    private var seedIdx: Int = 0
    private var highScores: [HighScoreEntry] = []
    private var leaderboardGlobal: Bool = false
    private var runUsedAutoPlay: Bool = false
    private var runUsedPreview: Bool = false
    private var showVictoryPlaque: Bool = false
    private var hoveredVictoryBtn: VictoryAction? = nil
    private var pendingVictoryPromptTimer: Double = 0
    private var pausedBySettings: Bool = false
    private var gameOverEnteredAt: CFTimeInterval = 0

    // Unified locked-anchor relative multi-touch state
    private var activeTouches: [ObjectIdentifier: TouchRecord] = [:]
    private var primaryTouchId: ObjectIdentifier? = nil
    private var pointerActive: Bool = false
    private var pendingReleaseFlush: Bool = false
    private var hasUnsteppedPointerMove: Bool = false
    private var isTouchInput: Bool = true
    private var grabPointerX: Double = 0
    private var grabPointerY: Double = 0
    private var grabTurtleX: Double = Double(SimConst.cols) / 2.0
    private var grabTurtleY: Double = Double(SimConst.playRows) - 6.5
    private var pointerTargetX: Double = Double(SimConst.cols) / 2.0
    private var pointerTargetY: Double = Double(SimConst.playRows) - 6.5
    private var pointerGain: Double = 1.0
    private var touchAnchorStage = CGPoint.zero
    private var touchCurrStage = CGPoint.zero
    private var touchVisualAlpha: Double = 0

    // Visual FX (strictly decoupled from simulation RNG)
    private let maxParticles: Int = 96
    private var particleEvictCursor: Int = 0
    private var particles: [Particle] = []
    private var floatTexts: [FloatText] = []
    private var bgDust: [BgDust] = []
    private var skyClouds: [SkyCloud] = []
    private var spaceStars: [SpaceStar] = []
    private var spaceLandmarks: [SpaceLandmark] = []
    private var shakeTimer: Double = 0
    private var shakeAmp: Double = 0
    private var flashTimer: Double = 0
    private var flashColor: RgbaColor = RgbaColor(1, 1, 1, 1)
    private var bannerText: String = ""
    private var bannerSub: String = ""
    private var bannerTimer: Double = 0
    private var trailTimer: Double = 0

    // Interpolation snapshots
    private var prevTurtleX: Double = Double(SimConst.cols) / 2.0
    private var prevTurtleY: Double = Double(SimConst.playRows) - 6.5
    private var prevTurtleBank: Double = 0
    private var prevTotalScroll: Double = 0
    private var entityPrev: [UInt64: EntityPrevPos] = [:]

    private static let cloudShapes: [[String]] = [
        ["   .--.   ", " .-(    ).", "(___.__)__)"],
        ["  .-~~-. ", " (______)"],
        ["  ~~~ --- ~~  "],
        ["   .---.  ", " ~(     )~", "   -----  "],
    ]

    private static let spaceArt: [[String]] = [
        [" _.. ", "/   `", "\\   ,", " `'' "],
        ["  .-.  ", "--(o)--", "  '-'  "],
        ["  . * . ", ": . +  :", " ' .  . "],
    ]

    public override init() {
        self.seedBank = SeedBank.shared
        self.verifiedSeeds = seedBank.seedIDs.isEmpty ? SeedBank.fallbackSeedIDs : seedBank.seedIDs

        // Parse optional launch arguments for automated UI & performance tests
        let args = ProcessInfo.processInfo.arguments
        let launchAuto = args.contains("-autoplay")
        let launchPerf = args.contains("-perfHud")
        let launchPreviewSummit = args.contains("-previewSummit")
        var launchSeed = verifiedSeeds[0]
        if let idx = args.firstIndex(of: "-seed"), idx + 1 < args.count {
            launchSeed = normalizeSeedLabel(args[idx + 1])
        }

        let initialState: GameState = (launchAuto || launchPreviewSummit) ? .playing : .attract
        self.sim = TerrapinSim(options: SimOptions(
            seed: launchSeed,
            initialState: initialState,
            emitEvents: true,
            ignorePowerups: false
        ))
        self.autopilot = HumanAutopilot(options: SkilledSolverOptions(safetyPad: 0.25, preferredY: 21.0))
        self.audio = AudioEngine()
        self.haptics = HapticsEngine(isEnabled: true)
        self.leaderboard = LeaderboardService()
        self.perf = PerfTelemetry()
        self.gamepad = GamepadController()
        self.frameState = RenderFrameState(sim: sim)

        super.init()

        self.seedIdx = verifiedSeeds.firstIndex(of: launchSeed) ?? 0
        self.highScores = leaderboard.loadLocalHighScores()
        self.perf.overlayVisible = launchPerf
        self.runUsedAutoPlay = launchAuto

        chrome.activeSeed = launchSeed
        chrome.autoPlayEnabled = launchAuto
        chrome.sfxEnabled = audio.isEnabled()
        chrome.hapticsEnabled = haptics.isEnabled
        chrome.perfHudVisible = launchPerf
        chrome.lastInitials = leaderboard.loadLastInitials()
        chrome.gameState = sim.state

        particles.reserveCapacity(maxParticles)
        floatTexts.reserveCapacity(24)
        entityPrev.reserveCapacity(128)
        initBgDust()
        initSkyBackdrop()

        if launchPreviewSummit {
            runUsedPreview = true
            sim.jumpNearSummit()
            showBanner("FINAL ASCENT", sub: "BREAK THROUGH TO THE SKY")
        } else if launchAuto {
            showBanner("ZONE 1: MOSS GROTTO", sub: "AUTOPILOT // \(launchSeed)")
        }

        syncRenderSnapshot()
        bindGamepad()
        refreshGlobalScoresAsync()
    }

    public func attachMetalView(_ mtkView: MTKView) {
        guard let device = mtkView.device ?? MTLCreateSystemDefaultDevice() else { return }
        mtkView.device = device
        mtkView.colorPixelFormat = .bgra8Unorm
        mtkView.framebufferOnly = false
        mtkView.clearColor = MTLClearColor(red: 0.016, green: 0.027, blue: 0.024, alpha: 1.0)
        mtkView.preferredFramesPerSecond = 120
        mtkView.isPaused = false
        mtkView.enableSetNeedsDisplay = false
        mtkView.delegate = self

        if renderer == nil {
            renderer = MetalRenderer(device: device, pixelFormat: mtkView.colorPixelFormat)
        }
        markRenderDirty()
    }

    public func updateViewportMetrics(
        cssW: Double,
        cssH: Double,
        dpr: Double,
        layoutMode: LayoutMode,
        touchDeckVisible: Bool,
        canvasFrameInStage: CGRect,
        touchDeckFrameInStage: CGRect
    ) {
        let prevLayout = self.layoutMode
        let prevW = self.canvasCssW

        self.canvasCssW = max(162, cssW)
        self.canvasCssH = max(152, cssH)
        self.cellW = self.canvasCssW / Double(SimConst.cols)
        self.cellH = self.canvasCssH / Double(SimConst.rows)
        self.dpr = max(1.0, min(dpr, 3.0))
        self.glyphFontSize = GlyphAtlasMetal.computeGlyphFontSize(cellW: self.cellW, cellH: self.cellH)
        self.glowScale = GlyphAtlasMetal.computeGlowScale(cellH: self.cellH)
        self.layoutMode = layoutMode
        self.touchDeckVisible = touchDeckVisible
        self.canvasFrameInStage = canvasFrameInStage
        self.touchDeckFrameInStage = touchDeckFrameInStage

        if chrome.layoutMode != layoutMode { chrome.layoutMode = layoutMode }
        if chrome.touchDeckVisible != touchDeckVisible { chrome.touchDeckVisible = touchDeckVisible }

        // Auto-pause cleanly if orientation / layout mode shifts mid-flight
        if prevW > 0 && sim.state == .playing && !chrome.autoPlayEnabled &&
            (layoutMode != prevLayout || abs(self.canvasCssW - prevW) >= 120) {
            clearAllInputs()
            sim.state = .paused
            audio.setMusicMode(.paused)
            syncFlightChrome()
        }

        markRenderDirty()
    }

    // MARK: - Lifecycle

    public func setBackgrounded(_ hidden: Bool) {
        guard isBackgrounded != hidden else { return }
        isBackgrounded = hidden
        audio.setBackgrounded(hidden)
        if hidden {
            clearAllInputs()
            if sim.state == .playing && !chrome.autoPlayEnabled {
                sim.state = .paused
                audio.setMusicMode(.paused)
                syncFlightChrome()
            }
            UIApplication.shared.isIdleTimerDisabled = false
        } else {
            lastFrameTs = 0
            accumulator = 0
            syncFlightChrome()
            markRenderDirty()
        }
    }

    // MARK: - Controls & Actions

    public func startOrRestart() {
        guard !chrome.pendingHighScore, !chrome.settingsOpen else { return }
        if sim.state == .freeSky && pendingVictoryPromptTimer > 0 {
            openHighScorePrompt()
            return
        }
        audio.startEngineIfNeeded()
        haptics.prepare()
        if sim.state == .attract || sim.state == .gameOver || sim.state == .freeSky {
            resetGame(targetState: .playing, seed: chrome.activeSeed)
        } else if sim.state == .paused {
            sim.state = .playing
            audio.setMusicMode(.playing)
            syncFlightChrome()
        }
    }

    public func togglePause() {
        if chrome.settingsOpen {
            closeSettings()
            return
        }
        haptics.play(.uiClick)
        if sim.state == .attract || sim.state == .gameOver {
            startOrRestart()
            return
        }
        if sim.state == .playing {
            sim.state = .paused
            clearAllInputs()
            audio.setMusicMode(.paused)
            syncFlightChrome()
        } else if sim.state == .paused {
            sim.state = .playing
            audio.setMusicMode(.playing)
            syncFlightChrome()
        }
    }

    public func openSettings() {
        guard !chrome.settingsOpen else { return }
        haptics.play(.uiClick)
        clearAllInputs()
        if sim.state == .playing {
            sim.state = .paused
            pausedBySettings = true
            audio.setMusicMode(.paused)
        } else {
            pausedBySettings = false
        }
        chrome.settingsOpen = true
        syncFlightChrome()
    }

    public func closeSettings() {
        guard chrome.settingsOpen else { return }
        haptics.play(.uiClick)
        chrome.settingsOpen = false
        if pausedBySettings && sim.state == .paused {
            sim.state = .playing
            audio.setMusicMode(.playing)
        }
        pausedBySettings = false
        syncFlightChrome()
    }

    public func cycleSeed() {
        haptics.play(.uiClick)
        if sim.state == .freeSky && pendingVictoryPromptTimer > 0 && !chrome.pendingHighScore {
            openHighScorePrompt()
            return
        }
        seedIdx = (seedIdx + 1) % verifiedSeeds.count
        let nextSeed = verifiedSeeds[seedIdx]
        chrome.activeSeed = nextSeed
        // Preserve open menu / paused overlay when cycling seeds (matches 737db85)
        let nextState: GameState
        if sim.state == .attract {
            nextState = .attract
        } else if chrome.settingsOpen || sim.state == .paused {
            nextState = .paused
        } else {
            nextState = .playing
        }
        resetGame(targetState: nextState, seed: nextSeed)
    }

    public func toggleAutoPlay() {
        haptics.play(.uiClick)
        chrome.autoPlayEnabled.toggle()
        if chrome.autoPlayEnabled {
            runUsedAutoPlay = true
            autopilot.reset()
            if sim.state != .playing && !chrome.settingsOpen {
                resetGame(targetState: .playing, seed: chrome.activeSeed)
            }
        }
        markRenderDirty()
    }

    public func cyclePhosphor() {
        haptics.play(.uiClick)
        chrome.phosphorIdx = (chrome.phosphorIdx + 1) % Palettes.modes.count
        markRenderDirty()
    }

    public func toggleSfx() {
        haptics.play(.uiClick)
        let on = audio.toggle()
        chrome.sfxEnabled = on
        if on {
            audio.setMusicMode(musicModeForSimState(sim.state))
        }
        markRenderDirty()
    }

    public func toggleHaptics() {
        haptics.isEnabled.toggle()
        chrome.hapticsEnabled = haptics.isEnabled
        if haptics.isEnabled { haptics.play(.uiClick) }
    }

    public func togglePerfHud() {
        haptics.play(.uiClick)
        perf.overlayVisible.toggle()
        chrome.perfHudVisible = perf.overlayVisible
        markRenderDirty()
    }

    public func toggleVictoryPlaque() {
        guard sim.state == .freeSky else { return }
        showVictoryPlaque.toggle()
        markRenderDirty()
    }

    public func saveHighScore(initials: String) {
        guard chrome.pendingHighScore else { return }
        let clean = String(initials.uppercased().unicodeScalars.filter {
            ($0.value >= 65 && $0.value <= 90) || ($0.value >= 48 && $0.value <= 57)
        }.prefix(3))
        let padded = (clean + "AAA").prefix(3)
        let finalName = String(padded)
        leaderboard.saveLastInitials(finalName)
        chrome.lastInitials = finalName

        let entry = HighScoreEntry(
            name: finalName,
            score: Int(floor(sim.score)),
            depth: Int(floor(sim.distance)),
            seed: chrome.activeSeed
        )
        highScores.append(entry)
        highScores.sort { $0.score > $1.score }
        if highScores.count > 5 { highScores = Array(highScores.prefix(5)) }
        leaderboard.saveLocalHighScores(highScores)

        chrome.pendingHighScore = false
        markRenderDirty()

        Task { [weak self] in
            guard let self else { return }
            if let res = await self.leaderboard.postGlobalScore(entry) {
                self.highScores = res.scores
                self.leaderboardGlobal = res.isGlobal
                self.markRenderDirty()
            }
        }
    }

    public func cancelHighScorePrompt() {
        chrome.pendingHighScore = false
        markRenderDirty()
    }

    public func resetGame(targetState: GameState, seed: String) {
        clearAllInputs()
        particles.removeAll(keepingCapacity: true)
        particleEvictCursor = 0
        floatTexts.removeAll(keepingCapacity: true)
        shakeTimer = 0
        shakeAmp = 0
        flashTimer = 0
        bannerTimer = 0
        trailTimer = 0
        pendingVictoryPromptTimer = 0
        showVictoryPlaque = false
        hoveredVictoryBtn = nil
        runUsedPreview = false
        runUsedAutoPlay = chrome.autoPlayEnabled
        entityPrev.removeAll(keepingCapacity: true)

        sim.reset(targetState: targetState, seedOverride: seed)
        autopilot.reset()
        renderer?.resetVisualState()
        syncRenderSnapshot()

        if targetState == .playing {
            audio.start()
            audio.setMusicMode(.playing)
            let z0 = chrome.palette.zones[0]
            showBanner(
                "ZONE 1: \(z0.name)",
                sub: chrome.autoPlayEnabled ? "AUTOPILOT // \(seed)" : z0.hint
            )
        } else {
            audio.setMusicMode(musicModeForSimState(targetState))
        }
        syncFlightChrome()
    }

    // MARK: - Unified Coalesced Multi-Touch Relative Steering

    public func handleTouchesBegan(_ touches: Set<UITouch>, in stageView: UIView) {
        guard !chrome.pendingHighScore, !chrome.settingsOpen else { return }
        audio.startEngineIfNeeded()
        haptics.prepare()

        for touch in touches {
            let pt = touch.location(in: stageView)
            let localX = Double(pt.x - canvasFrameInStage.minX)
            let localY = Double(pt.y - canvasFrameInStage.minY)
            let inCanvas = canvasFrameInStage.contains(pt)

            // 1. Attract screen ASCII [ ] SFX: OFF / [X] SFX: ON hit-target
            if inCanvas && sim.state == .attract,
               let r = renderer,
               r.hitTestAttractSfx(
                   sim: sim,
                   hasSeenTouch: true,
                   layoutMode: layoutMode,
                   localX: localX,
                   localY: localY,
                   canvasW: canvasCssW,
                   canvasH: canvasCssH
               ) {
                toggleSfx()
                return
            }

            // 2. Free Sky ASCII victory plaque buttons
            if inCanvas && sim.state == .freeSky,
               let r = renderer,
               let hit = r.hitTestVictoryButton(
                   sim: sim,
                   showVictoryPlaque: showVictoryPlaque,
                   hasSeenTouch: true,
                   localX: localX,
                   localY: localY,
                   canvasW: canvasCssW,
                   canvasH: canvasCssH
               ) {
                haptics.play(.uiClick)
                switch hit {
                case .restart:
                    if pendingVictoryPromptTimer > 0 && !chrome.pendingHighScore {
                        openHighScorePrompt()
                    } else {
                        resetGame(targetState: .playing, seed: chrome.activeSeed)
                    }
                case .next:
                    cycleSeed()
                case .hide:
                    showVictoryPlaque = false
                    hoveredVictoryBtn = nil
                    markRenderDirty()
                case .show:
                    showVictoryPlaque = true
                    markRenderDirty()
                }
                return
            }

            let tid = ObjectIdentifier(touch)
            let isTouchType = (touch.type == .direct || touch.type == .pencil)
            activeTouches[tid] = TouchRecord(pointInStage: pt, isTouch: isTouchType)

            if sim.state == .gameOver {
                // 450ms anti-accidental-restart guard
                if CACurrentMediaTime() - gameOverEnteredAt < 0.45 {
                    activeTouches.removeValue(forKey: tid)
                    return
                }
                startOrRestart()
                primaryTouchId = tid
                pointerActive = true
                anchorRelativePointer(pt: pt, isTouch: isTouchType)
                return
            }

            if sim.state == .attract || sim.state == .paused {
                startOrRestart()
                primaryTouchId = tid
                pointerActive = true
                anchorRelativePointer(pt: pt, isTouch: isTouchType)
                return
            }

            if chrome.autoPlayEnabled {
                toggleAutoPlay()
            }

            // Only claim primary if no active primary finger (protects against palm taps);
            // secondary fingers stay tracked in activeTouches for seamless relay on lift!
            if !pointerActive || primaryTouchId == nil || pendingReleaseFlush {
                primaryTouchId = tid
                pointerActive = true
                anchorRelativePointer(pt: pt, isTouch: isTouchType)
            }
        }
    }

    public func handleTouchesMoved(_ touches: Set<UITouch>, with event: UIEvent?, in stageView: UIView) {
        guard pointerActive, !pendingReleaseFlush else { return }
        for touch in touches {
            let tid = ObjectIdentifier(touch)
            guard var rec = activeTouches[tid] else { continue }
            let coalesced = event?.coalescedTouches(for: touch) ?? [touch]
            if let latest = coalesced.last {
                rec.pointInStage = latest.location(in: stageView)
                activeTouches[tid] = rec
            }
            if tid == primaryTouchId {
                for sample in coalesced {
                    updateRelativePointer(pt: sample.location(in: stageView))
                }
            }
        }
    }

    public func handleTouchesEnded(_ touches: Set<UITouch>, cancelled: Bool, in stageView: UIView) {
        for touch in touches {
            let tid = ObjectIdentifier(touch)
            let wasPrimary = (tid == primaryTouchId)
            activeTouches.removeValue(forKey: tid)
            guard wasPrimary else { continue }

            // Seamless two-thumb relay: transfer control to remaining finger with zeroed anchor
            if let (nextId, nextRec) = activeTouches.first {
                primaryTouchId = nextId
                pointerActive = true
                anchorRelativePointer(pt: nextRec.pointInStage, isTouch: nextRec.isTouch)
                continue
            }

            if cancelled {
                pointerActive = false
                primaryTouchId = nil
                pendingReleaseFlush = false
                hasUnsteppedPointerMove = false
                updateDeckPuck(show: false)
                continue
            }

            let finalPt = touch.location(in: stageView)
            if finalPt.x.isFinite && finalPt.y.isFinite {
                updateRelativePointer(pt: finalPt)
            }

            if hasUnsteppedPointerMove {
                pendingReleaseFlush = true
                primaryTouchId = nil
                updateDeckPuck(show: false)
            } else {
                pointerActive = false
                primaryTouchId = nil
                pendingReleaseFlush = false
                hasUnsteppedPointerMove = false
                updateDeckPuck(show: false)
            }
        }
    }

    private func anchorRelativePointer(pt: CGPoint, isTouch: Bool, preservePendingTarget: Bool = false) {
        let baseX = preservePendingTarget ? pointerTargetX : sim.turtle.x
        let baseY = preservePendingTarget ? pointerTargetY : sim.turtle.y
        isTouchInput = isTouch
        pointerGain = (isTouch && layoutMode == .tablet && canvasCssW >= 700) ? 1.05 : 1.0
        pendingReleaseFlush = false
        hasUnsteppedPointerMove = preservePendingTarget
        grabPointerX = Double(pt.x)
        grabPointerY = Double(pt.y)
        grabTurtleX = baseX
        grabTurtleY = baseY
        touchAnchorStage = pt
        touchCurrStage = pt
        pointerTargetX = baseX
        pointerTargetY = baseY
        if isTouch { touchVisualAlpha = 1.0 }
        updateDeckPuck(show: true)
    }

    private func reanchorActivePointerToTurtle() {
        guard pointerActive, let tid = primaryTouchId, let rec = activeTouches[tid] else { return }
        anchorRelativePointer(pt: rec.pointInStage, isTouch: rec.isTouch)
    }

    private func updateRelativePointer(pt: CGPoint) {
        touchCurrStage = pt
        hasUnsteppedPointerMove = true
        syncLockedRelativeTarget()
        if isTouchInput { touchVisualAlpha = 1.0 }
        updateDeckPuck(show: true)
    }

    private func syncLockedRelativeTarget() {
        let isSky = (sim.state == .freeSky)
        let minX = isSky ? SimConst.turtleMinX + 0.5 : SimConst.turtleMinX
        let maxX = isSky ? SimConst.turtleMaxX - 0.5 : SimConst.turtleMaxX
        let minY = isSky ? SimConst.skyMinY : SimConst.turtleMinY
        let maxY = isSky ? SimConst.skyMaxY : SimConst.turtleMaxY

        let safeW = max(1.0, cellW)
        let safeH = max(1.0, cellH)
        let rawX = grabTurtleX + ((Double(touchCurrStage.x) - grabPointerX) / safeW) * pointerGain
        let rawY = grabTurtleY + ((Double(touchCurrStage.y) - grabPointerY) / safeH) * pointerGain

        // Slide anchor only when pushing past playfield bounds so edge reversals respond on pixel 1
        if rawX < minX {
            grabTurtleX += (minX - rawX)
            pointerTargetX = minX
        } else if rawX > maxX {
            grabTurtleX += (maxX - rawX)
            pointerTargetX = maxX
        } else {
            pointerTargetX = rawX
        }

        if rawY < minY {
            grabTurtleY += (minY - rawY)
            pointerTargetY = minY
        } else if rawY > maxY {
            grabTurtleY += (maxY - rawY)
            pointerTargetY = maxY
        } else {
            pointerTargetY = rawY
        }
    }

    private func reconcilePendingPointerAfterStep() {
        guard pointerActive else { return }
        hasUnsteppedPointerMove = false
        if pendingReleaseFlush {
            pendingReleaseFlush = false
            pointerActive = false
            primaryTouchId = nil
            updateDeckPuck(show: false)
        }
    }

    private func updateDeckPuck(show: Bool) {
        let dr = touchDeckFrameInStage
        let inDeck = show && touchDeckVisible && isTouchInput && dr.width > 10 &&
            touchCurrStage.x >= dr.minX - 10 && touchCurrStage.x <= dr.maxX + 10 &&
            touchCurrStage.y >= dr.minY - 10 && touchCurrStage.y <= dr.maxY + 10
        if !inDeck {
            if chrome.deckPuckVisible { chrome.deckPuckVisible = false }
            return
        }
        let ax = max(8, min(dr.width - 8, touchAnchorStage.x - dr.minX))
        let ay = max(8, min(dr.height - 8, touchAnchorStage.y - dr.minY))
        let px = max(12, min(dr.width - 12, touchCurrStage.x - dr.minX))
        let py = max(12, min(dr.height - 12, touchCurrStage.y - dr.minY))
        chrome.deckAnchorPoint = CGPoint(x: ax, y: ay)
        chrome.deckPuckPoint = CGPoint(x: px, y: py)
        if !chrome.deckPuckVisible { chrome.deckPuckVisible = true }
    }

    public func clearAllInputs() {
        keyLeft = false
        keyRight = false
        keyUp = false
        keyDown = false
        gamepad.clearDirections()
        activeTouches.removeAll(keepingCapacity: true)
        primaryTouchId = nil
        pointerActive = false
        pendingReleaseFlush = false
        hasUnsteppedPointerMove = false
        updateDeckPuck(show: false)
    }

    // MARK: - MTKViewDelegate (60/120 Hz Metal Render & Fixed 1/60s Sim Loop)

    public func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {
        markRenderDirty()
    }

    public func draw(in view: MTKView) {
        guard !isBackgrounded, let renderer else { return }

        let now = CACurrentMediaTime()
        if lastFrameTs <= 0 {
            lastFrameTs = now
        }
        let realDtSec = max(0, now - lastFrameTs)
        lastFrameTs = now

        if realDtSec > 0 && realDtSec < 0.25 {
            perf.recordFrameDtMs(realDtSec * 1000.0)
        }

        let clampedDt = min(0.1, realDtSec)
        accumulator += clampedDt

        // Fixed 1/60s simulation steps (cap 6 catch-up steps per frame)
        var steps = 0
        while accumulator >= SimConst.fixedDt - 1e-6 && steps < 6 {
            syncRenderSnapshot()
            let input = currentSimInput()
            sim.step(dt: SimConst.fixedDt, input: input)

            // Carry wind/current drift into locked anchor so gusts require active counter-steering
            if pointerActive && (sim.lastDriftX != 0 || sim.lastDriftY != 0) {
                grabTurtleX += sim.lastDriftX
                grabTurtleY += sim.lastDriftY
                syncLockedRelativeTarget()
            }
            reconcilePendingPointerAfterStep()
            consumeSimEvents()
            updateVisualFx(dt: SimConst.fixedDt)

            accumulator = max(0, accumulator - SimConst.fixedDt)
            steps += 1
        }
        if steps >= 6 { accumulator = 0 }

        // Idle ~15 Hz throttle while PAUSED / GAMEOVER unless dirty
        let isIdleState = (sim.state == .paused || sim.state == .gameOver) && flashTimer <= 0 && shakeTimer <= 0
        if isIdleState && !renderDirty && sim.state == lastRenderedState && (now - lastIdleRenderTs) < (1.0 / 15.0) {
            return
        }
        renderDirty = false
        lastIdleRenderTs = now
        lastRenderedState = sim.state

        let renderAlpha = max(0.0, min(1.0, accumulator / SimConst.fixedDt))
        populateFrameState(alpha: renderAlpha)

        let t0 = CACurrentMediaTime()
        _ = renderer.render(frame: frameState, in: view)
        let cpuMs = (CACurrentMediaTime() - t0) * 1000.0
        perf.recordRenderMs(cpuMs)
        perf.lastInstanceCount = renderer.getStats().lastFrameInstances

        probePublishCounter += 1
        if probePublishCounter >= 20 {
            probePublishCounter = 0
            let summary = "state=\(sim.state.rawValue) seed=\(chrome.activeSeed) dist=\(Int(sim.distance)) score=\(Int(sim.score)) x=\(String(format: "%.1f", sim.turtle.x)) y=\(String(format: "%.1f", sim.turtle.y)) sfx=\(chrome.sfxEnabled ? "ON" : "OFF") crt=\(chrome.palette.id) ai=\(chrome.autoPlayEnabled ? "ON" : "OFF") \(perf.formattedSummary())"
            if chrome.debugSummary != summary {
                chrome.debugSummary = summary
            }
        }
    }

    // MARK: - Simulation Helpers & Visual FX

    private func currentSimInput() -> SimInput {
        if chrome.autoPlayEnabled && (sim.state == .playing || sim.state == .freeSky) {
            return autopilot.decide(sim)
        }
        if pointerActive {
            syncLockedRelativeTarget()
        }
        return SimInput(
            left: keyLeft || gamepad.left,
            right: keyRight || gamepad.right,
            up: keyUp || gamepad.up,
            down: keyDown || gamepad.down,
            pointerActive: pointerActive,
            pointerTargetX: pointerTargetX,
            pointerTargetY: pointerTargetY
        )
    }

    private func syncRenderSnapshot() {
        prevTurtleX = sim.turtle.x
        prevTurtleY = sim.turtle.y
        prevTurtleBank = sim.turtle.bank
        prevTotalScroll = Double(sim.generatedRows) + sim.scrollRowAccum

        // Keep entityPrev clean without allocating new dictionaries
        if entityPrev.count > 256 {
            entityPrev.removeAll(keepingCapacity: true)
        }
        for c in sim.collectibles {
            entityPrev[c.id] = EntityPrevPos(x: c.x, y: c.y, phase: 0)
        }
        for ob in sim.obstacles {
            entityPrev[ob.id] = EntityPrevPos(x: ob.x, y: ob.y, phase: ob.type == .sweepLaser ? ob.phase : 0)
        }
        for pr in sim.projectiles {
            entityPrev[pr.id] = EntityPrevPos(x: pr.x, y: pr.y, phase: 0)
        }
        for cur in sim.currents {
            entityPrev[cur.id] = EntityPrevPos(x: 0, y: cur.y, phase: 0)
        }
    }

    private func populateFrameState(alpha: Double) {
        let f = frameState
        f.sim = sim
        f.alpha = alpha
        f.palette = chrome.palette
        f.canvasCssW = canvasCssW
        f.canvasCssH = canvasCssH
        f.cellW = cellW
        f.cellH = cellH
        f.dpr = dpr
        f.glyphFontSize = glyphFontSize
        f.glowScale = glowScale
        f.crtEffectsOn = true
        f.reduceMotion = UIAccessibility.isReduceMotionEnabled

        f.shakeAmp = f.reduceMotion ? 0 : shakeAmp
        f.shakeTimer = f.reduceMotion ? 0 : shakeTimer
        f.flashColor = flashColor
        f.flashTimer = flashTimer
        f.bannerText = bannerText
        f.bannerSub = bannerSub
        f.bannerTimer = bannerTimer

        f.activeSeed = chrome.activeSeed
        f.autoPlayEnabled = chrome.autoPlayEnabled
        f.sfxEnabled = chrome.sfxEnabled
        f.showVictoryPlaque = showVictoryPlaque
        f.hoveredVictoryBtn = hoveredVictoryBtn
        f.pendingHighScore = chrome.pendingHighScore
        f.highScores = highScores
        f.leaderboardGlobal = leaderboardGlobal

        f.hasSeenTouch = true
        f.layoutMode = layoutMode
        f.touchVisualAlpha = touchVisualAlpha
        f.isTouchInput = isTouchInput
        f.pointerActive = pointerActive
        f.pointerTargetX = pointerTargetX
        f.pointerTargetY = pointerTargetY
        f.touchAnchorLocalX = Double(touchAnchorStage.x - canvasFrameInStage.minX)
        f.touchAnchorLocalY = Double(touchAnchorStage.y - canvasFrameInStage.minY)
        f.touchCurrLocalX = Double(touchCurrStage.x - canvasFrameInStage.minX)
        f.touchCurrLocalY = Double(touchCurrStage.y - canvasFrameInStage.minY)

        f.prevTurtleX = prevTurtleX
        f.prevTurtleY = prevTurtleY
        f.prevTurtleBank = prevTurtleBank
        f.prevScrollRowAccum = prevTotalScroll
        f.entityPrev = entityPrev

        f.particles = particles
        f.floatTexts = floatTexts
        f.bgDust = bgDust
        f.skyClouds = skyClouds
        f.spaceStars = spaceStars
        f.spaceLandmarks = spaceLandmarks
        f.perfOverlay = perf.snapshot()
    }

    private func consumeSimEvents() {
        guard !sim.events.isEmpty else { return }
        let events = sim.drainEvents()
        let p = chrome.palette
        for ev in events {
            let ex = ev.x ?? sim.turtle.x
            let ey = ev.y ?? sim.turtle.y
            switch ev.type {
            case "FLOAT":
                addFloatText(x: ex, y: ey, text: ev.text ?? "", color: paletteColor(p, kind: ev.kind))
            case "STAR":
                spawnParticles(x: ex, y: ey, count: 5, color: p.star, chars: [42, 43, 46], speed: 7)
                audio.star(combo: ev.combo ?? 0)
                haptics.play(.star(combo: ev.combo ?? 0))
            case "GEM":
                spawnParticles(x: ex, y: ey, count: 9, color: p.gem, chars: [42, 60, 62, 46], speed: 10)
                audio.gem(combo: ev.combo ?? 0)
                haptics.play(.gem)
            case "RELIC":
                spawnParticles(x: ex, y: ey, count: 14, color: p.relic, chars: [36, 42, 43, 33], speed: 13)
                triggerFlash(p.relic, dur: 0.12)
                audio.relic()
                haptics.play(.relic)
            case "POWERUP":
                audio.powerup()
                haptics.play(.powerup)
                triggerFlash(p.accent, dur: 0.14)
                triggerShake(amp: 2.5, dur: 0.14)
                spawnParticles(x: ex, y: ey, count: 14, color: powerupColor(p, ev.powerup) ?? p.accent, chars: [42, 43, 33], speed: 12)
            case "POWERUP_END":
                audio.powerupEnd(kind: ev.powerup)
                spawnParticles(x: ex, y: ey, count: 6, color: powerupColor(p, ev.powerup) ?? p.hudDim, chars: [46, 58, 45], speed: 6)
            case "SMASH":
                spawnParticles(x: ex, y: ey, count: 16, color: p.turbo, chars: [35, 37, 42, 43], speed: 16)
                triggerShake(amp: 3.5, dur: 0.14)
                audio.smash()
                haptics.play(.smash)
            case "SHIELD_SAVE":
                triggerShake(amp: 6.0, dur: 0.28)
                triggerFlash(p.shield, dur: 0.2)
                audio.shieldBreak()
                haptics.play(.shieldBreak)
                spawnParticles(x: ex, y: ey, count: 24, color: p.shield, chars: [40, 41, 42, 47, 92, 43], speed: 16)
                addFloatText(x: ex, y: ey - 1.5, text: "SHIELD SAVED!", color: p.shield)
                reanchorActivePointerToTurtle()
            case "WALL_BOUNCE":
                spawnParticles(x: ex, y: ey, count: 4, color: p.turbo, chars: [42, 46], speed: 8)
                reanchorActivePointerToTurtle()
            case "NEAR_MISS":
                audio.nearMiss()
                haptics.play(.nearMiss)
            case "TURRET_FIRE":
                audio.turretFire()
                spawnParticles(x: ex, y: ey, count: 4, color: p.warning, chars: [42, 43, 46], speed: 8)
            case "BOLT_IMPACT":
                spawnParticles(x: ex, y: ey, count: 4, color: p.warning, chars: [42, 46], speed: 7)
            case "MISSILE_LOCK":
                audio.missileLock()
                haptics.play(.missileLock)
            case "MISSILE_LAUNCH":
                audio.missileLaunch()
                spawnParticles(x: ex, y: ey, count: 8, color: p.exhaust, chars: [42, 58, 46], speed: 9)
            case "MISSILE_BAIT":
                audio.missileBait()
                haptics.play(.missileBait)
                triggerShake(amp: 3.2, dur: 0.16)
                let burstCol = (ev.kind == "LASER") ? p.gem : p.warning
                spawnParticles(x: ex, y: ey, count: 18, color: burstCol, chars: [35, 42, 43, 88, 46], speed: 14)
            case "MISSILE_KILL":
                audio.missileKill()
                haptics.play(.missileKill)
                triggerShake(amp: 5.5, dur: 0.24)
                triggerFlash(p.turbo, dur: 0.14)
                spawnParticles(x: ex, y: ey, count: 26, color: p.turbo, chars: [35, 37, 42, 88, 43], speed: 18)
                spawnParticles(x: ex, y: ey, count: 12, color: p.star, chars: [42, 43, 46], speed: 14)
            case "MISSILE_FIZZLE":
                audio.missileFizzle()
                spawnParticles(x: ex, y: ey, count: 6, color: p.hudDim, chars: [46, 58, 45], speed: 5)
            case "ZONE_UP":
                let zIdx = ev.zoneIdx ?? 0
                let zObj = p.zones[min(max(0, zIdx), p.zones.count - 1)]
                let isFinale = (ev.isFinale ?? false) || zIdx == SimConst.finaleZoneIdx
                showBanner("ZONE \(zIdx + 1): \(zObj.name)", sub: zObj.hint)
                triggerFlash(isFinale ? p.star : zObj.wallEdge, dur: isFinale ? 0.22 : 0.16)
                audio.zoneUp()
                haptics.play(.zoneUp)
            case "SUMMIT_APPROACH":
                showBanner("APPROACHING SURFACE", sub: "300m TO OPEN SKY")
                audio.zoneUp()
                triggerFlash(p.hudBright, dur: 0.18)
            case "SUMMIT_CLEAR":
                audio.summitClear()
                audio.setMusicMode(.space)
                haptics.play(.summitClear)
                triggerFlash(p.white, dur: 0.26)
                spawnParticles(x: sim.turtle.x, y: sim.turtle.y, count: 26, color: p.star, chars: [42, 43, 46, 126], speed: 12)
                showVictoryPlaque = true
                hoveredVictoryBtn = nil
                if !runUsedAutoPlay && !chrome.autoPlayEnabled && !runUsedPreview {
                    let scoreVal = Int(ev.score ?? sim.score)
                    let minTop = highScores.count < 5 ? 0 : (highScores.last?.score ?? 0)
                    if scoreVal > minTop && scoreVal > 0 {
                        pendingVictoryPromptTimer = 2.8
                    }
                }
                refreshGlobalScoresAsync()
                syncFlightChrome()
            case "CRASH":
                clearAllInputs()
                triggerShake(amp: 10.0, dur: 0.55)
                triggerFlash(p.hazard, dur: 0.25)
                audio.crash()
                audio.setMusicMode(.gameover)
                haptics.play(.crash)
                spawnParticles(x: ex, y: ey, count: 44, color: p.hazard, chars: [35, 64, 37, 42, 88, 43, 46], speed: 18)
                spawnParticles(x: ex, y: ey, count: 24, color: p.turtleShell, chars: [91, 93, 35, 47, 92, 111], speed: 14)
                spawnParticles(x: ex, y: ey, count: 18, color: p.star, chars: [42, 43, 46], speed: 22)
            case "GAMEOVER":
                clearAllInputs()
                gameOverEnteredAt = CACurrentMediaTime()
                audio.setMusicMode(.gameover)
                syncFlightChrome()
                if !runUsedAutoPlay && !chrome.autoPlayEnabled && !runUsedPreview {
                    let scoreVal = Int(ev.score ?? sim.score)
                    let minTop = highScores.count < 5 ? 0 : (highScores.last?.score ?? 0)
                    if scoreVal > minTop && scoreVal > 0 {
                        openHighScorePrompt()
                    }
                }
                refreshGlobalScoresAsync()
            default:
                break
            }
        }
    }

    private func updateVisualFx(dt: Double) {
        if shakeTimer > 0 {
            shakeTimer = max(0, shakeTimer - dt)
            if shakeTimer == 0 { shakeAmp = 0 }
        }
        if flashTimer > 0 { flashTimer = max(0, flashTimer - dt) }
        if bannerTimer > 0 { bannerTimer = max(0, bannerTimer - dt) }
        if !pointerActive && touchVisualAlpha > 0 {
            touchVisualAlpha = max(0, touchVisualAlpha - dt * 5.2)
        }
        if sim.state == .paused { return }

        if !particles.isEmpty {
            let dragX = pow(0.25, dt)
            let dragY = pow(0.35, dt)
            var i = particles.count - 1
            while i >= 0 {
                particles[i].x += particles[i].vx * dt
                particles[i].y += particles[i].vy * dt
                particles[i].vx *= dragX
                particles[i].vy *= dragY
                particles[i].life -= dt
                if particles[i].life <= 0 {
                    let last = particles.count - 1
                    if i != last { particles[i] = particles[last] }
                    particles.removeLast()
                }
                i -= 1
            }
        }

        if !floatTexts.isEmpty {
            var i = floatTexts.count - 1
            while i >= 0 {
                floatTexts[i].y -= 4.2 * dt
                floatTexts[i].life -= dt
                if floatTexts[i].life <= 0 {
                    let last = floatTexts.count - 1
                    if i != last { floatTexts[i] = floatTexts[last] }
                    floatTexts.removeLast()
                }
                i -= 1
            }
        }

        if sim.state == .freeSky {
            if pendingVictoryPromptTimer > 0 {
                pendingVictoryPromptTimer -= dt
                if pendingVictoryPromptTimer <= 0 && !chrome.pendingHighScore {
                    openHighScorePrompt()
                }
            }
            let deltaRows = sim.getCurrentScrollSpeed(isAttract: false) * dt
            for i in 0..<skyClouds.count {
                skyClouds[i].y += deltaRows * skyClouds[i].speed
                if skyClouds[i].y > Double(SimConst.playRows) + 4 {
                    skyClouds[i].y = -4 - Double.random(in: 0..<5)
                    skyClouds[i].x = 4 + Double.random(in: 0..<Double(SimConst.cols - 10))
                }
            }
            for i in 0..<spaceStars.count {
                spaceStars[i].y += deltaRows * spaceStars[i].speed
                spaceStars[i].phase += dt * 1.4
                if spaceStars[i].y > Double(SimConst.playRows) + 1 {
                    spaceStars[i].y = -1
                    spaceStars[i].x = 1 + Double.random(in: 0..<Double(SimConst.cols - 2))
                }
            }
            for i in 0..<spaceLandmarks.count {
                spaceLandmarks[i].y += deltaRows * spaceLandmarks[i].speed
                if spaceLandmarks[i].y > Double(SimConst.playRows) + 6 {
                    spaceLandmarks[i].y = -8 - Double.random(in: 0..<14)
                    spaceLandmarks[i].x = 6 + Double.random(in: 0..<Double(SimConst.cols - 12))
                }
            }
            audio.tickSpace(dt: dt)
            trailTimer += dt
            if trailTimer >= 0.095 {
                trailTimer = 0
                let chars: [UInt8] = [46, 58, 39]
                pushParticle(Particle(
                    x: sim.turtle.x + Double.random(in: -0.5...0.5),
                    y: sim.turtle.y + 1.8,
                    vx: Double.random(in: -0.8...0.8),
                    vy: 3.5,
                    ch: chars[Int.random(in: 0..<chars.count)],
                    color: chrome.palette.hudDim,
                    life: 0.35,
                    maxLife: 0.55
                ))
            }
            return
        }

        if sim.state == .playing || sim.state == .attract {
            let speed = sim.getCurrentScrollSpeed(isAttract: sim.state == .attract)
            let deltaRows = speed * dt
            let playClipRows = Double(SimConst.playRows) + 0.40
            for i in 0..<bgDust.count {
                bgDust[i].y += deltaRows * bgDust[i].speed
                if bgDust[i].y >= playClipRows {
                    bgDust[i].y -= playClipRows
                    bgDust[i].x = Double.random(in: 0..<Double(SimConst.cols))
                }
            }

            if sim.state == .playing {
                let diffScale = sim.getNominalScrollSpeed(dist: sim.distance) / sim.baseSpeed
                audio.tickMusic(dt: dt, speedMult: diffScale, chronoActive: sim.turtle.chronoTimer > 0)
            }

            trailTimer += dt
            let isTurbo = sim.turtle.turboTimer > 0
            let interval = isTurbo ? 0.02 : 0.055
            if trailTimer >= interval {
                trailTimer = 0
                let p = chrome.palette
                let turboChars: [UInt8] = [94, 42, 33, 35]
                let normChars: [UInt8] = [58, 46, 94, 39]
                pushParticle(Particle(
                    x: sim.turtle.x + Double.random(in: -0.7...0.7),
                    y: sim.turtle.y + 1.8,
                    vx: Double.random(in: -1.8...1.8),
                    vy: speed * 0.45 + 4.0,
                    ch: isTurbo ? turboChars[Int.random(in: 0..<4)] : normChars[Int.random(in: 0..<4)],
                    color: isTurbo ? (Double.random(in: 0..<1) < 0.4 ? p.exhaustHot : p.turbo) : (Double.random(in: 0..<1) < 0.35 ? p.exhaustHot : p.exhaust),
                    life: isTurbo ? 0.34 : 0.24,
                    maxLife: 0.35
                ))

                if let kind = sim.activeCurrentKind, sim.state == .playing {
                    let isVert = abs(sim.lastDriftY) > abs(sim.lastDriftX)
                    let gustCol: RgbaColor
                    switch kind {
                    case .water: gustCol = p.zones[1].accent
                    case .thermal: gustCol = p.exhaust
                    case .gravity: gustCol = p.zones[7].accent
                    case .solar: gustCol = p.star
                    }
                    let ch: UInt8 = isVert ? (sim.lastDriftY <= 0 ? 94 : 118) : (sim.lastDriftX >= 0 ? 62 : 60)
                    pushParticle(Particle(
                        x: sim.turtle.x + Double.random(in: -2.2...2.2),
                        y: sim.turtle.y + Double.random(in: -1.2...1.2),
                        vx: isVert ? Double.random(in: -0.8...0.8) : (sim.lastDriftX >= 0 ? 8.5 : -8.5),
                        vy: isVert ? (sim.lastDriftY <= 0 ? -7.5 : 7.5) : (speed * 0.2),
                        ch: ch,
                        color: gustCol,
                        life: 0.28,
                        maxLife: 0.32
                    ))
                }

                for pr in sim.projectiles where pr.type == .seeker {
                    let lowFuel = pr.fuel <= 1.0
                    let ch: UInt8 = lowFuel ? (Bool.random() ? 111 : 58) : (Double.random(in: 0..<1) < 0.45 ? 58 : 46)
                    let col = lowFuel ? p.hudDim : (Double.random(in: 0..<1) < 0.4 ? p.warning : p.hazard)
                    pushParticle(Particle(
                        x: pr.x - cos(pr.ang) * 0.9,
                        y: pr.y - sin(pr.ang) * 0.65,
                        vx: -cos(pr.ang) * (lowFuel ? 1.4 : 2.8) + Double.random(in: -0.8...0.8),
                        vy: -sin(pr.ang) * (lowFuel ? 1.0 : 2.0) + 2.0,
                        ch: ch,
                        color: col,
                        life: lowFuel ? 0.42 : 0.28,
                        maxLife: lowFuel ? 0.46 : 0.32
                    ))
                }
            }
        }
    }

    private func openHighScorePrompt() {
        pendingVictoryPromptTimer = 0
        chrome.highScoreToSave = Int(floor(sim.score))
        chrome.pendingHighScore = true
        clearAllInputs()
        markRenderDirty()
    }

    private func syncFlightChrome() {
        let active = (sim.state == .playing || sim.state == .freeSky) && !isBackgrounded && !chrome.settingsOpen && !chrome.pendingHighScore
        UIApplication.shared.isIdleTimerDisabled = active
        if chrome.gameState != sim.state { chrome.gameState = sim.state }
        onActiveFlightChanged?(active)
        markRenderDirty()
    }

    private func markRenderDirty() {
        renderDirty = true
    }

    private func musicModeForSimState(_ s: GameState) -> MusicMode {
        switch s {
        case .playing: return .playing
        case .paused: return .paused
        case .crashing, .gameOver: return .gameover
        case .freeSky: return .space
        case .attract: return .silent
        }
    }

    private func bindGamepad() {
        gamepad.onStartOrRestart = { [weak self] in self?.startOrRestart() }
        gamepad.onTogglePause = { [weak self] in self?.togglePause() }
        gamepad.onCyclePhosphor = { [weak self] in self?.cyclePhosphor() }
        gamepad.onCycleSeed = { [weak self] in self?.cycleSeed() }
        gamepad.onToggleSfx = { [weak self] in self?.toggleSfx() }
        gamepad.onManualInput = { [weak self] in
            guard let self else { return }
            if self.chrome.autoPlayEnabled { self.toggleAutoPlay() }
        }
    }

    private func refreshGlobalScoresAsync() {
        Task { [weak self] in
            guard let self else { return }
            if let res = await self.leaderboard.fetchGlobalScores() {
                self.highScores = res.scores
                self.leaderboardGlobal = res.isGlobal
                self.markRenderDirty()
            }
        }
    }

    private func initBgDust() {
        bgDust.removeAll(keepingCapacity: true)
        let glyphs: [UInt8] = [46, 44, 58, 39, 96, 124]
        for _ in 0..<48 {
            bgDust.append(BgDust(
                x: Double.random(in: 0..<Double(SimConst.cols)),
                y: Double.random(in: 0..<Double(SimConst.playRows)),
                speed: 0.25 + Double.random(in: 0..<0.35),
                ch: glyphs[Int.random(in: 0..<glyphs.count)]
            ))
        }
    }

    private func initSkyBackdrop() {
        skyClouds = (0..<11).map { i in
            let far = (i % 2 == 0)
            return SkyCloud(
                x: 4 + Double.random(in: 0..<Double(SimConst.cols - 10)),
                y: -4 + Double.random(in: 0..<Double(SimConst.playRows + 6)),
                speed: far ? (0.26 + Double.random(in: 0..<0.14)) : (0.48 + Double.random(in: 0..<0.20)),
                alpha: far ? 0.18 : 0.30,
                art: Self.cloudShapes[i % Self.cloudShapes.count]
            )
        }
        let starGlyphs: [UInt8] = [46, 46, 44, 39, 43]
        spaceStars = (0..<36).map { i in
            SpaceStar(
                x: 1 + Double.random(in: 0..<Double(SimConst.cols - 2)),
                y: Double.random(in: 0..<Double(SimConst.playRows)),
                speed: 0.06 + Double.random(in: 0..<0.12),
                phase: Double.random(in: 0..<(Double.pi * 2)),
                ch: starGlyphs[i % starGlyphs.count]
            )
        }
        spaceLandmarks = (0..<3).map { i in
            SpaceLandmark(
                x: 8 + Double(i) * 18 + Double.random(in: -3...3),
                y: -6 - Double(i) * 13,
                speed: 0.12 + Double(i) * 0.03,
                alpha: 0.22,
                art: Self.spaceArt[i % Self.spaceArt.count]
            )
        }
    }

    private func showBanner(_ title: String, sub: String = "") {
        bannerText = title
        bannerSub = sub
        bannerTimer = 2.6
    }

    private func addFloatText(x: Double, y: Double, text: String, color: RgbaColor) {
        floatTexts.append(FloatText(x: x, y: y, text: text, color: color, life: 1.0, maxLife: 1.0))
    }

    private func pushParticle(_ pt: Particle) {
        if particles.count >= maxParticles {
            particles[particleEvictCursor] = pt
            particleEvictCursor = (particleEvictCursor + 1) % maxParticles
        } else {
            particles.append(pt)
        }
    }

    private func spawnParticles(x: Double, y: Double, count: Int, color: RgbaColor, chars: [UInt8], speed: Double) {
        for _ in 0..<count {
            let ang = Double.random(in: 0..<(Double.pi * 2))
            let spd = (0.3 + Double.random(in: 0..<0.9)) * speed
            pushParticle(Particle(
                x: x, y: y,
                vx: cos(ang) * spd, vy: sin(ang) * spd,
                ch: chars[Int.random(in: 0..<chars.count)],
                color: color,
                life: 0.35 + Double.random(in: 0..<0.55),
                maxLife: 0.9
            ))
        }
    }

    private func triggerShake(amp: Double, dur: Double) {
        shakeAmp = max(shakeAmp, amp)
        shakeTimer = max(shakeTimer, dur)
    }

    private func triggerFlash(_ color: RgbaColor, dur: Double) {
        flashColor = color
        flashTimer = max(flashTimer, dur)
    }

    private func paletteColor(_ p: PhosphorPalette, kind: String?) -> RgbaColor {
        switch kind {
        case "gem": return p.gem
        case "relic": return p.relic
        case "shield": return p.shield
        case "magnet": return p.magnet
        case "turbo": return p.turbo
        case "chrono": return p.chrono
        case "double": return p.double
        case "warning": return p.warning
        case "hazard": return p.hazard
        case "hazardHot": return p.hazardHot
        case "accent": return p.accent
        case "hudBright": return p.hudBright
        case "hud": return p.hud
        default: return p.star
        }
    }

    private func powerupColor(_ p: PhosphorPalette, _ powerup: String?) -> RgbaColor? {
        switch powerup {
        case "SHIELD": return p.shield
        case "MAGNET": return p.magnet
        case "TURBO": return p.turbo
        case "CHRONO": return p.chrono
        case "DOUBLE": return p.double
        default: return nil
        }
    }
}
