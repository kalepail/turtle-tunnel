import Foundation
import CoreGraphics

// =============================================================================
// SHARED RENDERER & SCENE-DRAW CONTRACTS (Frozen Phase 0 Interface)
// Mirrors src/renderer.ts & src/scene-draw.ts.
// =============================================================================

public enum VictoryAction: String, Equatable, Sendable {
    case restart
    case next
    case hide
    case show
}

public struct VictoryButton: Equatable, Sendable {
    public var id: VictoryAction
    public var col0: Double
    public var col1: Double
    public var row0: Double
    public var row1: Double

    public init(id: VictoryAction, col0: Double, col1: Double, row0: Double, row1: Double) {
        self.id = id
        self.col0 = col0
        self.col1 = col1
        self.row0 = row0
        self.row1 = row1
    }
}

public struct EntityPrevPos: Sendable {
    public var x: Double
    public var y: Double
    public var phase: Double

    public init(x: Double = 0, y: Double = 0, phase: Double = 0) {
        self.x = x
        self.y = y
        self.phase = phase
    }
}

public struct Particle: Sendable {
    public var x: Double
    public var y: Double
    public var vx: Double
    public var vy: Double
    public var ch: UInt8
    public var color: RgbaColor
    public var life: Double
    public var maxLife: Double

    public init(x: Double, y: Double, vx: Double, vy: Double, ch: UInt8, color: RgbaColor, life: Double, maxLife: Double) {
        self.x = x
        self.y = y
        self.vx = vx
        self.vy = vy
        self.ch = ch
        self.color = color
        self.life = life
        self.maxLife = maxLife
    }
}

public struct FloatText: Sendable {
    public var x: Double
    public var y: Double
    public var text: String
    public var color: RgbaColor
    public var life: Double
    public var maxLife: Double

    public init(x: Double, y: Double, text: String, color: RgbaColor, life: Double, maxLife: Double) {
        self.x = x
        self.y = y
        self.text = text
        self.color = color
        self.life = life
        self.maxLife = maxLife
    }
}

public struct BgDust: Sendable {
    public var x: Double
    public var y: Double
    public var speed: Double
    public var ch: UInt8

    public init(x: Double, y: Double, speed: Double, ch: UInt8) {
        self.x = x
        self.y = y
        self.speed = speed
        self.ch = ch
    }
}

public struct SkyCloud: Sendable {
    public var x: Double
    public var y: Double
    public var speed: Double
    public var alpha: Float
    public var art: [String]

    public init(x: Double, y: Double, speed: Double, alpha: Float, art: [String]) {
        self.x = x
        self.y = y
        self.speed = speed
        self.alpha = alpha
        self.art = art
    }
}

public struct SpaceStar: Sendable {
    public var x: Double
    public var y: Double
    public var speed: Double
    public var phase: Double
    public var ch: UInt8

    public init(x: Double, y: Double, speed: Double, phase: Double, ch: UInt8) {
        self.x = x
        self.y = y
        self.speed = speed
        self.phase = phase
        self.ch = ch
    }
}

public struct SpaceLandmark: Sendable {
    public var x: Double
    public var y: Double
    public var speed: Double
    public var alpha: Float
    public var art: [String]

    public init(x: Double, y: Double, speed: Double, alpha: Float, art: [String]) {
        self.x = x
        self.y = y
        self.speed = speed
        self.alpha = alpha
        self.art = art
    }
}

public struct RenderPerfOverlayData: Sendable {
    public var visible: Bool
    public var fps: Double
    public var frameDtAvgMs: Double
    public var frameDtP95Ms: Double
    public var renderMsP95: Double
    public var slow20Count: Int
    public var instanceCount: Int

    public init(
        visible: Bool = false,
        fps: Double = 0,
        frameDtAvgMs: Double = 0,
        frameDtP95Ms: Double = 0,
        renderMsP95: Double = 0,
        slow20Count: Int = 0,
        instanceCount: Int = 0
    ) {
        self.visible = visible
        self.fps = fps
        self.frameDtAvgMs = frameDtAvgMs
        self.frameDtP95Ms = frameDtP95Ms
        self.renderMsP95 = renderMsP95
        self.slow20Count = slow20Count
        self.instanceCount = instanceCount
    }
}

