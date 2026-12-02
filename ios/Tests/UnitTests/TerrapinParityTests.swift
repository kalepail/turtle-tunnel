import XCTest
@testable import TerrapinTunnel

// =============================================================================
// TERRAPIN TUNNEL — CROSS-LANGUAGE DETERMINISM & SOLVER PARITY TEST SUITE
// Verifies bit-for-bit PRNG, < 1e-9 IEEE-754 simulation state parity across
// keyboard/pointer traces and full 13,194-tick 0m->3,780m summit replay,
// plus live SkilledSolver / HumanAutopilot summit clears and SeedBank integrity.
// =============================================================================

private struct ParityPayload: Decodable {
    let version: Int
    let sourceCommit: String
    let fixedDt: Double
    let prngVectors: [PrngVector]
    let keyboardTraces: [TraceVector]
    let pointerTraces: [TraceVector]
    let summitReplay: SummitReplayVector
}

private struct PrngVector: Decodable {
    let seed: String
    let hash: UInt32
    let samples: [Double]
}

private struct TraceVector: Decodable {
    let seed: String
    let checkpoints: [StateCheckpoint]
}

private struct SummitReplayVector: Decodable {
    let seed: String
    let ignorePowerups: Bool
    let totalTicks: Int
    let reachedFreeSky: Bool
    let rleInputs: [[Int]]
    let checkpoints: [StateCheckpoint]
}

private struct StateCheckpoint: Decodable {
    let tick: Int
    let state: String
    let distance: Double
    let score: Double
    let zoneIdx: Int
    let loopCount: Int
    let speed: Double
    let totalScroll: Double
    let globalTime: Double
    let combo: Int
    let turtleX: Double
    let turtleY: Double
    let turtleVx: Double
    let turtleVy: Double
    let turtleBank: Double
    let shield: Bool
    let turboTimer: Double
    let chronoTimer: Double
    let magnetTimer: Double
    let doubleTimer: Double
    let rowCount: Int
    let firstRowNum: Int
    let firstRowLeft: Int
    let firstRowRight: Int
    let lastRowNum: Int
    let lastRowLeft: Int
    let lastRowRight: Int
    let obstacleCount: Int
    let collectibleCount: Int
    let projectileCount: Int
    let currentCount: Int
    let missilesBaited: Int
    let missileKills: Int
    let crashCause: String
}

final class TerrapinParityTests: XCTestCase {
    private static let doubleTolerance: Double = 1e-9

    private func loadParityPayload() throws -> ParityPayload {
        let testBundle = Bundle(for: TerrapinParityTests.self)
        let url = try XCTUnwrap(
            testBundle.url(forResource: "parity-vectors", withExtension: "json"),
            "parity-vectors.json must be bundled in TerrapinTunnelTests"
        )
        let data = try Data(contentsOf: url)
        return try JSONDecoder().decode(ParityPayload.self, from: data)
    }

    private func scriptedKeyboardInput(tick: Int) -> SimInput {
        let phase = tick % 90
        return SimInput(
            left: phase >= 10 && phase < 32,
            right: phase >= 45 && phase < 70,
            up: phase >= 20 && phase < 40,
            down: phase >= 65 && phase < 82
        )
    }

    private func scriptedPointerInput(tick: Int) -> SimInput {
        let angle = Double(tick) * 0.08
        return SimInput(
            pointerActive: (tick % 120) < 105,
            pointerTargetX: 27.0 + DetMath.sin(angle) * 7.5,
            pointerTargetY: 22.0 + DetMath.cos(angle * 0.6) * 4.0
        )
    }

