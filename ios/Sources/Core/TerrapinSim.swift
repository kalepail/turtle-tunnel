import Foundation

// =============================================================================
// TERRAPIN TUNNEL — DETERMINISTIC SEEDED CORE SIMULATION
// Exact 1:1 IEEE-754 Double port of src/game-core.ts (commit 62784d6).
// Pure Swift (zero UIKit / Metal / Audio), pre-allocated pools, unique entity IDs.
// =============================================================================

public final class TerrapinSim {
    public var emitEvents: Bool
    public var ignorePowerups: Bool
    public var seedLabel: String
    public var seedUint32: UInt32
    internal var rng: Mulberry32

    public var state: GameState = .attract
    public var tick: Int = 0
    public var globalTime: Double = 0
    public var score: Double = 0
    public var distance: Double = 0
    public var combo: Int = 0
    public var comboTimer: Double = 0
    public var maxCombo: Int = 0
    public var gemsCollected: Int = 0
    public var starsCollected: Int = 0
    public var crystalsCollected: Int = 0
    public var relicsCollected: Int = 0
    public var zone1Ticks: Int = 0
    public var zone1BackTicks: Int = 0
    public var zone1StarsSpawned: Int = 0
    public var zone1StarsCollected: Int = 0
    public var nearMissCount: Int = 0
    public var missilesBaited: Int = 0
    public var missileKills: Int = 0
    public var zoneIdx: Int = 0
    public var loopCount: Int = 1
    public var crashCause: String = "CAVERN IMPACT"
    public var crashTimer: Double = 0

    public var scrollRowAccum: Double = 0
    public var generatedRows: Int = 0
    public var baseSpeed: Double = SimConst.baseSpeed

    // Procedural tunnel generator state
    public var tunnelCenter: Double = Double(SimConst.cols) / 2.0
    public var tunnelTargetCenter: Double = Double(SimConst.cols) / 2.0
    public var tunnelWidth: Double = 32.0
    public var tunnelTargetWidth: Double = 30.0
    public var tunnelNoisePhase: Double = 0
    public var forkRemaining: Int = 0
    public var forkCenter: Int = SimConst.cols / 2
    public var forkHalfW: Int = 2
    public var forkCooldown: Int = 45
    public var alcoveRemaining: Int = 0
    public var alcoveExitCooldown: Int = 0
    public var alcoveSide: Int = 0
    public var alcoveDepth: Int = 0
    public var obstacleCooldown: Int = 14
    public var laserCooldown: Int = 28
    public var turretCooldown: Int = 22
    public var missileCooldown: Int = 36
    public var currentCooldown: Int = 26
    public var rowsSinceObstacle: Int = 99
    public var powerupCooldown: Int = 28
    public var gemLineRemaining: Int = 0
    public var gemLineCol: Double = Double(SimConst.cols) / 2.0
    public var gemLineDrift: Double = 0

    // Summit & Free Sky state
    public var summitApproachShown: Bool = false
    public var summitCleared: Bool = false
    public var victoryScore: Double = 0
    public var skyTime: Double = 0
    public var skyScrollSpeed: Double = SimConst.baseSpeed
    public var breachFlareRows: Int = 0

    public var safeIntervals: [Interval] = []
    public var collectibles: [Collectible] = []
    public var obstacles: [Obstacle] = []
    public var projectiles: [Projectile] = []
    public var currents: [Current] = []
    public var lastDriftX: Double = 0
    public var lastDriftY: Double = 0
    public var activeCurrentKind: CurrentKind? = nil
    public var events: [SimEvent] = []
    public var turtle: TurtleState = TurtleState()
    public var tunnelRows: [TunnelRow] = []

    private var nextEntityId: UInt64 = 1

    public init(options: SimOptions = SimOptions()) {
        self.emitEvents = options.emitEvents
        self.ignorePowerups = options.ignorePowerups
        self.seedLabel = normalizeSeedLabel(options.seed)
        self.seedUint32 = hashSeed(self.seedLabel)
        self.rng = Mulberry32(seed: self.seedUint32)
        self.tunnelRows.reserveCapacity(SimConst.bufferRows + 2)
        self.collectibles.reserveCapacity(64)
        self.obstacles.reserveCapacity(32)
        self.projectiles.reserveCapacity(16)
        self.currents.reserveCapacity(8)
        self.events.reserveCapacity(32)
        self.safeIntervals.reserveCapacity(8)
        self.reset(targetState: options.initialState, seedOverride: options.seed)
    }

    @inline(__always)
    private func allocEntityId() -> UInt64 {
        let id = nextEntityId
        nextEntityId &+= 1
        return id
    }

    public func reset(targetState: GameState = .playing, seedOverride: String? = nil) {
        if let s = seedOverride {
            self.seedLabel = normalizeSeedLabel(s)
            self.seedUint32 = hashSeed(self.seedLabel)
        }
        self.rng = Mulberry32(seed: self.seedUint32)
        self.nextEntityId = 1

        self.state = targetState
        self.tick = 0
        self.globalTime = 0
        self.score = 0
        self.distance = 0
        self.combo = 0
        self.comboTimer = 0
        self.maxCombo = 0
        self.gemsCollected = 0
        self.starsCollected = 0
        self.crystalsCollected = 0
        self.relicsCollected = 0
        self.zone1Ticks = 0
        self.zone1BackTicks = 0
        self.zone1StarsSpawned = 0
        self.zone1StarsCollected = 0
        self.nearMissCount = 0
        self.missilesBaited = 0
        self.missileKills = 0
        self.zoneIdx = 0
        self.loopCount = 1
        self.crashCause = "CAVERN IMPACT"
        self.crashTimer = 0

        self.scrollRowAccum = 0
        self.generatedRows = 0
        self.baseSpeed = SimConst.baseSpeed

        // Procedural tunnel generator state
        let halfCols = Double(SimConst.cols) / 2.0
        self.tunnelCenter = halfCols
        self.tunnelTargetCenter = halfCols
        self.tunnelWidth = 32.0
        self.tunnelTargetWidth = 30.0
        self.tunnelNoisePhase = 0
        self.forkRemaining = 0
        self.forkCenter = SimConst.cols / 2
        self.forkHalfW = 2
        self.forkCooldown = 45
        self.alcoveRemaining = 0
        self.alcoveExitCooldown = 0
        self.alcoveSide = 0
        self.alcoveDepth = 0
        self.obstacleCooldown = 14
        self.laserCooldown = 28
        self.turretCooldown = 22
        self.missileCooldown = 36
        self.currentCooldown = 26
        self.rowsSinceObstacle = 99
        self.powerupCooldown = 28
        self.gemLineRemaining = 0
        self.gemLineCol = halfCols
        self.gemLineDrift = 0

        // Summit & Free Sky state
        self.summitApproachShown = false
        self.summitCleared = false
        self.victoryScore = 0
        self.skyTime = 0
        self.skyScrollSpeed = SimConst.baseSpeed
        self.breachFlareRows = 0

        // Kinematic reachability envelope tracked across generated rows.
        self.safeIntervals.removeAll(keepingCapacity: true)
        self.safeIntervals.append(Interval(halfCols - 12.0, halfCols + 12.0))

        self.collectibles.removeAll(keepingCapacity: true)
        self.obstacles.removeAll(keepingCapacity: true)
        self.projectiles.removeAll(keepingCapacity: true)
        self.currents.removeAll(keepingCapacity: true)
        self.lastDriftX = 0
        self.lastDriftY = 0
        self.activeCurrentKind = nil
        self.events.removeAll(keepingCapacity: true)

        let startY = Double(SimConst.playRows) - 6.5
        self.turtle = TurtleState(
            x: halfCols,
            y: startY,
            vx: 0,
            vy: 0,
            bank: 0,
            shield: false,
            invulnTimer: 0,
            magnetTimer: 0,
            turboTimer: 0,
            chronoTimer: 0,
            doubleTimer: 0,
            nearMissCooldown: 0,
            pointerDriven: false,
            sweepPrevX: halfCols,
            sweepPrevY: startY
        )

        self.tunnelRows.removeAll(keepingCapacity: true)
        for _ in 0..<SimConst.bufferRows {
            let rn = self.generatedRows
            self.generatedRows += 1
            self.tunnelRows.insert(self.makeTunnelRow(rowNum: rn, isSafeIntro: true), at: 0)
        }
    }

    @inline(__always)
    public func emit(_ ev: SimEvent) {
        if emitEvents {
            events.append(ev)
        }
    }

    public func drainEvents() -> [SimEvent] {
        if events.isEmpty { return [] }
        let out = events
        events.removeAll(keepingCapacity: true)
        return out
    }

    /// Single-pass 9-cavern escalation curve up to SUMMIT_ALTITUDE (3,780m):
    /// Smoothly climbs from 12.8 rows/s (Moss Grotto) to 30.1 rows/s (Solar Corona breach).
    @inline(__always)
    public func getNominalScrollSpeed(dist: Double? = nil) -> Double {
        let d = dist ?? self.distance
        let p = max(0.0, min(1.0, d / SimConst.summitAltitude))
        return self.baseSpeed * (1.0 + p * 1.35)
    }

    @inline(__always)
    public func getCurrentScrollSpeed(isAttract: Bool? = nil) -> Double {
        if self.state == .freeSky { return self.skyScrollSpeed }
        let attract = isAttract ?? (self.state == .attract)
        var speed = attract ? SimConst.baseSpeed : getNominalScrollSpeed(dist: self.distance)
        if self.turtle.turboTimer > 0 {
            speed *= 1.82
        } else if self.turtle.chronoTimer > 0 {
            speed *= 0.56
        }
        return speed
    }

    /// Backwards-compatible alias preserved from Phase 0 SimStub.
    @inline(__always)
    public func currentSpeed() -> Double {
        getCurrentScrollSpeed()
    }

    /// Jump near the summit for live previewing the cavern breach & Free Sky -> Space transition.
    public func jumpNearSummit(startDistance: Double? = nil) {
        let target = startDistance ?? (SimConst.summitOpenAlt - 20.0)
        self.distance = max(0.0, min(SimConst.summitAltitude - 20.0, target))
        let zInfo = zoneForDistance(self.distance)
        self.zoneIdx = zInfo.idx
        self.loopCount = zInfo.loop
        self.summitApproachShown = self.distance >= SimConst.summitApproachAlt
        self.obstacles.removeAll(keepingCapacity: true)
        self.projectiles.removeAll(keepingCapacity: true)
        self.currents.removeAll(keepingCapacity: true)
        self.collectibles.removeAll(keepingCapacity: true)
        self.turtle.x = Double(SimConst.cols) / 2.0
        self.turtle.y = 23.0
        self.turtle.vx = 0
        self.turtle.vy = 0
        self.turtle.invulnTimer = 3.5
    }

    @inline(__always)
    public func getMultiplier() -> Int {
        let comboMult = min(5, 1 + (self.combo / 5))
        return comboMult * (self.turtle.doubleTimer > 0 ? 2 : 1)
    }

    @inline(__always)
    public func getRowAtY(_ py: Double) -> TunnelRow? {
        let idx = Int(floor(py - (-Double(SimConst.topBufferRows) + self.scrollRowAccum)))
        if idx < 0 || idx >= self.tunnelRows.count { return nil }
        return self.tunnelRows[idx]
    }

