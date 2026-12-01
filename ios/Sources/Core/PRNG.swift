import Foundation

// =============================================================================
// TERRAPIN TUNNEL — DETERMINISTIC SEEDED PRNG (FNV-1a hash + Mulberry32)
// Exact bit-for-bit 32-bit unsigned wrapping arithmetic port of src/game-core.ts.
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

public func hashSeed(_ seed: String?) -> UInt32 {
    let str = normalizeSeedLabel(seed)
    var h: UInt32 = 2166136261
    for unit in str.utf16 {
        h ^= UInt32(unit)
        h = h &* 16777619
    }
    return h == 0 ? 0x9e3779b9 : h
}

public func hashSeed(_ numericSeed: UInt32) -> UInt32 {
    return numericSeed == 0 ? 0x9e3779b9 : numericSeed
}

public struct Mulberry32: Sendable {
    public private(set) var state: UInt32

    public init(seed: UInt32) {
        self.state = seed
    }

    @inline(__always)
    public mutating func next() -> Double {
        state = state &+ 0x6d2b79f5
        var t: UInt32 = state
        t = (t ^ (t >> 15)) &* (t | 1)
        t ^= t &+ ((t ^ (t >> 7)) &* (t | 61))
        return Double(t ^ (t >> 14)) / 4294967296.0
    }
}

public func createRng(_ seedUint32: UInt32) -> () -> Double {
    var rng = Mulberry32(seed: seedUint32)
    return {
        rng.next()
    }
}
