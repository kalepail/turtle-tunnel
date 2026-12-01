import Foundation

// =============================================================================
// TERRAPIN TUNNEL — VERIFIED SEED BANK
// Loads bundled seeds.json (from public/seeds.json) with deterministic fallback.
// =============================================================================

public struct SeedBank: Sendable {
    public static let shared: SeedBank = SeedBank.load()

    public static let fallbackSeedIDs: [String] = [
        "TERRAPIN-01",
        "TERRAPIN-02",
        "TERRAPIN-03",
        "TERRAPIN-04",
        "TERRAPIN-05",
        "TERRAPIN-08",
        "TERRAPIN-09",
        "TERRAPIN-12",
        "TERRAPIN-14",
        "TERRAPIN-15",
        "TERRAPIN-21",
        "TERRAPIN-28",
        "TERRAPIN-30",
        "TERRAPIN-35",
    ]

    public let version: Int
    public let generatedAt: String
    public let summitAltitudeMeters: Int
    public let entries: [SeedManifestEntry]
    public let seedIDs: [String]
    public let isFallback: Bool

    public var defaultSeed: String {
        seedIDs.first ?? "TERRAPIN-01"
    }

    public init(manifest: SeedManifest) {
        self.version = manifest.version
        self.generatedAt = manifest.generatedAt
        self.summitAltitudeMeters = manifest.summitAltitudeMeters
        self.entries = manifest.seeds
        self.seedIDs = manifest.seeds.map { normalizeSeedLabel($0.id) }
        self.isFallback = false
    }

    public init(fallbackIDs: [String] = SeedBank.fallbackSeedIDs) {
        let normalized = fallbackIDs.map { normalizeSeedLabel($0) }
        self.version = 3
        self.generatedAt = "fallback"
        self.summitAltitudeMeters = Int(SimConst.summitAltitude)
        self.entries = normalized.map { id in
            SeedManifestEntry(
                id: id,
                summitAltitudeMeters: Int(SimConst.summitAltitude),
                clearTimeMinutes: 3.7,
                obsPer100m: 10.0,
                lethalPressurePct: 27.0,
                loopPressurePct: [8.0, 23.0, 46.0, 52.0],
                centerBotCrashMeters: 80,
                greedyBotCrashMeters: 90
            )
        }
        self.seedIDs = normalized
        self.isFallback = true
    }

    public static func load(bundle: Bundle? = nil) -> SeedBank {
        var candidates: [Bundle] = []
        if let explicit = bundle {
            candidates.append(explicit)
        }
        candidates.append(Bundle(for: TerrapinSim.self))
        if Bundle.main != Bundle(for: TerrapinSim.self) {
            candidates.append(Bundle.main)
        }

        let decoder = JSONDecoder()
        for b in candidates {
            if let url = b.url(forResource: "seeds", withExtension: "json"),
               let data = try? Data(contentsOf: url),
               let manifest = try? decoder.decode(SeedManifest.self, from: data),
               !manifest.seeds.isEmpty {
                return SeedBank(manifest: manifest)
            }
        }
        return SeedBank(fallbackIDs: fallbackSeedIDs)
    }

    public func entry(for seed: String) -> SeedManifestEntry? {
        let normalized = normalizeSeedLabel(seed)
        return entries.first { normalizeSeedLabel($0.id) == normalized }
    }

    public func index(of seed: String) -> Int? {
        let normalized = normalizeSeedLabel(seed)
        return seedIDs.firstIndex(of: normalized)
    }

    public func nextSeed(after current: String) -> String {
        guard !seedIDs.isEmpty else { return "TERRAPIN-01" }
        let normalized = normalizeSeedLabel(current)
        if let idx = seedIDs.firstIndex(of: normalized) {
            return seedIDs[(idx + 1) % seedIDs.count]
        }
        return seedIDs[0]
    }
}
