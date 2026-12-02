import Foundation

// =============================================================================
// TERRAPIN TUNNEL — PURE GEOMETRY, INTERVAL & COLLISION HELPERS
// Exact IEEE-754 Double port of src/game-core.ts geometry functions.
// =============================================================================

public struct ZoneInfo: Equatable, Sendable {
    public var idx: Int
    public var loop: Int
    public var isFinale: Bool

    public init(idx: Int, loop: Int, isFinale: Bool) {
        self.idx = idx
        self.loop = loop
        self.isFinale = isFinale
    }
}

/// Exact ES2015 Math.round semantics (half towards +infinity).
@inline(__always)
internal func jsRound(_ x: Double) -> Double {
    if x >= 0 {
        return x.rounded(.toNearestOrAwayFromZero)
    } else {
        let f = floor(x)
        return (x - f) >= 0.5 ? f + 1.0 : f
    }
}

@inline(__always)
internal func jsRoundInt(_ x: Double) -> Int {
    Int(jsRound(x))
}

@inline(__always)
public func zoneForDistance(_ m: Double) -> ZoneInfo {
    if m >= SimConst.finaleAltitude {
        return ZoneInfo(idx: SimConst.finaleZoneIdx, loop: 1, isFinale: true)
    }
    let raw = Int(floor(m / SimConst.zoneLength))
    let idx = raw % SimConst.zoneCount
    let loop = Int(floor(Double(raw) / Double(SimConst.zoneCount))) + 1
    return ZoneInfo(idx: idx, loop: loop, isFinale: false)
}

@inline(__always)
public func getSweepLaserAngle(_ ob: Obstacle, phaseOverride: Double? = nil) -> Double {
    let ph = phaseOverride ?? ob.phase
    return ob.baseAngle + DetMath.sin(ph) * ob.amp
}

@inline(__always)
public func getSweepLaserSegment(
    _ ob: Obstacle,
    yOverride: Double? = nil,
    phaseOverride: Double? = nil
) -> (ax: Double, ay: Double, bx: Double, by: Double, ang: Double) {
    let ph = phaseOverride ?? ob.phase
    let ang = getSweepLaserAngle(ob, phaseOverride: ph)
    let ax = ob.x
    let ay = yOverride ?? ob.y
    let len = ob.len
    let bx = ax + DetMath.cos(ang) * len
    let by = ay + DetMath.sin(ang) * len * SimConst.sweepYScale
    return (ax, ay, bx, by, ang)
}

@inline(__always)
public func segmentEllipseDistSq(
    _ px: Double,
    _ py: Double,
    _ ax: Double,
    _ ay: Double,
    _ bx: Double,
    _ by: Double,
    _ rx: Double,
    _ ry: Double
) -> Double {
    // Project in normalized ellipse coordinates so closest-point minimizes exact
    // ellipse distance without ~2% angled-beam forgiveness.
    let pax = (px - ax) / rx
    let pay = (py - ay) / ry
    let dx = (bx - ax) / rx
    let dy = (by - ay) / ry
    let lenSq = dx * dx + dy * dy
    var u = 0.0
    if lenSq > 1e-6 {
        u = (pax * dx + pay * dy) / lenSq
        if u < 0.0 {
            u = 0.0
        } else if u > 1.0 {
            u = 1.0
        }
    }
    let ex = pax - dx * u
    let ey = pay - dy * u
    return ex * ex + ey * ey
}

@inline(__always)
public func isLaserActiveAt(phase: Double, period: Double = SimConst.laserPeriod) -> Bool {
    let t = ((phase.truncatingRemainder(dividingBy: period)) + period).truncatingRemainder(dividingBy: period)
    return t >= SimConst.laserActiveAt
}

@inline(__always)
public func isLaserWarningAt(phase: Double, period: Double = SimConst.laserPeriod) -> Bool {
    let t = ((phase.truncatingRemainder(dividingBy: period)) + period).truncatingRemainder(dividingBy: period)
    return t >= SimConst.laserWarnAt && t < SimConst.laserActiveAt
}

@inline(__always)
public func isLaserActive(_ ob: Obstacle) -> Bool {
    isLaserActiveAt(phase: ob.phase, period: ob.period)
}