/// Reusable mutable scratch state passed into the Metal renderer each frame (zero heap allocs).
public final class RenderFrameState {
    public var sim: TerrapinSim
    public var alpha: Double = 1.0
    public var palette: PhosphorPalette = Palettes.rgb
    public var canvasCssW: Double = 648
    public var canvasCssH: Double = 722
    public var cellW: Double = 12
    public var cellH: Double = 19
    public var dpr: Double = 2.0
    public var glyphFontSize: Double = 16
    public var glowScale: Double = 1.0
    public var crtEffectsOn: Bool = true
    public var reduceMotion: Bool = false

    public var shakeAmp: Double = 0
    public var shakeTimer: Double = 0
    public var flashColor: RgbaColor = RgbaColor(1, 1, 1, 1)
    public var flashTimer: Double = 0
    public var bannerText: String = ""
    public var bannerSub: String = ""
    public var bannerTimer: Double = 0

    public var activeSeed: String = "TERRAPIN-01"
    public var autoPlayEnabled: Bool = false
    public var sfxEnabled: Bool = false
    public var showVictoryPlaque: Bool = false
    public var hoveredVictoryBtn: VictoryAction? = nil
    public var pendingHighScore: Bool = false
    public var highScores: [HighScoreEntry] = []
    public var leaderboardGlobal: Bool = false

    public var hasSeenTouch: Bool = true
    public var layoutMode: LayoutMode = .tablet
    public var touchVisualAlpha: Double = 0
    public var isTouchInput: Bool = true
    public var pointerActive: Bool = false
    public var pointerTargetX: Double = 27
    public var pointerTargetY: Double = 24
    /// Touch coordinates in canvas-local points (already offset by canvas origin)
    public var touchAnchorLocalX: Double = 0
    public var touchAnchorLocalY: Double = 0
    public var touchCurrLocalX: Double = 0
    public var touchCurrLocalY: Double = 0

    public var prevTurtleX: Double = 27
    public var prevTurtleY: Double = 24
    public var prevTurtleBank: Double = 0
    public var prevScrollRowAccum: Double = 0
    public var entityPrev: [UInt64: EntityPrevPos] = [:]

    public var particles: [Particle] = []
    public var floatTexts: [FloatText] = []
    public var bgDust: [BgDust] = []
    public var skyClouds: [SkyCloud] = []
    public var spaceStars: [SpaceStar] = []
    public var spaceLandmarks: [SpaceLandmark] = []
    public var perfOverlay: RenderPerfOverlayData = RenderPerfOverlayData()

    public init(sim: TerrapinSim) {
        self.sim = sim
    }
}

public protocol SceneDrawSink: AnyObject {
    func setAlpha(_ alpha: Float)
    func drawGlyphPx(ascii: UInt8, centerX: Float, centerY: Float, color: RgbaColor, glow: Float)
    func beginFrame(_ f: RenderFrameState, sx: Float, sy: Float)
    func beginPlayfieldClip(_ f: RenderFrameState, sx: Float, sy: Float)
    func endPlayfieldClip()
    func endFrame(_ f: RenderFrameState, sx: Float, sy: Float)
    func fillRect(x: Float, y: Float, w: Float, h: Float, color: RgbaColor, alphaScale: Float)
    func fillVerticalGradient(x: Float, y: Float, w: Float, h: Float, r: Float, g: Float, b: Float, topAlpha: Float)
    func drawTunnelRow(_ row: TunnelRow, screenRow: Double, p: PhosphorPalette)
    func drawLine(x0: Float, y0: Float, x1: Float, y1: Float, color: RgbaColor, alpha: Float, lineWidth: Float)
    func drawDashedLine(x0: Float, y0: Float, x1: Float, y1: Float, dashPx: Float, gapPx: Float, color: RgbaColor, alpha: Float, lineWidth: Float)
    func drawCircle(cx: Float, cy: Float, radius: Float, segments: Int, color: RgbaColor, alpha: Float, lineWidth: Float)
    func flushLines()
}
