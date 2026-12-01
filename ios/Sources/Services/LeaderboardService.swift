import Foundation

// =============================================================================
// TERRAPIN TUNNEL — LEADERBOARD CLIENT & LOCAL HIGH-SCORE CACHE
// Exact 1:1 parity with src/leaderboard.ts & functions/api/scores.ts.
// =============================================================================

public final class LeaderboardService: LeaderboardServiceProtocol, @unchecked Sendable {
    public static let defaultEndpointURL = URL(string: "https://terrapin.tyler.link/api/scores")!
    public static let highScoresKey = "terrapin_tunnel_highscores_v2"
    public static let lastInitialsKey = "terrapin_last_initials"
    public static let maxCachedEntries = 5
    public static let defaultSeed = "TERRAPIN-01"

    public static let defaultScores: [HighScoreEntry] = [
        HighScoreEntry(name: "TER", score: 4200, depth: 820, seed: "TERRAPIN-01"),
        HighScoreEntry(name: "SHL", score: 2600, depth: 540, seed: "TERRAPIN-01"),
        HighScoreEntry(name: "ARC", score: 1500, depth: 340, seed: "TERRAPIN-01"),
        HighScoreEntry(name: "CRT", score: 850, depth: 210, seed: "TERRAPIN-01"),
        HighScoreEntry(name: "BOT", score: 400, depth: 110, seed: "TERRAPIN-01"),
    ]

    private let endpointURL: URL
    private let session: URLSession
    private let defaults: UserDefaults
    private let timeoutInterval: TimeInterval

    public init(
        endpointURL: URL = LeaderboardService.defaultEndpointURL,
        session: URLSession = .shared,
        userDefaults: UserDefaults = .standard,
        timeoutInterval: TimeInterval = 8.0
    ) {
        self.endpointURL = endpointURL
        self.session = session
        self.defaults = userDefaults
        self.timeoutInterval = timeoutInterval
    }

    // MARK: - Sanitization Helpers

    /// Keeps only ASCII alphanumeric uppercase characters (`[A-Z0-9]`), truncated to 3 chars.
    /// When `padToThree` is true, pads short non-empty strings with `"A"` (matching `readSavedInitials`).
    public static func sanitizeInitials(_ raw: String, padToThree: Bool = true) -> String {
        let filtered = String(
            raw.uppercased().unicodeScalars.filter { scalar in
                (scalar.value >= 65 && scalar.value <= 90) || (scalar.value >= 48 && scalar.value <= 57)
            }.prefix(3)
        )
        if filtered.isEmpty {
            return "AAA"
        }
        if padToThree && filtered.count < 3 {
            return filtered + String(repeating: "A", count: 3 - filtered.count)
        }
        return filtered
    }

    /// Cleans seed identifiers to `[A-Z0-9_-]`, max 24 chars, defaulting to `"TERRAPIN-01"`.
    public static func sanitizeSeed(_ raw: String?) -> String {
        guard let raw else { return defaultSeed }
        let cleaned = String(
            raw.uppercased().unicodeScalars.filter { scalar in
                let v = scalar.value
                return (v >= 65 && v <= 90) || (v >= 48 && v <= 57) || v == 95 || v == 45
            }.prefix(24)
        )
        return cleaned.isEmpty ? defaultSeed : cleaned
    }

    /// Sanitizes typed `HighScoreEntry` values into at most 5 valid entries.
    public static func sanitizeEntries(_ entries: [HighScoreEntry]) -> [HighScoreEntry] {
        var out: [HighScoreEntry] = []
        out.reserveCapacity(min(entries.count, maxCachedEntries))

        for item in entries {
            guard out.count < maxCachedEntries else { break }
            guard item.score >= 0 else { continue }
            let cleanName = sanitizeInitials(item.name, padToThree: false)
            let cleanDepth = max(0, item.depth)
            let cleanSeed = sanitizeSeed(item.seed)
            let cleanTs: Int64? = (item.ts ?? 0) > 0 ? item.ts : nil
            out.append(HighScoreEntry(
                name: cleanName,
                score: item.score,
                depth: cleanDepth,
                seed: cleanSeed,
                ts: cleanTs
            ))
        }
        return out
    }

