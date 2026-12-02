import Foundation
import simd

// =============================================================================
// TERRAPIN TUNNEL — CORE CONSTANTS & SHARED DOMAIN CONTRACTS
// Exact 1:1 mirror of src/types.ts and src/game-core.ts constants (commit 62784d6).
// =============================================================================

public enum SimConst {
    public static let simVersion: Int = 2
    public static let cols: Int = 54
    public static let rows: Int = 42
    public static let hudTopRows: Int = 3
    public static let hudBotRows: Int = 2
    public static let playTop: Int = hudTopRows
    public static let playBot: Int = rows - hudBotRows
    public static let playRows: Int = playBot - playTop

    public static let topBufferRows: Int = 5
    public static let spawnY: Double = -Double(topBufferRows) + 0.5 // -4.5
    public static let collectibleObsClearY: Double = spawnY + 3.0   // -1.5
    public static let bufferRows: Int = playRows + topBufferRows + 4 // 46

    public static let fixedDt: Double = 1.0 / 60.0
    public static let baseSpeed: Double = 12.8
    public static let zoneCount: Int = 8
    public static let zoneLength: Double = 420.0
    public static let finaleZoneIdx: Int = 8
    public static let finaleAltitude: Double = Double(zoneCount) * zoneLength // 3360
    public static let summitAltitude: Double = finaleAltitude + zoneLength    // 3780
    public static let summitApproachAlt: Double = summitAltitude - 300.0      // 3480
    public static let summitOpenAlt: Double = summitAltitude - 65.0           // 3715
    public static let summitClearBonus: Double = 10000.0
    public static let shellHalf: Double = 1.55

    public static let turtleAccel: Double = 640.0
    public static let turtleMaxVx: Double = 46.0
    public static let turtleMaxVy: Double = 30.0
    public static let pointerMaxVx: Double = 320.0
    public static let pointerMaxVy: Double = 220.0
    public static let turtleMinX: Double = 2.5
    public static let turtleMaxX: Double = Double(cols) - 3.5
    public static let turtleMinY: Double = 1.6
    public static let turtleMaxY: Double = Double(playRows) - 1.8
    public static let skyMinY: Double = 1.6
    public static let skyMaxY: Double = Double(playRows) - 1.8

    public static let laserPeriod: Double = 2.25
    public static let laserWarnAt: Double = 0.65
    public static let laserActiveAt: Double = 1.30

    public static let sweepYScale: Double = 0.62
    public static let seekerYScale: Double = 0.72
}

public enum GameState: String, Codable, Equatable, Sendable {
    case attract = "ATTRACT"
    case playing = "PLAYING"
    case paused = "PAUSED"
    case crashing = "CRASHING"
    case gameOver = "GAMEOVER"
    case freeSky = "FREE_SKY"
}

public enum LayoutMode: String, Equatable, Sendable {
    case desktop
    case tablet
    case portrait
    case landscape
}

public struct SimInput: Equatable, Sendable {
    public var left: Bool
    public var right: Bool
    public var up: Bool
    public var down: Bool
    public var pointerActive: Bool
    public var pointerTargetX: Double
    public var pointerTargetY: Double

    public init(
        left: Bool = false,
        right: Bool = false,
        up: Bool = false,
        down: Bool = false,
        pointerActive: Bool = false,
        pointerTargetX: Double = 0,
        pointerTargetY: Double = 0
    ) {
        self.left = left
        self.right = right
        self.up = up
        self.down = down
        self.pointerActive = pointerActive
        self.pointerTargetX = pointerTargetX
        self.pointerTargetY = pointerTargetY
    }
}

public struct SimOptions: Sendable {
    public var seed: String
    public var initialState: GameState
    public var emitEvents: Bool
    public var ignorePowerups: Bool

    public init(
        seed: String = "TERRAPIN-01",
        initialState: GameState = .attract,
        emitEvents: Bool = true,
        ignorePowerups: Bool = false
    ) {
        self.seed = seed
        self.initialState = initialState
        self.emitEvents = emitEvents
        self.ignorePowerups = ignorePowerups
    }
}

