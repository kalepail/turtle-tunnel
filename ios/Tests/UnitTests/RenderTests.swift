import XCTest
import Metal
import MetalKit
@testable import TerrapinTunnel

// =============================================================================
// RECORDING MOCK SINK FOR DETERMINISTIC SCENE TRAVERSAL TESTS
// =============================================================================

private final class RecordingSceneSink: SceneDrawSink {
    var beginFrameCount = 0
    var beginClipCount = 0
    var endClipCount = 0
    var endFrameCount = 0
    var flushLinesCount = 0
    var rectCount = 0
    var gradientCount = 0
    var glyphCount = 0
    var tunnelRowCount = 0
    var lineCount = 0
    var dashedLineCount = 0
    var circleCount = 0
    var lastAlpha: Float = 1.0
    var recordedAscii: [UInt8] = []

    var cellW: Float = 12
    var cellH: Float = 19

    func reset() {
        beginFrameCount = 0
        beginClipCount = 0
        endClipCount = 0
        endFrameCount = 0
        flushLinesCount = 0
        rectCount = 0
        gradientCount = 0
        glyphCount = 0
        tunnelRowCount = 0
        lineCount = 0
        dashedLineCount = 0
        circleCount = 0
        lastAlpha = 1.0
        recordedAscii.removeAll(keepingCapacity: true)
    }

    func setAlpha(_ alpha: Float) {
        lastAlpha = alpha
    }

    func drawGlyphPx(ascii: UInt8, centerX: Float, centerY: Float, color: RgbaColor, glow: Float) {
        glyphCount += 1
        recordedAscii.append(ascii)
    }

    func beginFrame(_ f: RenderFrameState, sx: Float, sy: Float) {
        cellW = Float(f.cellW)
        cellH = Float(f.cellH)
        beginFrameCount += 1
    }

    func beginPlayfieldClip(_ f: RenderFrameState, sx: Float, sy: Float) {
        beginClipCount += 1
    }

    func endPlayfieldClip() {
        endClipCount += 1
    }

    func endFrame(_ f: RenderFrameState, sx: Float, sy: Float) {
        endFrameCount += 1
    }

    func fillRect(x: Float, y: Float, w: Float, h: Float, color: RgbaColor, alphaScale: Float) {
        rectCount += 1
    }

    func fillVerticalGradient(x: Float, y: Float, w: Float, h: Float, r: Float, g: Float, b: Float, topAlpha: Float) {
        gradientCount += 1
    }

    func drawTunnelRow(_ row: TunnelRow, screenRow: Double, p: PhosphorPalette) {
        tunnelRowCount += 1
        drawTunnelRowGlyphs(
            target: self,
            row: row,
            pyCss: Float(screenRow) * cellH + cellH * 0.5,
            cellW: cellW,
            p: p
        )
    }

    func drawLine(x0: Float, y0: Float, x1: Float, y1: Float, color: RgbaColor, alpha: Float, lineWidth: Float) {
        lineCount += 1
    }

    func drawDashedLine(x0: Float, y0: Float, x1: Float, y1: Float, dashPx: Float, gapPx: Float, color: RgbaColor, alpha: Float, lineWidth: Float) {
        dashedLineCount += 1
    }

    func drawCircle(cx: Float, cy: Float, radius: Float, segments: Int, color: RgbaColor, alpha: Float, lineWidth: Float) {
        circleCount += 1
    }

    func flushLines() {
        flushLinesCount += 1
    }
}

// =============================================================================
// TERRAPIN RENDER UNIT TESTS
// =============================================================================

final class RenderTests: XCTestCase {

    // MARK: - wallChar & seekerGlyph Parity

    func testWallCharParity() {
        // Depth 0 zone-specific tables
        XCTAssertEqual(wallChar(seed: 0, depthFromEdge: 0, zone: 2), "[")
        XCTAssertEqual(wallChar(seed: 1, depthFromEdge: 0, zone: 2), "]")

        XCTAssertEqual((0..<4).map { wallChar(seed: $0, depthFromEdge: 0, zone: 3) }.joined(), "+=|O")
        XCTAssertEqual((0..<4).map { wallChar(seed: $0, depthFromEdge: 0, zone: 5) }.joined(), "/\\^*")
        XCTAssertEqual((0..<4).map { wallChar(seed: $0, depthFromEdge: 0, zone: 6) }.joined(), "~:;#")
        XCTAssertEqual((0..<4).map { wallChar(seed: $0, depthFromEdge: 0, zone: 8) }.joined(), "*%#=")
        XCTAssertEqual((0..<7).map { wallChar(seed: $0, depthFromEdge: 0, zone: 0) }.joined(), "#%][|H#")

        // Depth 1 zone-specific rules
        XCTAssertEqual((0..<3).map { wallChar(seed: $0, depthFromEdge: 1, zone: 1) }.joined(), "/##")
        XCTAssertEqual((0..<3).map { wallChar(seed: $0, depthFromEdge: 1, zone: 5) }.joined(), "/##")
        XCTAssertEqual((0..<3).map { wallChar(seed: $0, depthFromEdge: 1, zone: 3) }.joined(), "+==")
        XCTAssertEqual((0..<3).map { wallChar(seed: $0, depthFromEdge: 1, zone: 6) }.joined(), ":%%")
        XCTAssertEqual((0..<5).map { wallChar(seed: $0, depthFromEdge: 1, zone: 0) }.joined(), "#%@=#")

        // Depth 2 outer table
        XCTAssertEqual((0..<5).map { wallChar(seed: $0, depthFromEdge: 2, zone: 4) }.joined(), "%#:+#")

        // Depth >= 3 deep body rule
        XCTAssertEqual(wallChar(seed: 0, depthFromEdge: 3, zone: 0), ":") // (0 & 7) == 0
        XCTAssertEqual(wallChar(seed: 4, depthFromEdge: 3, zone: 0), "%") // (4 & 3) == 0
        XCTAssertEqual(wallChar(seed: 5, depthFromEdge: 3, zone: 0), "#")
        XCTAssertEqual(wallChar(seed: 8, depthFromEdge: 5, zone: 7), ":")
    }

