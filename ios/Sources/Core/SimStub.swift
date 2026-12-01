import Foundation

// =============================================================================
// PHASE 0 COMPILING STUB — REPLACED BY LANE 1 (TerrapinSim, PRNG, Geometry, Solver)
// Provides exact public API surface so Lane 2 (Render) and Lane 3 (Audio) compile
// independently in parallel worktrees without waiting on Lane 1.
// =============================================================================

public func normalizeSeedLabel(_ seed: String?) -> String {
    guard let raw = seed, !raw.isEmpty else { return "TERRAPIN-01" }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    var out = ""
    out.reserveCapacity(min(trimmed.count, 24))
    for ch in trimmed.unicodeScalars {
        let v = ch.value
        if (v >= 65 && v <= 90) || (v >= 48 && v <= 57) || v == 95 || v == 45 {
            out.unicodeScalars.append(ch)
            if out.count >= 24 { break }
        }
    }
    return out.isEmpty ? "TERRAPIN-01" : out
}

public func isLaserActiveAt(phase: Double, period: Double = SimConst.laserPeriod) -> Bool {
    let t = ((phase.truncatingRemainder(dividingBy: period)) + period).truncatingRemainder(dividingBy: period)
    return t >= SimConst.laserActiveAt
}

public func isLaserWarningAt(phase: Double, period: Double = SimConst.laserPeriod) -> Bool {
    let t = ((phase.truncatingRemainder(dividingBy: period)) + period).truncatingRemainder(dividingBy: period)
    return t >= SimConst.laserWarnAt && t < SimConst.laserActiveAt
}

public func isLaserActive(_ ob: Obstacle) -> Bool {
    isLaserActiveAt(phase: ob.phase, period: ob.period)
}

public func isLaserWarning(_ ob: Obstacle) -> Bool {
    isLaserWarningAt(phase: ob.phase, period: ob.period)
}

public func getSweepLaserSegment(
    _ ob: Obstacle,
    yOverride: Double? = nil,
    phaseOverride: Double? = nil
) -> (ax: Double, ay: Double, bx: Double, by: Double, ang: Double) {
    let ph = phaseOverride ?? ob.phase
    let ang = ob.baseAngle + sin(ph) * ob.amp
    let ax = ob.x
    let ay = yOverride ?? ob.y
    let bx = ax + cos(ang) * ob.len
    let by = ay + sin(ang) * ob.len * SimConst.sweepYScale
    return (ax, ay, bx, by, ang)
}

public final class TerrapinSim {
    public var emitEvents: Bool
    public var ignorePowerups: Bool
    public var seedLabel: String
    public var seedUint32: UInt32
    public var state: GameState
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
    public var nearMissCount: Int = 0
    public var missilesBaited: Int = 0
    public var missileKills: Int = 0
    public var zoneIdx: Int = 0
    public var loopCount: Int = 1
    public var crashCause: String = ""
    public var crashTimer: Double = 0
    public var scrollRowAccum: Double = 0
    public var generatedRows: Int = 0
    public var baseSpeed: Double = SimConst.baseSpeed
    public var summitApproachShown: Bool = false
    public var summitCleared: Bool = false
    public var victoryScore: Double = 0
    public var skyTime: Double = 0
    public var skyScrollSpeed: Double = 0
    public var breachFlareRows: Int = 0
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

    public init(options: SimOptions = SimOptions()) {
        self.emitEvents = options.emitEvents
        self.ignorePowerups = options.ignorePowerups
        self.seedLabel = normalizeSeedLabel(options.seed)
        self.seedUint32 = 0x9e3779b9
        self.state = options.initialState
        self.reset(targetState: options.initialState, seedOverride: options.seed)
    }

    public func reset(targetState: GameState = .playing, seedOverride: String? = nil) {
        if let s = seedOverride { self.seedLabel = normalizeSeedLabel(s) }
        self.state = targetState
        self.tick = 0
        self.globalTime = 0
        self.score = 0
        self.distance = 0
        self.tunnelRows = (0..<SimConst.bufferRows).map {
            TunnelRow(rowNum: $0, left: 6, right: SimConst.cols - 7, zone: 0, seed: UInt32($0))
        }
    }

    public func currentSpeed() -> Double { baseSpeed }

    public func step(dt: Double = SimConst.fixedDt, input: SimInput = SimInput()) {
        if state == .paused { return }
        tick += 1
        globalTime += dt
    }

    public func drainEvents() -> [SimEvent] {
        let out = events
        events.removeAll(keepingCapacity: true)
        return out
    }

    public func jumpNearSummit(startDistance: Double? = nil) {
        distance = startDistance ?? (SimConst.summitAltitude - 60)
    }
}