public struct TunnelRow: Sendable {
    public var rowNum: Int
    public var left: Int
    public var right: Int
    public var forkLeft: Int
    public var forkRight: Int
    public var zone: Int
    public var seed: UInt32
    public var openSky: Bool

    public init(
        rowNum: Int,
        left: Int,
        right: Int,
        forkLeft: Int = 0,
        forkRight: Int = 0,
        zone: Int = 0,
        seed: UInt32 = 0,
        openSky: Bool = false
    ) {
        self.rowNum = rowNum
        self.left = left
        self.right = right
        self.forkLeft = forkLeft
        self.forkRight = forkRight
        self.zone = zone
        self.seed = seed
        self.openSky = openSky
    }
}

public struct OpenSpan: Sendable {
    public var a: Double
    public var b: Double
    public var wallLeft: Int
    public var wallRight: Int

    public init(a: Double, b: Double, wallLeft: Int, wallRight: Int) {
        self.a = a
        self.b = b
        self.wallLeft = wallLeft
        self.wallRight = wallRight
    }
}

public struct Interval: Sendable {
    public var a: Double
    public var b: Double

    public init(_ a: Double, _ b: Double) {
        self.a = a
        self.b = b
    }
}

public enum CollectibleType: String, Codable, Equatable, Sendable {
    case star = "STAR"
    case gem = "GEM"
    case relic = "RELIC"
    case shield = "SHIELD"
    case magnet = "MAGNET"
    case turbo = "TURBO"
    case chrono = "CHRONO"
    case double = "DOUBLE"
}

public struct Collectible: Sendable {
    public var id: UInt64
    public var type: CollectibleType
    public var x: Double
    public var y: Double
    public var vx: Double
    public var pulse: Double

    public init(id: UInt64 = 0, type: CollectibleType, x: Double, y: Double, vx: Double = 0, pulse: Double = 0) {
        self.id = id
        self.type = type
        self.x = x
        self.y = y
        self.vx = vx
        self.pulse = pulse
    }
}

public enum ObstacleType: String, Codable, Equatable, Sendable {
    case spike = "SPIKE"
    case rock = "ROCK"
    case drone = "DRONE"
    case laser = "LASER"
    case sweepLaser = "SWEEP_LASER"
    case turret = "TURRET"
    case missilePod = "MISSILE_POD"
}

public struct Obstacle: Sendable {
    public var id: UInt64
    public var type: ObstacleType
    public var x: Double
    public var y: Double
    public var w: Double
    public var h: Double
    public var nearMissed: Bool

    // Spike / SweepLaser / Turret / MissilePod
    public var side: Int
    // Drone
    public var minX: Double
    public var maxX: Double
    public var vx: Double
    // Laser
    public var left: Double
    public var right: Double
    public var phase: Double
    public var period: Double
    // SweepLaser
    public var baseAngle: Double
    public var amp: Double
    public var omega: Double
    public var len: Double
    // Turret
    public var charge: Double
    public var fireInterval: Double
    public var reloadInterval: Double
    public var shotsLeft: Int
    // MissilePod
    public var armed: Bool
    public var lockTimer: Double
    public var launched: Bool

    public init(
        id: UInt64 = 0,
        type: ObstacleType,
        x: Double,
        y: Double,
        w: Double = 1,
        h: Double = 1,
        nearMissed: Bool = false,
        side: Int = 0,
        minX: Double = 0,
        maxX: Double = 0,
        vx: Double = 0,
        left: Double = 0,
        right: Double = 0,
        phase: Double = 0,
        period: Double = SimConst.laserPeriod,
        baseAngle: Double = 0,
        amp: Double = 0,
        omega: Double = 0,
        len: Double = 0,
        charge: Double = 0,
        fireInterval: Double = 0,
        reloadInterval: Double = 0,
        shotsLeft: Int = 0,
        armed: Bool = false,
        lockTimer: Double = 0,
        launched: Bool = false
    ) {
        self.id = id
        self.type = type
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.nearMissed = nearMissed
        self.side = side
        self.minX = minX
        self.maxX = maxX
        self.vx = vx
        self.left = left
        self.right = right
        self.phase = phase
        self.period = period
        self.baseAngle = baseAngle
        self.amp = amp
        self.omega = omega
        self.len = len
        self.charge = charge
        self.fireInterval = fireInterval
        self.reloadInterval = reloadInterval
        self.shotsLeft = shotsLeft
        self.armed = armed
        self.lockTimer = lockTimer
        self.launched = launched
    }
}