    func testSeekerGlyphParity() {
        let expected = [">", "\\", "v", "/", "<", "\\", "^", "/"]
        for oct in 0..<8 {
            let ang = Double(oct) * (Double.pi / 4.0)
            XCTAssertEqual(seekerGlyph(ang), expected[oct], "Octant \(oct) mismatch")
        }
        // Negative & wrapped angles
        XCTAssertEqual(seekerGlyph(-Double.pi / 2.0), "^")
        XCTAssertEqual(seekerGlyph(-Double.pi / 4.0), "/")
        XCTAssertEqual(seekerGlyph(Double.pi * 2.0), ">")
        XCTAssertEqual(seekerGlyph(Double.pi * 2.5), "v")
    }

    // MARK: - Hit Testing (Attract SFX Row & Free Sky Victory Plaque)

    func testHitTestAttractSfx() {
        let sim = TerrapinSim(options: SimOptions(initialState: .attract))
        let canvasW = 648.0 // 54 * 12
        let canvasH = Double(SimConst.rows) * 19.0 // 42 * 19 = 798
        let cellH = canvasH / Double(SimConst.rows)
        let centerX = canvasW * 0.5
        let centerY = SceneDrawConst.attractSfxCenterRow * cellH

        // Exact center hits in both desktop and touch modes
        XCTAssertTrue(hitTestAttractSfx(
            sim: sim, hasSeenTouch: false, layoutMode: .desktop,
            localX: centerX, localY: centerY, canvasW: canvasW, canvasH: canvasH
        ))
        XCTAssertTrue(hitTestAttractSfx(
            sim: sim, hasSeenTouch: true, layoutMode: .portrait,
            localX: centerX, localY: centerY, canvasW: canvasW, canvasH: canvasH
        ))

        // Far outside misses
        XCTAssertFalse(hitTestAttractSfx(
            sim: sim, hasSeenTouch: true, layoutMode: .portrait,
            localX: 10.0, localY: centerY, canvasW: canvasW, canvasH: canvasH
        ))
        XCTAssertFalse(hitTestAttractSfx(
            sim: sim, hasSeenTouch: true, layoutMode: .portrait,
            localX: centerX, localY: 50.0, canvasW: canvasW, canvasH: canvasH
        ))

        // Non-attract states never hit
        sim.state = .playing
        XCTAssertFalse(hitTestAttractSfx(
            sim: sim, hasSeenTouch: true, layoutMode: .tablet,
            localX: centerX, localY: centerY, canvasW: canvasW, canvasH: canvasH
        ))
        sim.state = .freeSky
        XCTAssertFalse(hitTestAttractSfx(
            sim: sim, hasSeenTouch: true, layoutMode: .tablet,
            localX: centerX, localY: centerY, canvasW: canvasW, canvasH: canvasH
        ))
    }

    func testHitTestVictoryButtons() {
        let sim = TerrapinSim(options: SimOptions(initialState: .freeSky))
        let f = RenderFrameState(sim: sim)
        f.canvasCssW = 648
        f.canvasCssH = Double(SimConst.rows) * 19.0
        f.cellW = 12
        f.cellH = 19
        f.showVictoryPlaque = true

        let sink = RecordingSceneSink()
        let state = createSceneState()
        renderScene(f, sink: sink, state: state)

        XCTAssertEqual(state.victoryButtonCount, 3)

        // Hit each button at its recorded center
        for btn in state.victoryButtons {
            let midCol = (btn.col0 + btn.col1) * 0.5
            let midRow = (btn.row0 + btn.row1) * 0.5
            let lx = (midCol / Double(SimConst.cols)) * f.canvasCssW
            let ly = (midRow / Double(SimConst.rows)) * f.canvasCssH
            let hit = hitTestVictoryButtons(
                sim: sim,
                state: state,
                canvasW: f.canvasCssW,
                canvasH: f.canvasCssH,
                showVictoryPlaque: true,
                hasSeenTouch: false,
                localX: lx,
                localY: ly
            )
            XCTAssertEqual(hit, btn.id, "Expected hit on \(btn.id)")
        }

        // Touch padding expands vertical hit tolerance by 0.65 rows
        let restartBtn = state.victoryButtons[0]
        let padRow = restartBtn.row1 + 0.40
        let padX = ((restartBtn.col0 + restartBtn.col1) * 0.5 / Double(SimConst.cols)) * f.canvasCssW
        let padY = (padRow / Double(SimConst.rows)) * f.canvasCssH
        XCTAssertNil(hitTestVictoryButtons(
            sim: sim, state: state, canvasW: f.canvasCssW, canvasH: f.canvasCssH,
            showVictoryPlaque: true, hasSeenTouch: false, localX: padX, localY: padY
        ))
        XCTAssertEqual(hitTestVictoryButtons(
            sim: sim, state: state, canvasW: f.canvasCssW, canvasH: f.canvasCssH,
            showVictoryPlaque: true, hasSeenTouch: true, localX: padX, localY: padY
        ), .restart)

        // When plaque is hidden, bottom-right [ SHOW BANNER ] hits .show
        let showX = ((Double(SimConst.cols) - 6.0) / Double(SimConst.cols)) * f.canvasCssW
        let showY = ((Double(SimConst.playBot) + 0.65) / Double(SimConst.rows)) * f.canvasCssH
        XCTAssertEqual(hitTestVictoryButtons(
            sim: sim, state: state, canvasW: f.canvasCssW, canvasH: f.canvasCssH,
            showVictoryPlaque: false, hasSeenTouch: true, localX: showX, localY: showY
        ), .show)

        // Center screen with hidden plaque returns nil
        XCTAssertNil(hitTestVictoryButtons(
            sim: sim, state: state, canvasW: f.canvasCssW, canvasH: f.canvasCssH,
            showVictoryPlaque: false, hasSeenTouch: true, localX: f.canvasCssW * 0.5, localY: f.canvasCssH * 0.5
        ))

        // Non-freeSky state returns nil
        sim.state = .playing
        XCTAssertNil(hitTestVictoryButtons(
            sim: sim, state: state, canvasW: f.canvasCssW, canvasH: f.canvasCssH,
            showVictoryPlaque: false, hasSeenTouch: true, localX: showX, localY: showY
        ))
    }