    private func assertStateMatches(
        _ sim: TerrapinSim,
        expected cp: StateCheckpoint,
        context: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let tol = Self.doubleTolerance
        XCTAssertEqual(sim.tick, cp.tick, "\(context) tick", file: file, line: line)
        XCTAssertEqual(sim.state.rawValue, cp.state, "\(context) state", file: file, line: line)
        XCTAssertEqual(sim.distance, cp.distance, accuracy: tol, "\(context) distance", file: file, line: line)
        XCTAssertEqual(sim.score, cp.score, accuracy: tol, "\(context) score", file: file, line: line)
        XCTAssertEqual(sim.zoneIdx, cp.zoneIdx, "\(context) zoneIdx", file: file, line: line)
        XCTAssertEqual(sim.loopCount, cp.loopCount, "\(context) loopCount", file: file, line: line)
        XCTAssertEqual(sim.baseSpeed, cp.speed, accuracy: tol, "\(context) baseSpeed", file: file, line: line)
        XCTAssertEqual(sim.scrollRowAccum, cp.totalScroll, accuracy: tol, "\(context) scrollRowAccum", file: file, line: line)
        XCTAssertEqual(sim.globalTime, cp.globalTime, accuracy: tol, "\(context) globalTime", file: file, line: line)
        XCTAssertEqual(sim.combo, cp.combo, "\(context) combo", file: file, line: line)
        XCTAssertEqual(sim.turtle.x, cp.turtleX, accuracy: tol, "\(context) turtleX", file: file, line: line)
        XCTAssertEqual(sim.turtle.y, cp.turtleY, accuracy: tol, "\(context) turtleY", file: file, line: line)
        XCTAssertEqual(sim.turtle.vx, cp.turtleVx, accuracy: tol, "\(context) turtleVx", file: file, line: line)
        XCTAssertEqual(sim.turtle.vy, cp.turtleVy, accuracy: tol, "\(context) turtleVy", file: file, line: line)
        XCTAssertEqual(sim.turtle.bank, cp.turtleBank, accuracy: tol, "\(context) turtleBank", file: file, line: line)
        XCTAssertEqual(sim.turtle.shield, cp.shield, "\(context) shield", file: file, line: line)
        XCTAssertEqual(sim.turtle.turboTimer, cp.turboTimer, accuracy: tol, "\(context) turboTimer", file: file, line: line)
        XCTAssertEqual(sim.turtle.chronoTimer, cp.chronoTimer, accuracy: tol, "\(context) chronoTimer", file: file, line: line)
        XCTAssertEqual(sim.turtle.magnetTimer, cp.magnetTimer, accuracy: tol, "\(context) magnetTimer", file: file, line: line)
        XCTAssertEqual(sim.turtle.doubleTimer, cp.doubleTimer, accuracy: tol, "\(context) doubleTimer", file: file, line: line)

        XCTAssertEqual(sim.tunnelRows.count, cp.rowCount, "\(context) rowCount", file: file, line: line)
        let firstRow = sim.tunnelRows.first
        let lastRow = sim.tunnelRows.last
        XCTAssertEqual(firstRow?.rowNum ?? -1, cp.firstRowNum, "\(context) firstRowNum", file: file, line: line)
        XCTAssertEqual(firstRow?.left ?? 0, cp.firstRowLeft, "\(context) firstRowLeft", file: file, line: line)
        XCTAssertEqual(firstRow?.right ?? 0, cp.firstRowRight, "\(context) firstRowRight", file: file, line: line)
        XCTAssertEqual(lastRow?.rowNum ?? -1, cp.lastRowNum, "\(context) lastRowNum", file: file, line: line)
        XCTAssertEqual(lastRow?.left ?? 0, cp.lastRowLeft, "\(context) lastRowLeft", file: file, line: line)
        XCTAssertEqual(lastRow?.right ?? 0, cp.lastRowRight, "\(context) lastRowRight", file: file, line: line)

        XCTAssertEqual(sim.obstacles.count, cp.obstacleCount, "\(context) obstacleCount", file: file, line: line)
        XCTAssertEqual(sim.collectibles.count, cp.collectibleCount, "\(context) collectibleCount", file: file, line: line)
        XCTAssertEqual(sim.projectiles.count, cp.projectileCount, "\(context) projectileCount", file: file, line: line)
        XCTAssertEqual(sim.currents.count, cp.currentCount, "\(context) currentCount", file: file, line: line)
        XCTAssertEqual(sim.missilesBaited, cp.missilesBaited, "\(context) missilesBaited", file: file, line: line)
        XCTAssertEqual(sim.missileKills, cp.missileKills, "\(context) missileKills", file: file, line: line)
        XCTAssertEqual(sim.crashCause, cp.crashCause, "\(context) crashCause", file: file, line: line)
    }

