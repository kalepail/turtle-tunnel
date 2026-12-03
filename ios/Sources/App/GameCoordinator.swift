import Foundation
import MetalKit
import Network
import os.log
import UIKit

// =============================================================================
// TERRAPIN TUNNEL — NATIVE GAME COORDINATOR (Fable + Astra Audited)
//
// Key smoothness & parity guarantees:
//   - Driven by CADisplayLink (targetTimestamp deltas + CAFrameRateRange 60..120Hz,
//     dropping cleanly to 15Hz when truly idle in PAUSED/GAMEOVER).
//   - Exact web accumulator phase (starts/resets at FIXED_DT, steps while
//     accumulator > FIXED_DT + 1e-6, median-15 60/120Hz cadence lattice pin with
//     residual conservation) -> ZERO extra tick latency and zero phase latch.
//     tick of touch-to-photon latency.
//   - Zero per-frame CoW copies: all FX collections live exclusively on frameState
//     and are mutated in place; hot properties mirrored outside @Published chrome.
//   - Direct zero-Combine deck puck & debug probe callbacks flushed once per frame.
//   - Full touch parity: tap-to-start-and-drag works seamlessly, ordered two-thumb
//     relay preserves sub-tick pending target, pixel-1 wall edge reversal, wind
//     drift carry into anchor, 450ms gameover guard, .crashing input ignore.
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
    public var modalHostRect: CGRect = .zero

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
private final class DisplayLinkProxy: NSObject {
    weak var target: GameCoordinator?

    init(target: GameCoordinator) {
        self.target = target
    }

    @objc func tick(_ link: CADisplayLink) {
        guard let target else {
            link.invalidate()
            return
        }
        target.handleDisplayLink(link)
    }
}

@MainActor
public final class GameCoordinator: NSObject, ObservableObject, MTKViewDelegate {
    public static let selectedSeedKey = "terrapin_selected_seed"
    private static let logger = Logger(subsystem: "com.tinyanvil.terrapintunnel", category: "GameCoordinator")

    @Published public private(set) var chrome = CabinetChromeState()

    public let seedBank: SeedBank
    public let sim: TerrapinSim
    public let autopilot: HumanAutopilot
    public let audio: AudioEngine
    public let haptics: HapticsEngine
    public let leaderboard: LeaderboardService
    public let perf: PerfTelemetry
    public let gamepad: GamepadController
    private let userDefaults: UserDefaults
    public private(set) var renderer: MetalRenderer?
    private weak var boundMetalView: MTKView?
    nonisolated(unsafe) private var displayLink: CADisplayLink?
    private weak var displayLinkScreen: UIScreen?
    private var displayLinkIdleMode: Bool = false

    public let frameState: RenderFrameState

    // Hot-path plain stored mirrors (zero @Published chrome struct copies per frame)
    private var activePalette: PhosphorPalette = Palettes.rgb
    private var activeSeedValue: String = "TERRAPIN-01"
    private var isAutoPlay: Bool = false
    private var isSfxOn: Bool = false
    private var isSettingsOpen: Bool = false
    private var isPendingHighScore: Bool = false
    private let uiTestingMode: Bool

    // Keyboard directional inputs
    public var keyLeft = false
    public var keyRight = false
    public var keyUp = false
    public var keyDown = false

    // Geometry & layout metrics (updated by CabinetViewController)
    public private(set) var canvasCssW: Double = 648
    public private(set) var canvasCssH: Double = 798
    public private(set) var cellW: Double = 12
    public private(set) var cellH: Double = 19
    public private(set) var dpr: Double = 2.0
    public private(set) var glyphFontSize: Double = 16
    public private(set) var glowScale: Double = 1.0
    public private(set) var layoutMode: LayoutMode = .tablet
    public private(set) var touchDeckVisible: Bool = false
    public var canvasFrameInStage: CGRect = .zero
    public var touchDeckFrameInStage: CGRect = .zero
    private var latestModalHostRect: CGRect = .zero

    // Direct zero-Combine callbacks (flushed once per frame, never per coalesced touch)
    public var onActiveFlightChanged: ((Bool) -> Void)?
    public var onDeckPuckUpdate: ((_ alpha: CGFloat, _ anchor: CGPoint, _ puck: CGPoint) -> Void)?
    public var onProbeUpdate: ((String) -> Void)?
    public var onInitialsDismissed: (() -> Void)?

    // Fixed-timestep loop state (matches src/main.ts phase: accumulator starts at FIXED_DT)
    private var lastDisplayTargetTs: CFTimeInterval = 0
    private var accumulator: Double = SimConst.fixedDt
    private var clockResidual: Double = 0
    private var pendingRenderAlpha: Double = 1.0
    private var renderDirty: Bool = true
    private var lastRenderedState: GameState = .attract
    private var probePublishCounter: Int = 0
    private var isBackgrounded: Bool = false

    // Display cadence detector (matches src/main.ts): lock to 60 Hz or 120 Hz from the median
    // of the last 15 active CADisplayLink intervals (kept across run resets) so dropped frames
    // on 120 Hz ProMotion (16.7 ms) never mis-snap to 60 Hz and post-hitch accumulator phase
    // recovers cleanly without latching 1 tick behind.
    private static let cadenceWindow = 15
    private var cadenceRing: [Double] = Array(repeating: 0, count: 15)
    private var cadenceSort: [Double] = Array(repeating: 0, count: 15)
    private var cadenceIdx: Int = 0
    private var cadenceCount: Int = 0
    private var lockedCadence: Double = 0

    // Run / modal / high-score state
    private var verifiedSeeds: [String]
    private var seedIdx: Int = 0
    private var globalScoresCache: [HighScoreEntry] = []
    internal private(set) var highScores: [HighScoreEntry] = []
    internal private(set) var leaderboardGlobal: Bool = false
    internal private(set) var leaderboardSeq: UInt64 = 0
    internal let recorder = RunRecorder()
    private var activeCompletedRunId: String? = nil
    private var pathMonitor: NWPathMonitor? = nil
    private var pathDebounceTask: Task<Void, Never>? = nil
    private var pendingRetryTask: Task<Void, Never>? = nil
    private var wasNetworkSatisfied: Bool = false
    private var runUsedAutoPlay: Bool = false
    private var runUsedPreview: Bool = false
    private var showVictoryPlaque: Bool = false
    private var hoveredVictoryBtn: VictoryAction? = nil
    private var pendingVictoryPromptTimer: Double = 0
    private var pausedBySettings: Bool = false
    private var gameOverEnteredAt: CFTimeInterval = 0

    // Unified locked-anchor relative multi-touch state (ordered for deterministic relay)
    private var activeTouches: [ObjectIdentifier: TouchRecord] = [:]
    private var activeTouchOrder: [ObjectIdentifier] = []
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

    // Visual FX scalars (collections live directly on frameState to avoid CoW copies!)
    private let maxParticles: Int = 96
    private var particleEvictCursor: Int = 0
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