    // MARK: - Glyph Atlas Baking, Orientation & Metrics

    func testGlyphFontSizeCalibration() {
        let phoneSize = GlyphAtlasMetal.computeGlyphFontSize(cellW: 7.0, cellH: 12.0)
        let ipadSize = GlyphAtlasMetal.computeGlyphFontSize(cellW: 14.0, cellH: 22.0)
        let tinySize = GlyphAtlasMetal.computeGlyphFontSize(cellW: 2.0, cellH: 3.0)

        XCTAssertGreaterThanOrEqual(phoneSize, 5.5)
        XCTAssertGreaterThan(ipadSize, phoneSize)
        XCTAssertEqual(tinySize, 5.5, accuracy: 0.001)
    }

    func testGlyphAtlasBakePixelsChannelsAndOrientation() {
        let fontSize = GlyphAtlasMetal.computeGlyphFontSize(cellW: 12, cellH: 19)
        let (rgba, m) = GlyphAtlasMetal.bakePixels(
            cellW: 12,
            cellH: 19,
            dpr: 2.0,
            fontSize: fontSize,
            glowScale: 1.0
        )

        XCTAssertEqual(m.atlasW, GlyphAtlasMetal.atlasCols * m.slotPxW)
        XCTAssertEqual(m.atlasH, GlyphAtlasMetal.atlasRows * m.slotPxH)
        XCTAssertEqual(rgba.count, m.atlasW * m.atlasH * 4)
        XCTAssertLessThan(m.tightDrawW, m.glyphDrawW, "Tight glow-0 quad must be smaller than padded bloom quad")
        XCTAssertLessThan(m.tightDrawH, m.glyphDrawH)

        // Slot 0 must be solid white tile (R=255, G=0, B=0, A=255)
        XCTAssertEqual(rgba[0], 255)
        XCTAssertEqual(rgba[1], 0)
        XCTAssertEqual(rgba[2], 0)
        XCTAssertEqual(rgba[3], 255)

        // Helper to count non-zero channel pixels and vertical center-of-mass for a glyph slot
        func inspectSlot(ascii: Int) -> (rCount: Int, gCount: Int, bCount: Int, rMeanY: Double) {
            let slot = ascii - 32
            let sCol = slot % GlyphAtlasMetal.atlasCols
            let sRow = slot / GlyphAtlasMetal.atlasCols
            let ox = sCol * m.slotPxW
            let oy = sRow * m.slotPxH
            var rCount = 0
            var gCount = 0
            var bCount = 0
            var ySum = 0.0
            var wSum = 0.0
            for ly in 0..<m.slotPxH {
                for lx in 0..<m.slotPxW {
                    let idx = ((oy + ly) * m.atlasW + (ox + lx)) * 4
                    let r = rgba[idx]
                    let g = rgba[idx + 1]
                    let b = rgba[idx + 2]
                    if r > 0 {
                        rCount += 1
                        ySum += Double(ly) * Double(r)
                        wSum += Double(r)
                    }
                    if g > 0 { gCount += 1 }
                    if b > 0 { bCount += 1 }
                }
            }
            return (rCount, gCount, bCount, wSum > 0 ? ySum / wSum : -1)
        }

        // '#' should have crisp R, wider G halo, and even wider B bloom
        let hashStats = inspectSlot(ascii: 35)
        XCTAssertGreaterThan(hashStats.rCount, 10)
        XCTAssertGreaterThan(hashStats.gCount, hashStats.rCount, "Halo G channel must be wider than crisp R core")
        XCTAssertGreaterThan(hashStats.bCount, hashStats.gCount, "Wide bloom B channel must be wider than G halo")

        // Orientation check: '^' (94) must be in upper half (smaller row Y) than '_' (95) in Metal top-down UVs
        let caretStats = inspectSlot(ascii: 94)
        let underStats = inspectSlot(ascii: 95)
        XCTAssertGreaterThan(caretStats.rCount, 0)
        XCTAssertGreaterThan(underStats.rCount, 0)
        XCTAssertLessThan(
            caretStats.rMeanY,
            underStats.rMeanY,
            "Glyph '^' (meanY=\(caretStats.rMeanY)) must be above '_' (meanY=\(underStats.rMeanY)) in top-down atlas memory"
        )
    }

    // MARK: - Zero-Crash SceneDraw Traversal Across All States & Entities

    func testSceneDrawTraversalAllGameStatesAndEntities() {
        let sink = RecordingSceneSink()
        let state = createSceneState()

        let statesToTest: [GameState] = [.attract, .playing, .paused, .crashing, .gameOver, .freeSky]
        for gs in statesToTest {
            for palette in Palettes.modes {
                let sim = makePopulatedSim(state: gs)
                let f = makePopulatedFrameState(sim: sim, palette: palette)
                sink.reset()
                resetSceneState(state)

                let res = renderScene(f, sink: sink, state: state)

                XCTAssertEqual(sink.beginFrameCount, 1, "State \(gs) palette \(palette.id)")
                XCTAssertEqual(sink.beginClipCount, 1)
                XCTAssertEqual(sink.endClipCount, 1)
                XCTAssertEqual(sink.endFrameCount, 1)
                XCTAssertEqual(sink.flushLinesCount, 1)
                XCTAssertGreaterThan(sink.glyphCount, 20, "State \(gs) must emit HUD & scene glyphs")
                XCTAssertGreaterThanOrEqual(res.interpA, 0.0)
                XCTAssertLessThanOrEqual(res.interpA, 1.0)
            }
        }
    }

