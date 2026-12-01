import Foundation

// =============================================================================
// TERRAPIN TUNNEL — LEGAL-INPUT SOLVER & DIFFICULTY AUDIT BOTS
// Exact port of src/solver.ts. Strictly uses legal keyboard/pointer controls.
// =============================================================================

public protocol BotController: AnyObject {
    func reset()
    func decide(_ sim: TerrapinSim) -> SimInput
}

public struct SkilledSolverOptions: Sendable {
    public var decisionStride: Int
    public var safetyPad: Double
    public var beamWidth: Int
    public var stages: [Int]
    public var preferredY: Double

    public init(
        decisionStride: Int = 2,
        safetyPad: Double = 0.22,
        beamWidth: Int = 16,
        stages: [Int] = [4, 8, 14, 18, 24],
        preferredY: Double = 20.5
    ) {
        self.decisionStride = decisionStride
        self.safetyPad = safetyPad
        self.beamWidth = beamWidth
        self.stages = stages
        self.preferredY = preferredY
    }
}

private struct ActionOption: Equatable {
    let idx: Int
    let dx: Int
    let dy: Int
    let input: SimInput
}

private let kActions: [ActionOption] = [
    ActionOption(idx: 0, dx: 0,  dy: 0,  input: SimInput(left: false, right: false, up: false, down: false)),
    ActionOption(idx: 1, dx: -1, dy: 0,  input: SimInput(left: true,  right: false, up: false, down: false)),
    ActionOption(idx: 2, dx: 1,  dy: 0,  input: SimInput(left: false, right: true,  up: false, down: false)),
    ActionOption(idx: 3, dx: 0,  dy: -1, input: SimInput(left: false, right: false, up: true,  down: false)),
    ActionOption(idx: 4, dx: 0,  dy: 1,  input: SimInput(left: false, right: false, up: false, down: true)),
    ActionOption(idx: 5, dx: -1, dy: -1, input: SimInput(left: true,  right: false, up: true,  down: false)),
    ActionOption(idx: 6, dx: 1,  dy: -1, input: SimInput(left: false, right: true,  up: true,  down: false)),
    ActionOption(idx: 7, dx: -1, dy: 1,  input: SimInput(left: true,  right: false, up: false, down: true)),
    ActionOption(idx: 8, dx: 1,  dy: 1,  input: SimInput(left: false, right: true,  up: false, down: true)),
]

private let kActionDx: [Int] = [0, -1, 1, 0, 0, -1, 1, -1, 1]
private let kActionDy: [Int] = [0, 0, 0, -1, 1, -1, -1, 1, 1]

private let kMaxHorizonTicks = 84

private let kColsD: Double = 54.0
private let kTopBufferD: Double = 5.0
private let kFixedDt: Double = 1.0 / 60.0
private let kShellHalf: Double = 1.55
private let kTurtleAccel: Double = 640.0
private let kTurtleMaxVx: Double = 46.0
private let kTurtleMaxVy: Double = 30.0
private let kTurtleMinX: Double = 2.5
private let kTurtleMaxX: Double = 50.5
private let kTurtleMinY: Double = 1.6
private let kTurtleMaxY: Double = 31.2
private let kLaserPeriod: Double = 2.25
private let kLaserActiveAt: Double = 1.30
private let kSweepYScale: Double = 0.62
private let kSeekerYScale: Double = 0.72

private final class SnapObstacle {
    let type: ObstacleType
    let x: Double
    let y: Double
    let vx: Double
    let minX: Double
    let maxX: Double
    let w: Double
    let h: Double
    let left: Double
    let right: Double
    let phase: Double
    let period: Double
    let baseAngle: Double
    let amp: Double
    let omega: Double
    let len: Double
    let side: Int
    let hx: Double
    let hy: Double

    init(
        type: ObstacleType,
        x: Double, y: Double, vx: Double, minX: Double, maxX: Double,
        w: Double, h: Double, left: Double, right: Double,
        phase: Double, period: Double, baseAngle: Double, amp: Double,
        omega: Double, len: Double, side: Int, hx: Double, hy: Double
    ) {
        self.type = type
        self.x = x; self.y = y; self.vx = vx; self.minX = minX; self.maxX = maxX
        self.w = w; self.h = h; self.left = left; self.right = right
        self.phase = phase; self.period = period; self.baseAngle = baseAngle; self.amp = amp
        self.omega = omega; self.len = len; self.side = side; self.hx = hx; self.hy = hy
    }
}

private struct SnapBolt {
    let x: Double
    let y: Double
    let vx: Double
    let spawnAt: Double
}

private final class SnapSeeker {
    let x: Double
    let y: Double
    let ang: Double
    let speed: Double
    let px: [Float]
    let py: [Float]
    let alive: [UInt8]

    init(x: Double, y: Double, ang: Double, speed: Double, px: [Float], py: [Float], alive: [UInt8]) {
        self.x = x
        self.y = y
        self.ang = ang
        self.speed = speed
        self.px = px
        self.py = py
        self.alive = alive
    }
}

private struct SnapCurrent {
    let y: Double
    let h: Double
    let fx: Double
    let fy: Double
}

private struct SnapLoot {
    let x: Double
    let y: Double
    let value: Double
}

private final class WorldSnapshot {
    let nRows: Int
    let leftArr: ContiguousArray<Double>
    let rightArr: ContiguousArray<Double>
    let fLeftArr: ContiguousArray<Double>
    let fRightArr: ContiguousArray<Double>
    let scrollRowAccum: Double
    let speed: Double
    let zoneIdx: Int
    let obs: ContiguousArray<SnapObstacle>
    let bolts: ContiguousArray<SnapBolt>
    let seekers: ContiguousArray<SnapSeeker>
    let currents: ContiguousArray<SnapCurrent>
    let loot: ContiguousArray<SnapLoot>
    let invulnTimer: Double
    let turboTimer: Double
    let timeScale: Double
    let laserPhaseRate: Double
    let activeLaserTargetY: Double?
    let needsVerticalDodge: Bool

    init(
        nRows: Int,
        leftArr: ContiguousArray<Double>,
        rightArr: ContiguousArray<Double>,
        fLeftArr: ContiguousArray<Double>,
        fRightArr: ContiguousArray<Double>,
        scrollRowAccum: Double,
        speed: Double,
        zoneIdx: Int,
        obs: ContiguousArray<SnapObstacle>,
        bolts: ContiguousArray<SnapBolt>,
        seekers: ContiguousArray<SnapSeeker>,
        currents: ContiguousArray<SnapCurrent>,
        loot: ContiguousArray<SnapLoot>,
        invulnTimer: Double,
        turboTimer: Double,
        timeScale: Double,
        laserPhaseRate: Double,
        activeLaserTargetY: Double?,
        needsVerticalDodge: Bool
    ) {
        self.nRows = nRows
        self.leftArr = leftArr
        self.rightArr = rightArr
        self.fLeftArr = fLeftArr
        self.fRightArr = fRightArr
        self.scrollRowAccum = scrollRowAccum
        self.speed = speed
        self.zoneIdx = zoneIdx
        self.obs = obs
        self.bolts = bolts
        self.seekers = seekers
        self.currents = currents
        self.loot = loot
        self.invulnTimer = invulnTimer
        self.turboTimer = turboTimer
        self.timeScale = timeScale
        self.laserPhaseRate = laserPhaseRate
        self.activeLaserTargetY = activeLaserTargetY
        self.needsVerticalDodge = needsVerticalDodge
    }
}

private struct RolloutState {
    var alive: Bool
    var x: Double
    var y: Double
    var vx: Double
    var vy: Double
    var elapsed: Double
    var scrolled: Double
    var stepIdx: Int
    var minClear: Double
    var scoreBonus: Double
    var collectedMask: Int
    var wp1x: Double
    var wp1y: Double
    var wp2x: Double
    var wp2y: Double
    var lastActionIdx: Int
    var firstActionIdx: Int
    var rank: Double
    var order: Int
}

private struct DetailedPlan {
    let actionIdx: Int
    let wp1x: Double
    let wp1y: Double
    let wp2x: Double
    let wp2y: Double
    let minClear: Double
}

@inline(__always)
private func snapSweepSegment(
    _ ob: SnapObstacle,
    yOverride: Double,
    phaseOverride: Double
) -> (ax: Double, ay: Double, bx: Double, by: Double, ang: Double) {
    let ang = ob.baseAngle + sin(phaseOverride) * ob.amp
    let ax = ob.x
    let ay = yOverride
    let bx = ax + cos(ang) * ob.len
    let by = ay + sin(ang) * ob.len * kSweepYScale
    return (ax, ay, bx, by, ang)
}

