import Foundation

// =============================================================================
// SHARED LEADERBOARD SERVICE CONTRACT
// Mirrors src/leaderboard.ts talking to https://terrapin.tyler.link/api/scores.
// =============================================================================

public enum ReceiptDisposition: String, Codable, Equatable, Sendable {
    case rankedAtCommit = "ranked_at_commit"
    case verifiedUnranked = "verified_unranked"
    case duplicateOfVerified = "duplicate_of_verified"
    case belowCutoff = "below_cutoff"
}

public struct ServerReceiptAck: Codable, Equatable, Sendable {
    public var runId: String
    public var requestDigest: String
    public var proofDigest: String?
    public var canonicalRunId: String
    public var disposition: ReceiptDisposition
    public var score: Int
    public var depth: Int
    public var name: String
    public var rank: Int?
    public var boardRevision: Int

    public init(
        runId: String,
        requestDigest: String,
        proofDigest: String? = nil,
        canonicalRunId: String,
        disposition: ReceiptDisposition,
        score: Int,
        depth: Int,
        name: String,
        rank: Int? = nil,
        boardRevision: Int
    ) {
        self.runId = runId
        self.requestDigest = requestDigest
        self.proofDigest = proofDigest
        self.canonicalRunId = canonicalRunId
        self.disposition = disposition
        self.score = score
        self.depth = depth
        self.name = name
        self.rank = rank
        self.boardRevision = boardRevision
    }
}

public enum PendingRunState: String, Codable, Equatable, Sendable {
    case awaitingInitials = "awaiting_initials"
    case queued = "queued"
    case rejected = "rejected"
}

public struct PendingRunRecord: Codable, Equatable, Sendable {
    public var q: Int
    public var runId: String
    public var state: PendingRunState
    public var name: String
    public var seed: String
    public var simV: Int
    public var ticks: Int
    public var score: Int
    public var depth: Int
    public var end: ReplayEndKind
    public var enc: ReplayEncoding
    public var inputs: String
    public var requestDigest: String
    public var client: String
    public var playedAt: Int64
    public var attempts: Int
    public var nextAttemptAt: Int64
    public var lastError: String?
    public var lastVerifier: String?

    public init(
        q: Int = 1,
        runId: String,
        state: PendingRunState,
        name: String,
        seed: String,
        simV: Int,
        ticks: Int,
        score: Int,
        depth: Int,
        end: ReplayEndKind,
        enc: ReplayEncoding,
        inputs: String,
        requestDigest: String,
        client: String,
        playedAt: Int64,
        attempts: Int = 0,
        nextAttemptAt: Int64 = 0,
        lastError: String? = nil,
        lastVerifier: String? = nil
    ) {
        self.q = q
        self.runId = runId
        self.state = state
        self.name = name
        self.seed = seed
        self.simV = simV
        self.ticks = ticks
        self.score = score
        self.depth = depth
        self.end = end
        self.enc = enc
        self.inputs = inputs
        self.requestDigest = requestDigest
        self.client = client
        self.playedAt = playedAt
        self.attempts = attempts
        self.nextAttemptAt = nextAttemptAt
        self.lastError = lastError
        self.lastVerifier = lastVerifier
    }
}

public struct PersonalBestRecord: Codable, Equatable, Sendable {
    public var name: String
    public var score: Int
    public var depth: Int
    public var seed: String
    public var playedAt: Int64
    public var runId: String?

    public init(name: String, score: Int, depth: Int, seed: String, playedAt: Int64, runId: String? = nil) {
        self.name = name
        self.score = score
        self.depth = depth
        self.seed = seed
        self.playedAt = playedAt
        self.runId = runId
    }
}

public struct GlobalCacheMeta: Codable, Equatable, Sendable {
    public var boardRevision: Int
    public var fetchedAt: Int64
    public var verifier: String?

    public init(boardRevision: Int = 0, fetchedAt: Int64 = 0, verifier: String? = nil) {
        self.boardRevision = boardRevision
        self.fetchedAt = fetchedAt
        self.verifier = verifier
    }
}

public struct SyncAckEvent: Sendable {
    public var entry: PendingRunRecord
    public var ack: ServerReceiptAck
    public var scores: [HighScoreEntry]
    public var boardRevision: Int

    public init(entry: PendingRunRecord, ack: ServerReceiptAck, scores: [HighScoreEntry], boardRevision: Int) {
        self.entry = entry
        self.ack = ack
        self.scores = scores
        self.boardRevision = boardRevision
    }
}

public struct LeaderboardResponse: Sendable {
    public var scores: [HighScoreEntry]
    public var isGlobal: Bool
    public var boardRevision: Int

    public init(scores: [HighScoreEntry], isGlobal: Bool, boardRevision: Int = 0) {
        self.scores = scores
        self.isGlobal = isGlobal
        self.boardRevision = boardRevision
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