public enum ProjectileType: String, Codable, Equatable, Sendable {
    case bolt = "BOLT"
    case seeker = "SEEKER"
}

public struct Projectile: Sendable {
    public var id: UInt64
    public var type: ProjectileType
    public var x: Double
    public var y: Double
    public var vx: Double
    public var ang: Double
    public var speed: Double
    public var maxSpeed: Double
    public var boostTimer: Double
    public var turnRate: Double
    public var fuel: Double
    public var armTimer: Double
    public var nearMissed: Bool

    public init(
        id: UInt64 = 0,
        type: ProjectileType,
        x: Double,
        y: Double,
        vx: Double = 0,
        ang: Double = 0,
        speed: Double = 0,
        maxSpeed: Double = 0,
        boostTimer: Double = 0,
        turnRate: Double = 0,
        fuel: Double = 0,
        armTimer: Double = 0,
        nearMissed: Bool = false
    ) {
        self.id = id
        self.type = type
        self.x = x
        self.y = y
        self.vx = vx
        self.ang = ang
        self.speed = speed
        self.maxSpeed = maxSpeed
        self.boostTimer = boostTimer
        self.turnRate = turnRate
        self.fuel = fuel
        self.armTimer = armTimer
        self.nearMissed = nearMissed
    }
}

public enum CurrentKind: String, Codable, Equatable, Sendable {
    case water = "WATER"
    case thermal = "THERMAL"
    case gravity = "GRAVITY"
    case solar = "SOLAR"
}

public struct Current: Sendable {
    public var id: UInt64
    public var kind: CurrentKind
    public var y: Double
    public var h: Double
    public var fx: Double
    public var fy: Double
    public var phase: Double

    public init(id: UInt64 = 0, kind: CurrentKind, y: Double, h: Double, fx: Double, fy: Double, phase: Double) {
        self.id = id
        self.kind = kind
        self.y = y
        self.h = h
        self.fx = fx
        self.fy = fy
        self.phase = phase
    }
}

public struct TurtleState: Sendable {
    public var x: Double
    public var y: Double
    public var vx: Double
    public var vy: Double
    public var bank: Double
    public var shield: Bool
    public var invulnTimer: Double
    public var magnetTimer: Double
    public var turboTimer: Double
    public var chronoTimer: Double
    public var doubleTimer: Double
    public var nearMissCooldown: Double
    public var pointerDriven: Bool
    public var sweepPrevX: Double
    public var sweepPrevY: Double

    public init(
        x: Double = 27.0,
        y: Double = 24.0,
        vx: Double = 0,
        vy: Double = 0,
        bank: Double = 0,
        shield: Bool = false,
        invulnTimer: Double = 0,
        magnetTimer: Double = 0,
        turboTimer: Double = 0,
        chronoTimer: Double = 0,
        doubleTimer: Double = 0,
        nearMissCooldown: Double = 0,
        pointerDriven: Bool = false,
        sweepPrevX: Double = 27.0,
        sweepPrevY: Double = 24.0
    ) {
        self.x = x
        self.y = y
        self.vx = vx
        self.vy = vy
        self.bank = bank
        self.shield = shield
        self.invulnTimer = invulnTimer
        self.magnetTimer = magnetTimer
        self.turboTimer = turboTimer
        self.chronoTimer = chronoTimer
        self.doubleTimer = doubleTimer
        self.nearMissCooldown = nearMissCooldown
        self.pointerDriven = pointerDriven
        self.sweepPrevX = sweepPrevX
        self.sweepPrevY = sweepPrevY
    }
}

public struct SimEvent: Sendable {
    public var type: String
    public var x: Double?
    public var y: Double?
    public var text: String?
    public var kind: String?
    public var gained: Int?
    public var combo: Int?
    public var powerup: String?
    public var cause: String?
    public var zoneIdx: Int?
    public var loopCount: Int?
    public var isFinale: Bool?
    public var distance: Double?
    public var score: Double?
    public var bonus: Int?
    public var targetType: String?