@inline(__always)
private func predictDroneX(_ ob: SnapObstacle, elapsed: Double) -> Double {
    let span = ob.maxX - ob.minX
    if span <= 1e-6 { return ob.minX }
    var pos = (ob.x - ob.minX) + ob.vx * elapsed
    let period2 = 2.0 * span
    pos = ((pos.truncatingRemainder(dividingBy: period2)) + period2).truncatingRemainder(dividingBy: period2)
    if pos > span { pos = period2 - pos }
    return ob.minX + pos
}

private func captureWorldSnapshot(_ sim: TerrapinSim) -> WorldSnapshot {
    let rows = sim.tunnelRows
    let nRows = rows.count
    var leftArr = ContiguousArray<Double>(repeating: 0, count: nRows)
    var rightArr = ContiguousArray<Double>(repeating: 0, count: nRows)
    var fLeftArr = ContiguousArray<Double>(repeating: 0, count: nRows)
    var fRightArr = ContiguousArray<Double>(repeating: 0, count: nRows)
    for i in 0..<nRows {
        let r = rows[i]
        leftArr[i] = Double(r.left)
        rightArr[i] = Double(r.right)
        fLeftArr[i] = Double(r.forkLeft)
        fRightArr[i] = Double(r.forkRight)
    }

    let timeScale = sim.turtle.chronoTimer > 0 ? 0.56 : 1.0
    let spd = sim.getCurrentScrollSpeed(isAttract: false)

    var obs = ContiguousArray<SnapObstacle>()
    obs.reserveCapacity(sim.obstacles.count)
    for ob in sim.obstacles {
        if ob.y > Double(SimConst.playRows) + 2.0 { continue }
        obs.append(SnapObstacle(
            type: ob.type,
            x: ob.x,
            y: ob.y,
            vx: ob.type == .drone ? ob.vx : 0,
            minX: ob.type == .drone ? ob.minX : 0,
            maxX: ob.type == .drone ? ob.maxX : 0,
            w: ob.w,
            h: ob.h,
            left: ob.type == .laser ? ob.left : 0,
            right: ob.type == .laser ? ob.right : 0,
            phase: (ob.type == .laser || ob.type == .sweepLaser) ? ob.phase : 0,
            period: ob.type == .laser ? ob.period : kLaserPeriod,
            baseAngle: ob.type == .sweepLaser ? ob.baseAngle : 0,
            amp: ob.type == .sweepLaser ? ob.amp : 0,
            omega: ob.type == .sweepLaser ? ob.omega : 0,
            len: ob.type == .sweepLaser ? ob.len : 0,
            side: ob.side,
            hx: ob.w * 0.5 + 1.15,
            hy: ob.h * 0.5 + 0.8
        ))
    }

    var bolts = ContiguousArray<SnapBolt>()
    var seekers = ContiguousArray<SnapSeeker>()

    // Predict imminent bolts from charging TURRETs
    let boltSpeedMag = 17.0 + min(6.0, (sim.distance / SimConst.summitAltitude) * 6.0)
    for ob in sim.obstacles {
        if ob.type == .turret && ob.shotsLeft > 0 && ob.y >= -0.5 && ob.y <= 15.5 {
            let waitEntry = ob.y < 0.4 ? (0.4 - ob.y) / max(1.0, spd) : 0.0
            let tFire = waitEntry + max(0.0, (ob.fireInterval - ob.charge) / timeScale)
            let fireY = ob.y + tFire * spd
            if tFire <= 0.65 && fireY <= 15.5 && (sim.turtle.y - fireY) >= 3.2 {
                let dir = ob.side < 0 ? 1.0 : -1.0
                bolts.append(SnapBolt(
                    x: ob.x + dir * 1.6,
                    y: ob.y,
                    vx: dir * boltSpeedMag,
                    spawnAt: tFire
                ))
            }
        }
    }

    if !sim.projectiles.isEmpty {
        let tx0 = sim.turtle.x
        let ty0 = sim.turtle.y
        for pr in sim.projectiles {
            if pr.type == .bolt {
                bolts.append(SnapBolt(x: pr.x, y: pr.y, vx: pr.vx, spawnAt: 0))
            } else if pr.type == .seeker {
                var px = [Float](repeating: 0, count: kMaxHorizonTicks + 1)
                var py = [Float](repeating: 0, count: kMaxHorizonTicks + 1)
                var alive = [UInt8](repeating: 0, count: kMaxHorizonTicks + 1)
                var sx = pr.x
                var sy = pr.y
                var ang = pr.ang
                var spdSeeker = pr.speed
                var boost = pr.boostTimer
                var fuel = pr.fuel
                var arm = pr.armTimer
                px[0] = Float(sx)
                py[0] = Float(sy)
                alive[0] = 1
                for k in 1...kMaxHorizonTicks {
                    fuel -= kFixedDt * timeScale
                    if arm > 0 { arm = max(0.0, arm - kFixedDt * timeScale) }
                    if boost > 0 {
                        boost = max(0.0, boost - kFixedDt * timeScale)
                    } else if fuel > 1.0 {
                        spdSeeker = min(pr.maxSpeed, spdSeeker + 42.0 * kFixedDt * timeScale)
                    } else {
                        spdSeeker = max(pr.maxSpeed * 0.72, spdSeeker - 6.5 * kFixedDt * timeScale)
                    }
                    if fuel <= 0 { break }
                    let desired = atan2((ty0 - sy) / kSeekerYScale, tx0 - sx)
                    var diff = desired - ang
                    while diff > Double.pi { diff -= Double.pi * 2.0 }
                    while diff < -Double.pi { diff += Double.pi * 2.0 }
                    let turnScale = fuel <= 1.0 ? 0.42 : (boost > 0 ? 0.72 : 1.0)
                    let maxTurn = pr.turnRate * turnScale * kFixedDt * timeScale
                    ang += max(-maxTurn, min(maxTurn, diff))
                    sx += cos(ang) * spdSeeker * kFixedDt * timeScale
                    sy += sin(ang) * spdSeeker * kSeekerYScale * kFixedDt * timeScale
                    if sy < -3.0 || sy > Double(SimConst.playRows) + 3.0 || sx < 0.5 || sx > kColsD - 0.5 { break }
                    if arm <= 0 {
                        let scrolled = spd * Double(k) * kFixedDt
                        let rIdx = Int(floor(sy - (-kTopBufferD + sim.scrollRowAccum + scrolled)))
                        if rIdx >= 0 && rIdx < nRows {
                            let l = leftArr[rIdx]
                            let r = rightArr[rIdx]
                            let fl = fLeftArr[rIdx]
                            let fr = fRightArr[rIdx]
                            if (l >= 0 && sx <= l + 0.65) || (r < kColsD && sx >= r - 0.65) || (fl > 0 && sx >= fl - 0.5 && sx <= fr + 0.5) {
                                break
                            }
                        }
                    }
                    px[k] = Float(sx)
                    py[k] = Float(sy)
                    alive[k] = 1
                }
                seekers.append(SnapSeeker(x: pr.x, y: pr.y, ang: pr.ang, speed: pr.speed, px: px, py: py, alive: alive))
            }
        }
    }

    var currents = ContiguousArray<SnapCurrent>()
    currents.reserveCapacity(sim.currents.count)
    for c in sim.currents {
        currents.append(SnapCurrent(y: c.y, h: c.h, fx: c.fx, fy: c.fy))
    }

    var loot = ContiguousArray<SnapLoot>()
    loot.reserveCapacity(min(24, sim.collectibles.count))
    for c in sim.collectibles {
        if loot.count >= 24 { break }
        if c.y < SimConst.collectibleObsClearY || c.y > Double(SimConst.playRows) - 1.0 { continue }
        let rIdx = max(0, min(nRows - 1, Int(floor(c.y - (-kTopBufferD + sim.scrollRowAccum)))))
        let l = leftArr[rIdx]
        let r = rightArr[rIdx]
        let fl = fLeftArr[rIdx]
        let fr = fRightArr[rIdx]
        let wallMargin = kShellHalf + 1.85
        if l >= 0 && (c.x - l < wallMargin || r - c.x < wallMargin) { continue }
        if fl > 0 && fr >= fl && c.x > fl - wallMargin && c.x < fr + wallMargin { continue }

        var value = 0.0
        switch c.type {
        case .star: value = 4.8
        case .gem: value = 10.5
        case .relic: value = 18.0
        case .shield:
            if !sim.ignorePowerups { value = 19.0 }
        case .magnet, .double:
            if !sim.ignorePowerups { value = 13.0 }
        case .turbo, .chrono:
            if !sim.ignorePowerups { value = 10.0 }
        }
        if value > 0 { loot.append(SnapLoot(x: c.x, y: c.y, value: value)) }
    }

    // Precompute nearest safe crossing altitude if a LASER is approaching above the turtle.
    let laserPhaseRate = timeScale
    var activeLaserTargetY: Double? = nil
    var nearestLaserDist = Double.infinity
    for ob in obs {
        if ob.type != .laser { continue }
        let distAbove = sim.turtle.y - ob.y
        if distAbove > -0.95 && distAbove < nearestLaserDist {
            nearestLaserDist = distAbove
            var bestY: Double? = nil
            var bestCost = Double.infinity
            let searchMinY = max(11.5, kTurtleMinY + 0.6)
            let searchMaxY = kTurtleMaxY - 0.6
            var candY = searchMinY
            while candY <= searchMaxY {
                let tCross = (candY - ob.y) / spd
                if tCross > 0.02 {
                    let vyRate = candY > sim.turtle.y ? max(kTurtleMaxVy, spd) * 0.85 : kTurtleMaxVy * 0.85
                    let tMove = abs(candY - sim.turtle.y) / vyRate + 0.08
                    if tMove <= tCross + 0.05 {
                        let tStart = (candY - 0.95 - ob.y) / spd - 0.16
                        let tEnd = (candY + 0.95 - ob.y) / spd + 0.16
                        var safe = true
                        for k in 0...4 {
                            let t = max(0.0, tStart + (tEnd - tStart) * (Double(k) / 4.0))
                            if isLaserActiveAt(phase: ob.phase + t * laserPhaseRate, period: ob.period) {
                                safe = false
                                break
                            }
                        }
                        if safe {
                            let cost = abs(candY - sim.turtle.y) + abs(candY - 20.0) * 0.25
                            if cost < bestCost {
                                bestCost = cost
                                bestY = candY
                            }
                        }
                    }
                }
                candY += 0.75
            }
            if let by = bestY {
                activeLaserTargetY = by
            } else {
                activeLaserTargetY = kTurtleMaxY - 0.4
            }
        }
    }

    let needsVerticalDodge = activeLaserTargetY != nil
        || !seekers.isEmpty
        || currents.contains { abs($0.fy) > 0.5 }
        || obs.contains { $0.type == .sweepLaser && $0.y > -4.0 && $0.y < Double(SimConst.playRows) }

    return WorldSnapshot(
        nRows: nRows,
        leftArr: leftArr,
        rightArr: rightArr,
        fLeftArr: fLeftArr,
        fRightArr: fRightArr,
        scrollRowAccum: sim.scrollRowAccum,
        speed: spd,
        zoneIdx: sim.zoneIdx,
        obs: obs,
        bolts: bolts,
        seekers: seekers,
        currents: currents,
        loot: loot,
        invulnTimer: sim.turtle.invulnTimer,
        turboTimer: sim.turtle.turboTimer,
        timeScale: timeScale,
        laserPhaseRate: laserPhaseRate,
        activeLaserTargetY: activeLaserTargetY,
        needsVerticalDodge: needsVerticalDodge
    )
}