    func testSceneDrawAllBiomesAndTurtleModes() {
        let sink = RecordingSceneSink()
        let state = createSceneState()

        for z in 0..<9 {
            let sim = makePopulatedSim(state: .playing)
            sim.zoneIdx = z
            for i in 0..<sim.tunnelRows.count {
                sim.tunnelRows[i].zone = z
                sim.tunnelRows[i].forkLeft = (i % 6 == 0) ? 24 : 0
                sim.tunnelRows[i].forkRight = (i % 6 == 0) ? 29 : 0
            }
            // Test banking hysteresis left -> neutral -> right
            sim.turtle.bank = (z % 3 == 0) ? -0.8 : ((z % 3 == 1) ? 0.8 : 0.0)
            sim.turtle.turboTimer = (z == 4) ? 2.5 : 0.0
            sim.turtle.shield = (z % 2 == 0)
            sim.turtle.magnetTimer = (z % 2 == 1) ? 3.0 : 0.0
            sim.turtle.chronoTimer = (z == 7) ? 4.0 : 0.0
            sim.turtle.doubleTimer = (z == 8) ? 5.0 : 0.0

            let f = makePopulatedFrameState(sim: sim, palette: Palettes.rgb)
            f.perfOverlay.visible = true
            sink.reset()

            renderScene(f, sink: sink, state: state)
            XCTAssertGreaterThan(sink.tunnelRowCount, 0, "Zone \(z) should draw tunnel rows")
            XCTAssertGreaterThan(sink.glyphCount, 100, "Zone \(z) should draw walls + entities + HUD")
        }
    }

    // MARK: - Metal Device Atlas, Uniform Layouts, Offscreen Render & Dynamic Growth

    func testMetalStructLayoutsMatchMSL() {
        XCTAssertEqual(MemoryLayout<GlyphInstance>.stride, 48)
        XCTAssertEqual(MemoryLayout<GlyphUniforms>.stride, 48)
        XCTAssertEqual(MemoryLayout<LineVertex>.stride, 32)
        XCTAssertEqual(MemoryLayout<LineUniforms>.stride, 16)
        XCTAssertEqual(MemoryLayout<CrtUniforms>.stride, 48)
    }

    func testMetalRendererAtlasBakingAndOffscreenRender() throws {
        guard let device = MTLCreateSystemDefaultDevice() else {
            throw XCTSkip("No Metal device available in this test environment")
        }
        let renderer = try XCTUnwrap(MetalRenderer(device: device, pixelFormat: .bgra8Unorm))

        // Atlas caches cleanly and does not rebake when metrics are unchanged
        let sim = makePopulatedSim(state: .playing)
        let f = makePopulatedFrameState(sim: sim, palette: Palettes.rgb)
        XCTAssertTrue(renderer.syncAtlas(for: f))
        XCTAssertEqual(renderer.atlas.bakeCount, 1)
        XCTAssertNotNil(renderer.atlas.texture)
        XCTAssertFalse(renderer.syncAtlas(for: f), "Repeated sync with identical metrics must be a zero-alloc no-op")
        XCTAssertEqual(renderer.atlas.bakeCount, 1)

        // Create offscreen render target matching 2x DPR
        let texDesc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: Int(f.canvasCssW * f.dpr),
            height: Int(f.canvasCssH * f.dpr),
            mipmapped: false
        )
        texDesc.usage = [.renderTarget, .shaderRead]
        texDesc.storageMode = .shared
        let targetTex = try XCTUnwrap(device.makeTexture(descriptor: texDesc))

        // Render all 6 GameStates through the real Metal pipeline (with CRT post-pass ON & OFF)
        for (idx, gs) in [GameState.attract, .playing, .paused, .crashing, .gameOver, .freeSky].enumerated() {
            let s = makePopulatedSim(state: gs)
            let frame = makePopulatedFrameState(sim: s, palette: Palettes.modes[idx % Palettes.modes.count])
            frame.crtEffectsOn = (idx % 2 == 0)
            frame.reduceMotion = (idx == 0)
            frame.perfOverlay.visible = (gs == .playing)

            renderer.renderOffscreen(frame: frame, targetTexture: targetTex, waitUntilCompleted: true)
            let stats = renderer.getStats()
            XCTAssertEqual(stats.backend, "metal")
            XCTAssertGreaterThan(stats.lastFrameInstances, 20, "Metal frame for \(gs) must render instances")
            XCTAssertGreaterThan(stats.lastFrameBatchFlushes, 0)
        }

        // Verify zero atlas rebakes occurred during those 6 renders (all share same metrics)
        XCTAssertEqual(renderer.atlas.bakeCount, 1)