    // MARK: - 1. Exact Bit-for-Bit PRNG Parity (All 5 Seeds)

    func testPRNGExactBitForBitParity() throws {
        let payload = try loadParityPayload()
        XCTAssertEqual(payload.prngVectors.count, 5)

        for vec in payload.prngVectors {
            let computedHash = hashSeed(vec.seed)
            XCTAssertEqual(computedHash, vec.hash, "FNV-1a hash mismatch for \(vec.seed)")

            let rng = createRng(computedHash)
            var structRng = Mulberry32(seed: computedHash)

            for (i, expectedSample) in vec.samples.enumerated() {
                let sampleClosure = rng()
                let sampleStruct = structRng.next()
                XCTAssertEqual(
                    sampleClosure.bitPattern,
                    expectedSample.bitPattern,
                    "Closure Mulberry32 bit mismatch for \(vec.seed) sample[\(i)]: got \(sampleClosure), expected \(expectedSample)"
                )
                XCTAssertEqual(
                    sampleStruct.bitPattern,
                    expectedSample.bitPattern,
                    "Struct Mulberry32 bit mismatch for \(vec.seed) sample[\(i)]: got \(sampleStruct), expected \(expectedSample)"
                )
            }
        }
    }

    // MARK: - 2. Keyboard Traces State Parity

    func testKeyboardTracesParity() throws {
        let payload = try loadParityPayload()
        XCTAssertEqual(payload.keyboardTraces.count, 3)

        let sampleTicks: Set<Int> = [1, 15, 60, 120, 240, 480]

        for trace in payload.keyboardTraces {
            let sim = TerrapinSim(options: SimOptions(
                seed: trace.seed,
                initialState: .playing,
                emitEvents: false,
                ignorePowerups: false
            ))
            var cpIdx = 0
            assertStateMatches(sim, expected: trace.checkpoints[cpIdx], context: "kb[\(trace.seed)@0]")
            cpIdx += 1

            for t in 1...480 {
                sim.step(dt: payload.fixedDt, input: scriptedKeyboardInput(tick: t))
                if sampleTicks.contains(t) || sim.state != .playing {
                    XCTAssertLessThan(cpIdx, trace.checkpoints.count, "Unexpected extra checkpoint at tick \(t) for \(trace.seed)")
                    assertStateMatches(sim, expected: trace.checkpoints[cpIdx], context: "kb[\(trace.seed)@\(t)]")
                    cpIdx += 1
                    if sim.state != .playing { break }
                }
            }
            XCTAssertEqual(cpIdx, trace.checkpoints.count, "Did not hit all keyboard checkpoints for \(trace.seed)")
        }
    }

    // MARK: - 3. Pointer Traces State Parity

    func testPointerTracesParity() throws {
        let payload = try loadParityPayload()
        XCTAssertEqual(payload.pointerTraces.count, 2)

        let sampleTicks: Set<Int> = [1, 30, 90, 180, 360]

        for trace in payload.pointerTraces {
            let sim = TerrapinSim(options: SimOptions(
                seed: trace.seed,
                initialState: .playing,
                emitEvents: false,
                ignorePowerups: false
            ))
            var cpIdx = 0
            assertStateMatches(sim, expected: trace.checkpoints[cpIdx], context: "ptr[\(trace.seed)@0]")
            cpIdx += 1

            for t in 1...360 {
                sim.step(dt: payload.fixedDt, input: scriptedPointerInput(tick: t))
                if sampleTicks.contains(t) || sim.state != .playing {
                    XCTAssertLessThan(cpIdx, trace.checkpoints.count, "Unexpected extra checkpoint at tick \(t) for \(trace.seed)")
                    assertStateMatches(sim, expected: trace.checkpoints[cpIdx], context: "ptr[\(trace.seed)@\(t)]")
                    cpIdx += 1
                    if sim.state != .playing { break }
                }
            }
            XCTAssertEqual(cpIdx, trace.checkpoints.count, "Did not hit all pointer checkpoints for \(trace.seed)")
        }
    }