@inline(__always)
private func checkStateAt(
    _ snap: WorldSnapshot,
    x: Double,
    y: Double,
    elapsed: Double,
    scrolled: Double,
    safetyPad: Double,
    stepIdx: Int = 0
) -> (hit: Bool, clearance: Double) {
    let ignoreHits = (snap.invulnTimer - elapsed) > 0.0 || (snap.turboTimer - elapsed) > 0.0

    var minClearance = 12.0

    // 1. Tunnel walls & fork pillars (unrolled k = 0, 1 for zero loop overhead)
    let baseOffset = -kTopBufferD + snap.scrollRowAccum + scrolled
    let shell = kShellHalf + safetyPad
    let nRows = snap.nRows

    var idx0 = Int(floor((y - 0.5) - baseOffset))
    if idx0 < 0 { idx0 = 0 }
    if idx0 < nRows {
        let l = snap.leftArr[idx0]
        let r = snap.rightArr[idx0]
        let fl = snap.fLeftArr[idx0]
        let fr = snap.fRightArr[idx0]
        if l >= 0.0 {
            let cLeft = (x - shell) - l
            if !ignoreHits && cLeft <= 0.0 { return (true, -1.0) }
            if cLeft < minClearance { minClearance = cLeft }
        }
        if r < kColsD {
            let cRight = r - (x + shell)
            if !ignoreHits && cRight <= 0.0 { return (true, -1.0) }
            if cRight < minClearance { minClearance = cRight }
        }
        if fl > 0.0 && fr >= fl {
            if !ignoreHits && (x + shell) >= fl && (x - shell) <= fr { return (true, -1.0) }
            let cFork = x < (fl + fr) * 0.5 ? (fl - (x + shell)) : ((x - shell) - fr)
            if cFork < minClearance { minClearance = cFork }
        }
    }

    var idx1 = Int(floor((y + 0.5) - baseOffset))
    if idx1 < 0 { idx1 = 0 }
    if idx1 < nRows {
        let l = snap.leftArr[idx1]
        let r = snap.rightArr[idx1]
        let fl = snap.fLeftArr[idx1]
        let fr = snap.fRightArr[idx1]
        if l >= 0.0 {
            let cLeft = (x - shell) - l
            if !ignoreHits && cLeft <= 0.0 { return (true, -1.0) }
            if cLeft < minClearance { minClearance = cLeft }
        }
        if r < kColsD {
            let cRight = r - (x + shell)
            if !ignoreHits && cRight <= 0.0 { return (true, -1.0) }
            if cRight < minClearance { minClearance = cRight }
        }
        if fl > 0.0 && fr >= fl {
            if !ignoreHits && (x + shell) >= fl && (x - shell) <= fr { return (true, -1.0) }
            let cFork = x < (fl + fr) * 0.5 ? (fl - (x + shell)) : ((x - shell) - fr)
            if cFork < minClearance { minClearance = cFork }
        }
    }

    // 2. Obstacles
    let timeScale = snap.timeScale
    let phaseRate = snap.laserPhaseRate
    let obsCount = snap.obs.count
    var oi = 0
    while oi < obsCount {
        let ob = snap.obs[oi]
        oi += 1
        let oy = ob.y + scrolled
        let dy = y >= oy ? (y - oy) : (oy - y)

        if ob.type == .laser {
            if dy < 0.95 + safetyPad * 0.7 {
                let phaseNow = ob.phase + elapsed * phaseRate
                let phasePad = safetyPad * 0.55
                let tMod = ((phaseNow.truncatingRemainder(dividingBy: ob.period)) + ob.period).truncatingRemainder(dividingBy: ob.period)
                let activeBuffered = phasePad > 0.0
                    ? (tMod >= (kLaserActiveAt - phasePad) || tMod < phasePad)
                    : (tMod >= kLaserActiveAt)
                if activeBuffered {
                    if !ignoreHits && x > ob.left && x < ob.right {
                        return (true, -1.0)
                    }
                }
            }
            if dy < 2.2 && !ignoreHits {
                let activeNow = isLaserActiveAt(phase: ob.phase + elapsed * phaseRate, period: ob.period)
                let activeSoon = isLaserActiveAt(phase: ob.phase + (elapsed + 0.16) * phaseRate, period: ob.period)
                if activeNow || activeSoon {
                    let cand = (dy - 0.95) > 0.1 ? (dy - 0.95) : 0.1
                    if cand < minClearance { minClearance = cand }
                }
            }
            continue
        }

        if ob.type == .sweepLaser {
            if dy < ob.len * 0.65 + 2.2 {
                let seg = snapSweepSegment(ob, yOverride: oy, phaseOverride: ob.phase + elapsed * ob.omega * timeScale)
                let rx = 1.35 + safetyPad
                let ry = 0.95 + safetyPad * 0.7
                let dSq = segmentEllipseDistSq(x, y, seg.ax, seg.ay, seg.bx, seg.by, rx, ry)
                if !ignoreHits && dSq < 1.0 {
                    return (true, -1.0)
                }
                if dSq < 4.5 {
                    let cBeam = (sqrt(dSq) - 1.0) * 1.4
                    if cBeam < minClearance { minClearance = cBeam }
                }
            }
            continue
        }

        if dy < ob.hy + safetyPad * 0.5 {
            let ox = ob.type == .drone ? predictDroneX(ob, elapsed: elapsed * timeScale) : ob.x
            let dx = x >= ox ? (x - ox) : (ox - x)
            let hx = ob.hx + safetyPad
            if !ignoreHits && dx < hx {
                return (true, -1.0)
            }
            let cOb = dx - hx
            if cOb < minClearance { minClearance = cOb }
        }
    }

    // 3. Active & Imminent Turret Bolts
    let boltCount = snap.bolts.count
    var bi = 0
    while bi < boltCount {
        let b = snap.bolts[bi]
        bi += 1
        if elapsed < b.spawnAt { continue }
        let by = b.y + scrolled
        let dy = y >= by ? (y - by) : (by - y)
        if dy < 1.05 + safetyPad * 0.65 {
            let bx = b.x + b.vx * (elapsed - b.spawnAt) * timeScale
            let dx = x >= bx ? (x - bx) : (bx - x)
            let hx = 1.7 + safetyPad
            if !ignoreHits && dx < hx {
                return (true, -1.0)
            }
            let cBolt = dx - hx
            if cBolt < minClearance { minClearance = cBolt }
        }
    }

    // 4. Active Seeker Missiles
    let seekerCount = snap.seekers.count
    if seekerCount > 0 && stepIdx <= kMaxHorizonTicks {
        var si = 0
        while si < seekerCount {
            let sk = snap.seekers[si]
            si += 1
            if sk.alive[stepIdx] == 0 { continue }
            let sx = Double(sk.px[stepIdx])
            let sy = Double(sk.py[stepIdx])
            let dx = x >= sx ? (x - sx) : (sx - x)
            let dy = y >= sy ? (y - sy) : (sy - y)
            let padGrow = elapsed * 1.15 < 1.2 ? elapsed * 1.15 : 1.2
            let hx = 1.65 + safetyPad + padGrow
            let hy = 1.15 + safetyPad * 0.7 + padGrow * 0.8
            if !ignoreHits && dx < hx && dy < hy {
                return (true, -1.0)
            }
            let ex = dx > hx ? (dx - hx) : 0.0
            let ey = dy > hy ? (dy - hy) : 0.0
            let dist = hypot(ex, ey)
            if dist < minClearance { minClearance = dist }
        }
    }

    return (false, minClearance)
}

