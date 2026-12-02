import Foundation

// =============================================================================
// SHARED ASCII CRT SCENE-TO-DRAW-LIST TRAVERSAL
// Exact 1:1 zero-allocation port of src/scene-draw.ts (commit 62784d6).
// Drives MetalRenderer (and any test/mock SceneDrawSink) with identical layout,
// interpolation, scissor-shake, hit-testing, and painter order.
// =============================================================================

public enum SceneDrawConst {
    public static let botRuleRow: Double = Double(SimConst.playBot) - 0.04 // 39.96
    // Extend visual playfield clip flush to top edge of BOT_RULE (centered at botRuleRow + 0.5)
    public static let playClipBot: Double = botRuleRow + 0.40 // 40.36
    public static let playClipRows: Double = playClipBot - Double(SimConst.playTop) // 37.36
    // Single source of truth for the attract-screen modal box and [ ] SFX ASCII toggle row
    public static let attractBoxH: Int = 28
    public static let attractBoxY: Double = Double(SimConst.playTop) + Double(SimConst.playRows - attractBoxH) * 0.5 // 7.5
    public static let attractSfxRow: Double = attractBoxY + 14.5 // 22.0
    public static let attractSfxCenterRow: Double = attractSfxRow + 0.5 // 22.5

    fileprivate static let topRuleBytes: [UInt8] = Array(repeating: 61, count: SimConst.cols) // '='
    fileprivate static let botRuleBytes: [UInt8] = Array(repeating: 45, count: SimConst.cols) // '-'

    fileprivate static let titleArtBytes: [[UInt8]] = [
        Array(" _____ _____ ____  ____   ___  ____  ___ _   _ ".utf8),
        Array("|_   _| ____|  _ \\|  _ \\ / _ \\|  _ \\|_ _| \\ | |".utf8),
        Array("  | | |  _| | |_) | |_) | |_| | |_) || ||  \\| |".utf8),
        Array("  | | | |___|  _ <|  _ <|  _  |  __/ | || |\\  |".utf8),
        Array("  |_| |_____|_| \\_\\_| \\_\\_| |_|_|   |___|_| \\_|".utf8),
    ]

    // Pre-parsed compile-time RGBA overlay & atmosphere colors (zero runtime hex parsing)
    fileprivate static let bgDarkPlaque   = RgbaColor(4.0 / 255.0, 9.0 / 255.0, 6.0 / 255.0, 0.55)
    fileprivate static let bgDarkAttract  = RgbaColor(3.0 / 255.0, 8.0 / 255.0, 5.0 / 255.0, 0.84)
    fileprivate static let bgDarkPause    = RgbaColor(3.0 / 255.0, 8.0 / 255.0, 5.0 / 255.0, 0.65)
    fileprivate static let bgDarkGameOver = RgbaColor(4.0 / 255.0, 7.0 / 255.0, 6.0 / 255.0, 0.92)
    fileprivate static let bgDarkBanner   = RgbaColor(4.0 / 255.0, 9.0 / 255.0, 6.0 / 255.0, 0.46)
    fileprivate static let bgDarkPerf     = RgbaColor(3.0 / 255.0, 8.0 / 255.0, 5.0 / 255.0, 0.82)
    fileprivate static let chronoTint     = RgbaColor(102.0 / 255.0, 168.0 / 255.0, 255.0 / 255.0, 0.06)

    fileprivate static let cloudColorP39  = RgbaColor(hex: 0xd9a45b)
    fileprivate static let cloudColorP31  = RgbaColor(hex: 0x5ed188)
    fileprivate static let cloudColorRgb  = RgbaColor(hex: 0x8cb8d6)

    fileprivate static let starColorP39   = RgbaColor(hex: 0xe8c488)
    fileprivate static let starColorP31   = RgbaColor(hex: 0x7ce8a3)
    fileprivate static let starColorRgb   = RgbaColor(hex: 0xb7d4e8)

    fileprivate struct VictoryItem {
        let id: VictoryAction
        let label: [UInt8]
        let hoverLabel: [UInt8]
        let colOffset: Double
    }

    fileprivate static let victoryItems: [VictoryItem] = [
        VictoryItem(id: .restart, label: Array("[ NEW RUN ]".utf8),   hoverLabel: Array("> NEW RUN <".utf8),   colOffset: 4),
        VictoryItem(id: .next,    label: Array("[ NEXT SEED ]".utf8), hoverLabel: Array("> NEXT SEED <".utf8), colOffset: 18),
        VictoryItem(id: .hide,    label: Array("[ HIDE ]".utf8),      hoverLabel: Array("> HIDE <".utf8),      colOffset: 34),
    ]
}

// =============================================================================
// REUSABLE SCENE STATE (ZERO PER-FRAME ALLOCATIONS)
// =============================================================================

public final class SceneState {
    public var visualBankDir: Int = 0
    public var victoryButtons: [VictoryButton] = [
        VictoryButton(id: .restart, col0: 0, col1: 0, row0: 0, row1: 0),
        VictoryButton(id: .next,    col0: 0, col1: 0, row0: 0, row1: 0),
        VictoryButton(id: .hide,    col0: 0, col1: 0, row0: 0, row1: 0),
    ]
    public var victoryButtonCount: Int = 0
    public var renderResult: SceneRenderResult = SceneRenderResult()

    /// Pre-allocated ASCII scratch buffer for zero-heap-alloc HUD & overlay formatting
    fileprivate var scratch: [UInt8] = {
        var b: [UInt8] = []
        b.reserveCapacity(128)
        return b
    }()

    public init() {}
}

public func createSceneState() -> SceneState {
    SceneState()
}

public func resetSceneState(_ state: SceneState) {
    state.visualBankDir = 0
    state.victoryButtonCount = 0
}

// =============================================================================
// HIT TESTING (EXACT PARITY WITH WEB CRT ASCII GRID CONTROLS)
// =============================================================================

public func hitTestVictoryButtons(
    sim: TerrapinSim,
    state: SceneState,
    canvasW: Double,
    canvasH: Double,
    showVictoryPlaque: Bool,
    hasSeenTouch: Bool,
    localX: Double,
    localY: Double
) -> VictoryAction? {
    guard sim.state == .freeSky else { return nil }
    let col = (localX / max(1.0, canvasW)) * Double(SimConst.cols)
    let row = (localY / max(1.0, canvasH)) * Double(SimConst.rows)
    if !showVictoryPlaque {
        if row >= Double(SimConst.playBot) - 0.3 && col >= Double(SimConst.cols) - 16.0 {
            return .show
        }
        return nil
    }
    let padY = hasSeenTouch ? 0.65 : 0.0
    for i in 0..<state.victoryButtonCount {
        let b = state.victoryButtons[i]
        if col >= b.col0 && col <= b.col1 && row >= b.row0 - padY && row <= b.row1 + padY {
            return b.id
        }
    }
    return nil
}

/// Hit-tests the attract-screen `[ ] SFX: OFF` / `[X] SFX: ON` ASCII toggle row at
/// `SceneDrawConst.attractSfxRow` (20.0, center 20.5), matching `.attract-sfx-btn` in styles.css.
public func hitTestAttractSfx(
    sim: TerrapinSim,
    hasSeenTouch: Bool,
    layoutMode: LayoutMode,
    localX: Double,
    localY: Double,
    canvasW: Double,
    canvasH: Double
) -> Bool {
    sceneHitTestAttractSfx(
        sim: sim,
        hasSeenTouch: hasSeenTouch,
        layoutMode: layoutMode,
        localX: localX,
        localY: localY,
        canvasW: canvasW,
        canvasH: canvasH
    )
}

internal func sceneHitTestAttractSfx(
    sim: TerrapinSim,
    hasSeenTouch: Bool,
    layoutMode: LayoutMode,
    localX: Double,
    localY: Double,
    canvasW: Double,
    canvasH: Double
) -> Bool {
    guard sim.state == .attract else { return false }
    let safeW = max(1.0, canvasW)
    let safeH = max(1.0, canvasH)
    let cellW = safeW / Double(SimConst.cols)
    let cellH = safeH / Double(SimConst.rows)

    let centerX = safeW * 0.5
    let centerY = SceneDrawConst.attractSfxCenterRow * cellH
    let isCoarse = hasSeenTouch || layoutMode == .portrait || layoutMode == .landscape
    let hitW = isCoarse ? min(260.0, max(148.0, cellW * 20.0)) : (cellW * 16.5)
    let hitH = isCoarse ? min(44.0, max(30.0, cellH * 3.1)) : (cellH * 1.8)

    return abs(localX - centerX) <= hitW * 0.5 && abs(localY - centerY) <= hitH * 0.5
}

// =============================================================================
// WALL & SEEKER ASCII GLYPH LOOKUP TABLES (EXACT 1:1 PORT)
// =============================================================================

private let wallZ3: [UInt8] = Array("+=|O".utf8)
private let wallZ5: [UInt8] = Array("/\\^*".utf8)
private let wallZ6: [UInt8] = Array("~:;#".utf8)
private let wallZ8: [UInt8] = Array("*%#=".utf8)
private let wallEdge: [UInt8] = Array("#%][|H#".utf8)
private let wallMid: [UInt8] = Array("#%@=#".utf8)
private let wallOuter: [UInt8] = Array("%#:+#".utf8)
private let seekerArrows: [UInt8] = Array(">\\v/<\\^/".utf8)

/// Returns the ASCII byte for a cavern wall glyph at `(seed, depthFromEdge, zone)`.
@inline(__always)
public func wallCharAscii(seed: UInt64, depthFromEdge: Int, zone: Int) -> UInt8 {
    if depthFromEdge == 0 {
        if zone == 2 { return (seed % 2 == 0) ? 91 : 93 } // '[' : ']'
        if zone == 3 { return wallZ3[Int(seed & 3)] }
        if zone == 5 { return wallZ5[Int(seed & 3)] }
        if zone == 6 { return wallZ6[Int(seed & 3)] }
        if zone == 8 { return wallZ8[Int(seed & 3)] }
        return wallEdge[Int(seed % UInt64(wallEdge.count))]
    }
    if depthFromEdge == 1 {
        if zone == 1 || zone == 5 { return (seed % 3 == 0) ? 47 : 35 } // '/' : '#'
        if zone == 3 { return (seed % 3 == 0) ? 43 : 61 }              // '+' : '='
        if zone == 6 { return (seed % 3 == 0) ? 58 : 37 }              // ':' : '%'
        return wallMid[Int(seed % UInt64(wallMid.count))]
    }
    if depthFromEdge == 2 {
        return wallOuter[Int(seed % UInt64(wallOuter.count))]
    }
    if (seed & 7) == 0 { return 58 } // ':'
    if (seed & 3) == 0 { return 37 } // '%'
    return 35                        // '#'
}

/// String convenience wrapper for `wallCharAscii` (exact parity with TS `wallChar`).
public func wallChar(seed: Int, depthFromEdge: Int, zone: Int) -> String {
    let uSeed = seed >= 0 ? UInt64(seed) : UInt64(bitPattern: Int64(seed))
    return String(UnicodeScalar(wallCharAscii(seed: uSeed, depthFromEdge: depthFromEdge, zone: zone)))
}