    // MARK: - 4. Full 13,194-Tick 0m -> 3,780m FREE_SKY Summit Replay Parity

    func testFullSummitReplayParity() throws {
        let payload = try loadParityPayload()
        let replay = payload.summitReplay
        XCTAssertEqual(replay.totalTicks, 13194)
        XCTAssertTrue(replay.reachedFreeSky)

        // Expand RLE input bitmasks
        var inputs: [Int] = []
        inputs.reserveCapacity(replay.totalTicks)
        for pair in replay.rleInputs {
            let mask = pair[0]
            let count = pair[1]
            for _ in 0..<count {
                inputs.append(mask)
            }
        }
        XCTAssertEqual(inputs.count, replay.totalTicks)

        let sim = TerrapinSim(options: SimOptions(
            seed: replay.seed,
            initialState: .playing,
            emitEvents: true,
            ignorePowerups: replay.ignorePowerups
        ))

        var cpIdx = 0
        assertStateMatches(sim, expected: replay.checkpoints[cpIdx], context: "summit@0")
        cpIdx += 1

        var seenIds = Set<UInt64>()
        var zoneUpEvents = 0
        var summitApproachEvents = 0
        var summitClearEvents = 0

        for t in 1...replay.totalTicks {
            let mask = inputs[t - 1]
            let inp = SimInput(
                left: (mask & 1) != 0,
                right: (mask & 2) != 0,
                up: (mask & 4) != 0,
                down: (mask & 8) != 0
            )
            sim.step(dt: payload.fixedDt, input: inp)

            // Verify entity IDs are strictly non-zero
            for ob in sim.obstacles {
                XCTAssertNotEqual(ob.id, 0)
                seenIds.insert(ob.id)
            }
            for c in sim.collectibles {
                XCTAssertNotEqual(c.id, 0)
                seenIds.insert(c.id)
            }

            let evs = sim.drainEvents()
            for ev in evs {
                if ev.type == "ZONE_UP" { zoneUpEvents += 1 }
                else if ev.type == "SUMMIT_APPROACH" { summitApproachEvents += 1 }
                else if ev.type == "SUMMIT_CLEAR" { summitClearEvents += 1 }
            }

            if t % 1500 == 0 || sim.state == .freeSky || sim.state == .crashing {
                XCTAssertLessThan(cpIdx, replay.checkpoints.count, "Unexpected summit checkpoint at tick \(t)")
                assertStateMatches(sim, expected: replay.checkpoints[cpIdx], context: "summit@\(t)")
                cpIdx += 1
                if sim.state == .freeSky || sim.state == .crashing { break }
            }
        }

        XCTAssertEqual(cpIdx, replay.checkpoints.count)
        XCTAssertEqual(sim.state, .freeSky)
        XCTAssertEqual(sim.distance, SimConst.summitAltitude, accuracy: 1e-9)
        XCTAssertTrue(sim.summitCleared)
        XCTAssertEqual(zoneUpEvents, 8, "Should cross all 8 zone boundaries (Z1->Z9)")
        XCTAssertEqual(summitApproachEvents, 1)
        XCTAssertEqual(summitClearEvents, 1)
        XCTAssertGreaterThan(seenIds.count, 100, "Unique entity IDs should be assigned across the ascent")
    }

    // MARK: - 5. Live SkilledSolver & HumanAutopilot Summit Clear on TERRAPIN-01

    func testSkilledSolverClearsTerrapin01() {
        let sim = TerrapinSim(options: SimOptions(
            seed: "TERRAPIN-01",
            initialState: .playing,
            emitEvents: false,
            ignorePowerups: true
        ))
        let solver = SkilledSolver(options: SkilledSolverOptions(decisionStride: 2, safetyPad: 0.22))

        for _ in 0..<25000 {
            let inp = solver.decide(sim)
            sim.step(dt: SimConst.fixedDt, input: inp)
            if sim.state == .freeSky || sim.state == .crashing || sim.state == .gameOver {
                break
            }
        }

        XCTAssertEqual(sim.state, .freeSky, "SkilledSolver failed on TERRAPIN-01 at \(sim.distance)m (\(sim.crashCause))")
        XCTAssertEqual(sim.distance, SimConst.summitAltitude, accuracy: 1e-9)
        XCTAssertTrue(sim.summitCleared)
    }