@inline(__always)
private func actionTransitionCost(_ prevIdx: Int, _ nextIdx: Int) -> Double {
    let pdx = kActionDx[prevIdx]
    let ndx = kActionDx[nextIdx]
    let pdy = kActionDy[prevIdx]
    let ndy = kActionDy[nextIdx]
    var cost = 0.0
    if pdx != ndx {
        if pdx * ndx < 0 { cost += 5.5 }
        else if pdx == 0 { cost += 1.4 }
        else { cost += 0.25 }
    }
    if pdy != ndy {
        if pdy * ndy < 0 { cost += 5.0 }
        else if pdy == 0 { cost += 1.6 }
        else { cost += 0.25 }
    }
    return cost
}

private func rolloutSegment(
    _ snap: WorldSnapshot,
    state: RolloutState,
    actionIdx: Int,
    ticks: Int,
    safetyPad: Double,
    preferredY: Double = 21.0
) -> RolloutState {
    var x = state.x
    var y = state.y
    var vx = state.vx
    var vy = state.vy
    var elapsed = state.elapsed
    var scrolled = state.scrolled
    var stepIdx = state.stepIdx
    var minClear = state.minClear
    var scoreBonus = state.scoreBonus - actionTransitionCost(state.lastActionIdx, actionIdx)
    var collectedMask = state.collectedMask

    let actDx = kActionDx[actionIdx]
    let actDy = kActionDy[actionIdx]

    let maxVyUp = kTurtleMaxVy
    let maxVyDown = (snap.speed * 1.1) > kTurtleMaxVy ? (snap.speed * 1.1) : kTurtleMaxVy
    let accelUp = kTurtleAccel * 0.85
    let accelDown = (maxVyDown * 16.0) > accelUp ? (maxVyDown * 16.0) : accelUp
    let ax = Double(actDx) * kTurtleAccel
    let ay = actDy < 0 ? Double(actDy) * accelUp : Double(actDy) * accelDown
    let dampX = pow(snap.zoneIdx == 5 ? 0.0005 : 0.000001, kFixedDt)
    let dampY = pow(0.000001, kFixedDt)
    let dScroll = snap.speed * kFixedDt
    let hasLaserTarget = snap.activeLaserTargetY != nil
    let needsVert = snap.needsVerticalDodge
    let guideY = snap.activeLaserTargetY ?? preferredY
    let guideWeight = hasLaserTarget ? 0.18 : (needsVert ? 0.065 : 0.14)
    let guideDeadband = hasLaserTarget ? 0.35 : (needsVert ? 0.9 : 0.5)
    let verticalEffortCost = (!needsVert && actDy != 0) ? 0.48 : 0.0
    let curCount = snap.currents.count
    let lootCount = snap.loot.count

    var step = 0
    while step < ticks {
        step += 1
        stepIdx += 1
        elapsed += kFixedDt
        scrolled += dScroll

        if ax != 0.0 {
            if ax * vx < 0.0 { vx = 0.0 }
            vx += ax * kFixedDt
            if vx > kTurtleMaxVx { vx = kTurtleMaxVx }
            else if vx < -kTurtleMaxVx { vx = -kTurtleMaxVx }
        } else {
            vx *= dampX
            if vx > -0.35 && vx < 0.35 { vx = 0.0 }
        }

        if ay != 0.0 {
            if ay * vy < 0.0 { vy = 0.0 }
            vy += ay * kFixedDt
            if vy > maxVyDown { vy = maxVyDown }
            else if vy < -maxVyUp { vy = -maxVyUp }
        } else {
            vy *= dampY
            if vy > -0.35 && vy < 0.35 { vy = 0.0 }
        }

        var driftVx = 0.0
        var driftVy = 0.0
        if curCount > 0 {
            var ci = 0
            while ci < curCount {
                let cur = snap.currents[ci]
                ci += 1
                let cy = cur.y + scrolled
                let halfH = cur.h * 0.5
                let distY = y >= cy ? (y - cy) : (cy - y)
                if distY < halfH {
                    let r = (halfH - distY) / 1.2
                    let edgeRamp = r < 1.0 ? r : 1.0
                    driftVx += cur.fx * edgeRamp
                    driftVy += cur.fy * edgeRamp
                }
            }
        }

        x += (vx + driftVx) * kFixedDt
        y += (vy + driftVy) * kFixedDt
        if x < kTurtleMinX { x = kTurtleMinX }
        else if x > kTurtleMaxX { x = kTurtleMaxX }
        if y < kTurtleMinY { y = kTurtleMinY }
        else if y > kTurtleMaxY { y = kTurtleMaxY }

        let res = checkStateAt(snap, x: x, y: y, elapsed: elapsed, scrolled: scrolled, safetyPad: safetyPad, stepIdx: stepIdx)
        if res.hit {
            return RolloutState(
                alive: false,
                x: x, y: y, vx: vx, vy: vy,
                elapsed: elapsed, scrolled: scrolled, stepIdx: stepIdx,
                minClear: -1.0,
                scoreBonus: scoreBonus - 10000.0 + elapsed * 1000.0,
                collectedMask: collectedMask,
                wp1x: state.wp1x, wp1y: state.wp1y,
                wp2x: state.wp2x, wp2y: state.wp2y,
                lastActionIdx: actionIdx,
                firstActionIdx: state.firstActionIdx,
                rank: 0.0,
                order: 0
            )
        }
        if res.clearance < minClear { minClear = res.clearance }
        if res.clearance < 1.8 {
            scoreBonus -= (1.8 - res.clearance) * 1.4
        } else if res.clearance >= 2.35 && stepIdx <= 48 && lootCount > 0 && (needsVert || (y - preferredY >= -2.4 && y - preferredY <= 2.4)) {
            var li = 0
            while li < lootCount {
                let bit = 1 << li
                if (collectedMask & bit) == 0 {
                    let lt = snap.loot[li]
                    let ly = lt.y + scrolled
                    let dyL = y >= ly ? (y - ly) : (ly - y)
                    if dyL < 1.85 {
                        let dxL = x >= lt.x ? (x - lt.x) : (lt.x - x)
                        if dxL < 2.35 {
                            collectedMask |= bit
                            scoreBonus += lt.value
                        }
                    }
                }
                li += 1
            }
        }
        if verticalEffortCost > 0.0 { scoreBonus -= verticalEffortCost }
        let absY = y >= guideY ? (y - guideY) : (guideY - y)
        let yErr = absY - guideDeadband
        if yErr > 0.0 { scoreBonus -= yErr * guideWeight }
    }

    return RolloutState(
        alive: true,
        x: x, y: y, vx: vx, vy: vy,
        elapsed: elapsed, scrolled: scrolled, stepIdx: stepIdx,
        minClear: minClear,
        scoreBonus: scoreBonus,
        collectedMask: collectedMask,
        wp1x: state.wp1x, wp1y: state.wp1y,
        wp2x: state.wp2x, wp2y: state.wp2y,
        lastActionIdx: actionIdx,
        firstActionIdx: state.firstActionIdx,
        rank: 0.0,
        order: 0
    )
}