/// Returns the quantized 8-direction ASCII arrowhead byte for a seeker missile angle.
@inline(__always)
public func seekerGlyphAscii(_ ang: Double) -> UInt8 {
    let twoPi = Double.pi * 2.0
    let a = ((ang.truncatingRemainder(dividingBy: twoPi)) + twoPi).truncatingRemainder(dividingBy: twoPi)
    let oct = Int(floor(a / (Double.pi / 4.0) + 0.5)) & 7
    return seekerArrows[oct]
}

/// String convenience wrapper for `seekerGlyphAscii` (exact parity with TS `seekerGlyph`).
public func seekerGlyph(_ ang: Double) -> String {
    String(UnicodeScalar(seekerGlyphAscii(ang)))
}

// =============================================================================
// 3-PASS TUNNEL ROW WALL & FORK PILLAR GLYPH EMITTER
// =============================================================================

public func drawTunnelRowGlyphs(
    target: TunnelRowGlyphTarget,
    row: TunnelRow,
    pyCss: Float,
    cellW: Float,
    p: PhosphorPalette
) {
    let halfW = cellW * 0.5
    let zPal = (row.zone >= 0 && row.zone < p.zones.count) ? p.zones[row.zone] : p.zones[0]
    let s = UInt64(row.seed)

    // Pass A: deep wall body + subtle interior edge dots (zero glow)
    if row.zone == 6 { target.setAlpha(0.45) }
    if row.left - 3 >= 0 {
        for c in 0...(row.left - 3) {
            let ch = wallCharAscii(seed: s &+ UInt64(c) &* 31, depthFromEdge: row.left - c, zone: row.zone)
            target.drawGlyphPx(ascii: ch, centerX: Float(c) * cellW + halfW, centerY: pyCss, color: zPal.wallDeep, glow: 0)
        }
    }
    if (s & 3) == 0 && row.left >= 0 && row.left + 1 < row.right {
        target.drawGlyphPx(ascii: 46, centerX: Float(row.left + 1) * cellW + halfW, centerY: pyCss, color: zPal.wallDeep, glow: 0) // '.'
    }
    if row.right + 3 < SimConst.cols {
        for c in (row.right + 3)..<SimConst.cols {
            let ch = wallCharAscii(seed: s &+ UInt64(c) &* 47, depthFromEdge: c - row.right, zone: row.zone)
            target.drawGlyphPx(ascii: ch, centerX: Float(c) * cellW + halfW, centerY: pyCss, color: zPal.wallDeep, glow: 0)
        }
    }
    if (s & 5) == 0 && row.right < SimConst.cols && row.right - 1 > row.left {
        target.drawGlyphPx(ascii: 46, centerX: Float(row.right - 1) * cellW + halfW, centerY: pyCss, color: zPal.wallDeep, glow: 0) // '.'
    }
    if row.zone == 6 { target.setAlpha(1.0) }

    // Pass B: mid wall band & fork pillar interiors (zero glow)
    let lMidStart = max(0, row.left - 2)
    if lMidStart < row.left {
        for c in lMidStart..<row.left {
            let ch = wallCharAscii(seed: s &+ UInt64(c) &* 31, depthFromEdge: row.left - c, zone: row.zone)
            target.drawGlyphPx(ascii: ch, centerX: Float(c) * cellW + halfW, centerY: pyCss, color: zPal.wall, glow: 0)
        }
    }
    let rMidEnd = min(SimConst.cols - 1, row.right + 2)
    if row.right + 1 <= rMidEnd {
        for c in (row.right + 1)...rMidEnd {
            let ch = wallCharAscii(seed: s &+ UInt64(c) &* 47, depthFromEdge: c - row.right, zone: row.zone)
            target.drawGlyphPx(ascii: ch, centerX: Float(c) * cellW + halfW, centerY: pyCss, color: zPal.wall, glow: 0)
        }
    }
    if row.forkLeft > 0 && row.forkRight >= row.forkLeft {
        if row.forkLeft + 1 < row.forkRight {
            for c in (row.forkLeft + 1)..<row.forkRight {
                target.drawGlyphPx(ascii: 35, centerX: Float(c) * cellW + halfW, centerY: pyCss, color: zPal.wall, glow: 0) // '#'
            }
        }
    }

    // Pass C: luminous inner cavern rim & fork edges (phosphor bloom)
    if row.left >= 0 {
        let ch = wallCharAscii(seed: s &+ UInt64(row.left) &* 31, depthFromEdge: 0, zone: row.zone)
        target.drawGlyphPx(ascii: ch, centerX: Float(row.left) * cellW + halfW, centerY: pyCss, color: zPal.wallEdge, glow: 6)
    }
    if row.right < SimConst.cols {
        let ch = wallCharAscii(seed: s &+ UInt64(row.right) &* 47, depthFromEdge: 0, zone: row.zone)
        target.drawGlyphPx(ascii: ch, centerX: Float(row.right) * cellW + halfW, centerY: pyCss, color: zPal.wallEdge, glow: 6)
    }
    if row.forkLeft > 0 && row.forkRight >= row.forkLeft {
        target.drawGlyphPx(ascii: 91, centerX: Float(row.forkLeft) * cellW + halfW, centerY: pyCss, color: zPal.wallEdge, glow: 6) // '['
        if row.forkRight > row.forkLeft {
            target.drawGlyphPx(ascii: 93, centerX: Float(row.forkRight) * cellW + halfW, centerY: pyCss, color: zPal.wallEdge, glow: 6) // ']'
        }
    }
}

// =============================================================================
// INTERNAL SIM FORMULA HELPERS (COMPATIBLE WITH BOTH SimStub AND TerrapinSim)
// =============================================================================

@inline(__always)
private func simMultiplier(_ sim: TerrapinSim) -> Int {
    let comboMult = min(5, 1 + (sim.combo / 5))
    return comboMult * (sim.turtle.doubleTimer > 0 ? 2 : 1)
}

@inline(__always)
private func simNominalScrollSpeed(_ sim: TerrapinSim, dist: Double) -> Double {
    let p = max(0.0, min(1.0, dist / SimConst.summitAltitude))
    return sim.baseSpeed * (1.0 + p * 1.35)
}

@inline(__always)
private func simRowAtY(_ sim: TerrapinSim, _ py: Double) -> TunnelRow? {
    let idx = Int(floor(py - (-Double(SimConst.topBufferRows) + sim.scrollRowAccum)))
    guard idx >= 0 && idx < sim.tunnelRows.count else { return nil }
    return sim.tunnelRows[idx]
}

// =============================================================================
// ZERO-ALLOCATION ASCII DRAWING & SCRATCH FORMATTING HELPERS
// =============================================================================

@inline(__always)
private func appendStatic(_ buf: inout [UInt8], _ s: StaticString) {
    s.withUTF8Buffer { utf8 in
        buf.append(contentsOf: utf8)
    }
}

@inline(__always)
private func appendString(_ buf: inout [UInt8], _ s: String) {
    for b in s.utf8 {
        buf.append(b)
    }
}

@inline(__always)
private func appendRepeated(_ buf: inout [UInt8], _ byte: UInt8, count: Int) {
    guard count > 0 else { return }
    for _ in 0..<count {
        buf.append(byte)
    }
}

@inline(__always)
private func appendInt(_ buf: inout [UInt8], _ value: Int, padWidth: Int = 0, padChar: UInt8 = 48) {
    var v = value
    var negative = false
    if v < 0 {
        negative = true
        v = -v
    }
    var digits: (UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                 UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                 UInt8, UInt8, UInt8, UInt8) = (0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0)
    var count = 0
    withUnsafeMutableBytes(of: &digits) { raw in
        if v == 0 {
            raw[0] = 48
            count = 1
        } else {
            while v > 0 && count < 20 {
                raw[count] = UInt8(48 + (v % 10))
                v /= 10
                count += 1
            }
        }
        let totalDigits = count + (negative ? 1 : 0)
        if negative && padChar == 48 {
            buf.append(45) // '-'
        }
        if padWidth > totalDigits {
            for _ in 0..<(padWidth - totalDigits) {
                buf.append(padChar)
            }
        }
        if negative && padChar != 48 {
            buf.append(45) // '-'
        }
        var i = count - 1
        while i >= 0 {
            buf.append(raw[i])
            i -= 1
        }
    }
}

@inline(__always)
private func appendFixed1(_ buf: inout [UInt8], _ value: Double) {
    let clamped = value.isFinite ? value : 0.0
    let scaled = Int((clamped * 10.0).rounded())
    if scaled < 0 {
        buf.append(45)
        let pos = -scaled
        appendInt(&buf, pos / 10)
        buf.append(46) // '.'
        buf.append(UInt8(48 + (pos % 10)))
    } else {
        appendInt(&buf, scaled / 10)
        buf.append(46)
        buf.append(UInt8(48 + (scaled % 10)))
    }
}

@inline(__always)
private func appendPaddedRight(_ buf: inout [UInt8], _ s: String, width: Int, padChar: UInt8 = 32) {
    var written = 0
    for b in s.utf8 {
        buf.append(b)
        written += 1
    }
    while written < width {
        buf.append(padChar)
        written += 1
    }
}

@inline(__always)
private func drawChar(
    _ sink: SceneDrawSink,
    cellW: Double,
    cellH: Double,
    ascii: UInt8,
    col: Double,
    row: Double,
    color: RgbaColor,
    glow: Float = 0
) {
    if col < -1.0 || col >= Double(SimConst.cols) + 1.0 || row < -1.0 || row >= Double(SimConst.rows) + 1.0 {
        return
    }
    sink.drawGlyphPx(
        ascii: ascii,
        centerX: Float((col + 0.5) * cellW),
        centerY: Float((row + 0.5) * cellH),
        color: color,
        glow: glow
    )
}

@inline(__always)
private func drawBytes(
    _ sink: SceneDrawSink,
    cellW: Double,
    cellH: Double,
    _ bytes: [UInt8],
    col: Double,
    row: Double,
    color: RgbaColor,
    glow: Float = 0,
    centered: Bool = false
) {
    let startCol = centered ? floor(col - Double(bytes.count) * 0.5) : col
    let py = Float((row + 0.5) * cellH)
    let halfW = Float(cellW * 0.5)
    let cw = Float(cellW)
    for i in 0..<bytes.count {
        let ch = bytes[i]
        if ch == 32 { continue }
        let cx = startCol + Double(i)
        if cx < 0.0 || cx >= Double(SimConst.cols) { continue }
        sink.drawGlyphPx(ascii: ch, centerX: Float(cx) * cw + halfW, centerY: py, color: color, glow: glow)
    }
}

@inline(__always)
private func drawStatic(
    _ sink: SceneDrawSink,
    cellW: Double,
    cellH: Double,
    _ str: StaticString,
    col: Double,
    row: Double,
    color: RgbaColor,
    glow: Float = 0,
    centered: Bool = false
) {
    str.withUTF8Buffer { utf8 in
        let startCol = centered ? floor(col - Double(utf8.count) * 0.5) : col
        let py = Float((row + 0.5) * cellH)
        let halfW = Float(cellW * 0.5)
        let cw = Float(cellW)
        for i in 0..<utf8.count {
            let ch = utf8[i]
            if ch == 32 { continue }
            let cx = startCol + Double(i)
            if cx < 0.0 || cx >= Double(SimConst.cols) { continue }
            sink.drawGlyphPx(ascii: ch, centerX: Float(cx) * cw + halfW, centerY: py, color: color, glow: glow)
        }
    }
}