        // Verify dynamic buffer growth handles > 4096 instances & > 1024 line verts safely
        let stressSim = makePopulatedSim(state: .playing)
        let stressFrame = makePopulatedFrameState(sim: stressSim, palette: Palettes.rgb)
        for i in 0..<5000 {
            stressFrame.particles.append(Particle(
                x: Double(i % 50) + 2.0,
                y: Double((i / 50) % 30) + 1.0,
                vx: 0,
                vy: 0,
                ch: 42, // '*'
                color: Palettes.rgb.star,
                life: 0.5,
                maxLife: 1.0
            ))
        }
        // Add many locking missile pods to force > 1024 line verts
        for i in 0..<25 {
            stressSim.obstacles.append(Obstacle(
                id: UInt64(9000 + i),
                type: .missilePod,
                x: 10.0 + Double(i),
                y: 4.0 + Double(i % 10),
                side: -1,
                armed: true,
                launched: false
            ))
        }
        renderer.renderOffscreen(frame: stressFrame, targetTexture: targetTex, waitUntilCompleted: true)
        let stressStats = renderer.getStats()
        XCTAssertGreaterThan(stressStats.lastFrameInstances, MetalRenderer.initialInstanceCapacity)
        XCTAssertGreaterThan(stressStats.instanceCapacity, MetalRenderer.initialInstanceCapacity)
        XCTAssertGreaterThan(stressStats.overflowFlushes, 0)