    // -------------------------------------------------------------------------
    // PROCEDURAL TUNNEL & OBSTACLE GENERATOR (WITH KINEMATIC FEASIBILITY GUARD)
    // -------------------------------------------------------------------------
    internal func makeTunnelRow(rowNum: Int, isSafeIntro: Bool = false) -> TunnelRow {
        self.tunnelNoisePhase += 0.11

        // Open sky rows once in FREE_SKY or once the summit breach has flared completely open
        if self.state == .freeSky || self.distance >= SimConst.summitOpenAlt {
            let rowSeed = (UInt32(truncatingIfNeeded: rowNum) &* 2654435761) ^ self.seedUint32
            if self.state == .freeSky || self.breachFlareRows >= 18 {
                return TunnelRow(
                    rowNum: rowNum,
                    left: -1,
                    right: SimConst.cols,
                    forkLeft: -1,
                    forkRight: -1,
                    zone: SimConst.finaleZoneIdx,
                    seed: rowSeed,
                    openSky: true
                )
            }
            // Dramatically peel cavern walls outward to carve the surface opening
            self.breachFlareRows += 1
            let prev = self.tunnelRows.first
            let prevL = prev?.left ?? jsRoundInt(self.tunnelCenter - self.tunnelWidth / 2.0)
            let prevR = prev?.right ?? jsRoundInt(self.tunnelCenter + self.tunnelWidth / 2.0)
            let step = self.breachFlareRows <= 4 ? 1 : 2
            let nextL = prevL <= 0 ? -1 : prevL - step
            let nextR = prevR >= SimConst.cols - 1 ? SimConst.cols : prevR + step
            return TunnelRow(
                rowNum: rowNum,
                left: nextL,
                right: nextR,
                forkLeft: -1,
                forkRight: -1,
                zone: zoneForDistance(self.distance).idx,
                seed: rowSeed,
                openSky: nextL < 0 && nextR >= SimConst.cols
            )
        }

        // Single-pass 9-cavern escalation: tunnel narrows smoothly from 27..33 down to 15..20 by Solar Corona
        let diff = min(1.0, self.distance / SimConst.finaleAltitude)
        let lateRamp = max(0.0, min(1.0, (self.distance - 1680.0) / (SimConst.summitAltitude - 1680.0)))
        let minW = max(15.0, jsRound(27.0 - diff * 9.0 - lateRamp * 3.0))
        let maxW = max(20.0, jsRound(33.0 - diff * 9.0 - lateRamp * 4.0))

        if isSafeIntro {
            self.tunnelCenter = Double(SimConst.cols) / 2.0
            self.tunnelWidth = 31.0
            let row = TunnelRow(
                rowNum: rowNum,
                left: Int(floor(self.tunnelCenter - self.tunnelWidth / 2.0)),
                right: Int(ceil(self.tunnelCenter + self.tunnelWidth / 2.0)),
                forkLeft: -1,
                forkRight: -1,
                zone: 0,
                seed: (UInt32(truncatingIfNeeded: rowNum) &* 7919) & 0xffff,
                openSky: false
            )
            self.safeIntervals = getNavigableIntervals(row, pad: 0.45)
            return row
        }

        // Periodically pick a new tunnel target center & width
        if rowNum % 12 == 0 {
            let margin = 5.0
            let halfW = self.tunnelWidth / 2.0
            let minC = margin + halfW
            let maxC = Double(SimConst.cols) - margin - halfW
            let swing = 9.0 + diff * 10.0
            self.tunnelTargetCenter = max(
                minC,
                min(maxC, self.tunnelCenter + (self.rng.next() * 2.0 - 1.0) * swing)
            )
            self.tunnelTargetWidth = minW + self.rng.next() * (maxW - minW)
        }

        // Smoothly steer center with curvature bounded well below V3 turtle lateral agility
        let nominalSpeedNow = self.getNominalScrollSpeed(dist: self.distance)
        let maxStep = min(0.64 + diff * 0.30, (SimConst.turtleMaxVx * 0.56) / nominalSpeedNow)
        let dc = max(
            -maxStep,
            min(
                maxStep,
                (self.tunnelTargetCenter - self.tunnelCenter) * 0.13 + DetMath.sin(self.tunnelNoisePhase) * 0.24
            )
        )
        self.tunnelCenter += dc
        self.tunnelWidth += (self.tunnelTargetWidth - self.tunnelWidth) * 0.085

        if self.forkRemaining > 0 {
            self.tunnelWidth = max(self.tunnelWidth, 30.0)
        }

        var left = jsRoundInt(self.tunnelCenter - self.tunnelWidth / 2.0)
        var right = jsRoundInt(self.tunnelCenter + self.tunnelWidth / 2.0)

        if left < 3 {
            right += (3 - left)
            left = 3
        }
        if right > SimConst.cols - 4 {
            left -= (right - (SimConst.cols - 4))
            right = SimConst.cols - 4
        }
        left = max(3, left)
        right = min(SimConst.cols - 4, right)
        self.tunnelCenter = Double(left + right) / 2.0

        // Save un-carved base walls so safeIntervals never relies on a temporary alcove pocket
        let baseLeft = left
        let baseRight = right

        // Side treasure alcove (preserve exact short-circuit RNG order!)
        if self.alcoveRemaining <= 0 && self.forkRemaining <= 0 && self.rng.next() < 0.018 && rowNum > 30 {
            let canLeft = left >= 8
            let canRight = right <= SimConst.cols - 9
            if canLeft || canRight {
                if canLeft && canRight {
                    self.alcoveSide = self.rng.next() < 0.5 ? -1 : 1
                } else {
                    self.alcoveSide = canLeft ? -1 : 1
                }
                self.alcoveRemaining = 9
                self.alcoveDepth = 4
            }
        }
        if self.alcoveRemaining > 0 {
            let shape = (self.alcoveRemaining == 9 || self.alcoveRemaining == 1) ? 2 : self.alcoveDepth
            if self.alcoveSide < 0 {
                left = max(2, left - shape)
            } else {
                right = min(SimConst.cols - 3, right + shape)
            }

            if self.alcoveRemaining == 5 && self.state == .playing {
                let rx = self.alcoveSide < 0 ? Double(left) + 2.5 : Double(right) - 2.5
                self.collectibles.append(Collectible(
                    id: allocEntityId(),
                    type: .relic,
                    x: rx,
                    y: SimConst.spawnY,
                    vx: 0,
                    pulse: self.rng.next() * 6.0
                ))
            }
            self.alcoveRemaining -= 1
            if self.alcoveRemaining == 0 {
                self.alcoveExitCooldown = 5
            }
        } else if self.alcoveExitCooldown > 0 {
            self.alcoveExitCooldown -= 1
        }

        // Branching cavern fork
        var forkLeft = -1
        var forkRight = -1
        if self.forkCooldown > 0 { self.forkCooldown -= 1 }
        if self.forkRemaining <= 0 &&
            self.forkCooldown <= 0 &&
            self.alcoveRemaining <= 0 &&
            self.rowsSinceObstacle >= 3 &&
            (right - left) >= 25 &&
            rowNum > 45 &&
            self.rng.next() < 0.055 {
            self.forkRemaining = 14 + Int(floor(self.rng.next() * 10.0))
            self.forkCenter = jsRoundInt(Double(left + right) / 2.0 + (self.rng.next() * 4.0 - 2.0))
            self.forkHalfW = 2
            self.forkCooldown = 46
        }
        if self.forkRemaining > 0 {
            let taper = (self.forkRemaining <= 2 || self.forkRemaining >= 13) ? 1 : self.forkHalfW
            forkLeft = max(left + 9, self.forkCenter - taper)
            forkRight = min(right - 9, self.forkCenter + taper)
            if forkRight < forkLeft {
                forkLeft = -1
                forkRight = -1
            }
            self.forkRemaining -= 1
        }

        let zInfo = zoneForDistance(self.distance)
        let row = TunnelRow(
            rowNum: rowNum,
            left: left,
            right: right,
            forkLeft: forkLeft,
            forkRight: forkRight,
            zone: zInfo.idx,
            seed: (UInt32(truncatingIfNeeded: rowNum) &* 2654435761) ^ self.seedUint32,
            openSky: false
        )

        // Propagate conservative reachable safe X envelope for this new row using un-carved base walls.
        let nominalSpeed = self.getNominalScrollSpeed(dist: self.distance)
        let maxLateralPerRow = 19.5 / nominalSpeed
        let baseRow = TunnelRow(
            rowNum: rowNum,
            left: baseLeft,
            right: baseRight,
            forkLeft: forkLeft,
            forkRight: forkRight,
            zone: zInfo.idx,
            seed: row.seed,
            openSky: false
        )
        let rowNav = getNavigableIntervals(baseRow, pad: 0.45)
        let expanded = expandIntervals(self.safeIntervals, delta: maxLateralPerRow)
        let nextSafe = intersectIntervals(expanded, rowNav)
        self.safeIntervals = !nextSafe.isEmpty ? nextSafe : rowNav

        self.rowsSinceObstacle += 1
        if self.laserCooldown > 0 { self.laserCooldown -= 1 }
        if self.turretCooldown > 0 { self.turretCooldown -= 1 }
        if self.missileCooldown > 0 { self.missileCooldown -= 1 }
        if self.currentCooldown > 0 { self.currentCooldown -= 1 }

        // Stop spawning new hazards right before the summit breach so the cavern mouth clears cleanly
        if (self.state == .playing || self.state == .attract) && self.distance < SimConst.summitOpenAlt - 25.0 {
            self.spawnForRow(row, diff: diff, loop: zInfo.loop)
        }

        return row
    }

    internal func testStaticObstacleFeasible(
        x: Double,
        w: Double,
        minLane: Double = 1.9,
        extraPad: Double = 0.65
    ) -> [Interval]? {
        let cutHalf = w * 0.5 + 1.15 + extraPad
        let remaining = subtractInterval(self.safeIntervals, cutLo: x - cutHalf, cutHi: x + cutHalf)
        if maxIntervalWidth(remaining) >= minLane {
            return remaining
        }
        return nil
    }

    internal func pickLegalLaserPhase(nominalSpeed: Double) -> Double {
        let margin = 0.20
        let bandMinY = 18.0
        let bandMaxY = 31.5

        func isPhasePassable(_ p0: Double) -> Bool {
            var y = bandMinY
            while y <= bandMaxY {
                let tStart = (y - 0.95 - SimConst.spawnY) / nominalSpeed - margin
                let tEnd = (y + 0.95 - SimConst.spawnY) / nominalSpeed + margin
                var ok = true
                for k in 0...4 {
                    let t = tStart + (tEnd - tStart) * (Double(k) / 4.0)
                    if isLaserActiveAt(phase: p0 + t, period: SimConst.laserPeriod) {
                        ok = false
                        break
                    }
                }
                if ok { return true }
                y += 1.0
            }
            return false
        }

        for _ in 0..<16 {
            let candidate = self.rng.next() * SimConst.laserPeriod
            if isPhasePassable(candidate) { return candidate }
        }

        let targetY = self.rng.next() < 0.5 ? 19.0 : 30.5
        let tMid = (targetY - SimConst.spawnY) / nominalSpeed
        let raw = 0.65 - tMid
        return ((raw.truncatingRemainder(dividingBy: SimConst.laserPeriod)) + SimConst.laserPeriod)
            .truncatingRemainder(dividingBy: SimConst.laserPeriod)
    }