@inline(__always)
private func drawStr(
    _ sink: SceneDrawSink,
    cellW: Double,
    cellH: Double,
    _ str: String,
    col: Double,
    row: Double,
    color: RgbaColor,
    glow: Float = 0,
    centered: Bool = false
) {
    let utf8 = str.utf8
    let startCol = centered ? floor(col - Double(utf8.count) * 0.5) : col
    let py = Float((row + 0.5) * cellH)
    let halfW = Float(cellW * 0.5)
    let cw = Float(cellW)
    var i = 0
    for ch in utf8 {
        if ch != 32 {
            let cx = startCol + Double(i)
            if cx >= 0.0 && cx < Double(SimConst.cols) {
                sink.drawGlyphPx(ascii: ch, centerX: Float(cx) * cw + halfW, centerY: py, color: color, glow: glow)
            }
        }
        i += 1
    }
}

@inline(__always)
private func drawStaticFloat(
    _ sink: SceneDrawSink,
    cellW: Double,
    cellH: Double,
    _ str: StaticString,
    colF: Double,
    rowF: Double,
    color: RgbaColor,
    glow: Float = 0,
    centered: Bool = true
) {
    str.withUTF8Buffer { utf8 in
        let startX = Float((centered ? (colF - Double(utf8.count) * 0.5) : colF) * cellW + cellW * 0.5)
        let py = Float((rowF + 0.5) * cellH)
        let cw = Float(cellW)
        for i in 0..<utf8.count {
            let ch = utf8[i]
            if ch == 32 { continue }
            sink.drawGlyphPx(ascii: ch, centerX: startX + Float(i) * cw, centerY: py, color: color, glow: glow)
        }
    }
}

@inline(__always)
private func drawBytesFloat(
    _ sink: SceneDrawSink,
    cellW: Double,
    cellH: Double,
    _ bytes: [UInt8],
    colF: Double,
    rowF: Double,
    color: RgbaColor,
    glow: Float = 0,
    centered: Bool = true
) {
    let startX = Float((centered ? (colF - Double(bytes.count) * 0.5) : colF) * cellW + cellW * 0.5)
    let py = Float((rowF + 0.5) * cellH)
    let cw = Float(cellW)
    for i in 0..<bytes.count {
        let ch = bytes[i]
        if ch == 32 { continue }
        sink.drawGlyphPx(ascii: ch, centerX: startX + Float(i) * cw, centerY: py, color: color, glow: glow)
    }
}

@inline(__always)
private func drawStrFloat(
    _ sink: SceneDrawSink,
    cellW: Double,
    cellH: Double,
    _ str: String,
    colF: Double,
    rowF: Double,
    color: RgbaColor,
    glow: Float = 0,
    centered: Bool = true
) {
    let utf8 = str.utf8
    let startX = Float((centered ? (colF - Double(utf8.count) * 0.5) : colF) * cellW + cellW * 0.5)
    let py = Float((rowF + 0.5) * cellH)
    let cw = Float(cellW)
    var i = 0
    for ch in utf8 {
        if ch != 32 {
            sink.drawGlyphPx(ascii: ch, centerX: startX + Float(i) * cw, centerY: py, color: color, glow: glow)
        }
        i += 1
    }
}

@inline(__always)
private func powerupStatic(_ type: CollectibleType, blink: Bool) -> StaticString? {
    switch type {
    case .shield: return blink ? "[S]" : "<S>"
    case .magnet: return blink ? "[M]" : "<M>"
    case .turbo:  return blink ? "[T]" : "<T>"
    case .chrono: return blink ? "[C]" : "<C>"
    case .double: return blink ? "[2]" : "<2>"
    case .star, .gem, .relic: return nil
    }
}

@inline(__always)
private func powerupColor(_ type: CollectibleType, _ p: PhosphorPalette) -> RgbaColor {
    switch type {
    case .shield: return p.shield
    case .magnet: return p.magnet
    case .turbo:  return p.turbo
    case .chrono: return p.chrono
    case .double: return p.double
    case .star, .gem, .relic: return p.hud
    }
}

private func drawBoxBorder(
    _ sink: SceneDrawSink,
    state: SceneState,
    cellW: Double,
    cellH: Double,
    bx: Double,
    by: Double,
    bw: Int,
    bh: Int,
    topBotColor: RgbaColor,
    topBotGlow: Float,
    sideColor: RgbaColor,
    sideGlow: Float
) {
    state.scratch.removeAll(keepingCapacity: true)
    state.scratch.append(43) // '+'
    appendRepeated(&state.scratch, 61, count: max(0, bw - 2)) // '='
    state.scratch.append(43) // '+'
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: bx, row: by, color: topBotColor, glow: topBotGlow)
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: bx, row: by + Double(bh - 1), color: topBotColor, glow: topBotGlow)
    if bh > 2 {
        for r in 1..<(bh - 1) {
            drawChar(sink, cellW: cellW, cellH: cellH, ascii: 124, col: bx, row: by + Double(r), color: sideColor, glow: sideGlow)
            drawChar(sink, cellW: cellW, cellH: cellH, ascii: 124, col: bx + Double(bw - 1), row: by + Double(r), color: sideColor, glow: sideGlow)
        }
    }
}

// =============================================================================
// OVERLAYS & HUD
// =============================================================================

private func renderFreeSkyVictoryPlaque(
    _ sink: SceneDrawSink,
    state: SceneState,
    f: RenderFrameState,
    p: PhosphorPalette
) {
    let cellW = f.cellW
    let cellH = f.cellH
    let bw = 46
    let bh = 6
    let bx = Double((SimConst.cols - bw) / 2)
    let by = Double(SimConst.playTop + 1)

    sink.fillRect(
        x: Float(bx * cellW),
        y: Float(by * cellH),
        w: Float(Double(bw) * cellW),
        h: Float(Double(bh) * cellH),
        color: SceneDrawConst.bgDarkPlaque,
        alphaScale: 1.0
    )

    drawBoxBorder(sink, state: state, cellW: cellW, cellH: cellH, bx: bx, by: by, bw: bw, bh: bh, topBotColor: p.hud, topBotGlow: 8, sideColor: p.hud, sideGlow: 4)

    let centerCol = Double(SimConst.cols) * 0.5
    drawStatic(sink, cellW: cellW, cellH: cellH, "***  YOU BEAT TERRAPIN TUNNEL  ***", col: centerCol, row: by + 1.05, color: p.hudBright, glow: 12, centered: true)

    state.scratch.removeAll(keepingCapacity: true)
    appendStatic(&state.scratch, "SCORE ")
    appendInt(&state.scratch, Int(floor(f.sim.score)), padWidth: 7)
    appendStatic(&state.scratch, "  ")
    appendInt(&state.scratch, Int(SimConst.summitAltitude))
    appendStatic(&state.scratch, "m  ")
    appendString(&state.scratch, f.activeSeed)
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: centerCol, row: by + 2.15, color: p.star, glow: 7, centered: true)

    state.scratch.removeAll(keepingCapacity: true)
    appendRepeated(&state.scratch, 45, count: bw - 4) // '-'
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: bx + 2.0, row: by + 3.05, color: p.hudDim, glow: 0)

    // Interactive ASCII bracket controls rendered directly on the CRT character grid
    let btnRow = by + 4.05
    state.victoryButtonCount = SceneDrawConst.victoryItems.count
    for i in 0..<SceneDrawConst.victoryItems.count {
        let item = SceneDrawConst.victoryItems[i]
        let col = bx + item.colOffset
        let hovered = f.hoveredVictoryBtn == item.id
        let textBytes = hovered ? item.hoverLabel : item.label
        let color = hovered ? p.white : (item.id == .restart ? p.hudBright : p.hud)
        let glow: Float = hovered ? 12 : (item.id == .restart ? 9 : 5)
        drawBytes(sink, cellW: cellW, cellH: cellH, textBytes, col: col, row: btnRow, color: color, glow: glow, centered: false)

        state.victoryButtons[i] = VictoryButton(
            id: item.id,
            col0: col - 0.5,
            col1: col + Double(item.label.count) + 0.5,
            row0: btnRow - 0.4,
            row1: btnRow + 1.35
        )
    }
}