    /// Flexibly sanitizes raw JSON array elements (skipping malformed or negative-score items).
    public static func sanitizeRawJSONArray(_ raw: [Any]) -> [HighScoreEntry] {
        var out: [HighScoreEntry] = []
        out.reserveCapacity(maxCachedEntries)

        for element in raw {
            guard out.count < maxCachedEntries else { break }
            guard let dict = element as? [String: Any] else { continue }

            // Reject booleans masquerading as NSNumber in JSONSerialization
            guard let rawScore = numericDouble(from: dict["score"]),
                  rawScore.isFinite,
                  rawScore >= 0 else {
                continue
            }

            let rawName = dict["name"] as? String ?? "AAA"
            let cleanName = sanitizeInitials(rawName, padToThree: false)
            let score = Int(floor(rawScore))

            let rawDepth = numericDouble(from: dict["depth"]) ?? 0
            let depth = rawDepth.isFinite ? max(0, Int(floor(rawDepth))) : 0

            let seed = sanitizeSeed(dict["seed"] as? String)

            var ts: Int64? = nil
            if let rawTs = numericDouble(from: dict["ts"]), rawTs.isFinite, rawTs > 0 {
                ts = Int64(floor(rawTs))
            }

            out.append(HighScoreEntry(
                name: cleanName,
                score: score,
                depth: depth,
                seed: seed,
                ts: ts
            ))
        }
        return out
    }

    private static func numericDouble(from value: Any?) -> Double? {
        guard let value else { return nil }
        if let number = value as? NSNumber {
            // Distinguish Bool (CFBoolean) from real numbers
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                return nil
            }
            return number.doubleValue
        }
        if let str = value as? String {
            return Double(str)
        }
        return nil
    }

    // MARK: - Local Persistence (UserDefaults)

    public func loadLocalHighScores() -> [HighScoreEntry] {
        let rawData: Data?
        if let data = defaults.data(forKey: Self.highScoresKey) {
            rawData = data
        } else if let str = defaults.string(forKey: Self.highScoresKey) {
            rawData = str.data(using: .utf8)
        } else {
            rawData = nil
        }

        if let rawData,
           let parsed = try? JSONSerialization.jsonObject(with: rawData) as? [Any],
           !parsed.isEmpty {
            let clean = Self.sanitizeRawJSONArray(parsed)
            if !clean.isEmpty {
                return clean
            }
        }
        return Self.defaultScores
    }

    public func saveLocalHighScores(_ list: [HighScoreEntry]) {
        let clean = Self.sanitizeEntries(list)
        guard !clean.isEmpty else { return }
        if let encoded = try? JSONEncoder().encode(clean) {
            defaults.set(encoded, forKey: Self.highScoresKey)
        }
    }

    public func loadLastInitials() -> String {
        guard let raw = defaults.string(forKey: Self.lastInitialsKey) else {
            return "AAA"
        }
        return Self.sanitizeInitials(raw, padToThree: true)
    }

    public func saveLastInitials(_ initials: String) {
        let clean = Self.sanitizeInitials(initials, padToThree: true)
        defaults.set(clean, forKey: Self.lastInitialsKey)
    }

    // MARK: - Remote Global Leaderboard API

    public func fetchGlobalScores() async -> LeaderboardResponse? {
        var request = URLRequest(url: endpointURL)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = timeoutInterval
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        do {
            let (data, response) = try await session.data(for: request)
            return Self.parseRemoteResponse(data: data, response: response)
        } catch {
            return nil
        }
    }

    public func postGlobalScore(_ entry: HighScoreEntry) async -> LeaderboardResponse? {
        let payload = HighScoreEntry(
            name: Self.sanitizeInitials(entry.name, padToThree: true),
            score: max(0, entry.score),
            depth: max(0, entry.depth),
            seed: Self.sanitizeSeed(entry.seed),
            ts: entry.ts
        )

        var request = URLRequest(url: endpointURL)
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = timeoutInterval
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        do {
            request.httpBody = try JSONEncoder().encode(payload)
            let (data, response) = try await session.data(for: request)
            return Self.parseRemoteResponse(data: data, response: response)
        } catch {
            return nil
        }
    }

    private static func parseRemoteResponse(data: Data, response: URLResponse) -> LeaderboardResponse? {
        guard let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            return nil
        }
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawScores = root["scores"] as? [Any],
              !rawScores.isEmpty else {
            return nil
        }
        let cleanScores = sanitizeRawJSONArray(rawScores)
        guard !cleanScores.isEmpty else {
            return nil
        }
        let isGlobal = (root["global"] as? Bool) ?? false
        return LeaderboardResponse(scores: cleanScores, isGlobal: isGlobal)
    }
}