    func testHumanAutopilotClearsTerrapin01() {
        let sim = TerrapinSim(options: SimOptions(
            seed: "TERRAPIN-01",
            initialState: .playing,
            emitEvents: false,
            ignorePowerups: false
        ))
        let pilot = HumanAutopilot()

        for _ in 0..<25000 {
            let inp = pilot.decide(sim)
            sim.step(dt: SimConst.fixedDt, input: inp)
            if sim.state == .freeSky || sim.state == .crashing || sim.state == .gameOver {
                break
            }
        }

        XCTAssertEqual(sim.state, .freeSky, "HumanAutopilot failed on TERRAPIN-01 at \(sim.distance)m (\(sim.crashCause))")
        XCTAssertEqual(sim.distance, SimConst.summitAltitude, accuracy: 1e-9)
        XCTAssertTrue(sim.summitCleared)
    }

    // MARK: - 6. SeedBank & Geometry Unit Checks

    func testSeedBankLoadsBundledManifestAndFallback() {
        let bank = SeedBank.load()
        XCTAssertFalse(bank.isFallback, "Bundled seeds.json should load cleanly")
        XCTAssertEqual(bank.summitAltitudeMeters, 3780)
        XCTAssertGreaterThanOrEqual(bank.seedIDs.count, 14)
        XCTAssertEqual(bank.defaultSeed, "TERRAPIN-01")
        XCTAssertEqual(bank.nextSeed(after: "TERRAPIN-01"), "TERRAPIN-02")
        XCTAssertEqual(bank.nextSeed(after: bank.seedIDs.last!), bank.seedIDs.first!)
        XCTAssertNotNil(bank.entry(for: "terrapin-08"))

        let fallback = SeedBank(fallbackIDs: SeedBank.fallbackSeedIDs)
        XCTAssertTrue(fallback.isFallback)
        XCTAssertEqual(fallback.seedIDs.count, 14)
    }

    func testGeometryHelpers() {
        XCTAssertEqual(zoneForDistance(0), ZoneInfo(idx: 0, loop: 1, isFinale: false))
        XCTAssertEqual(zoneForDistance(419.9), ZoneInfo(idx: 0, loop: 1, isFinale: false))
        XCTAssertEqual(zoneForDistance(420.0), ZoneInfo(idx: 1, loop: 1, isFinale: false))
        XCTAssertEqual(zoneForDistance(3359.9), ZoneInfo(idx: 7, loop: 1, isFinale: false))
        XCTAssertEqual(zoneForDistance(3360.0), ZoneInfo(idx: 8, loop: 1, isFinale: true))
        XCTAssertEqual(zoneForDistance(3780.0), ZoneInfo(idx: 8, loop: 1, isFinale: true))

        XCTAssertFalse(isLaserActiveAt(phase: 0.0))
        XCTAssertFalse(isLaserWarningAt(phase: 0.0))
        XCTAssertTrue(isLaserWarningAt(phase: 0.66))
        XCTAssertTrue(isLaserActiveAt(phase: 1.31))
        XCTAssertTrue(isLaserActiveAt(phase: -0.5))

        // Exact normalized ellipse distance check
        let d0 = segmentEllipseDistSq(5.0, 5.0, 5.0, 5.0, 10.0, 5.0, 1.35, 0.95)
        XCTAssertEqual(d0, 0.0, accuracy: 1e-12)
        let dEdge = segmentEllipseDistSq(5.0, 5.95, 5.0, 5.0, 10.0, 5.0, 1.35, 0.95)
        XCTAssertEqual(dEdge, 1.0, accuracy: 1e-12)
    }
}