private func renderHud(
    _ sink: SceneDrawSink,
    state: SceneState,
    f: RenderFrameState,
    p: PhosphorPalette
) {
    let sim = f.sim
    let cellW = f.cellW
    let cellH = f.cellH
    let cssW = Float(f.canvasCssW)

    sink.fillRect(x: 0, y: 0, w: cssW, h: Float(Double(SimConst.playTop) * cellH), color: p.bg, alphaScale: 1.0)
    sink.fillRect(
        x: 0,
        y: Float(SceneDrawConst.playClipBot * cellH),
        w: cssW,
        h: Float((Double(SimConst.rows) - SceneDrawConst.playClipBot) * cellH),
        color: p.bg,
        alphaScale: 1.0
    )

    let topHighScore = f.highScores.first?.score ?? 0
    let bestScore = max(Int(floor(sim.score)), topHighScore)
    let mult = simMultiplier(sim)

    drawStatic(sink, cellW: cellW, cellH: cellH, "SCORE", col: 1, row: 0.34, color: p.hudDim, glow: 0)
    state.scratch.removeAll(keepingCapacity: true)
    appendInt(&state.scratch, Int(floor(sim.score)), padWidth: 7)
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: 7, row: 0.34, color: p.hudBright, glow: 9)

    drawStatic(sink, cellW: cellW, cellH: cellH, "ALT", col: 16, row: 0.34, color: p.hudDim, glow: 0)
    if sim.state == .freeSky {
        drawStatic(sink, cellW: cellW, cellH: cellH, "SUMMIT", col: 20, row: 0.34, color: p.hudBright, glow: 10)
    } else {
        state.scratch.removeAll(keepingCapacity: true)
        appendInt(&state.scratch, Int(floor(sim.distance)), padWidth: 4)
        state.scratch.append(109) // 'm'
        drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: 20, row: 0.34, color: p.star, glow: 8)

        state.scratch.removeAll(keepingCapacity: true)
        state.scratch.append(120) // 'x'
        appendInt(&state.scratch, mult)
        drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: 28, row: 0.34, color: mult > 1 ? p.double : p.hudDim, glow: mult > 1 ? 10 : 0)
    }

    state.scratch.removeAll(keepingCapacity: true)
    appendInt(&state.scratch, bestScore, padWidth: 7)
    let bestLen = state.scratch.count
    let highCol = Double(SimConst.cols - 1 - 5 - bestLen)
    drawStatic(sink, cellW: cellW, cellH: cellH, "HIGH", col: highCol, row: 0.34, color: p.hudDim, glow: 0)
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: highCol + 5.0, row: 0.34, color: p.hud, glow: 7)

    if sim.state == .freeSky {
        let phaseLabel: StaticString = sim.skyTime < 18.0
            ? "OPEN SKY // ABOVE THE CLOUDS"
            : (sim.skyTime < 42.0 ? "STRATOSPHERE // FADING INTO SPACE" : "DEEP SPACE // FREE FLIGHT")
        drawStatic(sink, cellW: cellW, cellH: cellH, phaseLabel, col: 1, row: 1.32, color: p.hudBright, glow: 6)
    } else {
        let zPal = (sim.zoneIdx >= 0 && sim.zoneIdx < p.zones.count) ? p.zones[sim.zoneIdx] : p.zones[0]
        state.scratch.removeAll(keepingCapacity: true)
        state.scratch.append(90) // 'Z'
        appendInt(&state.scratch, sim.zoneIdx + 1)
        appendStatic(&state.scratch, "/9:")
        appendString(&state.scratch, zPal.name)
        drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: 1, row: 1.32, color: zPal.wallEdge, glow: 6)

        if sim.combo > 0 {
            let barFill = max(0, min(8, Int(ceil((sim.comboTimer / 3.2) * 8.0))))
            state.scratch.removeAll(keepingCapacity: true)
            appendStatic(&state.scratch, "COMBO ")
            appendInt(&state.scratch, sim.combo, padWidth: 2)
            appendStatic(&state.scratch, " [")
            appendRepeated(&state.scratch, 35, count: barFill)      // '#'
            appendRepeated(&state.scratch, 46, count: 8 - barFill)  // '.'
            state.scratch.append(93)                                // ']'
            drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: Double(SimConst.cols - 1 - state.scratch.count), row: 1.32, color: p.star, glow: 7)
        } else {
            let spdKts = Int((simNominalScrollSpeed(sim, dist: sim.distance) * 10.0).rounded())
            state.scratch.removeAll(keepingCapacity: true)
            appendStatic(&state.scratch, "VEL:")
            appendInt(&state.scratch, spdKts)
            appendStatic(&state.scratch, "KT")
            drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: Double(SimConst.cols - 1 - state.scratch.count), row: 1.32, color: p.hudDim, glow: 0)
        }
    }

    drawBytes(sink, cellW: cellW, cellH: cellH, SceneDrawConst.topRuleBytes, col: 0, row: 2.25, color: p.hudDim, glow: 0)
    drawBytes(sink, cellW: cellW, cellH: cellH, SceneDrawConst.botRuleBytes, col: 0, row: SceneDrawConst.botRuleRow, color: p.hudDim, glow: 0)

    let botRow = Double(SimConst.playBot) + 0.65
    if sim.state == .freeSky {
        drawStatic(sink, cellW: cellW, cellH: cellH, "SUMMIT CLEARED", col: 1, row: botRow, color: p.star, glow: 8)
        let isTouchUi = f.hasSeenTouch || f.layoutMode == .portrait || f.layoutMode == .landscape
        let hint: StaticString = f.showVictoryPlaque
            ? (isTouchUi ? "FREE FLIGHT" : "SPACE: NEW RUN")
            : (isTouchUi ? "[ SHOW BANNER ]" : "[ SHOW BANNER ]  SPACE: NEW RUN")
        let hintLen = hint.utf8CodeUnitCount
        drawStatic(
            sink,
            cellW: cellW,
            cellH: cellH,
            hint,
            col: Double(SimConst.cols - hintLen - 1),
            row: botRow,
            color: f.showVictoryPlaque ? p.hudDim : p.hud,
            glow: f.showVictoryPlaque ? 0 : 6
        )
        return
    }

    var cursor = 1
    let t = sim.turtle
    func drawChip(_ tag: StaticString, active: Bool, timer: Double, maxT: Double, col: RgbaColor) {
        if !active {
            drawStatic(sink, cellW: cellW, cellH: cellH, tag, col: Double(cursor), row: botRow, color: p.hudDim, glow: 0)
            cursor += tag.utf8CodeUnitCount + 2
        } else {
            state.scratch.removeAll(keepingCapacity: true)
            appendStatic(&state.scratch, tag)
            state.scratch.append(58) // ':'
            if maxT > 0 {
                let pips = max(1, min(4, Int(ceil((timer / maxT) * 4.0))))
                appendRepeated(&state.scratch, 124, count: pips) // '|'
            } else {
                appendStatic(&state.scratch, "ON")
            }
            drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: Double(cursor), row: botRow, color: col, glow: 9)
            cursor += state.scratch.count + 2
        }
    }

    drawChip("[S]", active: t.shield, timer: 0, maxT: 0, col: p.shield)
    drawChip("[M]", active: t.magnetTimer > 0, timer: t.magnetTimer, maxT: 8.5, col: p.magnet)
    drawChip("[T]", active: t.turboTimer > 0, timer: t.turboTimer, maxT: 5.2, col: p.turbo)
    drawChip("[C]", active: t.chronoTimer > 0, timer: t.chronoTimer, maxT: 7.0, col: p.chrono)
    drawChip("[2]", active: t.doubleTimer > 0, timer: t.doubleTimer, maxT: 10.0, col: p.double)

    var seekerCount = 0
    for i in 0..<sim.projectiles.count {
        if sim.projectiles[i].type == .seeker { seekerCount += 1 }
    }

    if seekerCount > 0 && sim.state == .playing {
        let lockBlink = Int(floor(sim.globalTime * 10.0)) % 2 == 0
        state.scratch.removeAll(keepingCapacity: true)
        if seekerCount > 1 {
            appendStatic(&state.scratch, "! ")
            appendInt(&state.scratch, seekerCount)
            appendStatic(&state.scratch, "x SEEKER !")
        } else {
            appendStatic(&state.scratch, "! SEEKER !")
        }
        drawBytes(
            sink,
            cellW: cellW,
            cellH: cellH,
            state.scratch,
            col: Double(SimConst.cols - state.scratch.count - 1),
            row: botRow,
            color: lockBlink ? p.hazardHot : p.warning,
            glow: lockBlink ? 12 : 6
        )
    } else if let curKind = sim.activeCurrentKind, sim.state == .playing {
        let gustBlink = Int(floor(sim.globalTime * 12.0)) % 2 == 0
        let isVertGust = abs(sim.lastDriftY) > abs(sim.lastDriftX)
        let gustTxt: StaticString
        let gustCol: RgbaColor
        if isVertGust {
            let up = sim.lastDriftY <= 0
            if curKind == .solar {
                gustTxt = up ? "^^ SOLAR ^^" : "vv SOLAR vv"
                gustCol = p.star
            } else {
                gustTxt = up ? "^^ UPDRAFT" : "vv DOWNDRAFT"
                gustCol = p.exhaust
            }
        } else {
            let right = sim.lastDriftX >= 0
            if curKind == .gravity {
                gustTxt = right ? ">>> SHEAR" : "<<< SHEAR"
                gustCol = p.zones[7].accent
            } else {
                gustTxt = right ? ">>> CURRENT" : "<<< CURRENT"
                gustCol = p.zones[1].accent
            }
        }
        drawStatic(
            sink,
            cellW: cellW,
            cellH: cellH,
            gustTxt,
            col: Double(SimConst.cols - gustTxt.utf8CodeUnitCount - 1),
            row: botRow,
            color: gustCol,
            glow: gustBlink ? 11 : 6
        )
    } else {
        let stateTag: StaticString
        if f.autoPlayEnabled && sim.state == .playing {
            stateTag = "AI PILOT"
        } else if sim.state == .attract {
            stateTag = "ATTRACT"
        } else if sim.state == .paused {
            stateTag = "PAUSED"
        } else {
            stateTag = "ASCENDING"
        }
        drawStatic(
            sink,
            cellW: cellW,
            cellH: cellH,
            stateTag,
            col: Double(SimConst.cols - stateTag.utf8CodeUnitCount - 1),
            row: botRow,
            color: f.autoPlayEnabled ? p.star : p.hudDim,
            glow: f.autoPlayEnabled ? 8 : 0
        )
    }
}

private func renderPerfOverlay(
    _ sink: SceneDrawSink,
    state: SceneState,
    f: RenderFrameState,
    p: PhosphorPalette
) {
    let perf = f.perfOverlay
    guard perf.visible else { return }

    let cellW = f.cellW
    let cellH = f.cellH
    let boxW = 24
    let bx = Double(SimConst.cols - boxW - 1)
    let by = Double(SimConst.playTop) + 0.35

    sink.fillRect(
        x: Float(bx * cellW),
        y: Float(by * cellH),
        w: Float(Double(boxW) * cellW),
        h: Float(2.2 * cellH),
        color: SceneDrawConst.bgDarkPerf,
        alphaScale: 1.0
    )

    // Line 1: FPS & frame dt avg/p95
    state.scratch.removeAll(keepingCapacity: true)
    appendStatic(&state.scratch, "FPS:")
    appendInt(&state.scratch, Int(perf.fps.rounded()), padWidth: 3, padChar: 32)
    appendStatic(&state.scratch, " DT:")
    appendFixed1(&state.scratch, perf.frameDtAvgMs)
    state.scratch.append(47) // '/'
    appendFixed1(&state.scratch, perf.frameDtP95Ms)
    appendStatic(&state.scratch, "ms")
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: bx + 0.5, row: by + 0.1, color: p.hudBright, glow: 4)

    // Line 2: CPU encode p95, slow20 count, GPU instance count
    state.scratch.removeAll(keepingCapacity: true)
    appendStatic(&state.scratch, "RN:")
    appendFixed1(&state.scratch, perf.renderMsP95)
    appendStatic(&state.scratch, " S20:")
    appendInt(&state.scratch, perf.slow20Count)
    appendStatic(&state.scratch, " I:")
    appendInt(&state.scratch, perf.instanceCount)
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: bx + 0.5, row: by + 1.1, color: p.hud, glow: 0)
}