    // Static ASCII particle char tables (zero per-event array allocations!)
    private static let charsStar: [UInt8] = [42, 43, 46]
    private static let charsGem: [UInt8] = [42, 60, 62, 46]
    private static let charsRelic: [UInt8] = [36, 42, 43, 33]
    private static let charsPowerup: [UInt8] = [42, 43, 33]
    private static let charsPowerupEnd: [UInt8] = [46, 58, 45]
    private static let charsSmash: [UInt8] = [35, 37, 42, 43]
    private static let charsShield: [UInt8] = [40, 41, 42, 47, 92, 43]
    private static let charsBounce: [UInt8] = [42, 46]
    private static let charsLaunch: [UInt8] = [42, 58, 46]
    private static let charsBait: [UInt8] = [35, 42, 43, 88, 46]
    private static let charsKill: [UInt8] = [35, 37, 42, 88, 43]
    private static let charsSummit: [UInt8] = [42, 43, 46, 126]
    private static let charsCrashA: [UInt8] = [35, 64, 37, 42, 88, 43, 46]
    private static let charsCrashB: [UInt8] = [91, 93, 35, 47, 92, 111]
    private static let charsSkyTrail: [UInt8] = [46, 58, 39]
    private static let charsTurboTrail: [UInt8] = [94, 42, 33, 35]
    private static let charsNormTrail: [UInt8] = [58, 46, 94, 39]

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

    public convenience override init() {
        self.init(userDefaults: .standard, leaderboard: nil, audio: nil, autoFetchGlobalScores: true)
    }