        renderer.destroy()
    }

    // MARK: - Test Fixtures

    private func makePopulatedSim(state: GameState) -> TerrapinSim {
        let sim = TerrapinSim(options: SimOptions(seed: "TERRAPIN-01", initialState: state))
        sim.globalTime = 4.2
        sim.score = 12345
        sim.distance = (state == .freeSky) ? SimConst.summitAltitude : 1480
        sim.zoneIdx = (state == .freeSky) ? 8 : 3
        sim.combo = 12
        sim.comboTimer = 2.4
        sim.maxCombo = 18
        sim.gemsCollected = 7
        sim.nearMissCount = 4
        sim.missilesBaited = 2
        sim.crashCause = "IMPALED ON STALACTITE"
        sim.skyTime = 28.0
        sim.activeCurrentKind = .water
        sim.lastDriftX = 4.5
        sim.lastDriftY = 0.0

        sim.turtle.x = 27.0
        sim.turtle.y = 22.0
        sim.turtle.bank = 0.45
        sim.turtle.shield = true
        sim.turtle.magnetTimer = 4.0

        sim.collectibles = [
            Collectible(id: 1, type: .star, x: 20, y: 10, pulse: 0.5),
            Collectible(id: 2, type: .gem, x: 24, y: 11, pulse: 1.5),
            Collectible(id: 3, type: .relic, x: 28, y: 12, pulse: 2.5),
            Collectible(id: 4, type: .shield, x: 30, y: 13, pulse: 0.2),
            Collectible(id: 5, type: .magnet, x: 32, y: 14, pulse: 0.8),
            Collectible(id: 6, type: .turbo, x: 34, y: 15, pulse: 1.2),
            Collectible(id: 7, type: .chrono, x: 36, y: 16, pulse: 2.1),
            Collectible(id: 8, type: .double, x: 38, y: 17, pulse: 3.0),
        ]

        sim.obstacles = [
            Obstacle(id: 101, type: .spike, x: 10, y: 6, w: 5, side: -1),
            Obstacle(id: 102, type: .rock, x: 26, y: 8, w: 5, h: 3),
            Obstacle(id: 103, type: .drone, x: 30, y: 10, w: 5),
            Obstacle(id: 104, type: .turret, x: 9, y: 12, side: -1, charge: 0.8, fireInterval: 1.2, shotsLeft: 2),
            Obstacle(id: 105, type: .missilePod, x: 43, y: 14, side: 1, armed: true, launched: false),
            Obstacle(id: 106, type: .sweepLaser, x: 10, y: 16, side: -1, phase: 0.5, baseAngle: 0.0, amp: 0.6, omega: 1.2, len: 12),
            Obstacle(id: 107, type: .laser, x: 25, y: 18, left: 8, right: 44, phase: 1.5, period: SimConst.laserPeriod),
            Obstacle(id: 108, type: .laser, x: 25, y: 20, left: 8, right: 44, phase: 0.9, period: SimConst.laserPeriod),
        ]

        sim.projectiles = [
            Projectile(id: 201, type: .bolt, x: 18, y: 12, vx: 22),
            Projectile(id: 202, type: .seeker, x: 33, y: 18, ang: 2.1, fuel: 3.5),
            Projectile(id: 203, type: .seeker, x: 22, y: 26, ang: -0.7, fuel: 0.5),
        ]

        sim.currents = [
            Current(id: 301, kind: .water, y: 15, h: 6, fx: 6, fy: 0, phase: 1.2),
            Current(id: 302, kind: .thermal, y: 25, h: 5, fx: 0, fy: -5, phase: 2.4),
        ]

        return sim
    }

    private func makePopulatedFrameState(sim: TerrapinSim, palette: PhosphorPalette) -> RenderFrameState {
        let f = RenderFrameState(sim: sim)
        f.palette = palette
        f.canvasCssW = 648
        f.canvasCssH = Double(SimConst.rows) * 19.0
        f.cellW = 12
        f.cellH = 19
        f.dpr = 2.0
        f.glyphFontSize = GlyphAtlasMetal.computeGlyphFontSize(cellW: 12, cellH: 19)
        f.glowScale = GlyphAtlasMetal.computeGlowScale(cellH: 19)
        f.alpha = 0.5
        f.shakeAmp = 4.0
        f.shakeTimer = 0.2
        f.flashColor = palette.white
        f.flashTimer = 0.1
        f.bannerText = "ZONE 9: SOLAR CORONA"
        f.bannerSub = "FINAL BREACH // 420m TO BIG SKY"
        f.bannerTimer = 1.5
        f.showVictoryPlaque = (sim.state == .freeSky)
        f.highScores = [
            HighScoreEntry(name: "TYL", score: 54321, depth: 3780, seed: "TERRAPIN-01"),
            HighScoreEntry(name: "AAA", score: 12000, depth: 1800, seed: "TERRAPIN-02"),
        ]
        f.pointerActive = true
        f.pointerTargetX = 35.0
        f.pointerTargetY = 18.0
        f.touchVisualAlpha = 0.8
        f.isTouchInput = true
        f.touchAnchorLocalX = 280
        f.touchAnchorLocalY = 420
        f.touchCurrLocalX = 340
        f.touchCurrLocalY = 390
        f.bgDust = [BgDust(x: 15, y: 8, speed: 4, ch: 46)]
        f.skyClouds = [SkyCloud(x: 20, y: 10, speed: 3, alpha: 0.4, art: [" .--.", "(    )", " `--'"])]
        f.spaceStars = [SpaceStar(x: 30, y: 12, speed: 2, phase: 1.0, ch: 42)]
        f.spaceLandmarks = [SpaceLandmark(x: 40, y: 14, speed: 1, alpha: 0.5, art: [" /\\ ", "/__\\"])]
        f.particles = [Particle(x: 27, y: 23, vx: 1, vy: 2, ch: 42, color: palette.exhaust, life: 0.3, maxLife: 0.6)]
        f.floatTexts = [FloatText(x: 27, y: 19, text: "+300 RELIC", color: palette.relic, life: 0.5, maxLife: 1.0)]
        f.perfOverlay = RenderPerfOverlayData(
            visible: false,
            fps: 120.0,
            frameDtAvgMs: 8.3,
            frameDtP95Ms: 9.1,
            renderMsP95: 1.2,
            slow20Count: 0,
            instanceCount: 842
        )
        return f
    }

    @MainActor
    func testManualMTKViewDrawAcquiresFreshDrawablePerFrameAndRoutesThroughDelegate() throws {
        guard let device = MTLCreateSystemDefaultDevice() else {
            throw XCTSkip("No Metal device available")
        }

        // Verify GameCoordinator configures MTKView for explicit view.draw() -> draw(in:) rendering
        let coord = GameCoordinator()
        let coordView = MTKView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), device: device)
        coordView.drawableSize = CGSize(width: 640, height: 960)
        coord.attachMetalView(coordView)
        XCTAssertTrue(coordView.isPaused)
        XCTAssertFalse(coordView.enableSetNeedsDisplay)
        XCTAssertFalse(coordView.autoResizeDrawable)
        XCTAssertTrue(coordView.delegate === coord)

        // Calling draw() must actually invoke GameCoordinator.draw(in:) and render instances
        coordView.draw()
        let statsAfterFirst = coord.renderer?.getStats()
        XCTAssertGreaterThan(statsAfterFirst?.lastFrameInstances ?? 0, 100, "MTKView.draw() must execute GameCoordinator.draw(in:)")

        // Verify MTKView releases its cached _currentDrawable between explicit view.draw() calls
        final class DrawableCaptureDelegate: NSObject, MTKViewDelegate {
            var retainedDrawables: [CAMetalDrawable] = []
            func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}
            func draw(in view: MTKView) {
                if let drawable = view.currentDrawable {
                    retainedDrawables.append(drawable)
                }
            }
        }
        let probeView = MTKView(frame: CGRect(x: 0, y: 0, width: 128, height: 128), device: device)
        probeView.isPaused = true
        probeView.enableSetNeedsDisplay = false
        probeView.drawableSize = CGSize(width: 128, height: 128)
        let probeDelegate = DrawableCaptureDelegate()
        probeView.delegate = probeDelegate

        probeView.draw()
        probeView.draw()
        XCTAssertEqual(probeDelegate.retainedDrawables.count, 2)
        XCTAssertFalse(
            probeDelegate.retainedDrawables[0] === probeDelegate.retainedDrawables[1],
            "Consecutive MTKView.draw() calls must acquire distinct CAMetalDrawable instances to prevent Apple Silicon IOFence deadlocks"
        )
    }

    // MARK: - Narrow 0.485 Portrait Aspect Ratio & 2.5x DPR Glyph Atlas Parity

    func testNarrowPortrait0485AtlasAtDpr25And30() {
        // Tall iPhone portrait with 42 rows reclaims height down to 0.465 cell aspect ratio (e.g. 402pt / 54 cols = 7.444pt cellW)
        let cellW = 402.0 / Double(SimConst.cols)
        let cellH = cellW / 0.465
        let fontSize = GlyphAtlasMetal.computeGlyphFontSize(cellW: cellW, cellH: cellH)
        XCTAssertGreaterThan(fontSize, 8.0, "0.465 portrait font size should stay crisp and width-bound")
        XCTAssertLessThan(fontSize, cellH * 0.90, "0.465 portrait font size must stay comfortably inside cellH")

        for dpr in [2.5, 3.0] {
            let (rgba, m) = GlyphAtlasMetal.bakePixels(
                cellW: cellW,
                cellH: cellH,
                dpr: dpr,
                fontSize: fontSize,
                glowScale: 1.0
            )
            XCTAssertEqual(rgba.count, m.atlasW * m.atlasH * 4)
            XCTAssertLessThan(m.tightDrawW, m.glyphDrawW)
            XCTAssertLessThan(m.tightDrawH, m.glyphDrawH)

            // Verify representative wide & tall ASCII glyphs ('#', 'W', 'M', '@') bake non-empty crisp + bloom channels
            for ch in [35, 87, 77, 64] {
                let slot = ch - 32
                let sCol = slot % GlyphAtlasMetal.atlasCols
                let sRow = slot / GlyphAtlasMetal.atlasCols
                let ox = sCol * m.slotPxW
                let oy = sRow * m.slotPxH
                var rCount = 0
                var gCount = 0
                var bCount = 0
                for y in 0..<m.slotPxH {
                    for x in 0..<m.slotPxW {
                        let idx = ((oy + y) * m.atlasW + (ox + x)) * 4
                        if rgba[idx] > 0 { rCount += 1 }
                        if rgba[idx + 1] > 0 { gCount += 1 }
                        if rgba[idx + 2] > 0 { bCount += 1 }
                    }
                }
                XCTAssertGreaterThan(rCount, 12, "Glyph \(ch) at 0.485 / dpr \(dpr) missing crisp channel")
                XCTAssertGreaterThan(gCount, rCount, "Glyph \(ch) at 0.485 / dpr \(dpr) missing inner bloom")
                XCTAssertGreaterThan(bCount, gCount, "Glyph \(ch) at 0.485 / dpr \(dpr) missing outer bloom")
            }
        }
    }

    // MARK: - Frameless Layout Mode, Occlusion & Fold Math Parity

    func testCabinetLayoutModeClassificationAcrossDevices() {
        // Standard phones & iPhone Duo Outer Portrait
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 402, height: 874), .portrait)
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 390, height: 844), .portrait)
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 466, height: 678), .portrait)

        // Short landscape phones & Duo Outer Landscape
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 874, height: 402), .landscape)
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 678, height: 466), .landscape)

        // iPhone Duo Flat Inner (669x951 & 951x669) & iPad MUST get full 6-button .tablet bezel
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 669, height: 951), .tablet)
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 951, height: 669), .tablet)
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 834, height: 1194), .tablet)
        XCTAssertEqual(CabinetLayoutMath.classifyLayoutMode(width: 1194, height: 834), .tablet)
    }

    func testTopBandOcclusionFullWidthVsCornerCutouts() {
        // 1. iOS 27.2 iPhone 18 Pro full-width Dynamic Island / Live Activity band (0,0,402,54)
        // Must NEVER inflate horizontal rightClear (which previously pushed SYS/Pause to x=-56/-106!)
        let phone18 = CabinetLayoutMath.resolveTopBandOcclusions(
            occlusions: [CGRect(x: 0, y: 0, width: 402, height: 54)],
            paneWidth: 402,
            maxMinY: 96,
            baseLeftPad: 12,
            baseRightPad: 12
        )
        XCTAssertEqual(phone18.fullWidthMaxY, 54, accuracy: 0.001)
        XCTAssertEqual(phone18.cornerMaxY, 0, accuracy: 0.001)
        XCTAssertEqual(phone18.leftClear, 12, accuracy: 0.001)
        XCTAssertEqual(phone18.rightClear, 12, accuracy: 0.001)

        // 2. iOS 27.2 iPhone Duo Outer trailing punch-hole camera (382,0,84,82) on W=466
        // Must clear horizontally on the right (466 - 382 + 8 = 92pt) and keep fullWidthMaxY = 0
        let duoOuter = CabinetLayoutMath.resolveTopBandOcclusions(
            occlusions: [CGRect(x: 382, y: 0, width: 84, height: 82)],
            paneWidth: 466,
            maxMinY: 96,
            baseLeftPad: 12,
            baseRightPad: 22
        )
        XCTAssertEqual(duoOuter.fullWidthMaxY, 0, accuracy: 0.001)
        XCTAssertEqual(duoOuter.cornerMaxY, 82, accuracy: 0.001)
        XCTAssertEqual(duoOuter.leftClear, 12, accuracy: 0.001)
        XCTAssertEqual(duoOuter.rightClear, 92, accuracy: 0.001)

        // 3. iPadOS 27.2 Windowed Apps full-width top bar (0,0,834,32)
        let ipadWin = CabinetLayoutMath.resolveTopBandOcclusions(
            occlusions: [CGRect(x: 0, y: 0, width: 834, height: 32)],
            paneWidth: 834,
            maxMinY: 84,
            baseLeftPad: 14,
            baseRightPad: 14
        )
        XCTAssertEqual(ipadWin.fullWidthMaxY, 32, accuracy: 0.001)
        XCTAssertEqual(ipadWin.leftClear, 14, accuracy: 0.001)
        XCTAssertEqual(ipadWin.rightClear, 14, accuracy: 0.001)

        // 4. Book pose right pane with full-width top band (0,0,951,32) — must stay vertical, NEVER clip buttons!
        let bookRight = CabinetLayoutMath.resolveTopBandOcclusions(
            occlusions: [CGRect(x: 0, y: 0, width: 951, height: 32)],
            paneMinX: 481,
            paneWidth: 470,
            maxMinY: 60,
            baseLeftPad: 12,
            baseRightPad: 24
        )
        XCTAssertEqual(bookRight.fullWidthMaxY, 32, accuracy: 0.001)
        XCTAssertEqual(bookRight.leftClear, 12, accuracy: 0.001)
        XCTAssertEqual(bookRight.rightClear, 24, accuracy: 0.001)

        // 5. Hypothetical centered island cutout < 60% width ((138,11,126,37) on W=402)
        // Must route vertically (fullWidthMaxY = 48) and NEVER shrink rightClear onto the badge
        let centeredCutout = CabinetLayoutMath.resolveTopBandOcclusions(
            occlusions: [CGRect(x: 138, y: 11, width: 126, height: 37)],
            paneWidth: 402,
            maxMinY: 96,
            baseLeftPad: 12,
            baseRightPad: 12
        )
        XCTAssertEqual(centeredCutout.fullWidthMaxY, 48, accuracy: 0.001)
        XCTAssertEqual(centeredCutout.leftClear, 12, accuracy: 0.001)
        XCTAssertEqual(centeredCutout.rightClear, 12, accuracy: 0.001)
    }

    func testFoldSplitValidityGuards() {
        // Valid Tabletop (horizontal hinge)
        XCTAssertTrue(CabinetLayoutMath.hasValidFoldSplit(
            division: CGRect(x: 0, y: 470, width: 951, height: 11),
            width: 951,
            height: 951
        ))
        // Valid Book (vertical hinge)
        XCTAssertTrue(CabinetLayoutMath.hasValidFoldSplit(
            division: CGRect(x: 470, y: 0, width: 11, height: 951),
            width: 951,
            height: 951
        ))
        // Partial Tabletop with 160pt upper pane cannot fit 48pt top bar + 152pt CRT without crossing hinge
        XCTAssertFalse(CabinetLayoutMath.hasValidFoldSplit(
            division: CGRect(x: 0, y: 160, width: 951, height: 11),
            width: 951,
            height: 669,
            safeTop: 0
        ))
        // Partial Book fold (left=120pt < 170pt) rejects split cleanly
        XCTAssertFalse(CabinetLayoutMath.hasValidFoldSplit(
            division: CGRect(x: 120, y: 0, width: 24, height: 669),
            width: 500,
            height: 669
        ))
        // Invalid tiny side pane (right pane too small: 90 < 150)
        XCTAssertFalse(CabinetLayoutMath.hasValidFoldSplit(
            division: CGRect(x: 300, y: 0, width: 10, height: 900),
            width: 400,
            height: 900
        ))
    }

    func testFoldedModalKeyboardIntersection() {
        // Book pose right pane with keyboard reducing visible height to 560pt -> stays on right pane above keyboard
        let bookPane = CGRect(x: 481, y: 0, width: 470, height: 951)
        XCTAssertEqual(
            CabinetLayoutMath.resolveFoldedModalRect(paneRect: bookPane, visibleSize: CGSize(width: 951, height: 560)),
            CGRect(x: 481, y: 0, width: 470, height: 560)
        )

        // Tabletop lower pane covered by software keyboard (visibleSize height 440 < pane minY 481)
        // -> lifts cleanly into unobstructed full visible area above keyboard
        let tabletopLower = CGRect(x: 0, y: 481, width: 951, height: 470)
        XCTAssertEqual(
            CabinetLayoutMath.resolveFoldedModalRect(paneRect: tabletopLower, visibleSize: CGSize(width: 951, height: 440)),
            CGRect(x: 0, y: 0, width: 951, height: 440)
        )
    }

    @MainActor
    func testQueuedFlatFoldedFlatLayoutReversalConvergesToLatestModalRect() {
        let coord = GameCoordinator()
        let flatCanvas = CGRect(x: 0, y: 50, width: 648, height: 722)
        let foldedModal = CGRect(x: 0, y: 481, width: 951, height: 470)

        // Simulate flat -> folded -> flat before main queue drains
        coord.updateViewportMetrics(
            cssW: 648, cssH: 722, dpr: 2, layoutMode: .tablet, touchDeckVisible: false,
            canvasFrameInStage: flatCanvas, touchDeckFrameInStage: .zero, modalHostRect: .zero
        )
        coord.updateViewportMetrics(
            cssW: 400, cssH: 380, dpr: 2, layoutMode: .tablet, touchDeckVisible: true,
            canvasFrameInStage: CGRect(x: 200, y: 50, width: 400, height: 380),
            touchDeckFrameInStage: foldedModal, modalHostRect: foldedModal
        )
        coord.updateViewportMetrics(
            cssW: 648, cssH: 722, dpr: 2, layoutMode: .tablet, touchDeckVisible: false,
            canvasFrameInStage: flatCanvas, touchDeckFrameInStage: .zero, modalHostRect: .zero
        )

        // Drain the main queue and verify obsolete foldedModal is NEVER published
        let exp = expectation(description: "Drain main queue")
        DispatchQueue.main.async { exp.fulfill() }
        wait(for: [exp], timeout: 2.0)

        XCTAssertEqual(coord.chrome.modalHostRect, .zero, "Stale folded modalHostRect must not overwrite final flat state")
        XCTAssertEqual(coord.chrome.layoutMode, .tablet)
        XCTAssertFalse(coord.chrome.touchDeckVisible)
    }

    func testCrossBoundaryTouchReticleVisibility() {
        let sim = TerrapinSim(options: SimOptions(seed: "TERRAPIN-01", initialState: .playing, emitEvents: false))
        let f = RenderFrameState(sim: sim)
        f.canvasCssW = 400
        f.canvasCssH = 672
        f.cellW = 400.0 / Double(SimConst.cols)
        f.cellH = 672.0 / Double(SimConst.rows)
        f.isTouchInput = true
        f.touchVisualAlpha = 1.0
        f.pointerActive = false

        let sink = RecordingSceneSink()
        let state = createSceneState()

        // 1. Both anchor and finger below CRT (inside thumbpad) -> zero CRT reticle draws
        f.touchAnchorLocalX = 200
        f.touchAnchorLocalY = 720
        f.touchCurrLocalX = 230
        f.touchCurrLocalY = 740
        _ = renderScene(f, sink: sink, state: state)
        XCTAssertEqual(sink.circleCount, 0)
        XCTAssertEqual(sink.dashedLineCount, 0)

        // 2. Start inside CRT, drag down into thumbpad -> CRT still draws anchor + dashed tether
        sink.reset()
        f.touchAnchorLocalX = 200
        f.touchAnchorLocalY = 300
        f.touchCurrLocalX = 210
        f.touchCurrLocalY = 740
        _ = renderScene(f, sink: sink, state: state)
        XCTAssertEqual(sink.circleCount, 2)
        XCTAssertEqual(sink.dashedLineCount, 1)

        // 3. Start inside thumbpad, drag up into CRT -> CRT draws incoming dashed tether + finger ring
        sink.reset()
        f.touchAnchorLocalX = 200
        f.touchAnchorLocalY = 740
        f.touchCurrLocalX = 210
        f.touchCurrLocalY = 300
        _ = renderScene(f, sink: sink, state: state)
        XCTAssertEqual(sink.circleCount, 2)
        XCTAssertEqual(sink.dashedLineCount, 1)
    }
}