private func renderAttractOverlay(
    _ sink: SceneDrawSink,
    state: SceneState,
    f: RenderFrameState,
    p: PhosphorPalette
) {
    let cellW = f.cellW
    let cellH = f.cellH
    let bx: Double = 2
    let bw = SimConst.cols - 4
    let by = SceneDrawConst.attractBoxY
    let bh = SceneDrawConst.attractBoxH
    let centerCol = Double(SimConst.cols) * 0.5

    sink.fillRect(
        x: Float(bx * cellW),
        y: Float(by * cellH),
        w: Float(Double(bw) * cellW),
        h: Float(Double(bh) * cellH),
        color: SceneDrawConst.bgDarkAttract,
        alphaScale: 1.0
    )

    drawBoxBorder(sink, state: state, cellW: cellW, cellH: cellH, bx: bx, by: by, bw: bw, bh: bh, topBotColor: p.hud, topBotGlow: 8, sideColor: p.hudDim, sideGlow: 0)

    for idx in 0..<SceneDrawConst.titleArtBytes.count {
        drawBytes(
            sink,
            cellW: cellW,
            cellH: cellH,
            SceneDrawConst.titleArtBytes[idx],
            col: centerCol,
            row: by + 1.4 + Double(idx),
            color: idx < 2 ? p.hudBright : p.hud,
            glow: 10,
            centered: true
        )
    }

    drawStatic(sink, cellW: cellW, cellH: cellH, "== 9 CAVERNS // BREACH THE SKY ==", col: centerCol, row: by + 6.9, color: p.star, glow: 10, centered: true)

    let bob = sin(f.sim.globalTime * 4.0) * 0.2
    drawStatic(sink, cellW: cellW, cellH: cellH, "  (o)  ", col: centerCol, row: by + 8.6 + bob, color: p.turtleHead, glow: 10, centered: true)
    drawStatic(sink, cellW: cellW, cellH: cellH, "_/###\\_", col: centerCol, row: by + 9.6 + bob, color: p.turtleShell, glow: 11, centered: true)
    drawStatic(sink, cellW: cellW, cellH: cellH, "\\[#@#]/", col: centerCol, row: by + 10.6 + bob, color: p.turtleFlipper, glow: 9, centered: true)

    let isTouchUi = f.hasSeenTouch || f.layoutMode == .portrait || f.layoutMode == .landscape
    if Int(floor(f.sim.globalTime * 2.4)) % 2 == 0 {
        drawStatic(
            sink,
            cellW: cellW,
            cellH: cellH,
            isTouchUi ? ">>> TAP ANYWHERE TO FLY <<<" : ">>> PRESS SPACE OR CLICK TO FLY <<<",
            col: centerCol,
            row: by + 12.6,
            color: p.hudBright,
            glow: 13,
            centered: true
        )
    }

    // Pure ASCII checkbox rendered directly on the CRT character grid at ATTRACT_SFX_ROW = 20.0
    let sfxLabel: StaticString = f.sfxEnabled
        ? (f.hoveredAttractSfx ? "> [X] SFX: ON <" : "[X] SFX: ON")
        : (f.hoveredAttractSfx ? "> [ ] SFX: OFF <" : "[ ] SFX: OFF")
    let sfxColor = f.hoveredAttractSfx ? p.white : (f.sfxEnabled ? p.hudBright : p.hud)
    let sfxGlow: Float = f.hoveredAttractSfx ? 12 : (f.sfxEnabled ? 10 : 5)
    drawStatic(sink, cellW: cellW, cellH: cellH, sfxLabel, col: centerCol, row: SceneDrawConst.attractSfxRow, color: sfxColor, glow: sfxGlow, centered: true)

    drawStatic(sink, cellW: cellW, cellH: cellH, "* +25   <*> +100   [$] +300 RELIC", col: centerCol, row: by + 16.5, color: p.star, glow: 6, centered: true)
    drawStatic(sink, cellW: cellW, cellH: cellH, "[S] SHIELD   [M] MAGNET   [T] TURBO", col: centerCol, row: by + 17.7, color: p.shield, glow: 6, centered: true)
    drawStatic(sink, cellW: cellW, cellH: cellH, "[C] CHRONO SLOW      [2] 2X SCORE", col: centerCol, row: by + 18.9, color: p.double, glow: 6, centered: true)

    let lbTitle: StaticString = f.leaderboardGlobal ? "-- GLOBAL HIGH SCORES --" : "-- HIGH SCORES (OFFLINE) --"
    drawStatic(sink, cellW: cellW, cellH: cellH, lbTitle, col: centerCol, row: by + 20.8, color: p.hud, glow: 6, centered: true)

    let lbLen = min(5, f.highScores.count)
    var hasPendingAttract = false
    for idx in 0..<lbLen {
        let entry = f.highScores[idx]
        let isPending = entry.pending == true
        if isPending { hasPendingAttract = true }
        state.scratch.removeAll(keepingCapacity: true)
        appendInt(&state.scratch, idx + 1)
        appendStatic(&state.scratch, ". ")
        appendPaddedRight(&state.scratch, entry.name.isEmpty ? "AAA" : entry.name, width: 3)
        appendStatic(&state.scratch, "  ")
        appendInt(&state.scratch, entry.score, padWidth: 7)
        appendStatic(&state.scratch, "  ")
        appendInt(&state.scratch, entry.depth, padWidth: 4)
        state.scratch.append(109) // 'm'
        if isPending {
            appendStatic(&state.scratch, " *")
        }
        drawBytes(
            sink,
            cellW: cellW,
            cellH: cellH,
            state.scratch,
            col: centerCol,
            row: by + 22.0 + Double(idx),
            color: isPending ? p.hudDim : (idx == 0 ? p.star : p.hud),
            glow: (idx == 0 && !isPending) ? 7 : 0,
            centered: true
        )
    }
    if hasPendingAttract {
        drawStatic(sink, cellW: cellW, cellH: cellH, "* PENDING SYNC", col: centerCol, row: by + 27.1, color: p.hudDim, glow: 0, centered: true)
    }
}

private func renderPauseOverlay(
    _ sink: SceneDrawSink,
    state: SceneState,
    f: RenderFrameState,
    p: PhosphorPalette
) {
    let cellW = f.cellW
    let cellH = f.cellH
    let bw = 34
    let bh = 7
    let bx = Double((SimConst.cols - bw) / 2)
    let by = floor(Double(SimConst.playTop) + Double(SimConst.playRows - bh) * 0.5)
    let centerCol = Double(SimConst.cols) * 0.5

    sink.fillRect(
        x: Float(bx * cellW),
        y: Float(by * cellH),
        w: Float(Double(bw) * cellW),
        h: Float(Double(bh) * cellH),
        color: SceneDrawConst.bgDarkPause,
        alphaScale: 1.0
    )

    drawBoxBorder(sink, state: state, cellW: cellW, cellH: cellH, bx: bx, by: by, bw: bw, bh: bh, topBotColor: p.hud, topBotGlow: 9, sideColor: p.hud, sideGlow: 4)

    let isTouchUi = f.hasSeenTouch || f.layoutMode == .portrait || f.layoutMode == .landscape
    drawStatic(sink, cellW: cellW, cellH: cellH, "FLIGHT PAUSED", col: centerCol, row: by + 2.0, color: p.hudBright, glow: 11, centered: true)
    drawStatic(
        sink,
        cellW: cellW,
        cellH: cellH,
        isTouchUi ? "TAP ANYWHERE TO RESUME" : "SPACE / P / CLICK TO RESUME",
        col: centerCol,
        row: by + 4.0,
        color: p.star,
        glow: 6,
        centered: true
    )
}

private func renderGameOverOverlay(
    _ sink: SceneDrawSink,
    state: SceneState,
    f: RenderFrameState,
    p: PhosphorPalette
) {
    let sim = f.sim
    let cellW = f.cellW
    let cellH = f.cellH
    let bw = 42
    let bh = 21
    let bx = Double((SimConst.cols - bw) / 2)
    let by = floor(Double(SimConst.playTop) + Double(SimConst.playRows - bh) * 0.5)
    let centerCol = Double(SimConst.cols) * 0.5

    sink.fillRect(
        x: Float(bx * cellW),
        y: Float(by * cellH),
        w: Float(Double(bw) * cellW),
        h: Float(Double(bh) * cellH),
        color: SceneDrawConst.bgDarkGameOver,
        alphaScale: 1.0
    )

    drawBoxBorder(sink, state: state, cellW: cellW, cellH: cellH, bx: bx, by: by, bw: bw, bh: bh, topBotColor: p.hazard, topBotGlow: 10, sideColor: p.hazard, sideGlow: 0)

    drawStatic(sink, cellW: cellW, cellH: cellH, "***  S H E L L   C R A S H  ***", col: centerCol, row: by + 1.5, color: p.hazard, glow: 13, centered: true)
    drawStr(sink, cellW: cellW, cellH: cellH, sim.crashCause, col: centerCol, row: by + 3.0, color: p.warning, glow: 8, centered: true)

    state.scratch.removeAll(keepingCapacity: true)
    appendRepeated(&state.scratch, 45, count: bw - 4) // '-'
    drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: bx + 2.0, row: by + 4.3, color: p.hudDim, glow: 0)

    func drawStatRow(idx: Int, key: StaticString, col: RgbaColor, buildVal: (inout [UInt8]) -> Void) {
        let rowY = by + 5.6 + Double(idx) * 1.25
        drawStatic(sink, cellW: cellW, cellH: cellH, key, col: bx + 4.0, row: rowY, color: p.hudDim, glow: 0)
        state.scratch.removeAll(keepingCapacity: true)
        buildVal(&state.scratch)
        drawBytes(sink, cellW: cellW, cellH: cellH, state.scratch, col: bx + Double(bw - 4 - state.scratch.count), row: rowY, color: col, glow: 8)
    }

    drawStatRow(idx: 0, key: "FINAL SCORE", col: p.hudBright) { b in
        appendInt(&b, Int(floor(sim.score)), padWidth: 7)
    }
    drawStatRow(idx: 1, key: "ALTITUDE   ", col: p.star) { b in
        appendInt(&b, Int(floor(sim.distance)))
        b.append(109) // 'm'
    }
    drawStatRow(idx: 2, key: "SEED       ", col: p.hud) { b in
        appendString(&b, f.activeSeed)
    }
    drawStatRow(idx: 3, key: "GEMS / MAX COMBO", col: p.gem) { b in
        appendInt(&b, sim.gemsCollected)
        appendStatic(&b, " / x")
        appendInt(&b, sim.maxCombo)
    }
    drawStatRow(idx: 4, key: "NEAR MISS / BAITED", col: p.shield) { b in
        appendInt(&b, sim.nearMissCount)
        appendStatic(&b, " / ")
        appendInt(&b, sim.missilesBaited)
    }

    let goLbTitle: StaticString = f.leaderboardGlobal ? "-- GLOBAL LEADERBOARD --" : "-- LEADERBOARD (OFFLINE) --"
    drawStatic(sink, cellW: cellW, cellH: cellH, goLbTitle, col: centerCol, row: by + 12.4, color: p.hud, glow: 6, centered: true)

    let lbLen = min(5, f.highScores.count)
    var hasPendingGo = false
    for idx in 0..<lbLen {
        let entry = f.highScores[idx]
        let isPending = entry.pending == true
        if isPending { hasPendingGo = true }
        state.scratch.removeAll(keepingCapacity: true)
        appendInt(&state.scratch, idx + 1)
        appendStatic(&state.scratch, ". ")
        appendPaddedRight(&state.scratch, entry.name.isEmpty ? "AAA" : entry.name, width: 3)
        appendStatic(&state.scratch, "  ")
        appendInt(&state.scratch, entry.score, padWidth: 7)
        appendStatic(&state.scratch, "  ")
        appendInt(&state.scratch, entry.depth, padWidth: 4)
        state.scratch.append(109) // 'm'
        if isPending {
            appendStatic(&state.scratch, " *")
        }
        drawBytes(
            sink,
            cellW: cellW,
            cellH: cellH,
            state.scratch,
            col: centerCol,
            row: by + 13.6 + Double(idx),
            color: isPending ? p.hudDim : (idx == 0 ? p.star : p.hud),
            glow: 0,
            centered: true
        )
    }
    if hasPendingGo {
        drawStatic(sink, cellW: cellW, cellH: cellH, "* PENDING SYNC", col: centerCol, row: by + 18.4, color: p.hudDim, glow: 0, centered: true)
    }

    let isTouchUi = f.hasSeenTouch || f.layoutMode == .portrait || f.layoutMode == .landscape
    if !f.pendingHighScore && Int(floor(sim.globalTime * 2.5)) % 2 == 0 {
        drawStatic(
            sink,
            cellW: cellW,
            cellH: cellH,
            isTouchUi ? "TAP ANYWHERE TO FLY AGAIN" : "PRESS SPACE OR CLICK TO FLY AGAIN",
            col: centerCol,
            row: by + 19.3,
            color: p.hudBright,
            glow: 12,
            centered: true
        )
    }
}

// =============================================================================
// MAIN SCENE TRAVERSAL
// =============================================================================