    public init(
        userDefaults: UserDefaults,
        leaderboard: LeaderboardService? = nil,
        audio: AudioEngine? = nil,
        autoFetchGlobalScores: Bool = true
    ) {
        self.userDefaults = userDefaults
        self.seedBank = SeedBank.shared
        self.verifiedSeeds = seedBank.seedIDs.isEmpty ? SeedBank.fallbackSeedIDs : seedBank.seedIDs

        let args = ProcessInfo.processInfo.arguments
        let launchAuto = args.contains("-autoplay")
        let launchPerf = args.contains("-perfHud")
        let launchPreviewSummit = args.contains("-previewSummit")
        let isUiTestArg = args.contains("-uiTesting")
        self.uiTestingMode = isUiTestArg || launchPerf
        let defaultFallbackSeed = verifiedSeeds.contains("TERRAPIN-01") ? "TERRAPIN-01" : verifiedSeeds[0]
        var launchSeed = defaultFallbackSeed
        if let idx = args.firstIndex(of: "-seed"), idx + 1 < args.count {
            launchSeed = normalizeSeedLabel(args[idx + 1])
        } else if !isUiTestArg,
                  let savedRaw = userDefaults.string(forKey: Self.selectedSeedKey) {
            let normalized = normalizeSeedLabel(savedRaw)
            if verifiedSeeds.contains(normalized) {
                launchSeed = normalized
            } else {
                launchSeed = defaultFallbackSeed
            }
        }

        let initialState: GameState = (launchAuto || launchPreviewSummit) ? .playing : .attract
        self.sim = TerrapinSim(options: SimOptions(
            seed: launchSeed,
            initialState: initialState,
            emitEvents: true,
            ignorePowerups: false
        ))
        self.autopilot = HumanAutopilot(options: SkilledSolverOptions(safetyPad: 0.25, preferredY: 23.5))
        self.audio = audio ?? AudioEngine()
        self.haptics = HapticsEngine(isEnabled: true)
        self.leaderboard = leaderboard ?? LeaderboardService(userDefaults: userDefaults)
        self.perf = PerfTelemetry()
        self.gamepad = GamepadController()
        self.frameState = RenderFrameState(sim: sim)

        super.init()

        self.seedIdx = verifiedSeeds.firstIndex(of: launchSeed) ?? 0
        self.activeSeedValue = launchSeed
        self.isAutoPlay = launchAuto
        self.isSfxOn = self.audio.isEnabled()
        self.globalScoresCache = self.leaderboard.loadLocalHighScores()
        self.highScores = LeaderboardService.mergeLeaderboardDisplay(
            globalScores: self.globalScoresCache,
            pendingRuns: self.leaderboard.listPendingRuns()
        )
        self.perf.overlayVisible = launchPerf
        self.runUsedAutoPlay = launchAuto

        chrome.activeSeed = launchSeed
        chrome.autoPlayEnabled = launchAuto
        chrome.sfxEnabled = isSfxOn
        chrome.hapticsEnabled = haptics.isEnabled
        chrome.perfHudVisible = launchPerf
        chrome.lastInitials = self.leaderboard.loadLastInitials()
        chrome.gameState = sim.state

        frameState.particles.reserveCapacity(maxParticles)
        frameState.floatTexts.reserveCapacity(24)
        frameState.entityPrev.reserveCapacity(128)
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
        if autoFetchGlobalScores {
            startNetworkMonitor()
            refreshGlobalScoresAsync()
            syncPendingRunsAsync(forceRetryDue: true)

            if !launchAuto && !launchPreviewSummit && !uiTestingMode,
               let awaiting = self.leaderboard.listPendingRuns().first(where: { $0.state == .awaitingInitials }) {
                activeCompletedRunId = awaiting.runId
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                    guard let self, self.activeCompletedRunId == awaiting.runId, !self.isPendingHighScore else { return }
                    self.openHighScorePrompt()
                }
            }
        }
    }

    deinit {
        displayLink?.invalidate()
        pathMonitor?.cancel()
        pathDebounceTask?.cancel()
        pendingRetryTask?.cancel()
    }

    public func attachMetalView(_ mtkView: MTKView) {
        guard let device = mtkView.device ?? MTLCreateSystemDefaultDevice() else { return }
        mtkView.device = device
        mtkView.colorPixelFormat = .bgra8Unorm
        mtkView.framebufferOnly = true
        mtkView.autoResizeDrawable = false
        mtkView.clearColor = MTLClearColor(red: 0.016, green: 0.027, blue: 0.024, alpha: 1.0)
        // Drive draws explicitly via mtkView.draw() from CADisplayLink so MTKView properly
        // acquires and releases currentDrawable on every frame (preventing IOFence deadlock)
        // while keeping vsync targetTimestamp deltas and 15 Hz idle stepping.
        mtkView.isPaused = true
        mtkView.enableSetNeedsDisplay = false
        mtkView.delegate = self
        boundMetalView = mtkView

        if renderer == nil {
            renderer = MetalRenderer(device: device, pixelFormat: mtkView.colorPixelFormat)
            if renderer == nil {
                Self.logger.error("MetalRenderer initialization failed for pixelFormat=\(mtkView.colorPixelFormat.rawValue)")
            }
        }
        startDisplayLinkIfNeeded()
        markRenderDirty()
    }

    private func startDisplayLinkIfNeeded() {
        let currentScreen = boundMetalView?.window?.windowScene?.screen
        if displayLink != nil {
            guard let currentScreen, displayLinkScreen !== currentScreen else { return }
            displayLink?.invalidate()
            displayLink = nil
        }

        let proxy = DisplayLinkProxy(target: self)
        let link: CADisplayLink
        if let currentScreen,
           let screenLink = currentScreen.displayLink(withTarget: proxy, selector: #selector(DisplayLinkProxy.tick(_:))) {
            link = screenLink
            displayLinkScreen = currentScreen
        } else {
            link = CADisplayLink(target: proxy, selector: #selector(DisplayLinkProxy.tick(_:)))
            displayLinkScreen = nil
        }

        if displayLinkIdleMode {
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 15, maximum: 20, preferred: 15)
        } else {
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        }
        link.isPaused = isBackgrounded
        link.add(to: .main, forMode: .common)
        displayLink = link
        lastDisplayTargetTs = 0
        clockResidual = 0
    }

    private func setDisplayLinkIdle(_ idle: Bool) {
        guard displayLinkIdleMode != idle, let link = displayLink else { return }
        displayLinkIdleMode = idle
        if idle {
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 15, maximum: 20, preferred: 15)
        } else {
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
            lastDisplayTargetTs = 0
            clockResidual = 0
        }
    }

    public func updateViewportMetrics(
        cssW: Double,
        cssH: Double,
        dpr: Double,
        layoutMode: LayoutMode,
        touchDeckVisible: Bool,
        canvasFrameInStage: CGRect,
        touchDeckFrameInStage: CGRect,
        modalHostRect: CGRect = .zero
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
        self.latestModalHostRect = modalHostRect

        let chromeChanged =
            chrome.layoutMode != layoutMode ||
            chrome.touchDeckVisible != touchDeckVisible ||
            chrome.modalHostRect != latestModalHostRect

        // Auto-pause cleanly if orientation / layout mode shifts mid-flight
        let didAutoPause: Bool
        if prevW > 0 && sim.state == .playing && !isAutoPlay &&
            (layoutMode != prevLayout || abs(self.canvasCssW - prevW) >= 100) {
            clearAllInputs()
            sim.state = .paused
            audio.setMusicMode(.paused)
            didAutoPause = true
        } else {
            didAutoPause = false
        }

        // Defer @Published chrome mutations out of UIViewController.viewDidLayoutSubviews
        // so SwiftUI never logs "Publishing changes from within view updates is not allowed".
        // Always read live `self.latestModalHostRect` (never a stale captured parameter) so
        // rapid flat -> folded -> flat transitions before the queue drains converge to the newest rect.
        if chromeChanged || didAutoPause {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if self.chrome.layoutMode != self.layoutMode { self.chrome.layoutMode = self.layoutMode }
                if self.chrome.touchDeckVisible != self.touchDeckVisible { self.chrome.touchDeckVisible = self.touchDeckVisible }
                if self.chrome.modalHostRect != self.latestModalHostRect { self.chrome.modalHostRect = self.latestModalHostRect }
                if didAutoPause { self.syncFlightChrome() }
            }
        }

        if boundMetalView != nil {
            startDisplayLinkIfNeeded()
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
            if sim.state == .playing && !isAutoPlay {
                sim.state = .paused
                audio.setMusicMode(.paused)
                syncFlightChrome()
            }
            markRenderDirty()
            displayLink?.isPaused = true
            UIApplication.shared.isIdleTimerDisabled = false
            flushPendingInBackgroundIfNeeded()
        } else {
            lastDisplayTargetTs = 0
            accumulator = SimConst.fixedDt
            clockResidual = 0
            displayLink?.isPaused = false
            globalScoresCache = leaderboard.loadLocalHighScores()
            refreshDisplayedHighScores()
            syncFlightChrome()
            markRenderDirty()
            syncPendingRunsAsync(forceRetryDue: false)
        }
    }

    // MARK: - Controls & Actions

    public func startOrRestart(fromTouch: Bool = false) {
        guard !isPendingHighScore, !isSettingsOpen else { return }
        if sim.state == .freeSky && pendingVictoryPromptTimer > 0 {
            openHighScorePrompt()
            return
        }
        if !fromTouch && sim.state == .gameOver && (CACurrentMediaTime() - gameOverEnteredAt < 0.45) {
            return
        }
        audio.startEngineIfNeeded()
        haptics.prepare()
        if sim.state == .attract || sim.state == .gameOver || sim.state == .freeSky {
            resetGame(targetState: .playing, seed: activeSeedValue, preserveTouches: fromTouch)
        } else if sim.state == .paused {
            sim.state = .playing
            audio.setMusicMode(.playing)
            syncFlightChrome()
        }
    }

    public func handleSpaceKey() {
        guard !isPendingHighScore, !isSettingsOpen else { return }
        if sim.state == .playing || sim.state == .paused {
            togglePause()
        } else {
            startOrRestart(fromTouch: false)
        }
    }

    public func togglePause() {
        if isSettingsOpen {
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
        guard !isSettingsOpen else { return }
        haptics.play(.uiClick)
        clearAllInputs()
        if sim.state == .playing {
            sim.state = .paused
            pausedBySettings = true
            audio.setMusicMode(.paused)
        } else {
            pausedBySettings = false
        }
        isSettingsOpen = true
        chrome.settingsOpen = true
        syncFlightChrome()
    }

    public func closeSettings() {
        guard isSettingsOpen else { return }
        haptics.play(.uiClick)
        isSettingsOpen = false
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
        if sim.state == .freeSky && pendingVictoryPromptTimer > 0 && !isPendingHighScore {
            openHighScorePrompt()
            return
        }
        seedIdx = (seedIdx + 1) % verifiedSeeds.count
        let nextSeed = verifiedSeeds[seedIdx]
        activeSeedValue = nextSeed
        chrome.activeSeed = nextSeed
        if !ProcessInfo.processInfo.arguments.contains("-uiTesting") {
            userDefaults.set(nextSeed, forKey: Self.selectedSeedKey)
        }
        // Preserve open menu / paused overlay when cycling seeds (matches 737db85)
        let nextState: GameState
        if sim.state == .attract {
            nextState = .attract
        } else if isSettingsOpen || sim.state == .paused {
            nextState = .paused
        } else {
            nextState = .playing
        }
        resetGame(targetState: nextState, seed: nextSeed)
    }

    public func toggleAutoPlay() {
        guard !isPendingHighScore else { return }
        if !isAutoPlay && sim.state == .freeSky && pendingVictoryPromptTimer > 0 {
            openHighScorePrompt()
            return
        }
        haptics.play(.uiClick)
        isAutoPlay.toggle()
        chrome.autoPlayEnabled = isAutoPlay
        if isAutoPlay {
            runUsedAutoPlay = true
            recorder.abort()
            autopilot.reset()
            if isSettingsOpen {
                isSettingsOpen = false
                chrome.settingsOpen = false
                pausedBySettings = false
            }
            if sim.state == .paused && sim.distance > 0 {
                audio.startEngineIfNeeded()
                sim.state = .playing
                audio.setMusicMode(.playing)
                syncFlightChrome()
            } else if sim.state != .playing {
                audio.startEngineIfNeeded()
                resetGame(targetState: .playing, seed: activeSeedValue)
            }
        }
        markRenderDirty()
    }

    public func cyclePhosphor() {
        haptics.play(.uiClick)
        let nextIdx = (chrome.phosphorIdx + 1) % Palettes.modes.count
        activePalette = Palettes.modes[nextIdx]
        chrome.phosphorIdx = nextIdx
        markRenderDirty()
    }

    public func toggleSfx() {
        haptics.play(.uiClick)
        let on = audio.toggle()
        isSfxOn = on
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
        guard isPendingHighScore else { return }
        let finalName = LeaderboardService.sanitizeInitials(initials)
        leaderboard.saveLastInitials(finalName)
        chrome.lastInitials = finalName

        let completedId = activeCompletedRunId
        activeCompletedRunId = nil

        isPendingHighScore = false
        chrome.pendingHighScore = false
        onInitialsDismissed?()

        leaderboardSeq &+= 1
        let reqSeq = leaderboardSeq

        if let completedId {
            if leaderboard.finalizePendingRunForUpload(runId: completedId, initials: finalName) != nil {
                refreshDisplayedHighScores()
                syncPendingRunsAsync(forceRetryDue: true)
            } else {
                Self.logger.error("Failed to finalize completed run for upload run=\(String(completedId.prefix(8)), privacy: .public)")
                showBanner("STORAGE FULL", sub: "SCORE COULD NOT BE QUEUED")
                markRenderDirty()
            }
            return
        }

        // Legacy fallback when prompt is invoked directly without a recorded run
        let entry = HighScoreEntry(
            name: finalName,
            score: Int(floor(sim.score)),
            depth: Int(floor(sim.distance)),
            seed: activeSeedValue
        )
        globalScoresCache.append(entry)
        globalScoresCache.sort { $0.score > $1.score }
        if globalScoresCache.count > 10 { globalScoresCache = Array(globalScoresCache.prefix(10)) }
        leaderboard.saveLocalHighScores(globalScoresCache)
        refreshDisplayedHighScores()

        Task { [weak self] in
            guard let self else { return }
            guard let res = await self.leaderboard.postGlobalScore(entry) else { return }
            guard reqSeq == self.leaderboardSeq, res.isGlobal else { return }
            self.globalScoresCache = res.scores
            self.leaderboardGlobal = true
            self.leaderboard.saveLocalHighScores(res.scores)
            self.refreshDisplayedHighScores()
        }
    }

    public func cancelHighScorePrompt() {
        if let completedId = activeCompletedRunId {
            if let rec = leaderboard.getPendingRun(completedId), rec.state == .awaitingInitials {
                leaderboard.updatePersonalBest(PersonalBestRecord(
                    name: rec.name,
                    score: rec.score,
                    depth: rec.depth,
                    seed: rec.seed,
                    playedAt: rec.playedAt,
                    runId: rec.runId
                ))
                leaderboard.deletePendingRun(completedId)
            }
            activeCompletedRunId = nil
        }
        isPendingHighScore = false
        chrome.pendingHighScore = false
        onInitialsDismissed?()
        markRenderDirty()
    }

    public func resetGame(targetState: GameState, seed: String, preserveTouches: Bool = false) {
        if preserveTouches {
            keyLeft = false
            keyRight = false
            keyUp = false
            keyDown = false
            gamepad.clearDirections()
            pendingReleaseFlush = false
            hasUnsteppedPointerMove = false
        } else {
            clearAllInputs()
        }

        frameState.particles.removeAll(keepingCapacity: true)
        particleEvictCursor = 0
        frameState.floatTexts.removeAll(keepingCapacity: true)
        frameState.entityPrev.removeAll(keepingCapacity: true)
        shakeTimer = 0
        shakeAmp = 0
        flashTimer = 0
        bannerTimer = 0
        trailTimer = 0
        pendingVictoryPromptTimer = 0
        showVictoryPlaque = false
        hoveredVictoryBtn = nil
        runUsedPreview = false
        runUsedAutoPlay = isAutoPlay
        activeCompletedRunId = nil
        if (targetState == .playing || targetState == .paused) && !isAutoPlay {
            recorder.start(seed: seed)
        } else {
            recorder.abort()
        }
        accumulator = SimConst.fixedDt
        clockResidual = 0

        sim.reset(targetState: targetState, seedOverride: seed)
        autopilot.reset()
        renderer?.resetVisualState()
        syncRenderSnapshot()

        if preserveTouches && !activeTouches.isEmpty {
            reanchorActivePointerToTurtle()
        }

        if targetState == .playing {
            audio.start()
            audio.setMusicMode(.playing)
            let z0 = activePalette.zones[0]
            showBanner(
                "ZONE 1: \(z0.name)",
                sub: isAutoPlay ? "AUTOPILOT // \(seed)" : z0.hint
            )
        } else {
            audio.setMusicMode(musicModeForSimState(targetState))
        }
        syncFlightChrome()
    }

    // MARK: - Unified Coalesced Multi-Touch Relative Steering

    public func handleTouchesBegan(_ touches: Set<UITouch>, in stageView: UIView) {
        guard !isPendingHighScore, !isSettingsOpen else { return }
        if sim.state == .crashing { return }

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
                    if pendingVictoryPromptTimer > 0 && !isPendingHighScore {
                        openHighScorePrompt()
                    } else {
                        resetGame(targetState: .playing, seed: activeSeedValue)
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
            registerTouch(id: tid, record: TouchRecord(pointInStage: pt, isTouch: isTouchType))

            if sim.state == .gameOver {
                if CACurrentMediaTime() - gameOverEnteredAt < 0.45 {
                    unregisterTouch(id: tid)
                    return
                }
                startOrRestart(fromTouch: true)
                guard sim.state == .playing else {
                    unregisterTouch(id: tid)
                    return
                }
                primaryTouchId = tid
                pointerActive = true
                anchorRelativePointer(pt: pt, isTouch: isTouchType, preservePendingTarget: false)
                return
            }

            if sim.state == .attract || sim.state == .paused {
                startOrRestart(fromTouch: true)
                guard sim.state == .playing else {
                    unregisterTouch(id: tid)
                    return
                }
                primaryTouchId = tid
                pointerActive = true
                anchorRelativePointer(pt: pt, isTouch: isTouchType, preservePendingTarget: false)
                return
            }

            if isAutoPlay {
                toggleAutoPlay()
            }

            // Only claim primary if no active primary finger (protects against palm taps);
            // secondary fingers stay tracked in ordered activeTouches for seamless relay on lift!
            if !pointerActive || primaryTouchId == nil || pendingReleaseFlush {
                let keepPending = pendingReleaseFlush && hasUnsteppedPointerMove
                primaryTouchId = tid
                pointerActive = true
                anchorRelativePointer(pt: pt, isTouch: isTouchType, preservePendingTarget: keepPending)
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
            unregisterTouch(id: tid)
            guard wasPrimary else { continue }

            // Incorporate final lifted finger position before relay or release flush (web parity)
            if !cancelled {
                let finalPt = touch.location(in: stageView)
                if finalPt.x.isFinite && finalPt.y.isFinite {
                    updateRelativePointer(pt: finalPt)
                }
            }

            // Seamless two-thumb relay: pick the most recently planted remaining finger
            if let nextId = activeTouchOrder.last, let nextRec = activeTouches[nextId] {
                let keepPending = !cancelled && hasUnsteppedPointerMove
                primaryTouchId = nextId
                pointerActive = true
                anchorRelativePointer(pt: nextRec.pointInStage, isTouch: nextRec.isTouch, preservePendingTarget: keepPending)
                continue
            }

            if cancelled {
                pointerActive = false
                primaryTouchId = nil
                pendingReleaseFlush = false
                hasUnsteppedPointerMove = false
                continue
            }

            if hasUnsteppedPointerMove {
                pendingReleaseFlush = true
                primaryTouchId = nil
            } else {
                pointerActive = false
                primaryTouchId = nil
                pendingReleaseFlush = false
                hasUnsteppedPointerMove = false
            }
        }
    }

    private func registerTouch(id: ObjectIdentifier, record: TouchRecord) {
        if activeTouches[id] == nil {
            activeTouchOrder.append(id)
        }
        activeTouches[id] = record
    }

    private func unregisterTouch(id: ObjectIdentifier) {
        activeTouches.removeValue(forKey: id)
        if let idx = activeTouchOrder.firstIndex(of: id) {
            activeTouchOrder.remove(at: idx)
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
    }

    private func reanchorActivePointerToTurtle() {
        guard pointerActive, let tid = primaryTouchId, let rec = activeTouches[tid] else { return }
        anchorRelativePointer(pt: rec.pointInStage, isTouch: rec.isTouch, preservePendingTarget: false)
    }

    private func updateRelativePointer(pt: CGPoint) {
        touchCurrStage = pt
        hasUnsteppedPointerMove = true
        syncLockedRelativeTarget()
        if isTouchInput { touchVisualAlpha = 1.0 }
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
        }
    }

    private func flushDeckPuckOncePerFrame() {
        let dr = touchDeckFrameInStage
        let activePlay = (sim.state == .playing || sim.state == .freeSky)
        guard activePlay && touchDeckVisible && isTouchInput && touchVisualAlpha > 0.02 && dr.width > 10 else {
            onDeckPuckUpdate?(0, .zero, .zero)
            return
        }
        let ax = touchAnchorStage.x - dr.minX
        let ay = touchAnchorStage.y - dr.minY
        let px = touchCurrStage.x - dr.minX
        let py = touchCurrStage.y - dr.minY
        let pad: CGFloat = 38
        let visibleInDeck =
            max(ax, px) >= -pad && min(ax, px) <= dr.width + pad &&
            max(ay, py) >= -pad && min(ay, py) <= dr.height + pad
        guard visibleInDeck else {
            onDeckPuckUpdate?(0, .zero, .zero)
            return
        }
        onDeckPuckUpdate?(CGFloat(touchVisualAlpha), CGPoint(x: ax, y: ay), CGPoint(x: px, y: py))
    }

    public func clearAllInputs() {
        keyLeft = false
        keyRight = false
        keyUp = false
        keyDown = false
        gamepad.clearDirections()
        activeTouches.removeAll(keepingCapacity: true)
        activeTouchOrder.removeAll(keepingCapacity: true)
        primaryTouchId = nil
        pointerActive = false
        pendingReleaseFlush = false
        hasUnsteppedPointerMove = false
        touchVisualAlpha = 0
        onDeckPuckUpdate?(0, .zero, .zero)
    }

    // MARK: - CADisplayLink & MTKViewDelegate (Exact V3 Fixed-Step Loop)

    private func sampleDisplayCadence(_ realDtMs: Double) -> Double {
        if !displayLinkIdleMode && realDtMs > 0 && realDtMs < 100 {
            cadenceRing[cadenceIdx] = realDtMs
            cadenceIdx = (cadenceIdx + 1) % Self.cadenceWindow
            if cadenceCount < Self.cadenceWindow { cadenceCount += 1 }
        }
        guard cadenceCount >= 9 else { return 0 }
        for i in 0..<cadenceCount {
            let v = cadenceRing[i]
            var j = i - 1
            while j >= 0 && cadenceSort[j] > v {
                cadenceSort[j + 1] = cadenceSort[j]
                j -= 1
            }
            cadenceSort[j + 1] = v
        }
        let medianSec = cadenceSort[cadenceCount >> 1] / 1000.0
        let p60 = 1.0 / 60.0
        let p120 = 1.0 / 120.0
        if lockedCadence == p60 {
            if abs(medianSec - p60) <= 0.001 { return p60 }
        } else if lockedCadence == p120 {
            if abs(medianSec - p120) <= 0.00085 { return p120 }
        }
        if abs(medianSec - p60) <= 0.0006 {
            lockedCadence = p60
        } else if abs(medianSec - p120) <= 0.00045 {
            lockedCadence = p120
        } else {
            lockedCadence = 0
        }
        return lockedCadence
    }

    fileprivate func handleDisplayLink(_ link: CADisplayLink) {
        guard !isBackgrounded, let view = boundMetalView else { return }

        let targetTs = link.targetTimestamp
        if lastDisplayTargetTs <= 0 {
            lastDisplayTargetTs = targetTs - link.duration
        }
        let realDtSec = max(0, targetTs - lastDisplayTargetTs)
        lastDisplayTargetTs = targetTs

        if realDtSec > 0 && realDtSec < 0.25 {
            perf.recordFrameDtMs(realDtSec * 1000.0)
        }

        let dtSec = min(0.1, realDtSec)
        let cadencePeriod = sampleDisplayCadence(realDtSec * 1000.0)
        // Residual-conserving lattice pin on 60/120 Hz displays with ±0.75*P hysteresis
        // (exact match with src/main.ts): clears post-hitch phase latch on the next vsync
        // without 0/2-step rounding chatter or wall-clock drift.
        let proposed = accumulator + dtSec + clockResidual
        if !displayLinkIdleMode && cadencePeriod > 0 {
            let whole = max(1.0, (dtSec / cadencePeriod).rounded())
            var chosen = ((accumulator / cadencePeriod).rounded() + whole) * cadencePeriod
            if abs(proposed - chosen) > 0.75 * cadencePeriod {
                chosen = (proposed / cadencePeriod).rounded() * cadencePeriod
            }
            clockResidual = proposed - chosen
            accumulator = chosen
        } else {
            clockResidual = 0
            accumulator = proposed
        }

        // Exact web phase: accumulator starts at FIXED_DT and steps while > FIXED_DT + 1e-6,
        // so at 60 Hz every single frame runs 1 step and displays alpha == 1.0 (0 extra tick latency!).
        var steps = 0
        while accumulator > SimConst.fixedDt + 1e-6 && steps < 6 {
            syncRenderSnapshot()
            let wasPlaying = sim.state == .playing
            let rawInput = currentSimInput()
            let input = wasPlaying ? recorder.captureAndCanonicalize(rawInput) : rawInput
            sim.step(dt: SimConst.fixedDt, input: input)
            if wasPlaying && (sim.state == .crashing || sim.state == .freeSky) {
                freezeCompletedRunAtTerminalTransition(endKind: sim.state == .freeSky ? .summit : .crash)
            }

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
        if steps >= 6 {
            accumulator = SimConst.fixedDt
            clockResidual = 0
        }

        // Keep full frame rate while crash debris, float texts, flash, shake, or touch reticle animate
        let isTrulyIdle = (sim.state == .paused || sim.state == .gameOver) &&
            flashTimer <= 0 &&
            shakeTimer <= 0 &&
            touchVisualAlpha <= 0.001 &&
            frameState.particles.isEmpty &&
            frameState.floatTexts.isEmpty

        setDisplayLinkIdle(isTrulyIdle && !renderDirty && sim.state == lastRenderedState)
        renderDirty = false
        lastRenderedState = sim.state

        let renderAlpha = max(0.0, min(1.0, accumulator / SimConst.fixedDt))
        requestFrameDraw(in: view, alpha: renderAlpha)
    }

    private func requestFrameDraw(in view: MTKView, alpha: Double) {
        guard !view.bounds.isEmpty, view.drawableSize.width > 0, view.drawableSize.height > 0 else { return }
        pendingRenderAlpha = alpha
        // MUST go through MTKView.draw() so MTKView resets its cached _currentDrawable
        // after draw(in:) returns; accessing view.currentDrawable outside draw() reuses
        // the same IOSurface every frame and triggers an Apple Silicon IOFence GPU hang.
        view.draw()
    }

    private func performMetalRender(in view: MTKView, alpha: Double) {
        guard let renderer else { return }
        flushDeckPuckOncePerFrame()
        populateFrameState(alpha: alpha)

        let t0 = CACurrentMediaTime()
        _ = renderer.render(frame: frameState, in: view)
        let cpuMs = (CACurrentMediaTime() - t0) * 1000.0
        perf.recordRenderMs(cpuMs)
        perf.lastInstanceCount = renderer.getStats().lastFrameInstances

        if uiTestingMode || perf.overlayVisible {
            probePublishCounter += 1
            if probePublishCounter >= 15 {
                probePublishCounter = 0
                let summary = "state=\(sim.state.rawValue) seed=\(activeSeedValue) dist=\(Int(sim.distance)) score=\(Int(sim.score)) x=\(String(format: "%.1f", sim.turtle.x)) y=\(String(format: "%.1f", sim.turtle.y)) sfx=\(isSfxOn ? "ON" : "OFF") crt=\(activePalette.id) ai=\(isAutoPlay ? "ON" : "OFF") \(perf.formattedSummary())"
                onProbeUpdate?(summary)
            }
        }
    }

    public func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {
        markRenderDirty()
    }

    public func draw(in view: MTKView) {
        performMetalRender(in: view, alpha: pendingRenderAlpha)
    }

    // MARK: - Simulation Helpers & Visual FX (Single-Owner Zero-CoW Mutations)

    private func currentSimInput() -> SimInput {
        if isAutoPlay && (sim.state == .playing || sim.state == .freeSky) {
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

        if frameState.entityPrev.count > 256 {
            frameState.entityPrev.removeAll(keepingCapacity: true)
        }
        for c in sim.collectibles {
            frameState.entityPrev[c.id] = EntityPrevPos(x: c.x, y: c.y, phase: 0)
        }
        for ob in sim.obstacles {
            frameState.entityPrev[ob.id] = EntityPrevPos(x: ob.x, y: ob.y, phase: ob.type == .sweepLaser ? ob.phase : 0)
        }
        for pr in sim.projectiles {
            frameState.entityPrev[pr.id] = EntityPrevPos(x: pr.x, y: pr.y, phase: 0)
        }
        for cur in sim.currents {
            frameState.entityPrev[cur.id] = EntityPrevPos(x: 0, y: cur.y, phase: 0)
        }
    }

    private func populateFrameState(alpha: Double) {
        let f = frameState
        f.sim = sim
        f.alpha = alpha
        f.palette = activePalette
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

        f.activeSeed = activeSeedValue
        f.autoPlayEnabled = isAutoPlay
        f.sfxEnabled = isSfxOn
        f.showVictoryPlaque = showVictoryPlaque
        f.hoveredVictoryBtn = hoveredVictoryBtn
        f.pendingHighScore = isPendingHighScore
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
        f.prevScrollRowAccum = sim.scrollRowAccum
        f.prevTotalScroll = prevTotalScroll
        f.perfOverlay = perf.currentOverlayData()
    }

    private func consumeSimEvents() {
        guard !sim.events.isEmpty else { return }
        let events = sim.drainEvents()
        let p = activePalette
        for ev in events {
            let ex = ev.x ?? sim.turtle.x
            let ey = ev.y ?? sim.turtle.y
            switch ev.type {
            case "FLOAT":
                addFloatText(x: ex, y: ey, text: ev.text ?? "", color: paletteColor(p, kind: ev.kind))
            case "STAR":
                spawnParticles(x: ex, y: ey, count: 5, color: p.star, chars: Self.charsStar, speed: 7)
                audio.star(combo: ev.combo ?? 0)
                haptics.play(.star(combo: ev.combo ?? 0))
            case "GEM":
                spawnParticles(x: ex, y: ey, count: 9, color: p.gem, chars: Self.charsGem, speed: 10)
                audio.gem(combo: ev.combo ?? 0)
                haptics.play(.gem)
            case "RELIC":
                spawnParticles(x: ex, y: ey, count: 14, color: p.relic, chars: Self.charsRelic, speed: 13)
                triggerFlash(p.relic, dur: 0.12)
                audio.relic()
                haptics.play(.relic)
            case "POWERUP":
                audio.powerup()
                haptics.play(.powerup)
                triggerFlash(p.accent, dur: 0.14)
                triggerShake(amp: 2.5, dur: 0.14)
                spawnParticles(x: ex, y: ey, count: 14, color: powerupColor(p, ev.powerup) ?? p.accent, chars: Self.charsPowerup, speed: 12)
            case "POWERUP_END":
                audio.powerupEnd(kind: ev.powerup)
                spawnParticles(x: ex, y: ey, count: 6, color: powerupColor(p, ev.powerup) ?? p.hudDim, chars: Self.charsPowerupEnd, speed: 6)
            case "SMASH":
                spawnParticles(x: ex, y: ey, count: 16, color: p.turbo, chars: Self.charsSmash, speed: 16)
                triggerShake(amp: 3.5, dur: 0.14)
                audio.smash()
                haptics.play(.smash)
            case "SHIELD_SAVE":
                triggerShake(amp: 6.0, dur: 0.28)
                triggerFlash(p.shield, dur: 0.2)
                audio.shieldBreak()
                haptics.play(.shieldBreak)
                spawnParticles(x: ex, y: ey, count: 24, color: p.shield, chars: Self.charsShield, speed: 16)
                addFloatText(x: ex, y: ey - 1.5, text: "SHIELD SAVED!", color: p.shield)
                reanchorActivePointerToTurtle()
            case "WALL_BOUNCE":
                spawnParticles(x: ex, y: ey, count: 4, color: p.turbo, chars: Self.charsBounce, speed: 8)
                reanchorActivePointerToTurtle()
            case "NEAR_MISS":
                audio.nearMiss()
                haptics.play(.nearMiss)
            case "TURRET_FIRE":
                audio.turretFire()
                spawnParticles(x: ex, y: ey, count: 4, color: p.warning, chars: Self.charsStar, speed: 8)
            case "BOLT_IMPACT":
                spawnParticles(x: ex, y: ey, count: 4, color: p.warning, chars: Self.charsBounce, speed: 7)
            case "MISSILE_LOCK":
                audio.missileLock()
                haptics.play(.missileLock)
            case "MISSILE_LAUNCH":
                audio.missileLaunch()
                spawnParticles(x: ex, y: ey, count: 8, color: p.exhaust, chars: Self.charsLaunch, speed: 9)
            case "MISSILE_BAIT":
                audio.missileBait()
                haptics.play(.missileBait)
                triggerShake(amp: 3.2, dur: 0.16)
                let burstCol = (ev.kind == "LASER") ? p.gem : p.warning
                spawnParticles(x: ex, y: ey, count: 18, color: burstCol, chars: Self.charsBait, speed: 14)
            case "MISSILE_KILL":
                audio.missileKill()
                haptics.play(.missileKill)
                triggerShake(amp: 5.5, dur: 0.24)
                triggerFlash(p.turbo, dur: 0.14)
                spawnParticles(x: ex, y: ey, count: 26, color: p.turbo, chars: Self.charsKill, speed: 18)
                spawnParticles(x: ex, y: ey, count: 12, color: p.star, chars: Self.charsStar, speed: 14)
            case "MISSILE_FIZZLE":
                audio.missileFizzle()
                spawnParticles(x: ex, y: ey, count: 6, color: p.hudDim, chars: Self.charsPowerupEnd, speed: 5)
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
                spawnParticles(x: sim.turtle.x, y: sim.turtle.y, count: 26, color: p.star, chars: Self.charsSummit, speed: 12)
                showVictoryPlaque = true
                hoveredVictoryBtn = nil
                if !runUsedAutoPlay && !isAutoPlay && !runUsedPreview {
                    if activeCompletedRunId != nil {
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
                spawnParticles(x: ex, y: ey, count: 44, color: p.hazard, chars: Self.charsCrashA, speed: 18)
                spawnParticles(x: ex, y: ey, count: 24, color: p.turtleShell, chars: Self.charsCrashB, speed: 14)
                spawnParticles(x: ex, y: ey, count: 18, color: p.star, chars: Self.charsStar, speed: 22)
            case "GAMEOVER":
                clearAllInputs()
                gameOverEnteredAt = CACurrentMediaTime()
                audio.setMusicMode(.gameover)
                syncFlightChrome()
                if !runUsedAutoPlay && !isAutoPlay && !runUsedPreview {
                    if activeCompletedRunId != nil {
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

        if !frameState.particles.isEmpty {
            let dragX = pow(0.25, dt)
            let dragY = pow(0.35, dt)
            var i = frameState.particles.count - 1
            while i >= 0 {
                frameState.particles[i].x += frameState.particles[i].vx * dt
                frameState.particles[i].y += frameState.particles[i].vy * dt
                frameState.particles[i].vx *= dragX
                frameState.particles[i].vy *= dragY
                frameState.particles[i].life -= dt
                if frameState.particles[i].life <= 0 {
                    let last = frameState.particles.count - 1
                    if i != last { frameState.particles[i] = frameState.particles[last] }
                    frameState.particles.removeLast()
                }
                i -= 1
            }
        }

        if !frameState.floatTexts.isEmpty {
            var i = frameState.floatTexts.count - 1
            while i >= 0 {
                frameState.floatTexts[i].y -= 4.2 * dt
                frameState.floatTexts[i].life -= dt
                if frameState.floatTexts[i].life <= 0 {
                    let last = frameState.floatTexts.count - 1
                    if i != last { frameState.floatTexts[i] = frameState.floatTexts[last] }
                    frameState.floatTexts.removeLast()
                }
                i -= 1
            }
        }

        if sim.state == .freeSky {
            if pendingVictoryPromptTimer > 0 {
                pendingVictoryPromptTimer -= dt
                if pendingVictoryPromptTimer <= 0 && !isPendingHighScore {
                    openHighScorePrompt()
                }
            }
            let deltaRows = sim.getCurrentScrollSpeed(isAttract: false) * dt
            for i in 0..<frameState.skyClouds.count {
                frameState.skyClouds[i].y += deltaRows * frameState.skyClouds[i].speed
                if frameState.skyClouds[i].y > Double(SimConst.playRows) + 4 {
                    frameState.skyClouds[i].y = -4 - Double.random(in: 0..<5)
                    frameState.skyClouds[i].x = 4 + Double.random(in: 0..<Double(SimConst.cols - 10))
                }
            }
            for i in 0..<frameState.spaceStars.count {
                frameState.spaceStars[i].y += deltaRows * frameState.spaceStars[i].speed
                frameState.spaceStars[i].phase += dt * 1.4
                if frameState.spaceStars[i].y > Double(SimConst.playRows) + 1 {
                    frameState.spaceStars[i].y = -1
                    frameState.spaceStars[i].x = 1 + Double.random(in: 0..<Double(SimConst.cols - 2))
                }
            }
            for i in 0..<frameState.spaceLandmarks.count {
                frameState.spaceLandmarks[i].y += deltaRows * frameState.spaceLandmarks[i].speed
                if frameState.spaceLandmarks[i].y > Double(SimConst.playRows) + 6 {
                    frameState.spaceLandmarks[i].y = -8 - Double.random(in: 0..<14)
                    frameState.spaceLandmarks[i].x = 6 + Double.random(in: 0..<Double(SimConst.cols - 12))
                }
            }
            audio.tickSpace(dt: dt)
            trailTimer += dt
            if trailTimer >= 0.095 {
                trailTimer = 0
                pushParticle(Particle(
                    x: sim.turtle.x + Double.random(in: -0.5...0.5),
                    y: sim.turtle.y + 1.8,
                    vx: Double.random(in: -0.8...0.8),
                    vy: 3.5,
                    ch: Self.charsSkyTrail[Int.random(in: 0..<Self.charsSkyTrail.count)],
                    color: activePalette.hudDim,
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
            for i in 0..<frameState.bgDust.count {
                frameState.bgDust[i].y += deltaRows * frameState.bgDust[i].speed
                if frameState.bgDust[i].y >= playClipRows {
                    frameState.bgDust[i].y -= playClipRows
                    frameState.bgDust[i].x = Double.random(in: 0..<Double(SimConst.cols))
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
                let p = activePalette
                pushParticle(Particle(
                    x: sim.turtle.x + Double.random(in: -0.7...0.7),
                    y: sim.turtle.y + 1.8,
                    vx: Double.random(in: -1.8...1.8),
                    vy: speed * 0.45 + 4.0,
                    ch: isTurbo ? Self.charsTurboTrail[Int.random(in: 0..<4)] : Self.charsNormTrail[Int.random(in: 0..<4)],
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

    internal func openHighScorePrompt() {
        pendingVictoryPromptTimer = 0
        isPendingHighScore = true
        if let completedId = activeCompletedRunId, let rec = leaderboard.getPendingRun(completedId) {
            chrome.highScoreToSave = rec.score
        } else {
            chrome.highScoreToSave = Int(floor(sim.score))
        }
        chrome.pendingHighScore = true
        clearAllInputs()
        markRenderDirty()
    }

    private func syncFlightChrome() {
        let active = (sim.state == .playing || sim.state == .freeSky) && !isBackgrounded && !isSettingsOpen && !isPendingHighScore
        UIApplication.shared.isIdleTimerDisabled = active
        if chrome.gameState != sim.state { chrome.gameState = sim.state }
        onActiveFlightChanged?(active)
        markRenderDirty()
    }

    private func markRenderDirty() {
        renderDirty = true
        setDisplayLinkIdle(false)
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
        gamepad.onStartOrRestart = { [weak self] in self?.startOrRestart(fromTouch: false) }
        gamepad.onTogglePause = { [weak self] in self?.togglePause() }
        gamepad.onCyclePhosphor = { [weak self] in self?.cyclePhosphor() }
        gamepad.onCycleSeed = { [weak self] in self?.cycleSeed() }
        gamepad.onToggleSfx = { [weak self] in self?.toggleSfx() }
        gamepad.onManualInput = { [weak self] in
            guard let self else { return }
            if self.isAutoPlay { self.toggleAutoPlay() }
        }
    }

    private func refreshDisplayedHighScores() {
        highScores = LeaderboardService.mergeLeaderboardDisplay(
            globalScores: globalScoresCache,
            pendingRuns: leaderboard.listPendingRuns()
        )
        markRenderDirty()
    }

    private func beatsEntry(scoreVal: Int, depthVal: Int, _ entry: HighScoreEntry?) -> Bool {
        guard let entry else { return true }
        return scoreVal > entry.score || (scoreVal == entry.score && depthVal > entry.depth)
    }

    internal func qualifiesForHighScorePrompt(scoreVal: Int, depthVal: Int) -> Bool {
        guard scoreVal > 0 else { return false }
        let beatsDisplayed = highScores.count < 5 || beatsEntry(scoreVal: scoreVal, depthVal: depthVal, highScores.last)
        let beatsGlobal10 = globalScoresCache.count < 10 || beatsEntry(scoreVal: scoreVal, depthVal: depthVal, globalScoresCache.last)
        let pb = leaderboard.loadPersonalBest()
        let beatsPb = pb == nil || scoreVal > pb!.score || (scoreVal == pb!.score && depthVal > pb!.depth)
        let meta = leaderboard.loadGlobalCacheMeta()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let cacheStale = meta.fetchedAt == 0 || (nowMs - meta.fetchedAt) > 86_400_000
        return beatsDisplayed || beatsGlobal10 || beatsPb || cacheStale
    }

    private func freezeCompletedRunAtTerminalTransition(endKind: ReplayEndKind) {
        guard activeCompletedRunId == nil else { return }
        let scoreVal = Int(floor(sim.score))
        let depthVal = Int(floor(sim.distance))
        let overflowed = recorder.overflowed
        let snap = recorder.snapshot()
        let runId = recorder.runId
        let seed = recorder.seed
        let simV = recorder.simV
        recorder.abort()

        guard !runUsedAutoPlay, !isAutoPlay, !runUsedPreview, scoreVal > 0 else { return }

        let savedInitials = leaderboard.loadLastInitials()
        if !verifiedSeeds.contains(seed) {
            leaderboard.updatePersonalBest(PersonalBestRecord(
                name: savedInitials,
                score: scoreVal,
                depth: depthVal,
                seed: seed,
                playedAt: Int64(Date().timeIntervalSince1970 * 1000.0)
            ))
            return
        }

        guard let snap, !runId.isEmpty else {
            if overflowed {
                Self.logger.warning("Replay recorder overflowed; skipping global submission seed=\(seed, privacy: .public) score=\(scoreVal) depth=\(depthVal)")
            }
            return
        }
        guard qualifiesForHighScorePrompt(scoreVal: scoreVal, depthVal: depthVal) else { return }

        if leaderboard.persistCompletedRunSync(
            runId: runId,
            seed: seed,
            simV: simV,
            score: scoreVal,
            depth: depthVal,
            end: endKind,
            snapshot: snap,
            defaultName: savedInitials,
            client: LeaderboardService.defaultClientTag
        ) != nil {
            activeCompletedRunId = runId
        } else {
            Self.logger.error("Failed to persist completed run sync run=\(String(runId.prefix(8)), privacy: .public) score=\(scoreVal)")
            showBanner("STORAGE FULL", sub: "LOCAL RUN COULD NOT BE SAVED")
        }
    }

    private func startNetworkMonitor() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let becameOnline = satisfied && !self.wasNetworkSatisfied
                self.wasNetworkSatisfied = satisfied
                guard becameOnline else { return }
                self.pathDebounceTask?.cancel()
                self.pathDebounceTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    guard !Task.isCancelled, let self else { return }
                    self.refreshGlobalScoresAsync()
                    self.syncPendingRunsAsync(forceRetryDue: true)
                }
            }
        }
        monitor.start(queue: DispatchQueue(label: "com.tinyanvil.terrapin.netmonitor", qos: .utility))
        self.pathMonitor = monitor
    }

    private func schedulePendingRetryTimer() {
        pendingRetryTask?.cancel()
        pendingRetryTask = nil
        guard let delay = leaderboard.nextPendingRetryDelaySeconds() else { return }
        let nanos = UInt64(max(1.0, delay) * 1_000_000_000.0)
        pendingRetryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: nanos)
            guard !Task.isCancelled, let self else { return }
            self.syncPendingRunsAsync(forceRetryDue: false)
        }
    }

    private func handleSyncAck(_ ev: SyncAckEvent) {
        if !ev.scores.isEmpty {
            let meta = leaderboard.loadGlobalCacheMeta()
            if ev.boardRevision == 0 || ev.boardRevision >= meta.boardRevision {
                globalScoresCache = ev.scores
                leaderboardGlobal = true
            }
        }
        refreshDisplayedHighScores()
        switch ev.ack.disposition {
        case .rankedAtCommit:
            if let rank = ev.ack.rank {
                showBanner("GLOBAL RANK #\(rank)", sub: "\(ev.ack.name) // \(ev.ack.score) PTS")
            }
        case .verifiedUnranked, .belowCutoff:
            showBanner("OFFLINE RUN SYNCED", sub: "BELOW GLOBAL TOP 10")
        case .duplicateOfVerified:
            showBanner("RUN SYNCED", sub: "REPLAY ALREADY ON BOARD")
        }
    }

    @discardableResult
    internal func syncPendingRunsAsync(forceRetryDue: Bool = false) -> Task<Void, Never> {
        return Task { [weak self] in
            guard let self else { return }
            await self.leaderboard.syncPendingRuns(
                forceRetryDue: forceRetryDue,
                onAck: { [weak self] ev in
                    Task { @MainActor [weak self] in
                        self?.handleSyncAck(ev)
                    }
                },
                onQueueChanged: { [weak self] in
                    Task { @MainActor [weak self] in
                        self?.refreshDisplayedHighScores()
                    }
                }
            )
            self.schedulePendingRetryTimer()
        }
    }

    private func flushPendingInBackgroundIfNeeded() {
        let hasQueued = leaderboard.listPendingRuns().contains { $0.state == .queued && !$0.requestDigest.isEmpty }
        guard hasQueued else { return }
        var bgTaskId: UIBackgroundTaskIdentifier = .invalid
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "TerrapinScoreSync") {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }
        guard bgTaskId != .invalid else { return }
        Task { [weak self] in
            if let task = self?.syncPendingRunsAsync(forceRetryDue: false) {
                await task.value
            }
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }
    }

    @discardableResult
    internal func refreshGlobalScoresAsync() -> Task<Void, Never> {
        leaderboardSeq &+= 1
        let reqSeq = leaderboardSeq
        return Task { [weak self] in
            guard let self else { return }
            guard let res = await self.leaderboard.fetchGlobalScores() else { return }
            guard reqSeq == self.leaderboardSeq, res.isGlobal else { return }
            let meta = self.leaderboard.loadGlobalCacheMeta()
            if res.boardRevision == 0 || res.boardRevision >= meta.boardRevision {
                self.globalScoresCache = res.scores
                self.leaderboardGlobal = true
                self.leaderboard.saveLocalHighScores(res.scores)
                self.leaderboard.saveGlobalCacheMeta(GlobalCacheMeta(
                    boardRevision: max(meta.boardRevision, res.boardRevision),
                    fetchedAt: Int64(Date().timeIntervalSince1970 * 1000.0),
                    verifier: meta.verifier
                ))
                self.refreshDisplayedHighScores()
            }
            self.syncPendingRunsAsync(forceRetryDue: false)
        }
    }

    private func initBgDust() {
        frameState.bgDust.removeAll(keepingCapacity: true)
        let glyphs: [UInt8] = [46, 44, 58, 39, 96, 124]
        for _ in 0..<48 {
            frameState.bgDust.append(BgDust(
                x: Double.random(in: 0..<Double(SimConst.cols)),
                y: Double.random(in: 0..<Double(SimConst.playRows)),
                speed: 0.25 + Double.random(in: 0..<0.35),
                ch: glyphs[Int.random(in: 0..<glyphs.count)]
            ))
        }
    }

    private func initSkyBackdrop() {
        frameState.skyClouds = (0..<11).map { i in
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
        frameState.spaceStars = (0..<36).map { i in
            SpaceStar(
                x: 1 + Double.random(in: 0..<Double(SimConst.cols - 2)),
                y: Double.random(in: 0..<Double(SimConst.playRows)),
                speed: 0.06 + Double.random(in: 0..<0.12),
                phase: Double.random(in: 0..<(Double.pi * 2)),
                ch: starGlyphs[i % starGlyphs.count]
            )
        }
        frameState.spaceLandmarks = (0..<3).map { i in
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
        frameState.floatTexts.append(FloatText(x: x, y: y, text: text, color: color, life: 1.0, maxLife: 1.0))
    }

    private func pushParticle(_ pt: Particle) {
        if frameState.particles.count >= maxParticles {
            frameState.particles[particleEvictCursor] = pt
            particleEvictCursor = (particleEvictCursor + 1) % maxParticles
        } else {
            frameState.particles.append(pt)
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