    public init(
        type: String,
        x: Double? = nil,
        y: Double? = nil,
        text: String? = nil,
        kind: String? = nil,
        gained: Int? = nil,
        combo: Int? = nil,
        powerup: String? = nil,
        cause: String? = nil,
        zoneIdx: Int? = nil,
        loopCount: Int? = nil,
        isFinale: Bool? = nil,
        distance: Double? = nil,
        score: Double? = nil,
        bonus: Int? = nil,
        targetType: String? = nil
    ) {
        self.type = type
        self.x = x
        self.y = y
        self.text = text
        self.kind = kind
        self.gained = gained
        self.combo = combo
        self.powerup = powerup
        self.cause = cause
        self.zoneIdx = zoneIdx
        self.loopCount = loopCount
        self.isFinale = isFinale
        self.distance = distance
        self.score = score
        self.bonus = bonus
        self.targetType = targetType
    }
}

public struct HighScoreEntry: Codable, Equatable, Sendable {
    public var name: String
    public var score: Int
    public var depth: Int
    public var seed: String?
    public var ts: Int64?
    public var verified: Bool?
    public var pending: Bool?
    public var rid: String?

    public init(
        name: String,
        score: Int,
        depth: Int,
        seed: String? = nil,
        ts: Int64? = nil,
        verified: Bool? = nil,
        pending: Bool? = nil,
        rid: String? = nil
    ) {
        self.name = name
        self.score = score
        self.depth = depth
        self.seed = seed
        self.ts = ts
        self.verified = verified
        self.pending = pending
        self.rid = rid
    }
}

public struct SeedManifestEntry: Codable, Equatable, Sendable {
    public var id: String
    public var summitAltitudeMeters: Int
    public var clearTimeMinutes: Double
    public var obsPer100m: Double
    public var lethalPressurePct: Double
    public var loopPressurePct: [Double]
    public var centerBotCrashMeters: Int
    public var greedyBotCrashMeters: Int
}

public struct SeedManifest: Codable, Sendable {
    public var version: Int
    public var generatedAt: String
    public var summitAltitudeMeters: Int
    public var seeds: [SeedManifestEntry]
}

public struct RgbaColor: Equatable, Sendable {
    public var r: Float
    public var g: Float
    public var b: Float
    public var a: Float

    public init(_ r: Float, _ g: Float, _ b: Float, _ a: Float = 1.0) {
        self.r = r
        self.g = g
        self.b = b
        self.a = a
    }

    public init(hex: UInt32, alpha: Float = 1.0) {
        self.r = Float((hex >> 16) & 0xFF) / 255.0
        self.g = Float((hex >> 8) & 0xFF) / 255.0
        self.b = Float(hex & 0xFF) / 255.0
        self.a = alpha
    }

    public var simd4: SIMD4<Float> { SIMD4<Float>(r, g, b, a) }
    public var simd3: SIMD3<Float> { SIMD3<Float>(r, g, b) }
}

public struct ZonePalette: Sendable {
    public var name: String
    public var hint: String
    public var wall: RgbaColor
    public var wallEdge: RgbaColor
    public var wallDeep: RgbaColor
    public var accent: RgbaColor
}

public struct PhosphorPalette: Sendable {
    public var id: String
    public var label: String
    public var isMono: Bool
    public var bg: RgbaColor
    public var accent: RgbaColor
    public var glowRgba: RgbaColor
    public var hud: RgbaColor
    public var hudDim: RgbaColor
    public var hudBright: RgbaColor
    public var turtleHead: RgbaColor
    public var turtleShell: RgbaColor
    public var turtleFlipper: RgbaColor
    public var exhaust: RgbaColor
    public var exhaustHot: RgbaColor
    public var star: RgbaColor
    public var gem: RgbaColor
    public var relic: RgbaColor
    public var hazard: RgbaColor
    public var hazardHot: RgbaColor
    public var warning: RgbaColor
    public var shield: RgbaColor
    public var magnet: RgbaColor
    public var turbo: RgbaColor
    public var chrono: RgbaColor
    public var double: RgbaColor
    public var bgGlyph: RgbaColor
    public var white: RgbaColor
    public var zones: [ZonePalette]
}