@inline(__always)
public func isLaserWarning(_ ob: Obstacle) -> Bool {
    isLaserWarningAt(phase: ob.phase, period: ob.period)
}

public func getOpenSpans(_ row: TunnelRow) -> [OpenSpan] {
    if row.forkLeft > 0 && row.forkRight >= row.forkLeft {
        var out: [OpenSpan] = []
        out.reserveCapacity(2)
        let s0 = OpenSpan(
            a: Double(row.left + 2),
            b: Double(row.forkLeft - 2),
            wallLeft: row.left,
            wallRight: row.forkLeft
        )
        if s0.b - s0.a >= 5.0 { out.append(s0) }
        let s1 = OpenSpan(
            a: Double(row.forkRight + 2),
            b: Double(row.right - 2),
            wallLeft: row.forkRight,
            wallRight: row.right
        )
        if s1.b - s1.a >= 5.0 { out.append(s1) }
        return out
    }
    return [OpenSpan(
        a: Double(row.left + 2),
        b: Double(row.right - 2),
        wallLeft: row.left,
        wallRight: row.right
    )]
}

/// Exact navigable turtle center-X intervals for a tunnel row (with optional safety pad).
public func getNavigableIntervals(_ row: TunnelRow, pad: Double = 0.0) -> [Interval] {
    let margin = SimConst.shellHalf + pad
    if row.forkLeft > 0 && row.forkRight >= row.forkLeft {
        var out: [Interval] = []
        out.reserveCapacity(2)
        let l0 = Double(row.left) + margin
        let r0 = Double(row.forkLeft) - margin
        if r0 > l0 { out.append(Interval(l0, r0)) }
        let l1 = Double(row.forkRight) + margin
        let r1 = Double(row.right) - margin
        if r1 > l1 { out.append(Interval(l1, r1)) }
        return out
    }
    let lo = Double(row.left) + margin
    let hi = Double(row.right) - margin
    return hi > lo ? [Interval(lo, hi)] : []
}

// MARK: - Internal Interval Algebra Helpers

internal func mergeIntervals(_ intervals: [Interval]) -> [Interval] {
    if intervals.count <= 1 { return intervals }
    var sorted = intervals
    sorted.sort { $0.a < $1.a }
    var out: [Interval] = []
    out.reserveCapacity(sorted.count)
    out.append(sorted[0])
    for i in 1..<sorted.count {
        let lastIdx = out.count - 1
        if sorted[i].a <= out[lastIdx].b + 1e-6 {
            out[lastIdx].b = max(out[lastIdx].b, sorted[i].b)
        } else {
            out.append(sorted[i])
        }
    }
    return out
}

internal func intersectIntervals(_ aList: [Interval], _ bList: [Interval]) -> [Interval] {
    var out: [Interval] = []
    out.reserveCapacity(max(aList.count, bList.count))
    for a in aList {
        for b in bList {
            let lo = max(a.a, b.a)
            let hi = min(a.b, b.b)
            if hi > lo {
                out.append(Interval(lo, hi))
            }
        }
    }
    return mergeIntervals(out)
}

internal func subtractInterval(_ list: [Interval], cutLo: Double, cutHi: Double) -> [Interval] {
    var out: [Interval] = []
    out.reserveCapacity(list.count + 1)
    for iv in list {
        if cutHi <= iv.a || cutLo >= iv.b {
            out.append(iv)
        } else {
            if cutLo > iv.a { out.append(Interval(iv.a, cutLo)) }
            if cutHi < iv.b { out.append(Interval(cutHi, iv.b)) }
        }
    }
    return out
}

internal func expandIntervals(_ list: [Interval], delta: Double) -> [Interval] {
    var expanded: [Interval] = []
    expanded.reserveCapacity(list.count)
    for iv in list {
        expanded.append(Interval(iv.a - delta, iv.b + delta))
    }
    return mergeIntervals(expanded)
}

internal func maxIntervalWidth(_ list: [Interval]) -> Double {
    var best = 0.0
    for iv in list {
        let w = iv.b - iv.a
        if w > best { best = w }
    }
    return best
}
