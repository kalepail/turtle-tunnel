import Foundation

// =============================================================================
// SHARED LEADERBOARD SERVICE CONTRACT (Frozen Phase 0 Interface)
// Mirrors src/leaderboard.ts talking to https://terrapin.tyler.link/api/scores.
// =============================================================================

public struct LeaderboardResponse: Sendable {
    public var scores: [HighScoreEntry]
    public var isGlobal: Bool

    public init(scores: [HighScoreEntry], isGlobal: Bool) {
        self.scores = scores
        self.isGlobal = isGlobal
    }
}

public protocol LeaderboardServiceProtocol: Sendable {
    func loadLocalHighScores() -> [HighScoreEntry]
    func saveLocalHighScores(_ list: [HighScoreEntry])
    func loadLastInitials() -> String
    func saveLastInitials(_ initials: String)
    func fetchGlobalScores() async -> LeaderboardResponse?
    func postGlobalScore(_ entry: HighScoreEntry) async -> LeaderboardResponse?
}