@discardableResult
public func renderScene(
    _ f: RenderFrameState,
    sink: SceneDrawSink,
    state: SceneState
) -> SceneRenderResult {
    let p = f.palette
    let sim = f.sim
    let cellW = f.cellW
    let cellH = f.cellH
    let cssW = f.canvasCssW
    let t = sim.turtle
    let halfW = cellW * 0.5
    let halfH = cellH * 0.5
    let playTopD = Double(SimConst.playTop)

    let interpA = (sim.state == .paused || sim.state == .gameOver)
        ? 1.0
        : max(0.0, min(1.0, f.alpha))

    // Unified interpolation clock for turtle, walls, hazards, sonar, and lock-on/tether lines
    let turtleAlpha = interpA
    let turtleX = f.prevTurtleX + (t.x - f.prevTurtleX) * turtleAlpha
    let turtleY = f.prevTurtleY + (t.y - f.prevTurtleY) * turtleAlpha

    var sx: Double = 0
    var sy: Double = 0
    if f.shakeTimer > 0 {
        let baseScale = max(0.5, min(1.6, cellH / 16.0))
        let shakeScale = f.reduceMotion ? baseScale * 0.25 : baseScale
        let mag = f.shakeAmp * shakeScale * (f.shakeTimer / 0.45)
        let lim = f.shakeAmp * shakeScale
        let clampedMag = min(lim, mag)
        sx = Double.random(in: -1.0...1.0) * clampedMag
        sy = Double.random(in: -1.0...1.0) * clampedMag
    }

    sink.beginFrame(f, sx: Float(sx), sy: Float(sy))
    sink.beginPlayfieldClip(f, sx: Float(sx), sy: Float(sy))
    sink.setAlpha(1.0)

    // 1. Background atmosphere: cavern depth dust OR Free Sky clouds fading into Deep Space
    if sim.state == .freeSky {
        let skyT = sim.skyTime
        let cloudIn = min(1.0, skyT / 3.0)
        let cloudOut = skyT <= 18.0 ? 1.0 : max(0.0, 1.0 - (skyT - 18.0) / 20.0)
        let cloudVis = cloudIn * cloudOut
        let spaceVis = skyT <= 20.0 ? 0.0 : min(1.0, (skyT - 20.0) / 24.0)

        if cloudVis > 0.01 {
            let gy = Float(playTopD * cellH)
            let gh = Float(SceneDrawConst.playClipRows * cellH)
            if p.id == "P39" {
                sink.fillVerticalGradient(x: 0, y: gy, w: Float(cssW), h: gh, r: 110, g: 62, b: 18, topAlpha: Float(0.14 * cloudVis))
            } else if p.id == "P31" {
                sink.fillVerticalGradient(x: 0, y: gy, w: Float(cssW), h: gh, r: 24, g: 92, b: 52, topAlpha: Float(0.12 * cloudVis))
            } else {
                sink.fillVerticalGradient(x: 0, y: gy, w: Float(cssW), h: gh, r: 34, g: 82, b: 126, topAlpha: Float(0.20 * cloudVis))
            }
        }

        if cloudVis > 0.02 {
            let cloudColor = p.id == "P39"
                ? SceneDrawConst.cloudColorP39
                : (p.id == "P31" ? SceneDrawConst.cloudColorP31 : SceneDrawConst.cloudColorRgb)
            for i in 0..<f.skyClouds.count {
                let cl = f.skyClouds[i]
                sink.setAlpha(cl.alpha * Float(cloudVis))
                for li in 0..<cl.art.count {
                    drawStrFloat(sink, cellW: cellW, cellH: cellH, cl.art[li], colF: cl.x, rowF: playTopD + cl.y + Double(li), color: cloudColor, glow: 0, centered: true)
                }
            }
            sink.setAlpha(1.0)
        }

        if spaceVis > 0.01 {
            let starColor = p.id == "P39"
                ? SceneDrawConst.starColorP39
                : (p.id == "P31" ? SceneDrawConst.starColorP31 : SceneDrawConst.starColorRgb)
            for i in 0..<f.spaceStars.count {
                let st = f.spaceStars[i]
                let twinkle = 0.65 + 0.35 * sin(st.phase)
                sink.setAlpha(Float((0.14 + 0.24 * twinkle) * spaceVis))
                sink.drawGlyphPx(
                    ascii: st.ch,
                    centerX: Float(st.x * cellW + halfW),
                    centerY: Float((playTopD + st.y) * cellH + halfH),
                    color: starColor,
                    glow: 0
                )
            }
            for i in 0..<f.spaceLandmarks.count {
                let lm = f.spaceLandmarks[i]
                sink.setAlpha(lm.alpha * Float(spaceVis))
                for li in 0..<lm.art.count {
                    drawStrFloat(sink, cellW: cellW, cellH: cellH, lm.art[li], colF: lm.x, rowF: playTopD + lm.y + Double(li), color: starColor, glow: 0, centered: true)
                }
            }
            sink.setAlpha(1.0)
        }
    } else {
        for i in 0..<f.bgDust.count {
            let d = f.bgDust[i]
            sink.drawGlyphPx(
                ascii: d.ch,
                centerX: Float(d.x * cellW + halfW),
                centerY: Float((playTopD + d.y) * cellH + halfH),
                color: p.bgGlyph,
                glow: 0
            )
        }
    }

    if t.chronoTimer > 0 {
        sink.fillRect(
            x: 0,
            y: Float(playTopD * cellH),
            w: Float(cssW),
            h: Float(SceneDrawConst.playClipRows * cellH),
            color: SceneDrawConst.chronoTint,
            alphaScale: 1.0
        )
    }

    // 1b. Non-lethal environmental currents (Cross-Currents, Thermal Updrafts, Gravity & Solar Winds)
    if !sim.currents.isEmpty && sim.state != .freeSky {
        for ci in 0..<sim.currents.count {
            let cur = sim.currents[ci]
            let prev = f.entityPrev[cur.id]
            let curY = prev != nil ? (prev!.y + (cur.y - prev!.y) * interpA) : cur.y
            let halfBand = cur.h * 0.5
            let yTop = curY - halfBand
            let yBot = curY + halfBand
            if yBot < -1.0 || yTop > SceneDrawConst.playClipRows + 1.0 { continue }

            let isVert = abs(cur.fy) > abs(cur.fx)
            let primaryGlyph: UInt8 = isVert
                ? (cur.fy <= 0 ? 94 : 118) // '^' : 'v'
                : (cur.fx > 0 ? 62 : 60)   // '>' : '<'
            let streakGlyph: UInt8 = isVert
                ? 124                      // '|'
                : (cur.kind == .water ? 126 : 45) // '~' : '-'
            let col: RgbaColor
            switch cur.kind {
            case .water:   col = p.zones[1].accent
            case .thermal: col = p.exhaust
            case .gravity: col = p.zones[7].accent
            case .solar:   col = p.star
            }
            let activeOnTurtle = abs(t.y - curY) < halfBand
            let curGlow: Float = activeOnTurtle ? 6 : 3

            let stepRows = 1.65
            let driftX = (cur.phase * (cur.fx >= 0 ? 1.1 : -1.1)).truncatingRemainder(dividingBy: 5.0)
            let driftY = isVert ? ((cur.phase * 0.65).truncatingRemainder(dividingBy: stepRows)) * (cur.fy <= 0 ? -1.0 : 1.0) : 0.0

            var rOff = -halfBand + 0.6
            while rOff <= halfBand - 0.5 {
                let rowY = curY + rOff + driftY
                if rowY >= 0.0 && rowY < SceneDrawConst.playClipRows {
                    let edgeFade = min(1.0, (halfBand - abs(rowY - curY)) / 1.4)
                    if edgeFade > 0.05 {
                        let tRow = simRowAtY(sim, rowY)
                        let minC = (tRow != nil && tRow!.left >= 0) ? Double(tRow!.left + 2) : 3.0
                        let maxC = (tRow != nil && tRow!.right < SimConst.cols) ? Double(tRow!.right - 2) : Double(SimConst.cols - 3)
                        let py = Float((playTopD + rowY) * cellH + halfH)
                        let rowPhase = Int((rOff * 2.0).rounded())
                        sink.setAlpha(Float((activeOnTurtle ? 0.62 : 0.46) * edgeFade))
                        let rawMod = (driftX + Double(rowPhase & 3) * 1.3).truncatingRemainder(dividingBy: 5.0)
                        let posMod = (rawMod + 5.0).truncatingRemainder(dividingBy: 5.0)
                        var c = minC + posMod
                        while c <= maxC {
                            sink.drawGlyphPx(ascii: primaryGlyph, centerX: Float(c * cellW + halfW), centerY: py, color: col, glow: curGlow)
                            if !isVert {
                                let trailC = cur.fx > 0 ? c - 1.0 : c + 1.0
                                if trailC >= minC && trailC <= maxC {
                                    sink.drawGlyphPx(ascii: streakGlyph, centerX: Float(trailC * cellW + halfW), centerY: py, color: col, glow: curGlow)
                                }
                            }
                            c += 5.0
                        }
                    }
                }
                rOff += stepRows
            }
            sink.setAlpha(1.0)
        }
    }

    // 1c. Bioluminescent Abyss (Zone 7, idx 6) expanding ASCII sonar ring
    if sim.zoneIdx == 6 && sim.state == .playing {
        let sonarPhase = sim.globalTime.truncatingRemainder(dividingBy: 2.1) / 2.1
        let sonarR = 2.5 + sonarPhase * 22.0
        let sonarAlpha = (1.0 - sonarPhase) * 0.36
        if sonarAlpha > 0.02 {
            let sonarCol = p.zones[6].wallEdge
            sink.setAlpha(Float(sonarAlpha))
            let steps = 28
            for k in 0..<steps {
                let a = (Double(k) / Double(steps)) * Double.pi * 2.0
                let cosA = cos(a)
                let rx = turtleX + cosA * sonarR
                let ry = turtleY + sin(a) * sonarR * 0.62
                if rx < 1.0 || rx >= Double(SimConst.cols - 1) || ry < 0.0 || ry >= SceneDrawConst.playClipRows { continue }
                let ch: UInt8 = abs(cosA) > 0.7 ? (cosA > 0 ? 41 : 40) : 46 // ')' : '(' : '.'
                sink.drawGlyphPx(
                    ascii: ch,
                    centerX: Float(rx * cellW + halfW),
                    centerY: Float((playTopD + ry) * cellH + halfH),
                    color: sonarCol,
                    glow: 4
                )
            }
            sink.setAlpha(1.0)
        }
    }

    // 2. Tunnel walls & fork pillars
    let renderScrollAccum: Double
    if f.prevTotalScroll >= 0.0 {
        let currTotalScroll = Double(sim.generatedRows) + sim.scrollRowAccum
        let scrollDelta = currTotalScroll - f.prevTotalScroll
        if scrollDelta >= -0.001 && scrollDelta <= 3.0 {
            renderScrollAccum = (f.prevTotalScroll + scrollDelta * interpA) - Double(sim.generatedRows)
        } else {
            renderScrollAccum = sim.scrollRowAccum
        }
    } else {
        var scrollDelta = sim.scrollRowAccum - f.prevScrollRowAccum
        if scrollDelta < -0.5 { scrollDelta += 1.0 }
        if scrollDelta >= -0.001 && scrollDelta <= 3.0 {
            renderScrollAccum = sim.scrollRowAccum - scrollDelta * (1.0 - interpA)
        } else {
            renderScrollAccum = sim.scrollRowAccum
        }
    }

    for i in 0..<sim.tunnelRows.count {
        let row = sim.tunnelRows[i]
        if row.openSky { continue }
        let screenRow = playTopD + Double(i - SimConst.topBufferRows) + renderScrollAccum
        if screenRow < playTopD - 1.2 || screenRow > SceneDrawConst.playClipBot + 1.0 { continue }
        sink.drawTunnelRow(row, screenRow: screenRow, p: p)
    }

    // 3. Collectibles (interpolated for 90Hz/120Hz smoothness)
    for i in 0..<sim.collectibles.count {
        let c = sim.collectibles[i]
        let prev = f.entityPrev[c.id]
        let rx = prev != nil ? (prev!.x + (c.x - prev!.x) * interpA) : c.x
        let ry = prev != nil ? (prev!.y + (c.y - prev!.y) * interpA) : c.y
        let syRow = playTopD + ry
        if syRow < playTopD - 1.0 || syRow > SceneDrawConst.playClipBot + 1.0 { continue }
        let blink = sin(c.pulse) > 0

        switch c.type {
        case .star:
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, blink ? "*" : "+", colF: rx, rowF: syRow, color: p.star, glow: 9, centered: true)
        case .gem:
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, blink ? "<*>" : "<+>", colF: rx, rowF: syRow, color: p.gem, glow: 11, centered: true)
        case .relic:
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, blink ? "[$]" : "{$}", colF: rx, rowF: syRow, color: p.relic, glow: 13, centered: true)
        case .shield, .magnet, .turbo, .chrono, .double:
            if let txt = powerupStatic(c.type, blink: blink) {
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, txt, colF: rx, rowF: syRow, color: powerupColor(c.type, p), glow: 14, centered: true)
            }
        }
    }

    // 4. Obstacles (interpolated for 90Hz/120Hz smoothness)
    let shipPxX = Float(turtleX * cellW + halfW)
    let shipPxY = Float((playTopD + turtleY) * cellH + halfH)

    for i in 0..<sim.obstacles.count {
        let ob = sim.obstacles[i]
        let prev = f.entityPrev[ob.id]
        let rx = prev != nil ? (prev!.x + (ob.x - prev!.x) * interpA) : ob.x
        let ry = prev != nil ? (prev!.y + (ob.y - prev!.y) * interpA) : ob.y
        let syRow = playTopD + ry
        if syRow < playTopD - 6.0 || syRow > SceneDrawConst.playClipBot + 6.0 { continue }

        switch ob.type {
        case .spike:
            let bodyLen = max(2, Int(ob.w.rounded()) - 1)
            state.scratch.removeAll(keepingCapacity: true)
            if ob.side < 0 {
                appendRepeated(&state.scratch, 61, count: bodyLen) // '='
                state.scratch.append(62)                           // '>'
            } else {
                state.scratch.append(60)                           // '<'
                appendRepeated(&state.scratch, 61, count: bodyLen) // '='
            }
            drawBytesFloat(sink, cellW: cellW, cellH: cellH, state.scratch, colF: rx, rowF: syRow, color: p.hazard, glow: 10, centered: true)

        case .rock:
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, ".-.", colF: rx, rowF: syRow - 0.85, color: p.hazardHot, glow: 6, centered: true)
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, "(###)", colF: rx, rowF: syRow, color: p.hazard, glow: 9, centered: true)
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, "'-'", colF: rx, rowF: syRow + 0.85, color: p.hazardHot, glow: 6, centered: true)

        case .drone:
            let alt = Int(floor(sim.globalTime * 10.0)) % 2 == 0
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, alt ? "<-O->" : "<-X->", colF: rx, rowF: syRow, color: p.hazardHot, glow: 12, centered: true)

        case .turret:
            let charging = ob.shotsLeft > 0 && ob.y >= 0.4 && ob.fireInterval > 0 && (ob.charge / ob.fireInterval) >= 0.4
            let flash = charging && Int(floor(sim.globalTime * 18.0)) % 2 == 0
            let txt: StaticString
            if ob.side < 0 {
                txt = ob.shotsLeft <= 0 ? "[=x>" : (flash ? "[=!>" : "[=o>")
            } else {
                txt = ob.shotsLeft <= 0 ? "<x=]" : (flash ? "<!=]" : "<o=]")
            }
            let col = flash ? p.warning : (ob.shotsLeft <= 0 ? p.hudDim : p.hazard)
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, txt, colF: rx, rowF: syRow, color: col, glow: flash ? 14 : 9, centered: true)

        case .missilePod:
            let locking = ob.armed && !ob.launched
            let flash = locking && Int(floor(sim.globalTime * 22.0)) % 2 == 0
            if locking && sim.state == .playing {
                sink.drawDashedLine(
                    x0: Float(rx * cellW + halfW),
                    y0: Float(syRow * cellH + halfH),
                    x1: shipPxX,
                    y1: shipPxY,
                    dashPx: 4,
                    gapPx: 5,
                    color: flash ? p.warning : p.hazard,
                    alpha: flash ? 0.55 : 0.25,
                    lineWidth: Float(max(1.0, cellH * 0.08))
                )
            }
            let txt: StaticString = ob.launched
                ? "[--]"
                : (ob.side < 0 ? (flash ? "[!M>" : "[=M>") : (flash ? "<M!]" : "<M=]"))
            let col = ob.launched ? p.hudDim : (flash ? p.warning : p.hazardHot)
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, txt, colF: rx, rowF: syRow, color: col, glow: flash ? 15 : 10, centered: true)

        case .sweepLaser:
            let rPhase = prev != nil ? (prev!.phase + (ob.phase - prev!.phase) * interpA) : ob.phase
            let seg = getSweepLaserSegment(ob, yOverride: ry, phaseOverride: rPhase)
            let steps = max(4, Int(ceil(ob.len)))
            let dxStep = (seg.bx - seg.ax) / Double(steps)
            let dyStep = (seg.by - seg.ay) / Double(steps)
            let slope = dyStep / (abs(dxStep) > 1e-3 ? dxStep : 1e-3)
            let flicker = Int(floor(sim.globalTime * 22.0)) % 2 == 0
            var beamCh: UInt8 = flicker ? 61 : 45 // '=' : '-'
            if slope > 0.22 { beamCh = 92 }       // '\'
            else if slope < -0.22 { beamCh = 47 } // '/'
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, "[+]", colF: seg.ax, rowF: playTopD + seg.ay, color: p.warning, glow: 10, centered: true)
            for k in 1..<steps {
                let gx = seg.ax + dxStep * Double(k)
                let gy = playTopD + seg.ay + dyStep * Double(k)
                if gy < playTopD - 1.0 || gy > SceneDrawConst.playClipBot + 1.0 { continue }
                sink.drawGlyphPx(
                    ascii: beamCh,
                    centerX: Float(gx * cellW + halfW),
                    centerY: Float(gy * cellH + halfH),
                    color: p.hazard,
                    glow: 14
                )
            }
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, flicker ? "*" : "+", colF: seg.bx, rowF: playTopD + seg.by, color: p.hazardHot, glow: 15, centered: true)

        case .laser:
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, "[=", colF: ob.left + 0.5, rowF: syRow, color: p.warning, glow: 8, centered: false)
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, "=]", colF: ob.right - 1.5, rowF: syRow, color: p.warning, glow: 8, centered: false)
            let span = max(0, Int(floor(ob.right - ob.left - 3.0)))
            if isLaserActive(ob) {
                let beamByte: UInt8 = Int(floor(sim.globalTime * 24.0)) % 2 == 0 ? 61 : 35 // '=' : '#'
                state.scratch.removeAll(keepingCapacity: true)
                appendRepeated(&state.scratch, beamByte, count: span)
                drawBytesFloat(sink, cellW: cellW, cellH: cellH, state.scratch, colF: ob.left + 2.5, rowF: syRow, color: p.hazard, glow: 16, centered: false)
            } else if isLaserWarning(ob) {
                if Int(floor(sim.globalTime * 16.0)) % 2 == 0 {
                    state.scratch.removeAll(keepingCapacity: true)
                    appendRepeated(&state.scratch, 46, count: span) // '.'
                    drawBytesFloat(sink, cellW: cellW, cellH: cellH, state.scratch, colF: ob.left + 2.5, rowF: syRow, color: p.warning, glow: 6, centered: false)
                    drawStaticFloat(sink, cellW: cellW, cellH: cellH, "!", colF: (ob.left + ob.right) * 0.5, rowF: syRow, color: p.warning, glow: 10, centered: true)
                }
            }
        }
    }

    // 4b. Active Projectiles (Turret Bolts & Heat-Seeking Missiles, interpolated)
    for i in 0..<sim.projectiles.count {
        let pr = sim.projectiles[i]
        let prev = f.entityPrev[pr.id]
        let rx = prev != nil ? (prev!.x + (pr.x - prev!.x) * interpA) : pr.x
        let ry = prev != nil ? (prev!.y + (pr.y - prev!.y) * interpA) : pr.y
        let pyRow = playTopD + ry
        if pyRow < playTopD - 2.0 || pyRow > SceneDrawConst.playClipBot + 2.0 { continue }

        switch pr.type {
        case .bolt:
            drawStaticFloat(sink, cellW: cellW, cellH: cellH, pr.vx >= 0 ? "==>" : "<==", colF: rx, rowF: pyRow, color: p.warning, glow: 13, centered: true)

        case .seeker:
            let lowFuel = pr.fuel <= 1.0
            let ejecting = pr.boostTimer > 0
            let noseByte = seekerGlyphAscii(pr.ang)
            let blink = Int(floor(sim.globalTime * (lowFuel ? 12.0 : 20.0))) % 2 == 0

            if !lowFuel && !ejecting && sim.state == .playing {
                let distToShip = hypot(turtleX - rx, turtleY - ry)
                if distToShip < 13.0 {
                    sink.drawDashedLine(
                        x0: Float(rx * cellW + halfW),
                        y0: Float(pyRow * cellH + halfH),
                        x1: shipPxX,
                        y1: shipPxY,
                        dashPx: 2,
                        gapPx: 6,
                        color: p.warning,
                        alpha: Float(max(0.08, (1.0 - distToShip / 13.0) * 0.28)),
                        lineWidth: Float(max(1.0, cellH * 0.06))
                    )
                }
            }

            let col = lowFuel
                ? (blink ? p.warning : p.hudDim)
                : (ejecting ? p.warning : (blink ? p.hazardHot : p.warning))
            sink.drawGlyphPx(
                ascii: noseByte,
                centerX: Float(rx * cellW),
                centerY: Float((pyRow + 0.5) * cellH),
                color: col,
                glow: lowFuel ? 7 : 16
            )
            let tailX = rx - cos(pr.ang) * 1.1
            let tailY = pyRow - sin(pr.ang) * 0.72
            let tailCh: UInt8 = lowFuel
                ? (blink ? 58 : 46)       // ':' : '.'
                : (ejecting ? 46 : (blink ? 42 : 111)) // '.' : '*' : 'o'
            let tailCol = lowFuel ? p.hudDim : p.hazard
            sink.drawGlyphPx(
                ascii: tailCh,
                centerX: Float(tailX * cellW),
                centerY: Float((tailY + 0.5) * cellH),
                color: tailCol,
                glow: lowFuel ? 3 : 12
            )
        }
    }

    // 5. Flying ASCII Turtle (zero-lag 1:1 presentation on pointer, smooth interpolation on keyboard)
    if sim.state != .crashing && sim.state != .gameOver {
        let tx = turtleX
        let ty = playTopD + turtleY
        let renderBank = f.prevTurtleBank + (t.bank - f.prevTurtleBank) * turtleAlpha
        if state.visualBankDir == 0 {
            if renderBank < -0.38 { state.visualBankDir = -1 }
            else if renderBank > 0.38 { state.visualBankDir = 1 }
        } else if state.visualBankDir < 0 {
            if renderBank > 0.38 { state.visualBankDir = 1 }
            else if renderBank > -0.22 { state.visualBankDir = 0 }
        } else {
            if renderBank < -0.38 { state.visualBankDir = -1 }
            else if renderBank < 0.22 { state.visualBankDir = 0 }
        }
        let blinkHide = t.invulnTimer > 0 && Int(floor(sim.globalTime * 18.0)) % 2 == 0

        if !blinkHide {
            if t.magnetTimer > 0 {
                let r = 2.8 + sin(sim.globalTime * 12.0) * 0.5
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, "~", colF: tx - r, rowF: ty, color: p.magnet, glow: 8, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, "~", colF: tx + r, rowF: ty, color: p.magnet, glow: 8, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, "~", colF: tx, rowF: ty - 2.3, color: p.magnet, glow: 8, centered: true)
            }

            if t.turboTimer > 0 {
                let spin = Int(floor(sim.globalTime * 20.0)) % 2 == 0
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, "/^\\", colF: tx, rowF: ty - 1.2, color: p.exhaustHot, glow: 14, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, spin ? "(@@@)" : "(@#@)", colF: tx, rowF: ty - 0.1, color: p.turbo, glow: 16, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, spin ? "|||" : "!!!", colF: tx, rowF: ty + 1.0, color: p.exhaust, glow: 12, centered: true)
            } else {
                let flap = Int(floor(sim.globalTime * 11.0)) % 2 == 0
                let head: StaticString
                let row1: StaticString
                let row2: StaticString
                if state.visualBankDir < 0 {
                    head = "(o) "
                    row1 = "_/###\\"
                    row2 = "\\[#@#]>"
                } else if state.visualBankDir > 0 {
                    head = " (o)"
                    row1 = "/###\\_"
                    row2 = "<[#@#]/"
                } else if flap {
                    head = "(o)"
                    row1 = "_/###\\_"
                    row2 = "\\[#@#]/"
                } else {
                    head = "(o)"
                    row1 = " /###\\ "
                    row2 = "<[#@#]>"
                }
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, head, colF: tx, rowF: ty - 1.15, color: p.turtleHead, glow: 10, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, row1, colF: tx, rowF: ty - 0.15, color: p.turtleShell, glow: 11, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, row2, colF: tx, rowF: ty + 0.85, color: p.turtleFlipper, glow: 9, centered: true)
            }

            if t.shield {
                let pulse = Int(floor(sim.globalTime * 8.0)) % 2 == 0
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, pulse ? ".---." : ",---,", colF: tx, rowF: ty - 2.05, color: p.shield, glow: 12, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, "(", colF: tx - 4.2, rowF: ty - 0.2, color: p.shield, glow: 12, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, ")", colF: tx + 4.2, rowF: ty - 0.2, color: p.shield, glow: 12, centered: true)
                drawStaticFloat(sink, cellW: cellW, cellH: cellH, pulse ? "'---'" : "`---`", colF: tx, rowF: ty + 1.75, color: p.shield, glow: 12, centered: true)
            }
        }
    }

    // 6. Particles & floating texts
    for i in 0..<f.particles.count {
        let pt = f.particles[i]
        let alpha = pt.maxLife > 0 ? max(0.0, min(1.0, pt.life / pt.maxLife)) : 0.0
        sink.setAlpha(Float(alpha))
        // Matches drawStrFloat(pt.ch, pt.x, PLAY_TOP + pt.y, ...) for 1-char string:
        // startX = (colF - 0.5) * cellW + cellW * 0.5 = colF * cellW
        sink.drawGlyphPx(
            ascii: pt.ch,
            centerX: Float(pt.x * cellW),
            centerY: Float((playTopD + pt.y + 0.5) * cellH),
            color: pt.color,
            glow: 8
        )
    }
    sink.setAlpha(1.0)

    for i in 0..<f.floatTexts.count {
        let ft = f.floatTexts[i]
        let alpha = ft.maxLife > 0 ? max(0.0, min(1.0, ft.life / ft.maxLife)) : 0.0
        sink.setAlpha(Float(alpha))
        drawStrFloat(sink, cellW: cellW, cellH: cellH, ft.text, colF: ft.x, rowF: playTopD + ft.y, color: ft.color, glow: 10, centered: true)
    }
    sink.setAlpha(1.0)

    // 6b. Pointer target crosshair + tether & touch guide reticle (flushed BEFORE banners/overlays/flash)
    if f.pointerActive && (sim.state == .playing || sim.state == .freeSky) {
        let lagDist = hypot(f.pointerTargetX - turtleX, f.pointerTargetY - turtleY)
        if lagDist > 1.25 {
            let leadAlpha = Float(min(0.42, (lagDist - 1.25) * 0.14))
            let tgtPxX = Float(f.pointerTargetX * cellW + halfW)
            let tgtPxY = Float((playTopD + f.pointerTargetY) * cellH + halfH)
            let arm = Float(max(4.0, min(9.0, cellH * 0.45)))
            let lw = Float(max(1.0, cellH * 0.08))
            sink.drawDashedLine(x0: shipPxX, y0: shipPxY, x1: tgtPxX, y1: tgtPxY, dashPx: 3, gapPx: 4, color: p.accent, alpha: leadAlpha * 0.6, lineWidth: lw)
            sink.drawLine(x0: tgtPxX - arm, y0: tgtPxY, x1: tgtPxX + arm, y1: tgtPxY, color: p.accent, alpha: leadAlpha, lineWidth: lw)
            sink.drawLine(x0: tgtPxX, y0: tgtPxY - arm, x1: tgtPxX, y1: tgtPxY + arm, color: p.accent, alpha: leadAlpha, lineWidth: lw)
        }
    }

    if f.touchVisualAlpha > 0.02 && f.isTouchInput && (sim.state == .playing || sim.state == .freeSky) {
        let fx = f.touchCurrLocalX
        let fy = f.touchCurrLocalY
        let ax = f.touchAnchorLocalX
        let ay = f.touchAnchorLocalY
        let rThumbD = max(12.0, min(24.0, cellH * 1.35))
        let minY = playTopD * cellH - rThumbD
        let maxY = SceneDrawConst.playClipBot * cellH + rThumbD
        if max(ax, fx) >= -rThumbD && min(ax, fx) <= cssW + rThumbD &&
            max(ay, fy) >= minY && min(ay, fy) <= maxY {
            let rThumb = Float(rThumbD)
            let lw = Float(max(1.0, cellH * 0.09))
            let visA = Float(f.touchVisualAlpha)
            let dax = Float(ax - sx)
            let day = Float(ay - sy)
            let dfx = Float(fx - sx)
            let dfy = Float(fy - sy)
            sink.drawCircle(cx: dax, cy: day, radius: rThumb * 0.35, segments: 16, color: p.accent, alpha: 0.18 * visA, lineWidth: lw)
            sink.drawDashedLine(x0: dax, y0: day, x1: dfx, y1: dfy, dashPx: 3, gapPx: 4, color: p.accent, alpha: 0.22 * visA, lineWidth: lw)
            sink.drawCircle(cx: dfx, cy: dfy, radius: rThumb, segments: 24, color: p.accent, alpha: 0.34 * visA, lineWidth: lw)
        }
    }

    // Painter-order boundary: flush lock-on, seeker, pointer, and touch lines BEFORE
    // banners, victory plaque, modal overlays, and screen flash.
    sink.flushLines()

    // 7. Zone banner / Free-Sky ASCII victory plaque
    if sim.state == .freeSky && f.showVictoryPlaque {
        renderFreeSkyVictoryPlaque(sink, state: state, f: f, p: p)
    } else if f.bannerTimer > 0 && sim.state == .playing {
        sink.setAlpha(Float(min(1.0, f.bannerTimer * 1.5)))
        let hasSub = !f.bannerSub.isEmpty
        let by = playTopD + 0.65
        let boxH = hasSub ? 2.15 : 1.15
        let contentW = max(f.bannerText.utf8.count, f.bannerSub.utf8.count)
        let boxW = min(SimConst.cols - 2, contentW + 4)
        let bx = Double((SimConst.cols - boxW) / 2)
        let centerCol = Double(SimConst.cols) * 0.5
        sink.fillRect(
            x: Float(bx * cellW),
            y: Float(by * cellH),
            w: Float(Double(boxW) * cellW),
            h: Float(boxH * cellH),
            color: SceneDrawConst.bgDarkBanner,
            alphaScale: 1.0
        )
        drawChar(sink, cellW: cellW, cellH: cellH, ascii: 124, col: bx, row: by + 0.08, color: p.hud, glow: 4)
        drawChar(sink, cellW: cellW, cellH: cellH, ascii: 124, col: bx + Double(boxW - 1), row: by + 0.08, color: p.hud, glow: 4)
        drawStr(sink, cellW: cellW, cellH: cellH, f.bannerText, col: centerCol, row: by + 0.08, color: p.hudBright, glow: 10, centered: true)
        if hasSub {
            drawChar(sink, cellW: cellW, cellH: cellH, ascii: 124, col: bx, row: by + 1.08, color: p.hud, glow: 4)
            drawChar(sink, cellW: cellW, cellH: cellH, ascii: 124, col: bx + Double(boxW - 1), row: by + 1.08, color: p.hud, glow: 4)
            drawStr(sink, cellW: cellW, cellH: cellH, f.bannerSub, col: centerCol, row: by + 1.08, color: p.star, glow: 6, centered: true)
        }
        sink.setAlpha(1.0)
    }

    // 8. State overlays
    if sim.state == .attract  { renderAttractOverlay(sink, state: state, f: f, p: p) }
    if sim.state == .paused   { renderPauseOverlay(sink, state: state, f: f, p: p) }
    if sim.state == .gameOver { renderGameOverOverlay(sink, state: state, f: f, p: p) }

    // 9. Screen flash (always above playfield entities, lines, and overlays)
    if f.flashTimer > 0 {
        sink.fillRect(
            x: 0,
            y: Float(playTopD * cellH),
            w: Float(cssW),
            h: Float(SceneDrawConst.playClipRows * cellH),
            color: f.flashColor,
            alphaScale: Float(min(0.28, f.flashTimer * 1.4))
        )
    }

    sink.endPlayfieldClip()

    // 10. Top & bottom HUD bars + optional ASCII Perf HUD
    renderHud(sink, state: state, f: f, p: p)
    renderPerfOverlay(sink, state: state, f: f, p: p)

    sink.endFrame(f, sx: Float(sx), sy: Float(sy))

    state.renderResult = SceneRenderResult(interpA: interpA, visualBankDir: state.visualBankDir)
    return state.renderResult
}