    internal func spawnForRow(_ row: TunnelRow, diff: Double, loop: Int = 1) {
        let spans = getOpenSpans(row)
        if spans.isEmpty { return }

        // 0. Non-lethal environmental streams
        if self.currentCooldown <= 0 && row.rowNum > 28 && row.forkLeft < 0 {
            var curKind: CurrentKind? = nil
            var fx = 0.0
            var fy = 0.0
            var h = 9.0
            if row.zone == 1 && self.rng.next() < 0.055 {
                curKind = .water
                fx = (self.rng.next() < 0.5 ? -1.0 : 1.0) * (9.5 + diff * 3.0)
                h = 8.0
            } else if row.zone == 4 && self.rng.next() < 0.055 {
                curKind = .thermal
                fy = (self.rng.next() < 0.5 ? -1.0 : 1.0) * (9.5 + diff * 2.5)
                h = 8.5
            } else if row.zone == 7 && self.rng.next() < 0.065 {
                curKind = .gravity
                fx = (self.rng.next() < 0.5 ? -1.0 : 1.0) * (11.5 + diff * 3.0)
                h = 8.5
            } else if row.zone == SimConst.finaleZoneIdx && self.rng.next() < 0.085 {
                curKind = .solar
                fy = (self.rng.next() < 0.5 ? -1.0 : 1.0) * 12.5
                h = 9.0
            }
            if let kind = curKind {
                self.currents.append(Current(
                    id: allocEntityId(),
                    kind: kind,
                    y: -h * 0.5,
                    h: h,
                    fx: fx,
                    fy: fy,
                    phase: self.rng.next() * Double.pi * 2.0
                ))
                self.currentCooldown = 36 + Int(floor(self.rng.next() * 18.0))
            }
        }

        // 1. Flowing star/gem flight lines
        if self.gemLineRemaining > 0 {
            self.gemLineCol += self.gemLineDrift
            var bestSpan = spans[0]
            for i in 1..<spans.count {
                let s = spans[i]
                let mid = (s.a + s.b) / 2.0
                let bestMid = (bestSpan.a + bestSpan.b) / 2.0
                if abs(mid - self.gemLineCol) < abs(bestMid - self.gemLineCol) {
                    bestSpan = s
                }
            }
            self.gemLineCol = max(bestSpan.a + 1.0, min(bestSpan.b - 1.0, self.gemLineCol))
            var nearObs = false
            for ob in self.obstacles {
                if ob.y < SimConst.collectibleObsClearY && abs(ob.x - self.gemLineCol) < ob.w * 0.65 + 2.2 {
                    nearObs = true
                    break
                }
            }
            if !nearObs {
                let itemType: CollectibleType = (self.gemLineRemaining == 1 && self.rng.next() < 0.45) ? .gem : .star
                self.collectibles.append(Collectible(
                    id: allocEntityId(),
                    type: itemType,
                    x: self.gemLineCol,
                    y: SimConst.spawnY,
                    vx: 0,
                    pulse: self.rng.next() * 6.0
                ))
                if self.state == .playing && itemType == .star && loop == 1 && row.zone == 0 {
                    self.zone1StarsSpawned += 1
                }
            }
            self.gemLineRemaining -= 1
        } else if self.rng.next() < 0.14 {
            let span = spans[Int(floor(self.rng.next() * Double(spans.count)))]
            self.gemLineRemaining = 3 + Int(floor(self.rng.next() * 4.0))
            self.gemLineCol = span.a + 1.0 + self.rng.next() * max(1.0, span.b - span.a - 2.0)
            self.gemLineDrift = (self.rng.next() * 2.0 - 1.0) * 0.7
        } else if self.rng.next() < 0.045 {
            let span = spans[Int(floor(self.rng.next() * Double(spans.count)))]
            self.collectibles.append(Collectible(
                id: allocEntityId(),
                type: .gem,
                x: span.a + 1.0 + self.rng.next() * max(1.0, span.b - span.a - 2.0),
                y: SimConst.spawnY,
                vx: 0,
                pulse: self.rng.next() * 6.0
            ))
        }

        // 2. Power-ups
        self.powerupCooldown -= 1
        if self.powerupCooldown <= 0 && self.rng.next() < 0.08 {
            let span = spans[Int(floor(self.rng.next() * Double(spans.count)))]
            let pickIdx = Int(floor(self.rng.next() * 5.0))
            var pick: CollectibleType
            switch pickIdx {
            case 0: pick = .shield
            case 1: pick = .magnet
            case 2: pick = .turbo
            case 3: pick = .chrono
            default: pick = .double
            }
            // Keep power-up RNG independent of player shield state so seeds stay deterministic
            if self.rng.next() < 0.12 { pick = .shield }
            self.collectibles.append(Collectible(
                id: allocEntityId(),
                type: pick,
                x: (span.a + span.b) / 2.0 + (self.rng.next() * 4.0 - 2.0),
                y: SimConst.spawnY,
                vx: 0,
                pulse: 0
            ))
            self.powerupCooldown = 52 + Int(floor(self.rng.next() * 34.0))
        }

        // 3. Obstacles — V3 8-biome escalation + Solar Corona finale with kinematic safety invariants
        self.obstacleCooldown -= 1
        let minCd = max(6, jsRoundInt(12.0 - diff * 6.0))
        if self.obstacleCooldown <= 0 && row.rowNum > 20 {
            let span = spans[Int(floor(self.rng.next() * Double(spans.count)))]
            let spanW = span.b - span.a
            if spanW >= 11.0 {
                let z = row.zone
                let roll = self.rng.next()
                let alcoveActive = self.alcoveRemaining > 0 || self.alcoveExitCooldown > 0
                var spawned: Obstacle? = nil
                var pincher: Obstacle? = nil

                let allowDrone = z >= 1 || loop >= 2 || self.distance >= 260.0
                let allowLaser = z == 2 || z == 6 || z == 7 || z == SimConst.finaleZoneIdx || (loop >= 2 && z >= 2)
                let allowSweep = z == 3 || z == 5 || z == 7 || z == SimConst.finaleZoneIdx || (loop >= 2 && z >= 1)
                let allowTurret = z == 2 || z == 3 || z == 5 || z == 7 || z == SimConst.finaleZoneIdx || loop >= 2
                let allowMissile = z >= 2 || loop >= 2

                func tryWallMount(width: Double, makeObj: (Int, Double) -> Obstacle) -> Obstacle? {
                    let firstLeft = self.rng.next() < 0.5
                    let side0 = firstLeft
                    let side1 = !firstLeft
                    for k in 0..<2 {
                        let fromLeft = (k == 0) ? side0 : side1
                        if alcoveActive && ((fromLeft && self.alcoveSide < 0) || (!fromLeft && self.alcoveSide > 0)) {
                            continue
                        }
                        let mx = fromLeft
                            ? Double(span.wallLeft) + width / 2.0 + 0.45
                            : Double(span.wallRight) - width / 2.0 - 0.45
                        if let surviving = self.testStaticObstacleFeasible(x: mx, w: width) {
                            self.safeIntervals = surviving
                            return makeObj(fromLeft ? -1 : 1, mx)
                        }
                    }
                    return nil
                }

                // A. Sweeping / Swaying Laser
                let sweepChance = (z == 3 || z == 5 || z == SimConst.finaleZoneIdx) ? 0.18 : 0.11
                if allowSweep &&
                    row.forkLeft < 0 &&
                    spanW >= 14.0 &&
                    self.laserCooldown <= 0 &&
                    self.rowsSinceObstacle >= 6 &&
                    roll < sweepChance {
                    let beamLen = min(11.0, max(7.0, floor(spanW * 0.48)))
                    let firstLeft = self.rng.next() < 0.5
                    for k in 0..<2 {
                        let fromLeft = (k == 0) ? firstLeft : !firstLeft
                        if alcoveActive && ((fromLeft && self.alcoveSide < 0) || (!fromLeft && self.alcoveSide > 0)) {
                            continue
                        }
                        let ax = fromLeft ? Double(row.left) + 1.0 : Double(row.right) - 1.0
                        let farGap = fromLeft ? (Double(row.right) - (ax + beamLen)) : ((ax - beamLen) - Double(row.left))
                        if farGap < SimConst.shellHalf * 2.0 + 2.4 { continue }
                        let cutX = fromLeft ? (ax + beamLen * 0.5) : (ax - beamLen * 0.5)
                        guard let surviving = self.testStaticObstacleFeasible(x: cutX, w: beamLen, minLane: 2.2, extraPad: 0.35) else {
                            continue
                        }
                        self.safeIntervals = surviving
                        spawned = Obstacle(
                            id: allocEntityId(),
                            type: .sweepLaser,
                            x: ax,
                            y: SimConst.spawnY,
                            w: 2.2,
                            h: 1.2,
                            nearMissed: false,
                            side: fromLeft ? -1 : 1,
                            phase: self.rng.next() * Double.pi * 2.0,
                            baseAngle: fromLeft ? 0.0 : Double.pi,
                            amp: 0.57,
                            omega: 1.75 + diff * 0.55 + (loop > 1 ? 0.20 : 0.0),
                            len: beamLen
                        )
                        self.obstacleCooldown = minCd + 7
                        self.laserCooldown = 34
                        break
                    }
                }
                // B. Pulsing Laser Gate
                else if allowLaser &&
                    row.forkLeft < 0 &&
                    spanW >= 14.0 &&
                    self.laserCooldown <= 0 &&
                    self.rowsSinceObstacle >= 7 &&
                    roll < 0.25 {
                    let nominalSpeed = self.getNominalScrollSpeed(dist: self.distance)
                    spawned = Obstacle(
                        id: allocEntityId(),
                        type: .laser,
                        x: Double(row.left + row.right) / 2.0,
                        y: SimConst.spawnY,
                        w: Double(row.right - row.left - 2),
                        h: 1.0,
                        nearMissed: false,
                        left: Double(row.left + 1),
                        right: Double(row.right - 1),
                        phase: self.pickLegalLaserPhase(nominalSpeed: nominalSpeed),
                        period: SimConst.laserPeriod
                    )
                    self.obstacleCooldown = minCd + 7
                    self.laserCooldown = 42
                    self.missileCooldown = max(self.missileCooldown, 20)
                    self.turretCooldown = max(self.turretCooldown, 12)
                }
                // C. Heat-Seeking Missile Turret
                else if allowMissile &&
                    row.forkLeft < 0 &&
                    spanW >= 14.0 &&
                    self.missileCooldown <= 0 &&
                    self.rowsSinceObstacle >= 6 &&
                    roll < ((z == 4 || z == 6 || z == SimConst.finaleZoneIdx) ? 0.44 : (z <= 3 ? 0.28 : 0.36)) {
                    spawned = tryWallMount(width: 2.6) { side, mx in
                        Obstacle(
                            id: allocEntityId(),
                            type: .missilePod,
                            x: mx,
                            y: SimConst.spawnY,
                            w: 2.6,
                            h: 1.5,
                            nearMissed: false,
                            side: side,
                            armed: false,
                            lockTimer: 0,
                            launched: false
                        )
                    }
                    if spawned != nil {
                        self.obstacleCooldown = minCd + 4
                        self.missileCooldown = loop >= 2 ? 26 : (z <= 3 ? 42 : 34)
                        self.laserCooldown = max(self.laserCooldown, 18)
                    }
                }
                // D. Wall Turret
                else if allowTurret &&
                    spanW >= 13.0 &&
                    self.turretCooldown <= 0 &&
                    self.rowsSinceObstacle >= 5 &&
                    roll < ((z == 2 || z == 3 || z == 5) ? 0.56 : 0.48) {
                    spawned = tryWallMount(width: 2.6) { side, mx in
                        Obstacle(
                            id: allocEntityId(),
                            type: .turret,
                            x: mx,
                            y: SimConst.spawnY,
                            w: 2.6,
                            h: 1.4,
                            nearMissed: false,
                            side: side,
                            charge: 0,
                            fireInterval: 0.28,
                            reloadInterval: 0.72,
                            shotsLeft: 2
                        )
                    }
                    if spawned != nil {
                        self.obstacleCooldown = minCd + 3
                        self.turretCooldown = loop >= 2 ? 18 : 24
                    }
                }
                // E. Patrol Sentinel Drone
                else if allowDrone && spanW >= 12.0 && self.rowsSinceObstacle >= 6 && roll < 0.66 {
                    let minX = span.a + 2.5
                    let maxX = span.b - 2.5
                    if maxX - minX >= 3.5 {
                        spawned = Obstacle(
                            id: allocEntityId(),
                            type: .drone,
                            x: (minX + maxX) / 2.0,
                            y: SimConst.spawnY,
                            w: 4.2,
                            h: 1.0,
                            nearMissed: false,
                            minX: minX,
                            maxX: maxX,
                            vx: (self.rng.next() < 0.5 ? -1.0 : 1.0) * (6.8 + diff * 5.2)
                        )
                        self.obstacleCooldown = minCd + 4
                    }
                }
                // F. Wall Spike / Stalactite (with optional V3 opposite-wall pincher)
                else if roll < 0.83 {
                    let len = min(6.0, max(3.0, floor(spanW * 0.29)))
                    spawned = tryWallMount(width: len) { side, mx in
                        Obstacle(
                            id: allocEntityId(),
                            type: .spike,
                            x: mx,
                            y: SimConst.spawnY,
                            w: len,
                            h: 1.2,
                            nearMissed: false,
                            side: side
                        )
                    }
                    if let sp = spawned {
                        self.obstacleCooldown = minCd
                        if spanW >= 18.0 && (z >= 1 || loop >= 2) && !alcoveActive && self.rng.next() < 0.26 {
                            let oppSide = -sp.side
                            let oppLen = min(5.0, max(3.0, floor(spanW * 0.21)))
                            let oppX = oppSide < 0
                                ? Double(span.wallLeft) + oppLen / 2.0 + 0.45
                                : Double(span.wallRight) - oppLen / 2.0 - 0.45
                            if let surviving2 = self.testStaticObstacleFeasible(x: oppX, w: oppLen, minLane: 2.6, extraPad: 0.65) {
                                self.safeIntervals = surviving2
                                let pOb = Obstacle(
                                    id: allocEntityId(),
                                    type: .spike,
                                    x: oppX,
                                    y: SimConst.spawnY,
                                    w: oppLen,
                                    h: 1.2,
                                    nearMissed: false,
                                    side: oppSide
                                )
                                pincher = pOb
                                self.obstacles.append(pOb)
                            }
                        }
                    }
                }
                // G. Floating Boulder / Stalactite Pillar
                else {
                    let rockW = 3.8
                    for _ in 0..<4 {
                        let bx = span.a + 3.0 + self.rng.next() * max(1.0, spanW - 6.0)
                        if alcoveActive {
                            if self.alcoveSide < 0 && bx < Double(row.left) + 8.0 { continue }
                            if self.alcoveSide > 0 && bx > Double(row.right) - 8.0 { continue }
                        }
                        if let surviving = self.testStaticObstacleFeasible(x: bx, w: rockW) {
                            self.safeIntervals = surviving
                            spawned = Obstacle(
                                id: allocEntityId(),
                                type: .rock,
                                x: bx,
                                y: SimConst.spawnY,
                                w: rockW,
                                h: 2.0,
                                nearMissed: false
                            )
                            self.obstacleCooldown = minCd + 1
                            break
                        }
                    }
                }

                if let sp = spawned {
                    self.obstacles.append(sp)
                    self.rowsSinceObstacle = 0
                    func clearCollectiblesNear(_ ob: Obstacle) {
                        if ob.type == .laser || ob.type == .sweepLaser { return }
                        var idx = self.collectibles.count - 1
                        while idx >= 0 {
                            let c = self.collectibles[idx]
                            let overlap = c.y < SimConst.collectibleObsClearY && abs(c.x - ob.x) < ob.w * 0.65 + 2.2
                            if overlap {
                                if self.state == .playing && c.type == .star && loop == 1 && row.zone == 0 {
                                    self.zone1StarsSpawned = max(0, self.zone1StarsSpawned - 1)
                                }
                                self.collectibles.remove(at: idx)
                            }
                            idx -= 1
                        }
                    }
                    clearCollectiblesNear(sp)
                    if let p = pincher { clearCollectiblesNear(p) }
                } else {
                    self.obstacleCooldown = 2
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // SCORING, POWERUPS & CRASH HANDLING
    // -------------------------------------------------------------------------
    @discardableResult
    public func awardPoints(
        base: Double,
        x: Double,
        y: Double,
        kind: String = "POINTS",
        labelPrefix: String = "+"
    ) -> Int {
        let mult = self.getMultiplier()
        let gained = jsRoundInt(base * Double(mult))
        self.score += Double(gained)
        self.emit(SimEvent(type: "FLOAT", x: x, y: y, text: "\(labelPrefix)\(gained)", kind: kind))
        return gained
    }

    internal func collectItem(_ item: Collectible) {
        if item.type == .star || item.type == .gem || item.type == .relic {
            self.combo += 1
            self.comboTimer = 3.2
            if self.combo > self.maxCombo { self.maxCombo = self.combo }
            self.gemsCollected += 1

            if item.type == .star {
                self.starsCollected += 1
                if self.loopCount == 1 && self.zoneIdx == 0 {
                    self.zone1StarsCollected += 1
                }
                let gained = self.awardPoints(base: 25, x: item.x, y: item.y, kind: "star")
                self.emit(SimEvent(type: "STAR", x: item.x, y: item.y, gained: gained, combo: self.combo))
            } else if item.type == .gem {
                self.crystalsCollected += 1
                let gained = self.awardPoints(base: 100, x: item.x, y: item.y, kind: "gem")
                self.emit(SimEvent(type: "GEM", x: item.x, y: item.y, gained: gained, combo: self.combo))
            } else {
                self.relicsCollected += 1
                let gained = self.awardPoints(base: 300, x: item.x, y: item.y, kind: "relic", labelPrefix: "RELIC +")
                self.emit(SimEvent(type: "RELIC", x: item.x, y: item.y, gained: gained, combo: self.combo))
            }
            return
        }

        if self.ignorePowerups {
            return
        }

        switch item.type {
        case .shield:
            if self.turtle.shield {
                self.awardPoints(base: 250, x: item.x, y: item.y, kind: "shield", labelPrefix: "SHIELD +")
            } else {
                self.turtle.shield = true
                self.emit(SimEvent(type: "FLOAT", x: item.x, y: item.y, text: "SHELL SHIELD!", kind: "shield"))
            }
        case .magnet:
            self.turtle.magnetTimer = 8.5
            self.emit(SimEvent(type: "FLOAT", x: item.x, y: item.y, text: "STAR MAGNET!", kind: "magnet"))
        case .turbo:
            self.turtle.turboTimer = 5.2
            self.emit(SimEvent(type: "FLOAT", x: item.x, y: item.y, text: "TURBO SHELL!!", kind: "turbo"))
        case .chrono:
            self.turtle.chronoTimer = 7.0
            self.emit(SimEvent(type: "FLOAT", x: item.x, y: item.y, text: "CHRONO DRIFT", kind: "chrono"))
        case .double:
            self.turtle.doubleTimer = 10.0
            self.emit(SimEvent(type: "FLOAT", x: item.x, y: item.y, text: "2X OVERDRIVE!", kind: "double"))
        case .star, .gem, .relic:
            break
        }
        self.emit(SimEvent(type: "POWERUP", x: item.x, y: item.y, powerup: item.type.rawValue))
    }

    internal func handleCrash(_ cause: String, obstacleIdx: Int = -1) {
        if self.turtle.turboTimer > 0 {
            if obstacleIdx >= 0 {
                let ob = self.obstacles[obstacleIdx]
                self.awardPoints(base: 150, x: ob.x, y: ob.y, kind: "turbo", labelPrefix: "SMASH +")
                self.obstacles.remove(at: obstacleIdx)
                self.emit(SimEvent(type: "SMASH", x: ob.x, y: ob.y))
            }
            return
        }

        if self.turtle.invulnTimer > 0 { return }

        if self.turtle.shield {
            self.turtle.shield = false
            self.turtle.invulnTimer = 1.65
            if obstacleIdx >= 0 {
                self.obstacles.remove(at: obstacleIdx)
            }
            if let row = self.getRowAtY(self.turtle.y) {
                let spans = getOpenSpans(row)
                if !spans.isEmpty {
                    var best = spans[0]
                    for i in 1..<spans.count {
                        let b = spans[i]
                        if abs((b.a + b.b) / 2.0 - self.turtle.x) < abs((best.a + best.b) / 2.0 - self.turtle.x) {
                            best = b
                        }
                    }
                    let mid = (best.a + best.b) / 2.0
                    self.turtle.x += (mid - self.turtle.x) * 0.45
                }
            }
            self.emit(SimEvent(type: "SHIELD_SAVE", x: self.turtle.x, y: self.turtle.y))
            return
        }

        self.state = .crashing
        self.crashCause = cause
        self.crashTimer = 1.15
        self.emit(SimEvent(type: "CRASH", x: self.turtle.x, y: self.turtle.y, cause: cause))
    }

    // -------------------------------------------------------------------------
    // FIXED-TIMESTEP UPDATE
    // -------------------------------------------------------------------------
    public func step(dt: Double = SimConst.fixedDt, input: SimInput = SimInput()) {
        if self.state == .paused {
            return
        }
        if self.state == .gameOver {
            self.globalTime += dt
            return
        }

        self.tick += 1
        self.globalTime += dt

        if self.state == .crashing {
            self.crashTimer -= dt
            if self.crashTimer <= 0 {
                self.state = .gameOver
                self.emit(SimEvent(
                    type: "GAMEOVER",
                    distance: floor(self.distance),
                    score: floor(self.score)
                ))
            }
            return
        }

        let isAttract = self.state == .attract
        let isFreeSky = self.state == .freeSky
        self.lastDriftX = 0
        self.lastDriftY = 0
        self.activeCurrentKind = nil

        if isFreeSky {
            self.skyTime += dt
            self.skyScrollSpeed += (7.2 - self.skyScrollSpeed) * min(1.0, dt * 1.4)
            let deltaRows = self.skyScrollSpeed * dt
            self.scrollRowAccum += deltaRows
            while self.scrollRowAccum >= 1.0 {
                self.scrollRowAccum -= 1.0
                self.tunnelRows.removeLast()
                let rn = self.generatedRows
                self.generatedRows += 1
                self.tunnelRows.insert(self.makeTunnelRow(rowNum: rn, isSafeIntro: false), at: 0)
            }

            let skyMaxVx = SimConst.turtleMaxVx * 0.85
            let skyMaxVy = SimConst.turtleMaxVy * 0.85
            let skyAccelX = SimConst.turtleAccel * 0.85
            let skyAccelY = SimConst.turtleAccel * 0.75
            if input.pointerActive {
                let maxStepX = SimConst.pointerMaxVx * dt
                let maxStepY = SimConst.pointerMaxVy * dt
                let stepX = max(-maxStepX, min(maxStepX, input.pointerTargetX - self.turtle.x))
                let stepY = max(-maxStepY, min(maxStepY, input.pointerTargetY - self.turtle.y))
                self.turtle.vx = stepX / dt
                self.turtle.vy = stepY / dt
                self.turtle.pointerDriven = true
            } else {
                if self.turtle.pointerDriven {
                    self.turtle.vx = 0
                    self.turtle.vy = 0
                    self.turtle.pointerDriven = false
                }
                var ax = 0.0
                var ay = 0.0
                if input.left { ax -= skyAccelX }
                if input.right { ax += skyAccelX }
                if input.up { ay -= skyAccelY }
                if input.down { ay += skyAccelY }

                if ax != 0.0 {
                    if ax * self.turtle.vx < 0.0 { self.turtle.vx = 0.0 }
                    self.turtle.vx = max(-skyMaxVx, min(skyMaxVx, self.turtle.vx + ax * dt))
                } else {
                    self.turtle.vx *= (dt == SimConst.fixedDt ? DetMath.dampSkyFixed : pow(0.0001, dt))
                    if abs(self.turtle.vx) < 0.25 { self.turtle.vx = 0.0 }
                }
                if ay != 0.0 {
                    if ay * self.turtle.vy < 0.0 { self.turtle.vy = 0.0 }
                    self.turtle.vy = max(-skyMaxVy, min(skyMaxVy, self.turtle.vy + ay * dt))
                } else {
                    self.turtle.vy *= (dt == SimConst.fixedDt ? DetMath.dampSkyFixed : pow(0.0001, dt))
                    if abs(self.turtle.vy) < 0.25 { self.turtle.vy = 0.0 }
                }
            }

            self.turtle.sweepPrevX = self.turtle.x
            self.turtle.sweepPrevY = self.turtle.y
            self.turtle.x = max(SimConst.turtleMinX + 0.5, min(SimConst.turtleMaxX - 0.5, self.turtle.x + self.turtle.vx * dt))
            self.turtle.y = max(SimConst.skyMinY, min(SimConst.skyMaxY, self.turtle.y + self.turtle.vy * dt))
            let targetSkyBank = max(-1.0, min(1.0, self.turtle.vx / 14.0))
            if input.pointerActive {
                let bankAlpha = dt == SimConst.fixedDt ? DetMath.bankAlphaFixed : (1.0 - exp(-16.0 * dt))
                self.turtle.bank += (targetSkyBank - self.turtle.bank) * bankAlpha
                if abs(self.turtle.bank) < 0.02 && abs(targetSkyBank) < 0.02 { self.turtle.bank = 0.0 }
            } else {
                self.turtle.bank = targetSkyBank
            }

            // Let any leftover cavern entities finish drifting peacefully offscreen
            var i = self.collectibles.count - 1
            while i >= 0 {
                self.collectibles[i].y += deltaRows
                if self.collectibles[i].y > Double(SimConst.playRows) + 3.0 {
                    self.collectibles.remove(at: i)
                }
                i -= 1
            }
            i = self.obstacles.count - 1
            while i >= 0 {
                self.obstacles[i].y += deltaRows
                if self.obstacles[i].y > Double(SimConst.playRows) + 4.0 {
                    self.obstacles.remove(at: i)
                }
                i -= 1
            }
            i = self.projectiles.count - 1
            while i >= 0 {
                self.projectiles[i].y += deltaRows
                if self.projectiles[i].y > Double(SimConst.playRows) + 4.0 {
                    self.projectiles.remove(at: i)
                }
                i -= 1
            }
            i = self.currents.count - 1
            while i >= 0 {
                self.currents[i].y += deltaRows
                if self.currents[i].y > Double(SimConst.playRows) + 6.0 {
                    self.currents.remove(at: i)
                }
                i -= 1
            }
            return
        }

        let hadMagnet = self.turtle.magnetTimer > 0
        let hadTurbo = self.turtle.turboTimer > 0
        let hadChrono = self.turtle.chronoTimer > 0
        let hadDouble = self.turtle.doubleTimer > 0
        if self.turtle.invulnTimer > 0 { self.turtle.invulnTimer = max(0.0, self.turtle.invulnTimer - dt) }
        if self.turtle.magnetTimer > 0 { self.turtle.magnetTimer = max(0.0, self.turtle.magnetTimer - dt) }
        if self.turtle.turboTimer > 0 { self.turtle.turboTimer = max(0.0, self.turtle.turboTimer - dt) }
        if self.turtle.chronoTimer > 0 { self.turtle.chronoTimer = max(0.0, self.turtle.chronoTimer - dt) }
        if self.turtle.doubleTimer > 0 { self.turtle.doubleTimer = max(0.0, self.turtle.doubleTimer - dt) }
        if self.turtle.nearMissCooldown > 0 { self.turtle.nearMissCooldown = max(0.0, self.turtle.nearMissCooldown - dt) }

        if hadMagnet && self.turtle.magnetTimer <= 0 {
            self.emit(SimEvent(type: "POWERUP_END", x: self.turtle.x, y: self.turtle.y, powerup: "MAGNET"))
        }
        if hadTurbo && self.turtle.turboTimer <= 0 {
            self.turtle.invulnTimer = max(self.turtle.invulnTimer, 0.45)
            self.emit(SimEvent(type: "POWERUP_END", x: self.turtle.x, y: self.turtle.y, powerup: "TURBO"))
        }
        if hadChrono && self.turtle.chronoTimer <= 0 {
            self.emit(SimEvent(type: "POWERUP_END", x: self.turtle.x, y: self.turtle.y, powerup: "CHRONO"))
        }
        if hadDouble && self.turtle.doubleTimer <= 0 {
            self.emit(SimEvent(type: "POWERUP_END", x: self.turtle.x, y: self.turtle.y, powerup: "DOUBLE"))
        }

        if self.comboTimer > 0 {
            self.comboTimer -= dt
            if self.comboTimer <= 0 { self.combo = 0 }
        }

        let speed = self.getCurrentScrollSpeed(isAttract: isAttract)
        let deltaRows = speed * dt
        self.scrollRowAccum += deltaRows

        if !isAttract {
            self.distance += deltaRows * 0.85
            self.score += deltaRows * 1.4 * (self.turtle.doubleTimer > 0 ? 2.0 : 1.0)

            if !self.summitApproachShown && self.distance >= SimConst.summitApproachAlt {
                self.summitApproachShown = true
                self.emit(SimEvent(type: "SUMMIT_APPROACH"))
            }

            if self.distance >= SimConst.summitAltitude {
                self.distance = SimConst.summitAltitude
                self.score += SimConst.summitClearBonus
                self.summitCleared = true
                self.victoryScore = floor(self.score)
                self.state = .freeSky
                self.skyTime = 0
                self.skyScrollSpeed = min(20.0, speed)
                self.turtle.shield = false
                self.turtle.invulnTimer = 0
                self.turtle.magnetTimer = 0
                self.turtle.turboTimer = 0
                self.turtle.chronoTimer = 0
                self.turtle.doubleTimer = 0
                self.obstacles.removeAll(keepingCapacity: true)
                self.projectiles.removeAll(keepingCapacity: true)
                self.currents.removeAll(keepingCapacity: true)
                self.collectibles.removeAll(keepingCapacity: true)
                self.emit(SimEvent(type: "SUMMIT_CLEAR", distance: SimConst.summitAltitude, score: self.victoryScore))
                return
            }

            let zInfo = zoneForDistance(self.distance)
            if zInfo.idx != self.zoneIdx || zInfo.loop != self.loopCount {
                self.zoneIdx = zInfo.idx
                self.loopCount = zInfo.loop
                self.emit(SimEvent(
                    type: "ZONE_UP",
                    zoneIdx: self.zoneIdx,
                    loopCount: self.loopCount,
                    isFinale: zInfo.isFinale
                ))
            }
        }

        while self.scrollRowAccum >= 1.0 {
            self.scrollRowAccum -= 1.0
            self.tunnelRows.removeLast()
            let rn = self.generatedRows
            self.generatedRows += 1
            self.tunnelRows.insert(self.makeTunnelRow(rowNum: rn, isSafeIntro: false), at: 0)
        }

        // Steer turtle
        if isAttract {
            var ci = self.currents.count - 1
            while ci >= 0 {
                self.currents[ci].y += deltaRows
                self.currents[ci].phase += dt * 7.0
                if self.currents[ci].y > Double(SimConst.playRows) + 6.0 {
                    self.currents.remove(at: ci)
                }
                ci -= 1
            }
            if let lookRow = self.getRowAtY(self.turtle.y - 6.0) ?? self.getRowAtY(self.turtle.y) {
                let spans = getOpenSpans(lookRow)
                let span = spans.first ?? OpenSpan(a: 12.0, b: Double(SimConst.cols - 12), wallLeft: 10, wallRight: SimConst.cols - 10)
                var targetX = (span.a + span.b) / 2.0 + DetMath.sin(self.globalTime * 1.7) * 2.5
                for ob in self.obstacles {
                    if ob.y > self.turtle.y - 10.0 && ob.y < self.turtle.y + 1.0 && abs(ob.x - targetX) < ob.w {
                        targetX += ob.x > (span.a + span.b) / 2.0 ? -5.0 : 5.0
                    }
                }
                targetX = max(span.a + 3.0, min(span.b - 3.0, targetX))
                let dx = targetX - self.turtle.x
                self.turtle.vx = max(-22.0, min(22.0, dx * 6.0))
                self.turtle.x += self.turtle.vx * dt
                self.turtle.y = Double(SimConst.playRows) - 6.5 + DetMath.sin(self.globalTime * 2.4) * 1.1
                self.turtle.bank = max(-1.0, min(1.0, self.turtle.vx / 12.0))
            }
        } else {
            // Update environmental currents & sum true medium drift velocity on the turtle
            var curFx = 0.0
            var curFy = 0.0
            var hitKind: CurrentKind? = nil
            var ci = self.currents.count - 1
            while ci >= 0 {
                self.currents[ci].y += deltaRows
                self.currents[ci].phase += dt * 4.5
                let curY = self.currents[ci].y
                let halfH = self.currents[ci].h * 0.5
                let distY = abs(self.turtle.y - curY)
                if distY < halfH {
                    let edgeRamp = min(1.0, (halfH - distY) / 1.2)
                    curFx += self.currents[ci].fx * edgeRamp
                    curFy += self.currents[ci].fy * edgeRamp
                    hitKind = self.currents[ci].kind
                }
                if curY > Double(SimConst.playRows) + halfH + 4.0 {
                    self.currents.remove(at: ci)
                }
                ci -= 1
            }
            self.activeCurrentKind = hitKind

            let maxVyUp = SimConst.turtleMaxVy
            let maxVyDown = max(SimConst.turtleMaxVy, speed * 1.1)
            let accelUp = SimConst.turtleAccel * 0.85
            let accelDown = max(SimConst.turtleAccel * 0.85, maxVyDown * 16.0)
            let dampXBase = self.zoneIdx == 5 ? 0.0005 : 0.000001
            let dampYBase = 0.000001

            if input.pointerActive {
                let maxStepX = SimConst.pointerMaxVx * dt
                let maxStepY = SimConst.pointerMaxVy * dt
                let stepX = max(-maxStepX, min(maxStepX, input.pointerTargetX - self.turtle.x))
                let stepY = max(-maxStepY, min(maxStepY, input.pointerTargetY - self.turtle.y))
                self.turtle.vx = stepX / dt
                self.turtle.vy = stepY / dt
                self.turtle.pointerDriven = true
            } else {
                if self.turtle.pointerDriven {
                    self.turtle.vx = 0
                    self.turtle.vy = 0
                    self.turtle.pointerDriven = false
                }
                var ax = 0.0
                var ay = 0.0
                if input.left { ax -= SimConst.turtleAccel }
                if input.right { ax += SimConst.turtleAccel }
                if input.up { ay -= accelUp }
                if input.down { ay += accelDown }

                if ax != 0.0 {
                    if ax * self.turtle.vx < 0.0 { self.turtle.vx = 0.0 }
                    self.turtle.vx = max(-SimConst.turtleMaxVx, min(SimConst.turtleMaxVx, self.turtle.vx + ax * dt))
                } else {
                    let dampX = dt == SimConst.fixedDt
                        ? (self.zoneIdx == 5 ? DetMath.dampGlacialFixed : DetMath.dampNormalFixed)
                        : pow(dampXBase, dt)
                    self.turtle.vx *= dampX
                    if abs(self.turtle.vx) < 0.35 { self.turtle.vx = 0.0 }
                }

                if ay != 0.0 {
                    if ay * self.turtle.vy < 0.0 { self.turtle.vy = 0.0 }
                    self.turtle.vy = max(-maxVyUp, min(maxVyDown, self.turtle.vy + ay * dt))
                } else {
                    let dampY = dt == SimConst.fixedDt ? DetMath.dampNormalFixed : pow(dampYBase, dt)
                    self.turtle.vy *= dampY
                    if abs(self.turtle.vy) < 0.35 { self.turtle.vy = 0.0 }
                }
            }

            let driftDx = curFx * dt
            let driftDy = curFy * dt
            self.lastDriftX = driftDx
            self.lastDriftY = driftDy

            self.turtle.sweepPrevX = self.turtle.x
            self.turtle.sweepPrevY = self.turtle.y
            self.turtle.x += self.turtle.vx * dt + driftDx
            self.turtle.y += self.turtle.vy * dt + driftDy
            self.turtle.x = max(SimConst.turtleMinX, min(SimConst.turtleMaxX, self.turtle.x))
            self.turtle.y = max(SimConst.turtleMinY, min(SimConst.turtleMaxY, self.turtle.y))
            let targetBank = max(-1.0, min(1.0, (self.turtle.vx + curFx * 0.45) / 14.0))
            if input.pointerActive {
                let bankAlpha = dt == SimConst.fixedDt ? DetMath.bankAlphaFixed : (1.0 - exp(-16.0 * dt))
                self.turtle.bank += (targetBank - self.turtle.bank) * bankAlpha
                if abs(self.turtle.bank) < 0.02 && abs(targetBank) < 0.02 { self.turtle.bank = 0.0 }
            } else {
                self.turtle.bank = targetBank
            }

            if self.loopCount == 1 && self.zoneIdx == 0 {
                self.zone1Ticks += 1
                if self.turtle.y - self.turtle.sweepPrevY > 0.01 && self.turtle.vy > 0.25 {
                    self.zone1BackTicks += 1
                }
            }
        }

        let timeScale = self.turtle.chronoTimer > 0 ? 0.56 : 1.0
        let swDx = self.turtle.pointerDriven ? (self.turtle.x - self.turtle.sweepPrevX) : 0.0
        let swDy = self.turtle.pointerDriven ? (self.turtle.y - self.turtle.sweepPrevY) : 0.0
        let pointerSweepSteps: Int = (abs(swDx) > 0.50 || abs(swDy) > 0.40)
            ? min(12, Int(ceil(max(abs(swDx) / 0.50, abs(swDy) / 0.40))))
            : 1

        // Update & check collectibles
        var ci = self.collectibles.count - 1
        while ci >= 0 {
            let prevCx = self.collectibles[ci].x
            let prevCy = self.collectibles[ci].y
            self.collectibles[ci].y += deltaRows
            self.collectibles[ci].pulse += dt * 7.0

            let cType = self.collectibles[ci].type
            if !isAttract &&
                self.turtle.magnetTimer > 0 &&
                self.collectibles[ci].y >= SimConst.collectibleObsClearY &&
                (cType == .star || cType == .gem || cType == .relic) {
                let dx = self.turtle.x - self.collectibles[ci].x
                let dy = self.turtle.y - self.collectibles[ci].y
                let dist = DetMath.hypot(dx, dy)
                if dist < 13.0 && dist > 0.1 {
                    let pull = (1.0 - dist / 13.0) * 38.0 + 14.0
                    self.collectibles[ci].x += (dx / dist) * pull * dt
                    self.collectibles[ci].y += (dy / dist) * pull * dt
                }
            }

            if !isAttract {
                let curCx = self.collectibles[ci].x
                let curCy = self.collectibles[ci].y
                var collected = false
                if pointerSweepSteps == 1 {
                    collected = abs(curCx - self.turtle.x) < 2.6 && abs(curCy - self.turtle.y) < 1.85
                } else {
                    for si in 1...pointerSweepSteps {
                        let frac = Double(si) / Double(pointerSweepSteps)
                        let sx = self.turtle.sweepPrevX + swDx * frac
                        let sy = self.turtle.sweepPrevY + swDy * frac
                        let cx = prevCx + (curCx - prevCx) * frac
                        let cy = prevCy + (curCy - prevCy) * frac
                        if abs(cx - sx) < 2.6 && abs(cy - sy) < 1.85 {
                            collected = true
                            break
                        }
                    }
                }
                if collected {
                    let item = self.collectibles[ci]
                    self.collectItem(item)
                    self.collectibles.remove(at: ci)
                    ci -= 1
                    continue
                }
            }

            if self.collectibles[ci].y > Double(SimConst.playRows) + 3.0 {
                self.collectibles.remove(at: ci)
            }
            ci -= 1
        }

        // Update & check obstacles
        var oi = self.obstacles.count - 1
        while oi >= 0 {
            let prevObX = self.obstacles[oi].x
            let prevObY = self.obstacles[oi].y
            let obType = self.obstacles[oi].type
            let prevObPhase = (obType == .laser || obType == .sweepLaser) ? self.obstacles[oi].phase : 0.0
            self.obstacles[oi].y += deltaRows

            switch obType {
            case .drone:
                self.obstacles[oi].x += self.obstacles[oi].vx * dt * timeScale
                if self.obstacles[oi].x < self.obstacles[oi].minX {
                    self.obstacles[oi].x = self.obstacles[oi].minX
                    self.obstacles[oi].vx = abs(self.obstacles[oi].vx)
                }
                if self.obstacles[oi].x > self.obstacles[oi].maxX {
                    self.obstacles[oi].x = self.obstacles[oi].maxX
                    self.obstacles[oi].vx = -abs(self.obstacles[oi].vx)
                }
            case .laser:
                self.obstacles[oi].phase += dt * timeScale
            case .sweepLaser:
                self.obstacles[oi].phase += self.obstacles[oi].omega * dt * timeScale
            case .turret:
                if !isAttract && self.obstacles[oi].shotsLeft > 0 && self.obstacles[oi].y >= 0.4 && self.obstacles[oi].y <= 15.5 {
                    self.obstacles[oi].charge += dt * timeScale
                    if self.obstacles[oi].charge >= self.obstacles[oi].fireInterval {
                        if self.turtle.y - self.obstacles[oi].y >= 3.8 {
                            self.obstacles[oi].charge = 0
                            let reload = self.obstacles[oi].reloadInterval
                            self.obstacles[oi].fireInterval = reload != 0.0 ? reload : 0.90
                            self.obstacles[oi].shotsLeft -= 1
                            let dir = self.obstacles[oi].side < 0 ? 1.0 : -1.0
                            let boltVx = dir * (17.0 + min(6.0, (self.distance / SimConst.summitAltitude) * 6.0))
                            let obX = self.obstacles[oi].x
                            let obY = self.obstacles[oi].y
                            self.projectiles.append(Projectile(
                                id: allocEntityId(),
                                type: .bolt,
                                x: obX + dir * 1.6,
                                y: obY,
                                vx: boltVx,
                                nearMissed: false
                            ))
                            self.emit(SimEvent(type: "TURRET_FIRE", x: obX, y: obY))
                        } else {
                            self.obstacles[oi].shotsLeft = 0
                        }
                    }
                }
            case .missilePod:
                if !isAttract && !self.obstacles[oi].launched && self.obstacles[oi].y >= 1.0 && self.obstacles[oi].y <= 13.0 {
                    if !self.obstacles[oi].armed {
                        var activeSeekers = 0
                        for pr in self.projectiles where pr.type == .seeker {
                            activeSeekers += 1
                        }
                        if activeSeekers < 2 {
                            self.obstacles[oi].armed = true
                            self.obstacles[oi].lockTimer = 0.42
                            self.emit(SimEvent(type: "MISSILE_LOCK", x: self.obstacles[oi].x, y: self.obstacles[oi].y))
                        }
                    } else {
                        self.obstacles[oi].lockTimer -= dt * timeScale
                        if self.obstacles[oi].lockTimer <= 0 {
                            self.obstacles[oi].launched = true
                            let obX = self.obstacles[oi].x
                            let obY = self.obstacles[oi].y
                            let dir = self.obstacles[oi].side < 0 ? 1.0 : -1.0
                            let baseAng = dir > 0 ? 0.55 : DetMath.pi - 0.55
                            let rawAim = DetMath.atan2((self.turtle.y - obY) / SimConst.seekerYScale, self.turtle.x - obX)
                            var aimDelta = rawAim - baseAng
                            while aimDelta > DetMath.pi { aimDelta -= DetMath.twoPi }
                            while aimDelta < -DetMath.pi { aimDelta += DetMath.twoPi }
                            let initAng = baseAng + max(-0.52, min(0.52, aimDelta))
                            let nominalSpd = self.getNominalScrollSpeed(dist: self.distance)
                            let maxSpd = min(24.5, max(18.5, nominalSpd * 0.62 + 6.5))
                            self.projectiles.append(Projectile(
                                id: allocEntityId(),
                                type: .seeker,
                                x: obX + dir * 1.85,
                                y: obY,
                                ang: initAng,
                                speed: 10.5,
                                maxSpeed: maxSpd,
                                boostTimer: 0.24,
                                turnRate: 2.55,
                                fuel: 4.4,
                                armTimer: 0.26,
                                nearMissed: false
                            ))
                            self.emit(SimEvent(type: "MISSILE_LAUNCH", x: obX, y: obY))
                        }
                    }
                }
            case .spike, .rock:
                break
            }

            if !isAttract {
                let ob = self.obstacles[oi]
                var hit = false
                var close = false

                if pointerSweepSteps == 1 {
                    if ob.type == .laser {
                        if isLaserActive(ob) && abs(self.turtle.y - ob.y) < 0.95 && self.turtle.x > ob.left && self.turtle.x < ob.right {
                            hit = true
                        }
                    } else if ob.type == .sweepLaser {
                        let seg = getSweepLaserSegment(ob)
                        let dSq = segmentEllipseDistSq(self.turtle.x, self.turtle.y, seg.ax, seg.ay, seg.bx, seg.by, 1.35, 0.95)
                        if dSq < 1.0 {
                            hit = true
                        } else if !ob.nearMissed && dSq < 2.65 && ob.y > self.turtle.y {
                            close = true
                        }
                    } else {
                        let dx = abs(self.turtle.x - ob.x)
                        let dy = abs(self.turtle.y - ob.y)
                        let hx = ob.w * 0.5 + 1.15
                        let hy = ob.h * 0.5 + 0.8
                        if dx < hx && dy < hy {
                            hit = true
                        } else if !ob.nearMissed && dx < hx + 2.3 && dy < hy + 1.1 && ob.y > self.turtle.y {
                            close = true
                        }
                    }
                } else {
                    for si in 1...pointerSweepSteps {
                        let frac = Double(si) / Double(pointerSweepSteps)
                        let sx = self.turtle.sweepPrevX + swDx * frac
                        let sy = self.turtle.sweepPrevY + swDy * frac
                        let obX = prevObX + (ob.x - prevObX) * frac
                        let obY = prevObY + (ob.y - prevObY) * frac

                        if ob.type == .laser {
                            let sPhase = prevObPhase + (ob.phase - prevObPhase) * frac
                            if isLaserActiveAt(phase: sPhase, period: ob.period) && abs(sy - obY) < 0.95 && sx > ob.left && sx < ob.right {
                                hit = true
                                break
                            }
                        } else if ob.type == .sweepLaser {
                            let sPhase = prevObPhase + (ob.phase - prevObPhase) * frac
                            let seg = getSweepLaserSegment(ob, yOverride: obY, phaseOverride: sPhase)
                            let dSq = segmentEllipseDistSq(sx, sy, seg.ax, seg.ay, seg.bx, seg.by, 1.35, 0.95)
                            if dSq < 1.0 {
                                hit = true
                                break
                            } else if si == pointerSweepSteps && !ob.nearMissed && dSq < 2.65 && ob.y > self.turtle.y {
                                close = true
                            }
                        } else {
                            let dx = abs(sx - obX)
                            let dy = abs(sy - obY)
                            let hx = ob.w * 0.5 + 1.15
                            let hy = ob.h * 0.5 + 0.8
                            if dx < hx && dy < hy {
                                hit = true
                                break
                            } else if si == pointerSweepSteps && !ob.nearMissed && dx < hx + 2.3 && dy < hy + 1.1 && ob.y > self.turtle.y {
                                close = true
                            }
                        }
                    }
                }

                if hit {
                    let cause: String
                    switch ob.type {
                    case .spike: cause = "IMPALED ON STALACTITE"
                    case .rock: cause = "CRUSHED BY CAVERN BOULDER"
                    case .drone: cause = "COLLIDED WITH SENTINEL DRONE"
                    case .laser: cause = "VAPORIZED BY LASER GATE"
                    case .sweepLaser: cause = "SLICED BY SWEEPING LASER"
                    case .turret: cause = "SMASHED INTO WALL TURRET"
                    case .missilePod: cause = "SMASHED INTO MISSILE POD"
                    }
                    self.handleCrash(cause, obstacleIdx: oi)
                    if self.state != .playing { return }
                    oi -= 1
                    continue
                } else if close && self.turtle.nearMissCooldown <= 0 {
                    self.obstacles[oi].nearMissed = true
                    self.turtle.nearMissCooldown = 0.45
                    self.nearMissCount += 1
                    self.awardPoints(base: 50, x: self.turtle.x, y: self.turtle.y - 2.0, kind: "hudBright", labelPrefix: "CLOSE SHAVE +")
                    self.emit(SimEvent(type: "NEAR_MISS", x: self.turtle.x, y: self.turtle.y))
                }
            }

            if self.obstacles[oi].y > Double(SimConst.playRows) + 4.0 {
                self.obstacles.remove(at: oi)
            }
            oi -= 1
        }

        // Update & check projectiles (Turret BOLTs & Heat-Seeking SEEKERs)
        var pi = self.projectiles.count - 1
        while pi >= 0 {
            if pi >= self.projectiles.count {
                pi -= 1
                continue
            }

            if self.projectiles[pi].type == .bolt {
                let prevPrX = self.projectiles[pi].x
                let prevPrY = self.projectiles[pi].y
                self.projectiles[pi].x += self.projectiles[pi].vx * dt * timeScale
                self.projectiles[pi].y += deltaRows

                let prX = self.projectiles[pi].x
                let prY = self.projectiles[pi].y

                if prY > Double(SimConst.playRows) + 3.0 || prX < 1.0 || prX > Double(SimConst.cols) - 1.0 {
                    self.projectiles.remove(at: pi)
                    pi -= 1
                    continue
                }

                // Bolt hits cavern wall or fork pillar
                if let bRow = self.getRowAtY(prY), !bRow.openSky {
                    let hitWall = (bRow.left >= 0 && prX <= Double(bRow.left) + 0.5)
                        || (bRow.right < SimConst.cols && prX >= Double(bRow.right) - 0.5)
                        || (bRow.forkLeft > 0 && prX >= Double(bRow.forkLeft) - 0.4 && prX <= Double(bRow.forkRight) + 0.4)
                    if hitWall {
                        self.emit(SimEvent(type: "BOLT_IMPACT", x: prX, y: prY))
                        self.projectiles.remove(at: pi)
                        pi -= 1
                        continue
                    }
                }

                if !isAttract {
                    var hitBolt = false
                    if pointerSweepSteps == 1 {
                        hitBolt = abs(self.turtle.x - prX) < 1.7 && abs(self.turtle.y - prY) < 1.05
                    } else {
                        for si in 1...pointerSweepSteps {
                            let frac = Double(si) / Double(pointerSweepSteps)
                            let sx = self.turtle.sweepPrevX + swDx * frac
                            let sy = self.turtle.sweepPrevY + swDy * frac
                            let px = prevPrX + (prX - prevPrX) * frac
                            let py = prevPrY + (prY - prevPrY) * frac
                            if abs(sx - px) < 1.7 && abs(sy - py) < 1.05 {
                                hitBolt = true
                                break
                            }
                        }
                    }
                    let dx = abs(self.turtle.x - prX)
                    let dy = abs(self.turtle.y - prY)
                    if hitBolt {
                        if self.turtle.turboTimer > 0 {
                            self.awardPoints(base: 100, x: prX, y: prY, kind: "turbo", labelPrefix: "SMASH +")
                            self.emit(SimEvent(type: "SMASH", x: prX, y: prY))
                            self.projectiles.remove(at: pi)
                            pi -= 1
                            continue
                        }
                        let hadShield = self.turtle.shield
                        self.handleCrash("HIT BY TURRET BOLT", obstacleIdx: -1)
                        if self.state != .playing { return }
                        if hadShield || self.turtle.invulnTimer > 0 {
                            self.projectiles.remove(at: pi)
                            pi -= 1
                            continue
                        }
                    } else if !self.projectiles[pi].nearMissed && dx < 3.1 && dy < 1.9 && self.turtle.nearMissCooldown <= 0 {
                        self.projectiles[pi].nearMissed = true
                        self.turtle.nearMissCooldown = 0.45
                        self.nearMissCount += 1
                        self.awardPoints(base: 50, x: self.turtle.x, y: self.turtle.y - 2.0, kind: "hudBright", labelPrefix: "CLOSE SHAVE +")
                        self.emit(SimEvent(type: "NEAR_MISS", x: self.turtle.x, y: self.turtle.y))
                    }
                }
                pi -= 1
                continue
            }

            if self.projectiles[pi].type == .seeker {
                self.projectiles[pi].fuel -= dt * timeScale
                if self.projectiles[pi].armTimer > 0 {
                    self.projectiles[pi].armTimer = max(0.0, self.projectiles[pi].armTimer - dt * timeScale)
                }
                if self.projectiles[pi].boostTimer > 0 {
                    self.projectiles[pi].boostTimer = max(0.0, self.projectiles[pi].boostTimer - dt * timeScale)
                } else if self.projectiles[pi].fuel > 1.0 {
                    self.projectiles[pi].speed = min(self.projectiles[pi].maxSpeed, self.projectiles[pi].speed + 42.0 * dt * timeScale)
                } else {
                    self.projectiles[pi].speed = max(self.projectiles[pi].maxSpeed * 0.72, self.projectiles[pi].speed - 6.5 * dt * timeScale)
                }
                if self.projectiles[pi].fuel <= 0 {
                    let fx = self.projectiles[pi].x
                    let fy = self.projectiles[pi].y
                    if !isAttract {
                        self.comboTimer = max(self.comboTimer, 3.2)
                        self.awardPoints(base: 120, x: fx, y: fy, kind: "hudBright", labelPrefix: "OUTRAN +")
                    }
                    self.emit(SimEvent(type: "MISSILE_FIZZLE", x: fx, y: fy))
                    self.projectiles.remove(at: pi)
                    pi -= 1
                    continue
                }

                // Smooth capped-turn-rate homing toward the turtle
                let desiredAng = DetMath.atan2((self.turtle.y - self.projectiles[pi].y) / SimConst.seekerYScale, self.turtle.x - self.projectiles[pi].x)
                var angDiff = desiredAng - self.projectiles[pi].ang
                while angDiff > DetMath.pi { angDiff -= DetMath.twoPi }
                while angDiff < -DetMath.pi { angDiff += DetMath.twoPi }
                let turnScale = self.projectiles[pi].fuel <= 1.0 ? 0.42 : (self.projectiles[pi].boostTimer > 0 ? 0.72 : 1.0)
                let maxTurn = self.projectiles[pi].turnRate * turnScale * dt * timeScale
                self.projectiles[pi].ang += max(-maxTurn, min(maxTurn, angDiff))

                let prevPrX = self.projectiles[pi].x
                let prevPrY = self.projectiles[pi].y
                self.projectiles[pi].x += DetMath.cos(self.projectiles[pi].ang) * self.projectiles[pi].speed * dt * timeScale
                self.projectiles[pi].y += DetMath.sin(self.projectiles[pi].ang) * self.projectiles[pi].speed * SimConst.seekerYScale * dt * timeScale

                let prX = self.projectiles[pi].x
                let prY = self.projectiles[pi].y

                if prY < -3.0 || prY > Double(SimConst.playRows) + 3.0 || prX < 0.5 || prX > Double(SimConst.cols) - 0.5 {
                    self.projectiles.remove(at: pi)
                    pi -= 1
                    continue
                }

                // Matador friendly-fire detonations once armed
                if self.projectiles[pi].armTimer <= 0 {
                    // 1. Detonate against cavern walls or fork pillars
                    if let sRow = self.getRowAtY(prY), !sRow.openSky {
                        let hitWall = (sRow.left >= 0 && prX <= Double(sRow.left) + 0.65)
                            || (sRow.right < SimConst.cols && prX >= Double(sRow.right) - 0.65)
                            || (sRow.forkLeft > 0 && prX >= Double(sRow.forkLeft) - 0.5 && prX <= Double(sRow.forkRight) + 0.5)
                        if hitWall {
                            self.comboTimer = max(self.comboTimer, 3.2)
                            self.missilesBaited += 1
                            self.awardPoints(base: 150, x: prX, y: prY, kind: "warning", labelPrefix: "BAITED +")
                            self.emit(SimEvent(type: "MISSILE_BAIT", x: prX, y: prY, kind: "WALL"))
                            self.projectiles.remove(at: pi)
                            pi -= 1
                            continue
                        }
                    }

                    // 2. Detonate against obstacles
                    var consumed = false
                    var j = self.obstacles.count - 1
                    while j >= 0 {
                        let ob = self.obstacles[j]
                        if ob.type == .laser {
                            if isLaserActive(ob) && abs(prY - ob.y) < 0.9 && prX > ob.left && prX < ob.right {
                                self.comboTimer = max(self.comboTimer, 3.2)
                                self.missilesBaited += 1
                                self.awardPoints(base: 200, x: prX, y: prY, kind: "gem", labelPrefix: "ZAPPED +")
                                self.emit(SimEvent(type: "MISSILE_BAIT", x: prX, y: prY, kind: "LASER"))
                                self.projectiles.remove(at: pi)
                                consumed = true
                                break
                            }
                        } else if ob.type == .sweepLaser {
                            let seg = getSweepLaserSegment(ob)
                            if segmentEllipseDistSq(prX, prY, seg.ax, seg.ay, seg.bx, seg.by, 1.05, 0.8) < 1.0 {
                                self.comboTimer = max(self.comboTimer, 3.2)
                                self.missilesBaited += 1
                                self.awardPoints(base: 200, x: prX, y: prY, kind: "gem", labelPrefix: "ZAPPED +")
                                self.emit(SimEvent(type: "MISSILE_BAIT", x: prX, y: prY, kind: "LASER"))
                                self.projectiles.remove(at: pi)
                                consumed = true
                                break
                            }
                        } else if abs(prX - ob.x) < ob.w * 0.5 + 0.9 && abs(prY - ob.y) < ob.h * 0.5 + 0.8 {
                            self.combo += 1
                            self.comboTimer = 3.2
                            if self.combo > self.maxCombo { self.maxCombo = self.combo }
                            self.missilesBaited += 1
                            self.missileKills += 1
                            self.awardPoints(base: 300, x: ob.x, y: ob.y, kind: "turbo", labelPrefix: "DETONATE +")
                            self.emit(SimEvent(type: "MISSILE_KILL", x: ob.x, y: ob.y, targetType: ob.type.rawValue))
                            self.obstacles.remove(at: j)
                            self.projectiles.remove(at: pi)
                            consumed = true
                            break
                        }
                        j -= 1
                    }
                    if consumed {
                        pi -= 1
                        continue
                    }

                    // 3. Mid-air clash with another Seeker Missile
                    var clashed = false
                    var k = pi - 1
                    while k >= 0 {
                        let other = self.projectiles[k]
                        if other.type == .seeker && other.armTimer <= 0 {
                            if DetMath.hypot(prX - other.x, (prY - other.y) / SimConst.seekerYScale) < 1.85 {
                                self.combo += 2
                                self.comboTimer = 3.2
                                if self.combo > self.maxCombo { self.maxCombo = self.combo }
                                self.missilesBaited += 2
                                self.missileKills += 1
                                self.awardPoints(base: 400, x: prX, y: prY, kind: "relic", labelPrefix: "CLASH +")
                                self.emit(SimEvent(type: "MISSILE_KILL", x: prX, y: prY, targetType: "SEEKER"))
                                self.projectiles.remove(at: pi)
                                self.projectiles.remove(at: k)
                                pi -= 1
                                clashed = true
                                break
                            }
                        }
                        k -= 1
                    }
                    if clashed {
                        pi -= 1
                        continue
                    }
                }

                // 4. Seeker vs Turtle
                if !isAttract {
                    var hitSeeker = false
                    if pointerSweepSteps == 1 {
                        hitSeeker = abs(self.turtle.x - prX) < 1.65 && abs(self.turtle.y - prY) < 1.15
                    } else {
                        for si in 1...pointerSweepSteps {
                            let frac = Double(si) / Double(pointerSweepSteps)
                            let sx = self.turtle.sweepPrevX + swDx * frac
                            let sy = self.turtle.sweepPrevY + swDy * frac
                            let px = prevPrX + (prX - prevPrX) * frac
                            let py = prevPrY + (prY - prevPrY) * frac
                            if abs(sx - px) < 1.65 && abs(sy - py) < 1.15 {
                                hitSeeker = true
                                break
                            }
                        }
                    }
                    let dx = abs(self.turtle.x - prX)
                    let dy = abs(self.turtle.y - prY)
                    if hitSeeker {
                        if self.turtle.turboTimer > 0 {
                            self.awardPoints(base: 150, x: prX, y: prY, kind: "turbo", labelPrefix: "SMASH +")
                            self.emit(SimEvent(type: "SMASH", x: prX, y: prY))
                            self.projectiles.remove(at: pi)
                            pi -= 1
                            continue
                        }
                        let hadShield = self.turtle.shield
                        self.handleCrash("STRUCK BY SEEKER MISSILE", obstacleIdx: -1)
                        if self.state != .playing { return }
                        if hadShield || self.turtle.invulnTimer > 0 {
                            self.projectiles.remove(at: pi)
                            pi -= 1
                            continue
                        }
                    } else if !self.projectiles[pi].nearMissed && dx < 3.3 && dy < 2.1 && self.turtle.nearMissCooldown <= 0 {
                        self.projectiles[pi].nearMissed = true
                        self.turtle.nearMissCooldown = 0.45
                        self.nearMissCount += 1
                        self.awardPoints(base: 60, x: self.turtle.x, y: self.turtle.y - 2.0, kind: "hudBright", labelPrefix: "EVADED +")
                        self.emit(SimEvent(type: "NEAR_MISS", x: self.turtle.x, y: self.turtle.y))
                    }
                }
            }

            pi -= 1
        }

        // Check tunnel wall & fork pillar collision
        if !isAttract {
            if pointerSweepSteps == 1 {
                for rIdx in 0..<2 {
                    let checkY = rIdx == 0 ? (self.turtle.y - 0.5) : (self.turtle.y + 0.5)
                    guard let row = self.getRowAtY(checkY), !row.openSky else { continue }
                    let hitLeftWall = row.left >= 0 && (self.turtle.x - SimConst.shellHalf) <= Double(row.left)
                    let hitRightWall = row.right < SimConst.cols && (self.turtle.x + SimConst.shellHalf) >= Double(row.right)
                    let hitFork = row.forkLeft > 0
                        && (self.turtle.x + SimConst.shellHalf) >= Double(row.forkLeft)
                        && (self.turtle.x - SimConst.shellHalf) <= Double(row.forkRight)

                    if hitLeftWall || hitRightWall || hitFork {
                        if self.turtle.turboTimer > 0 {
                            if hitLeftWall {
                                self.turtle.x = Double(row.left) + SimConst.shellHalf + 0.5
                                self.turtle.vx = abs(self.turtle.vx) * 0.5 + 4.0
                            }
                            if hitRightWall {
                                self.turtle.x = Double(row.right) - SimConst.shellHalf - 0.5
                                self.turtle.vx = -abs(self.turtle.vx) * 0.5 - 4.0
                            }
                            if hitFork {
                                let midFork = Double(row.forkLeft + row.forkRight) / 2.0
                                self.turtle.x = self.turtle.x < midFork
                                    ? Double(row.forkLeft) - SimConst.shellHalf - 0.5
                                    : Double(row.forkRight) + SimConst.shellHalf + 0.5
                            }
                            self.emit(SimEvent(type: "WALL_BOUNCE", x: self.turtle.x, y: self.turtle.y))
                            if self.turtle.pointerDriven { break }
                        } else {
                            self.handleCrash(hitFork ? "SMASHED INTO FORK PILLAR" : "SCRAPED CAVERN WALL")
                            if self.state != .playing { return }
                            break
                        }
                    } else if self.turtle.nearMissCooldown <= 0 {
                        let nearLeft = (self.turtle.x - SimConst.shellHalf) - Double(row.left) < 1.1
                        let nearRight = Double(row.right) - (self.turtle.x + SimConst.shellHalf) < 1.1
                        if (nearLeft || nearRight) && (self.tick % 13 == 0) {
                            self.turtle.nearMissCooldown = 0.9
                            self.nearMissCount += 1
                            self.awardPoints(base: 35, x: self.turtle.x, y: self.turtle.y - 2.0, kind: "hudBright", labelPrefix: "WALL SKIM +")
                            self.emit(SimEvent(type: "NEAR_MISS", x: self.turtle.x, y: self.turtle.y))
                        }
                    }
                }
            } else {
                var bouncedThisTick = false
                for si in 1...pointerSweepSteps {
                    if bouncedThisTick { break }
                    let frac = Double(si) / Double(pointerSweepSteps)
                    var wx = self.turtle.sweepPrevX + swDx * frac
                    let wyScroll = (self.turtle.sweepPrevY + swDy * frac) + deltaRows * (1.0 - frac)
                    for rIdx in 0..<2 {
                        let checkY = rIdx == 0 ? (wyScroll - 0.5) : (wyScroll + 0.5)
                        guard let row = self.getRowAtY(checkY), !row.openSky else { continue }
                        let hitLeftWall = row.left >= 0 && (wx - SimConst.shellHalf) <= Double(row.left)
                        let hitRightWall = row.right < SimConst.cols && (wx + SimConst.shellHalf) >= Double(row.right)
                        let hitFork = row.forkLeft > 0
                            && (wx + SimConst.shellHalf) >= Double(row.forkLeft)
                            && (wx - SimConst.shellHalf) <= Double(row.forkRight)

                        if hitLeftWall || hitRightWall || hitFork {
                            if self.turtle.turboTimer > 0 {
                                if hitLeftWall {
                                    self.turtle.x = Double(row.left) + SimConst.shellHalf + 0.5
                                    self.turtle.vx = abs(self.turtle.vx) * 0.5 + 4.0
                                }
                                if hitRightWall {
                                    self.turtle.x = Double(row.right) - SimConst.shellHalf - 0.5
                                    self.turtle.vx = -abs(self.turtle.vx) * 0.5 - 4.0
                                }
                                if hitFork {
                                    let midFork = Double(row.forkLeft + row.forkRight) / 2.0
                                    self.turtle.x = wx < midFork
                                        ? Double(row.forkLeft) - SimConst.shellHalf - 0.5
                                        : Double(row.forkRight) + SimConst.shellHalf + 0.5
                                }
                                wx = self.turtle.x
                                self.emit(SimEvent(type: "WALL_BOUNCE", x: self.turtle.x, y: self.turtle.y))
                                bouncedThisTick = true
                                break
                            } else {
                                self.handleCrash(hitFork ? "SMASHED INTO FORK PILLAR" : "SCRAPED CAVERN WALL")
                                if self.state != .playing { return }
                                bouncedThisTick = true
                                break
                            }
                        } else if si == pointerSweepSteps && self.turtle.nearMissCooldown <= 0 {
                            let nearLeft = (self.turtle.x - SimConst.shellHalf) - Double(row.left) < 1.1
                            let nearRight = Double(row.right) - (self.turtle.x + SimConst.shellHalf) < 1.1
                            if (nearLeft || nearRight) && (self.tick % 13 == 0) {
                                self.turtle.nearMissCooldown = 0.9
                                self.nearMissCount += 1
                                self.awardPoints(base: 35, x: self.turtle.x, y: self.turtle.y - 2.0, kind: "hudBright", labelPrefix: "WALL SKIM +")
                                self.emit(SimEvent(type: "NEAR_MISS", x: self.turtle.x, y: self.turtle.y))
                            }
                        }
                    }
                }
            }
        }
    }
}