private func scoreTerminal(_ snap: WorldSnapshot, _ st: RolloutState, preferredY: Double) -> Double {
    var s = st.scoreBonus
    s += (st.minClear < 5.0 ? st.minClear : 5.0) * 16.0

    let baseRowOffset = -kTopBufferD + snap.scrollRowAccum + st.scrolled
    var idx4 = Int(floor((st.y - 4.0) - baseRowOffset))
    if idx4 < 0 { idx4 = 0 }
    else if idx4 >= snap.nRows { idx4 = snap.nRows - 1 }
    let l4 = snap.leftArr[idx4]
    let r4 = snap.rightArr[idx4]
    var targetCenter = (l4 + r4) * 0.5
    var foundForkAhead = false

    var ahead = 1
    while ahead <= 14 {
        let rIdx = Int(floor((st.y - Double(ahead)) - baseRowOffset))
        if rIdx >= 0 && rIdx < snap.nRows {
            let fl = snap.fLeftArr[rIdx]
            let fr = snap.fRightArr[rIdx]
            if fl > 0.0 && fr >= fl {
                let l = snap.leftArr[rIdx]
                let r = snap.rightArr[rIdx]
                let leftMid = (l + fl) * 0.5
                let rightMid = (fr + r) * 0.5
                let leftW = fl - l
                let rightW = r - fr
                let leftScore = leftW * 1.15 - abs(st.x - leftMid)
                let rightScore = rightW * 1.15 - abs(st.x - rightMid)
                if !foundForkAhead {
                    targetCenter = leftScore >= rightScore ? leftMid : rightMid
                    foundForkAhead = true
                }
                let pad = kShellHalf + 1.4
                if st.x > fl - pad && st.x < fr + pad {
                    let urgency = Double(15 - ahead) / 14.0
                    let overlap = min(st.x - (fl - pad), (fr + pad) - st.x)
                    s -= overlap * (12.0 + 22.0 * urgency)
                }
            }
        }
        ahead += 1
    }

    let cErr = abs(st.x - targetCenter) - 1.8
    if cErr > 0.0 { s -= cErr * 1.15 }

    let lootCount = snap.loot.count
    if st.minClear >= 2.2 && lootCount > 0 {
        var bestPull = 0.0
        var i = 0
        while i < lootCount {
            if (st.collectedMask & (1 << i)) == 0 {
                let lt = snap.loot[i]
                let ly = lt.y + st.scrolled
                let aheadY = st.y - ly
                if aheadY >= 1.5 && aheadY <= 15.0 {
                    let dx = abs(st.x - lt.x)
                    if dx <= 12.0 {
                        let pull = (lt.value * 0.55) * (1.0 - dx / 12.5) * (1.0 - aheadY / 17.0)
                        if pull > bestPull { bestPull = pull }
                    }
                }
            }
            i += 1
        }
        s += bestPull
    }

    let targetY = snap.activeLaserTargetY ?? preferredY
    let laserWaiting = snap.activeLaserTargetY != nil && (snap.activeLaserTargetY ?? 0.0) > 23.0
    let timeScale = snap.timeScale
    let obsCount = snap.obs.count
    var oi = 0
    while oi < obsCount {
        let ob = snap.obs[oi]
        oi += 1
        let oy = ob.y + st.scrolled
        if ob.type == .laser { continue }

        let rowsAhead = st.y - oy
        if ob.type == .sweepLaser {
            if rowsAhead > -2.5 && rowsAhead < 16.0 {
                let raPos = rowsAhead > 0.0 ? rowsAhead : 0.0
                let tCross = st.elapsed + raPos / snap.speed
                let seg = snapSweepSegment(ob, yOverride: oy, phaseOverride: ob.phase + tCross * ob.omega * timeScale)
                let minX = (seg.ax < seg.bx ? seg.ax : seg.bx) - 1.5
                let maxX = (seg.ax > seg.bx ? seg.ax : seg.bx) + 1.5
                if st.x > minX && st.x < maxX {
                    let urgency = (16.0 - raPos) / 16.0
                    let pen = ob.side < 0 ? (maxX - st.x) : (st.x - minX)
                    s -= pen * (6.0 + 14.0 * urgency)
                }
            }
            continue
        }

        if rowsAhead > -1.0 && rowsAhead < 14.0 {
            let raPos = rowsAhead > 0.0 ? rowsAhead : 0.0
            let ox = ob.type == .drone
                ? predictDroneX(ob, elapsed: (st.elapsed + raPos / snap.speed) * timeScale)
                : ob.x
            let dx = abs(st.x - ox)
            let dangerHalf = ob.hx + 1.1
            if dx < dangerHalf {
                let urgency = (14.0 - raPos) / 14.0
                s -= (dangerHalf - dx) * (10.0 + 18.0 * urgency)
            }
        }
    }

    let boltCount = snap.bolts.count
    var bi = 0
    while bi < boltCount {
        let b = snap.bolts[bi]
        bi += 1
        let by = b.y + st.scrolled
        let rowsAhead = st.y - by
        if rowsAhead > -1.0 && rowsAhead < 14.0 {
            let raPos = rowsAhead > 0.0 ? rowsAhead : 0.0
            let tCross = st.elapsed + raPos / snap.speed
            if tCross >= b.spawnAt {
                let bx = b.x + b.vx * (tCross - b.spawnAt) * timeScale
                let dx = abs(st.x - bx)
                let dangerHalf = 2.9
                if dx < dangerHalf {
                    let urgency = (14.0 - raPos) / 14.0
                    s -= (dangerHalf - dx) * (9.0 + 16.0 * urgency)
                }
            }
        }
    }

    let seekerCount = snap.seekers.count
    if seekerCount > 0 {
        let k = st.stepIdx < kMaxHorizonTicks ? st.stepIdx : kMaxHorizonTicks
        var si = 0
        while si < seekerCount {
            let sk = snap.seekers[si]
            si += 1
            if sk.alive[k] == 0 { continue }
            let dist = hypot(st.x - Double(sk.px[k]), (st.y - Double(sk.py[k])) / kSeekerYScale)
            if dist < 10.0 {
                s -= (10.0 - dist) * 5.5
            }
        }
    }

    let yDeadband = snap.activeLaserTargetY != nil ? 0.35 : (snap.needsVerticalDodge ? 0.85 : 0.45)
    let yWeight = snap.activeLaserTargetY != nil ? 5.5 : (snap.needsVerticalDodge ? 3.2 : 5.2)
    let yDiff = abs(st.y - targetY) - yDeadband
    if yDiff > 0.0 { s -= yDiff * yWeight }
    if st.y < 12.5 {
        let excessTop = 12.5 - st.y
        s -= excessTop * excessTop * 12.0
    }
    if !laserWaiting && st.y > 23.5 {
        let excess = st.y - 23.5
        s -= excess * excess * 14.0
    }

    s -= abs(st.vx) * 0.08
    return s
}

/// Multi-stage receding-horizon beam search solver using ONLY legal keyboard controls.
public final class SkilledSolver: BotController {
    public var decisionStride: Int
    public var safetyPad: Double
    public var beamWidth: Int
    public var stages: [Int]
    public var preferredY: Double
    public var cachedInput: SimInput
    private var lastActionIdx: Int
    public var lastDecisionTick: Int

    public init(options: SkilledSolverOptions = SkilledSolverOptions()) {
        self.decisionStride = options.decisionStride
        self.safetyPad = options.safetyPad
        self.beamWidth = options.beamWidth
        self.stages = options.stages
        self.preferredY = options.preferredY
        self.cachedInput = kActions[0].input
        self.lastActionIdx = 0
        self.lastDecisionTick = -999
    }

    public func reset() {
        self.cachedInput = kActions[0].input
        self.lastActionIdx = 0
        self.lastDecisionTick = -999
    }

    public func decide(_ sim: TerrapinSim) -> SimInput {
        if sim.state == .freeSky {
            let tx = kColsD / 2.0 + sin(sim.skyTime * 0.45) * 12.0
            let ty = Double(SimConst.playRows) * 0.48 + sin(sim.skyTime * 0.72) * 4.0
            return SimInput(
                left: sim.turtle.x > tx + 2.4,
                right: sim.turtle.x < tx - 2.4,
                up: sim.turtle.y > ty + 1.8,
                down: sim.turtle.y < ty - 1.8
            )
        }
        if sim.state != .playing { return kActions[0].input }
        if sim.tick - self.lastDecisionTick < self.decisionStride {
            return self.cachedInput
        }
        self.lastDecisionTick = sim.tick

        let snap = captureWorldSnapshot(sim)
        let plan = self.planDetailed(snap, turtle: sim.turtle, safetyPad: self.safetyPad)
            ?? self.planDetailed(snap, turtle: sim.turtle, safetyPad: 0.0)

        self.lastActionIdx = plan?.actionIdx ?? 0
        self.cachedInput = kActions[self.lastActionIdx].input
        return self.cachedInput
    }

    private func planDetailed(_ snap: WorldSnapshot, turtle: TurtleState, safetyPad: Double) -> DetailedPlan? {
        var beam: [RolloutState] = [RolloutState(
            alive: true,
            x: turtle.x,
            y: turtle.y,
            vx: turtle.vx,
            vy: turtle.vy,
            elapsed: 0,
            scrolled: 0,
            stepIdx: 0,
            minClear: 12.0,
            scoreBonus: 0,
            collectedMask: 0,
            wp1x: turtle.x,
            wp1y: turtle.y,
            wp2x: turtle.x,
            wp2y: turtle.y,
            lastActionIdx: self.lastActionIdx,
            firstActionIdx: -1,
            rank: 0,
            order: 0
        )]

        var bestDead: RolloutState? = nil
        let stageCount = self.stages.count

        for sIdx in 0..<stageCount {
            let segTicks = self.stages[sIdx]
            var nextAlive: [RolloutState] = []
            nextAlive.reserveCapacity(beam.count * 9)
            var ord = 0

            for b in 0..<beam.count {
                let st = beam[b]
                var aIdx = 0
                while aIdx < 9 {
                    var child = rolloutSegment(snap, state: st, actionIdx: aIdx, ticks: segTicks, safetyPad: safetyPad, preferredY: self.preferredY)
                    if sIdx == 0 { child.firstActionIdx = aIdx }
                    if sIdx == 1 {
                        child.wp1x = child.x
                        child.wp1y = child.y
                    } else if sIdx == 2 {
                        child.wp2x = child.x
                        child.wp2y = child.y
                    }

                    if child.alive {
                        child.rank = scoreTerminal(snap, child, preferredY: self.preferredY)
                        child.order = ord
                        ord += 1
                        nextAlive.append(child)
                    } else if bestDead == nil || child.elapsed > bestDead!.elapsed {
                        bestDead = child
                    }
                    aIdx += 1
                }
            }

            if nextAlive.isEmpty {
                if safetyPad > 0 { return nil }
                let fa = (bestDead?.firstActionIdx ?? -1)
                return DetailedPlan(
                    actionIdx: fa >= 0 ? fa : 0,
                    wp1x: bestDead?.wp1x ?? turtle.x,
                    wp1y: bestDead?.wp1y ?? turtle.y,
                    wp2x: bestDead?.wp2x ?? turtle.x,
                    wp2y: bestDead?.wp2y ?? turtle.y,
                    minClear: 0
                )
            }

            let isFinalStage = sIdx == stageCount - 1
            if isFinalStage {
                nextAlive.sort { a, b in
                    if a.rank != b.rank { return a.rank > b.rank }
                    return a.order < b.order
                }
                var chosen = nextAlive[0]
                if chosen.firstActionIdx >= 0 && chosen.firstActionIdx != self.lastActionIdx {
                    var prevBest: RolloutState? = nil
                    for cand in nextAlive {
                        if cand.firstActionIdx == self.lastActionIdx {
                            prevBest = cand
                            break
                        }
                    }
                    if let pb = prevBest, pb.minClear >= 2.3 {
                        let reversesX = kActionDx[chosen.firstActionIdx] * kActionDx[self.lastActionIdx] < 0
                        let reversesY = kActionDy[chosen.firstActionIdx] * kActionDy[self.lastActionIdx] < 0
                        let switchMargin = (reversesX || reversesY) ? 12.0 : 6.0
                        if pb.rank >= chosen.rank - switchMargin {
                            chosen = pb
                        }
                    }
                }
                return DetailedPlan(
                    actionIdx: chosen.firstActionIdx >= 0 ? chosen.firstActionIdx : 0,
                    wp1x: chosen.wp1x,
                    wp1y: chosen.wp1y,
                    wp2x: chosen.wp2x,
                    wp2y: chosen.wp2y,
                    minClear: chosen.minClear
                )
            }

            if nextAlive.count <= self.beamWidth {
                beam = nextAlive
                continue
            }

            var pruned: [RolloutState] = []
            pruned.reserveCapacity(self.beamWidth)
            func addUnique(_ cand: RolloutState, minDx: Double = 1.1, minDy: Double = 1.4) {
                if pruned.count >= self.beamWidth { return }
                for p in pruned {
                    if abs(cand.x - p.x) < minDx && abs(cand.y - p.y) < minDy { return }
                }
                pruned.append(cand)
            }

            var minXSt = nextAlive[0]
            var maxXSt = nextAlive[0]
            var minYSt = nextAlive[0]
            var maxYSt = nextAlive[0]
            for i in 1..<nextAlive.count {
                let c = nextAlive[i]
                if c.x < minXSt.x { minXSt = c }
                if c.x > maxXSt.x { maxXSt = c }
                if c.y < minYSt.y { minYSt = c }
                if c.y > maxYSt.y { maxYSt = c }
            }
            addUnique(minXSt, minDx: 0.4, minDy: 0.4)
            addUnique(maxXSt, minDx: 0.4, minDy: 0.4)
            addUnique(minYSt, minDx: 0.4, minDy: 0.4)
            addUnique(maxYSt, minDx: 0.4, minDy: 0.4)

            nextAlive.sort { a, b in
                let ka = a.minClear * 12.0 + a.rank * 0.35
                let kb = b.minClear * 12.0 + b.rank * 0.35
                if ka != kb { return ka > kb }
                return a.order < b.order
            }
            for cand in nextAlive {
                if pruned.count >= self.beamWidth { break }
                addUnique(cand, minDx: 1.1, minDy: 1.4)
            }
            beam = !pruned.isEmpty ? pruned : Array(nextAlive.prefix(self.beamWidth))
        }

        let fb = beam[0]
        return DetailedPlan(
            actionIdx: fb.firstActionIdx >= 0 ? fb.firstActionIdx : 0,
            wp1x: fb.wp1x,
            wp1y: fb.wp1y,
            wp2x: fb.wp2x,
            wp2y: fb.wp2y,
            minClear: fb.minClear
        )
    }
}

private struct SmoothCurveResult {
    let alive: Bool
    let minClear: Double
    let lootScore: Double
    let endX: Double
    let endY: Double
    let firstStepX: Double
    let firstStepY: Double
    let firstVx: Double
    let firstVy: Double
}

private func rolloutSmoothCurve(
    _ snap: WorldSnapshot,
    x0: Double,
    y0: Double,
    vx0: Double,
    vy0: Double,
    goalX: Double,
    goalY: Double,
    ticks: Int,
    safetyPad: Double,
    maxVx: Double,
    maxVy: Double
) -> SmoothCurveResult {
    var x = x0
    var y = y0
    var vx = vx0
    var vy = vy0
    var minClear = 12.0
    var lootScore = 0.0
    var collectedMask = 0
    var firstStepX = x0
    var firstStepY = y0
    var firstVx = vx0
    var firstVy = vy0

    let dScroll = snap.speed * kFixedDt
    let velAlpha = 1.0 - exp(-12.5 * kFixedDt)
    let curCount = snap.currents.count
    let lootCount = snap.loot.count

    var step = 1
    while step <= ticks {
        let elapsed = Double(step) * kFixedDt
        let scrolled = Double(step) * dScroll

        var driftVx = 0.0
        var driftVy = 0.0
        if curCount > 0 {
            var ci = 0
            while ci < curCount {
                let cur = snap.currents[ci]
                ci += 1
                let cy = cur.y + scrolled
                let halfH = cur.h * 0.5
                let distY = y >= cy ? (y - cy) : (cy - y)
                if distY < halfH {
                    let r = (halfH - distY) / 1.2
                    let ramp = r < 1.0 ? r : 1.0
                    driftVx += cur.fx * ramp
                    driftVy += cur.fy * ramp
                }
            }
        }

        let errX = goalX - x
        let errY = goalY - y
        var desiredVx = errX * 6.2
        if desiredVx > maxVx { desiredVx = maxVx } else if desiredVx < -maxVx { desiredVx = -maxVx }
        var desiredVy = errY * 5.8
        if desiredVy > maxVy { desiredVy = maxVy } else if desiredVy < -maxVy { desiredVy = -maxVy }
        vx += (desiredVx - vx) * velAlpha
        vy += (desiredVy - vy) * velAlpha
        if errX > -0.08 && errX < 0.08 && vx > -0.8 && vx < 0.8 { vx = 0.0 }
        if errY > -0.08 && errY < 0.08 && vy > -0.8 && vy < 0.8 { vy = 0.0 }

        var nextX = x + vx * kFixedDt
        if nextX < kTurtleMinX { nextX = kTurtleMinX } else if nextX > kTurtleMaxX { nextX = kTurtleMaxX }
        var nextY = y + vy * kFixedDt
        if nextY < kTurtleMinY { nextY = kTurtleMinY } else if nextY > kTurtleMaxY { nextY = kTurtleMaxY }
        x = nextX
        y = nextY

        if step == 1 {
            var fx = nextX - driftVx * kFixedDt
            if fx < kTurtleMinX { fx = kTurtleMinX } else if fx > kTurtleMaxX { fx = kTurtleMaxX }
            var fy = nextY - driftVy * kFixedDt
            if fy < kTurtleMinY { fy = kTurtleMinY } else if fy > kTurtleMaxY { fy = kTurtleMaxY }
            firstStepX = fx
            firstStepY = fy
            firstVx = vx
            firstVy = vy
        }

        let res = checkStateAt(snap, x: x, y: y, elapsed: elapsed, scrolled: scrolled, safetyPad: safetyPad, stepIdx: step)
        if res.hit {
            return SmoothCurveResult(
                alive: false, minClear: -1, lootScore: -10000,
                endX: x, endY: y,
                firstStepX: firstStepX, firstStepY: firstStepY,
                firstVx: firstVx, firstVy: firstVy
            )
        }
        if res.clearance < minClear { minClear = res.clearance }

        if res.clearance >= 2.1 && step <= 48 && lootCount > 0 {
            var li = 0
            while li < lootCount {
                let bit = 1 << li
                if (collectedMask & bit) == 0 {
                    let lt = snap.loot[li]
                    let ly = lt.y + scrolled
                    let dyL = y >= ly ? (y - ly) : (ly - y)
                    if dyL < 1.85 {
                        let dxL = x >= lt.x ? (x - lt.x) : (lt.x - x)
                        if dxL < 2.3 {
                            collectedMask |= bit
                            lootScore += lt.value
                        }
                    }
                }
                li += 1
            }
        }
        step += 1
    }

    return SmoothCurveResult(
        alive: true, minClear: minClear, lootScore: lootScore,
        endX: x, endY: y,
        firstStepX: firstStepX, firstStepY: firstStepY,
        firstVx: firstVx, firstVy: firstVy
    )
}

/// HumanAutopilot: Smooth, decisive, human-like continuous-curve autopilot for live AI: ON.
public final class HumanAutopilot: BotController {
    public let planner: SkilledSolver
    public var committedGoalX: Double
    public var committedGoalY: Double
    public var velX: Double
    public var velY: Double
    public var initialized: Bool
    public var lastEvalTick: Int
    public var preferredY: Double
    public var fallbackCooldown: Int

    public init(options: SkilledSolverOptions = SkilledSolverOptions(safetyPad: 0.25, preferredY: 21.0)) {
        self.preferredY = options.preferredY
        self.planner = SkilledSolver(options: SkilledSolverOptions(
            decisionStride: 2,
            safetyPad: options.safetyPad,
            preferredY: options.preferredY
        ))
        self.committedGoalX = kColsD / 2.0
        self.committedGoalY = self.preferredY
        self.velX = 0
        self.velY = 0
        self.initialized = false
        self.lastEvalTick = -999
        self.fallbackCooldown = 0
    }

    public func reset() {
        self.planner.reset()
        self.initialized = false
        self.velX = 0
        self.velY = 0
        self.lastEvalTick = -999
        self.fallbackCooldown = 0
    }

    public func decide(_ sim: TerrapinSim) -> SimInput {
        let t = sim.turtle
        if sim.state == .freeSky {
            let tx = kColsD / 2.0 + sin(sim.skyTime * 0.42) * 13.0
            let ty = Double(SimConst.playRows) * 0.48 + sin(sim.skyTime * 0.84) * 3.8
            if !self.initialized {
                self.committedGoalX = t.x
                self.committedGoalY = t.y
                self.initialized = true
            }
            let alpha = 1.0 - exp(-3.5 * kFixedDt)
            self.committedGoalX += (tx - self.committedGoalX) * alpha
            self.committedGoalY += (ty - self.committedGoalY) * alpha
            return SimInput(
                left: false, right: false, up: false, down: false,
                pointerActive: true,
                pointerTargetX: self.committedGoalX,
                pointerTargetY: self.committedGoalY
            )
        }

        if sim.state != .playing { return kActions[0].input }

        if !self.initialized {
            self.committedGoalX = t.x
            self.committedGoalY = self.preferredY
            self.velX = 0
            self.velY = 0
            self.initialized = true
        }

        let snap = captureWorldSnapshot(sim)

        let horizonTicks = max(24, min(48, jsRoundInt((15.5 / max(10.0, snap.speed)) * 60.0)))
        let baseMaxVx = 28.0 + min(18.0, max(0.0, snap.speed - 14.0) * 0.75)
        let baseMaxVy = 22.0 + min(12.0, max(0.0, snap.speed - 14.0) * 0.5)

        let needReeval = sim.tick - self.lastEvalTick >= 3 || self.fallbackCooldown > 0
        if needReeval {
            self.lastEvalTick = sim.tick

            var candXs: [Double] = [self.committedGoalX, t.x]
            let baseRowOffset = -kTopBufferD + snap.scrollRowAccum
            let probeRows = [6.0, 12.0, 18.0]
            for pr in probeRows {
                let rIdx = max(0, min(snap.nRows - 1, Int(floor((t.y - pr) - baseRowOffset))))
                let l = snap.leftArr[rIdx]
                let r = snap.rightArr[rIdx]
                let fl = snap.fLeftArr[rIdx]
                let fr = snap.fRightArr[rIdx]
                if fl > 0 && fr >= fl {
                    candXs.append((l + fl) * 0.5)
                    candXs.append((fr + r) * 0.5)
                } else if l >= 0 {
                    candXs.append((l + r) * 0.5)
                }
            }

            var lootIndexed: [(idx: Int, lt: SnapLoot, pri: Double)] = []
            for (i, lt) in snap.loot.enumerated() {
                if lt.y < t.y - 1.5 && lt.y > t.y - 24.0 {
                    lootIndexed.append((i, lt, lt.value - abs(lt.x - t.x) * 0.4))
                }
            }
            lootIndexed.sort { a, b in
                if a.pri != b.pri { return a.pri > b.pri }
                return a.idx < b.idx
            }
            for i in 0..<min(5, lootIndexed.count) {
                candXs.append(lootIndexed[i].lt.x)
            }

            let offsets = [-12.0, -8.0, -4.5, 4.5, 8.0, 12.0]
            for off in offsets {
                let cx = max(kTurtleMinX + 1.0, min(kTurtleMaxX - 1.0, t.x + off))
                candXs.append(cx)
            }

            var uniqXs: [Double] = []
            uniqXs.reserveCapacity(candXs.count)
            for rawX in candXs {
                let xVal = max(kTurtleMinX + 0.5, min(kTurtleMaxX - 0.5, rawX))
                var dup = false
                for ux in uniqXs {
                    if abs(ux - xVal) < 0.75 {
                        dup = true
                        break
                    }
                }
                if !dup { uniqXs.append(xVal) }
            }

            let candYs: [Double]
            if let laserY = snap.activeLaserTargetY {
                candYs = [laserY, self.preferredY]
            } else if snap.needsVerticalDodge {
                candYs = [self.preferredY, 16.5, 25.0]
            } else {
                candYs = [self.preferredY]
            }

            let lookIdx = max(0, min(snap.nRows - 1, Int(floor((t.y - 14.0) - baseRowOffset))))
            let lookMid = (snap.leftArr[lookIdx] + snap.rightArr[lookIdx]) * 0.5

            var bestScore = -Double.infinity
            var bestGx = self.committedGoalX
            var bestGy = self.committedGoalY
            var bestClear = -1.0
            var foundSafe = false

            for gy in candYs {
                for gx in uniqXs {
                    let r = rolloutSmoothCurve(
                        snap,
                        x0: t.x, y0: t.y, vx0: self.velX, vy0: self.velY,
                        goalX: gx, goalY: gy,
                        ticks: horizonTicks, safetyPad: 0.30,
                        maxVx: baseMaxVx, maxVy: baseMaxVy
                    )
                    if !r.alive { continue }

                    foundSafe = true
                    var score = min(4.8, r.minClear) * 18.0 + r.lootScore * 1.35

                    let dGoalX = abs(gx - self.committedGoalX)
                    let dGoalY = abs(gy - self.committedGoalY)
                    if dGoalX < 0.9 && dGoalY < 0.9 {
                        score += 9.5
                    } else {
                        score -= dGoalX * 0.55 + dGoalY * 0.9
                        if abs(self.velX) > 3.5 && (gx - t.x) * self.velX < -1.0 {
                            score -= 6.0
                        }
                    }

                    score -= max(0.0, abs(r.endX - lookMid) - 2.5) * 0.7

                    let targetCruiseY = snap.activeLaserTargetY ?? self.preferredY
                    score -= abs(gy - targetCruiseY) * (snap.activeLaserTargetY != nil ? 4.5 : 1.8)

                    if score > bestScore {
                        bestScore = score
                        bestGx = gx
                        bestGy = gy
                        bestClear = r.minClear
                    }
                }
            }

            if foundSafe && bestClear >= 1.0 {
                self.committedGoalX = bestGx
                self.committedGoalY = bestGy
                if self.fallbackCooldown > 0 { self.fallbackCooldown -= 1 }
            } else {
                self.fallbackCooldown = 4
            }
        }

        if self.fallbackCooldown > 0 {
            self.fallbackCooldown -= 1
            let kbInput = self.planner.decide(sim)
            self.velX = t.vx
            self.velY = t.vy
            self.committedGoalX = t.x
            self.committedGoalY = snap.needsVerticalDodge ? t.y : self.preferredY
            return kbInput
        }

        let step = rolloutSmoothCurve(
            snap,
            x0: t.x, y0: t.y, vx0: self.velX, vy0: self.velY,
            goalX: self.committedGoalX, goalY: self.committedGoalY,
            ticks: 14, safetyPad: 0.24,
            maxVx: baseMaxVx, maxVy: baseMaxVy
        )
        if !step.alive || step.minClear < 0.75 {
            self.fallbackCooldown = 4
            let kbInput = self.planner.decide(sim)
            self.velX = t.vx
            self.velY = t.vy
            self.committedGoalX = t.x
            self.committedGoalY = snap.needsVerticalDodge ? t.y : self.preferredY
            return kbInput
        }

        self.velX = step.firstVx
        self.velY = step.firstVy
        return SimInput(
            left: false, right: false, up: false, down: false,
            pointerActive: true,
            pointerTargetX: step.firstStepX,
            pointerTargetY: step.firstStepY
        )
    }
}

// =============================================================================
// CALIBRATED BASELINE BOTS & TELEMETRY HELPERS
// =============================================================================

public final class CenterBot: BotController {
    public init() {}
    public func reset() {}

    public func decide(_ sim: TerrapinSim) -> SimInput {
        let t = sim.turtle
        guard let row = sim.getRowAtY(t.y - 4.0) ?? sim.getRowAtY(t.y) else {
            return kActions[0].input
        }
        let spans = getOpenSpans(row)
        guard var best = spans.first else { return kActions[0].input }
        for i in 1..<spans.count {
            let s = spans[i]
            if (s.b - s.a) > (best.b - best.a) { best = s }
        }
        let targetX = (best.a + best.b) * 0.5
        let targetY = Double(SimConst.playRows) - 6.5
        return SimInput(
            left: t.x > targetX + 0.8,
            right: t.x < targetX - 0.8,
            up: t.y > targetY + 0.8,
            down: t.y < targetY - 0.8
        )
    }
}

public final class GreedyShortBot: BotController {
    public init() {}
    public func reset() {}

    public func decide(_ sim: TerrapinSim) -> SimInput {
        let t = sim.turtle
        guard let row = sim.getRowAtY(t.y - 5.0) ?? sim.getRowAtY(t.y) else {
            return kActions[0].input
        }

        let nav = getNavigableIntervals(row, pad: 0.3)
        var targetX = t.x
        if var bestSpan = nav.first {
            for i in 1..<nav.count {
                if (nav[i].b - nav[i].a) > (bestSpan.b - bestSpan.a) {
                    bestSpan = nav[i]
                }
            }
            targetX = (bestSpan.a + bestSpan.b) * 0.5
            for ob in sim.obstacles {
                if ob.type == .laser { continue }
                if ob.y > t.y - 8.5 && ob.y < t.y + 1.2 {
                    let hx = ob.w * 0.5 + 1.6
                    if abs(targetX - ob.x) < hx {
                        let leftOpt = ob.x - hx - 1.2
                        let rightOpt = ob.x + hx + 1.2
                        let leftOk = leftOpt >= bestSpan.a
                        let rightOk = rightOpt <= bestSpan.b
                        if leftOk && rightOk {
                            targetX = abs(t.x - leftOpt) <= abs(t.x - rightOpt) ? leftOpt : rightOpt
                        } else if leftOk {
                            targetX = leftOpt
                        } else if rightOk {
                            targetX = rightOpt
                        }
                    }
                }
            }
            targetX = max(bestSpan.a + 0.4, min(bestSpan.b - 0.4, targetX))
        }

        let targetY = Double(SimConst.playRows) - 6.5
        return SimInput(
            left: t.x > targetX + 0.6,
            right: t.x < targetX - 0.6,
            up: t.y > targetY + 0.8,
            down: t.y < targetY - 0.8
        )
    }
}

public func wouldStraightLineCrash(_ sim: TerrapinSim, lookTicks: Int = 30) -> Bool {
    let snap = captureWorldSnapshot(sim)
    let st = RolloutState(
        alive: true,
        x: sim.turtle.x,
        y: sim.turtle.y,
        vx: 0,
        vy: 0,
        elapsed: 0,
        scrolled: 0,
        stepIdx: 0,
        minClear: 12.0,
        scoreBonus: 0,
        collectedMask: 0,
        wp1x: sim.turtle.x,
        wp1y: sim.turtle.y,
        wp2x: sim.turtle.x,
        wp2y: sim.turtle.y,
        lastActionIdx: 0,
        firstActionIdx: 0,
        rank: 0,
        order: 0
    )
    let res = rolloutSegment(snap, state: st, actionIdx: 0, ticks: lookTicks, safetyPad: 0.0)
    return !res.alive
}

public func measureCurrentClearance(_ sim: TerrapinSim) -> Double {
    let snap = captureWorldSnapshot(sim)
    let res = checkStateAt(snap, x: sim.turtle.x, y: sim.turtle.y, elapsed: 0, scrolled: 0, safetyPad: 0)
    return res.clearance
}
