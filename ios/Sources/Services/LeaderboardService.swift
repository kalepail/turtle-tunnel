import Foundation
import os.log

// =============================================================================
// TERRAPIN TUNNEL — LEADERBOARD CLIENT, DURABLE OFFLINE QUEUE & VERIFIED SYNC
// Exact 1:1 parity with src/leaderboard.ts & functions/api/scores.ts.
// Stores pending runs atomically as per-run JSON files in Application Support
// (ordered by JSON `playedAt`, never filesystem timestamps).
// =============================================================================

private actor SyncSingleFlight {
    private var inFlight: Task<Void, Never>?
    private var needsAnotherPass = false

    func run(_ body: @escaping @Sendable () async -> Void) async {
        if let existing = inFlight {
            needsAnotherPass = true
            await existing.value
            return
        }
        let task = Task {
            repeat {
                self.needsAnotherPass = false
                await body()
            } while self.needsAnotherPass
        }
        inFlight = task
        await task.value
        inFlight = nil
    }
}

public final class LeaderboardService: LeaderboardServiceProtocol, @unchecked Sendable {
    public static let defaultEndpointURL = URL(string: "https://terrapin.tyler.link/api/scores")!
    public static let highScoresKey = "terrapin_tunnel_highscores_v2"
    public static let lastInitialsKey = "terrapin_last_initials"
    public static let maxCachedEntries = 10
    public static let maxPendingFiles = 32
    public static let maxPendingBytes = 4 * 1024 * 1024
    public static let maxRejectedFiles = 5
    public static let defaultSeed = "TERRAPIN-01"

    public static var defaultClientTag: String {
        let ver = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let ver, !ver.isEmpty {
            return "ios-v3/\(ver)"
        }
        return "ios-v3"
    }

    private static let logger = Logger(subsystem: "com.tinyanvil.terrapintunnel", category: "Leaderboard")
    private static let backoffScheduleMs: [Int64] = [5_000, 15_000, 60_000, 300_000]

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
    private let storageRootURL: URL
    private let pendingDirURL: URL
    private let personalBestURL: URL
    private let globalMetaURL: URL
    private let fileLock = NSLock()
    private let syncActor = SyncSingleFlight()

    public init(
        endpointURL: URL = LeaderboardService.defaultEndpointURL,
        session: URLSession = .shared,
        userDefaults: UserDefaults = .standard,
        timeoutInterval: TimeInterval = 12.0,
        storageDirectory: URL? = nil
    ) {
        self.endpointURL = endpointURL
        self.session = session
        self.defaults = userDefaults
        self.timeoutInterval = timeoutInterval

        let baseDir: URL
        if let storageDirectory {
            baseDir = storageDirectory
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
            baseDir = appSupport.appendingPathComponent("TerrapinTunnel", isDirectory: true)
        }
        self.storageRootURL = baseDir
        self.pendingDirURL = baseDir.appendingPathComponent("PendingRuns", isDirectory: true)
        self.personalBestURL = baseDir.appendingPathComponent("personal_best.json", isDirectory: false)
        self.globalMetaURL = baseDir.appendingPathComponent("global_meta.json", isDirectory: false)
    }

    // MARK: - Sanitization Helpers

    public static func sanitizeInitials(_ raw: String) -> String {
        let filtered = String(
            raw.uppercased().unicodeScalars.filter { scalar in
                (scalar.value >= 65 && scalar.value <= 90) || (scalar.value >= 48 && scalar.value <= 57)
            }.prefix(3)
        )
        return filtered.isEmpty ? "AAA" : filtered
    }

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

    public static func sanitizeEntries(_ entries: [HighScoreEntry], limit: Int = 5) -> [HighScoreEntry] {
        var out: [HighScoreEntry] = []
        let cap = min(entries.count, limit)
        out.reserveCapacity(cap)

        for item in entries {
            guard out.count < limit else { break }
            guard item.score >= 0 else { continue }
            let cleanName = sanitizeInitials(item.name)
            let cleanDepth = max(0, item.depth)
            let cleanSeed = sanitizeSeed(item.seed)
            let cleanTs: Int64? = (item.ts ?? 0) > 0 ? item.ts : nil
            let cleanRid: String? = item.rid.map { String($0.prefix(8)) }
            out.append(HighScoreEntry(
                name: cleanName,
                score: item.score,
                depth: cleanDepth,
                seed: cleanSeed,
                ts: cleanTs,
                verified: item.verified,
                pending: item.pending,
                rid: cleanRid
            ))
        }
        return out
    }

    public static func sanitizeRawJSONArray(_ raw: [Any], limit: Int = 10) -> [HighScoreEntry] {
        var out: [HighScoreEntry] = []
        out.reserveCapacity(limit)

        for element in raw {
            guard out.count < limit else { break }
            guard let dict = element as? [String: Any] else { continue }

            guard let rawScore = numericDouble(from: dict["score"]),
                  rawScore.isFinite,
                  rawScore >= 0 else {
                continue
            }

            let rawName = dict["name"] as? String ?? "AAA"
            let cleanName = sanitizeInitials(rawName)
            let score = Int(floor(rawScore))

            let rawDepth = numericDouble(from: dict["depth"]) ?? 0
            let depth = rawDepth.isFinite ? max(0, Int(floor(rawDepth))) : 0

            let seed = sanitizeSeed(dict["seed"] as? String)

            var ts: Int64? = nil
            if let rawTs = numericDouble(from: dict["ts"]), rawTs.isFinite, rawTs > 0 {
                ts = Int64(floor(rawTs))
            }

            let verified = dict["verified"] as? Bool
            let rid = (dict["rid"] as? String).map { String($0.prefix(8)) }

            out.append(HighScoreEntry(
                name: cleanName,
                score: score,
                depth: depth,
                seed: seed,
                ts: ts,
                verified: verified,
                pending: nil,
                rid: rid
            ))
        }
        return out
    }

    private static func numericDouble(from value: Any?) -> Double? {
        guard let value else { return nil }
        if let number = value as? NSNumber {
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

    // MARK: - Local Persistence (Global Cache & Initials)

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
            let clean = Self.sanitizeRawJSONArray(parsed, limit: Self.maxCachedEntries)
            if !clean.isEmpty {
                return clean
            }
        }
        return Self.defaultScores
    }

    public func saveLocalHighScores(_ list: [HighScoreEntry]) {
        let clean = Self.sanitizeEntries(list, limit: Self.maxCachedEntries)
        guard !clean.isEmpty else { return }
        if let encoded = try? JSONEncoder().encode(clean) {
            defaults.set(encoded, forKey: Self.highScoresKey)
        }
    }

    public func loadLastInitials() -> String {
        guard let raw = defaults.string(forKey: Self.lastInitialsKey) else {
            return "AAA"
        }
        return Self.sanitizeInitials(raw)
    }

    public func saveLastInitials(_ initials: String) {
        let clean = Self.sanitizeInitials(initials)
        defaults.set(clean, forKey: Self.lastInitialsKey)
    }

    // MARK: - Durable File Storage Helpers (Application Support)

    private func ensureDirectoriesUnlocked() throws {
        try FileManager.default.createDirectory(at: pendingDirURL, withIntermediateDirectories: true)
    }

    private func pendingFileURL(for runId: String) -> URL {
        let safe = runId.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
        return pendingDirURL.appendingPathComponent("\(safe).json", isDirectory: false)
    }

    public func loadGlobalCacheMeta() -> GlobalCacheMeta {
        fileLock.lock()
        defer { fileLock.unlock() }
        guard let data = try? Data(contentsOf: globalMetaURL),
              let meta = try? JSONDecoder().decode(GlobalCacheMeta.self, from: data) else {
            return GlobalCacheMeta()
        }
        return meta
    }

    public func saveGlobalCacheMeta(_ meta: GlobalCacheMeta) {
        fileLock.lock()
        defer { fileLock.unlock() }
        do {
            try ensureDirectoriesUnlocked()
            let data = try JSONEncoder().encode(meta)
            try data.write(to: globalMetaURL, options: .atomic)
        } catch {
            // ignore non-critical meta write failure
        }
    }

    public func loadPersonalBest() -> PersonalBestRecord? {
        fileLock.lock()
        defer { fileLock.unlock() }
        guard let data = try? Data(contentsOf: personalBestURL),
              let pb = try? JSONDecoder().decode(PersonalBestRecord.self, from: data),
              pb.score > 0 else {
            return nil
        }
        return pb
    }

    @discardableResult
    public func updatePersonalBest(_ candidate: PersonalBestRecord) -> PersonalBestRecord {
        fileLock.lock()
        defer { fileLock.unlock() }
        let existing: PersonalBestRecord? = {
            guard let data = try? Data(contentsOf: personalBestURL),
                  let pb = try? JSONDecoder().decode(PersonalBestRecord.self, from: data),
                  pb.score > 0 else {
                return nil
            }
            return pb
        }()

        let isBetter = existing == nil ||
            candidate.score > existing!.score ||
            (candidate.score == existing!.score && candidate.depth > existing!.depth)
        let chosen = isBetter ? candidate : existing!
        if isBetter {
            do {
                try ensureDirectoriesUnlocked()
                let data = try JSONEncoder().encode(chosen)
                try data.write(to: personalBestURL, options: .atomic)
            } catch {
                // ignore
            }
        }
        return chosen
    }

    // MARK: - Durable Pending Run Queue (Atomic Per-Run JSON Files)

    public func listPendingRuns() -> [PendingRunRecord] {
        fileLock.lock()
        defer { fileLock.unlock() }
        return listPendingRunsUnlocked()
    }

    private func listPendingRunsUnlocked() -> [PendingRunRecord] {
        guard let filenames = try? FileManager.default.contentsOfDirectory(atPath: pendingDirURL.path) else {
            return []
        }
        var out: [PendingRunRecord] = []
        let decoder = JSONDecoder()
        for name in filenames where name.hasSuffix(".json") {
            let url = pendingDirURL.appendingPathComponent(name, isDirectory: false)
            guard let data = try? Data(contentsOf: url),
                  let rec = try? decoder.decode(PendingRunRecord.self, from: data),
                  rec.q == 1 else {
                continue
            }
            out.append(rec)
        }
        // Order strictly by JSON fields (never filesystem timestamps)
        out.sort {
            if $0.score != $1.score { return $0.score > $1.score }
            if $0.depth != $1.depth { return $0.depth > $1.depth }
            return $0.playedAt < $1.playedAt
        }
        return out
    }

    public func getPendingRun(_ runId: String) -> PendingRunRecord? {
        fileLock.lock()
        defer { fileLock.unlock() }
        let url = pendingFileURL(for: runId)
        guard let data = try? Data(contentsOf: url),
              let rec = try? JSONDecoder().decode(PendingRunRecord.self, from: data),
              rec.runId == runId else {
            return nil
        }
        return rec
    }

    public func deletePendingRun(_ runId: String) {
        fileLock.lock()
        defer { fileLock.unlock() }
        try? FileManager.default.removeItem(at: pendingFileURL(for: runId))
    }

    @discardableResult
    public func savePendingRun(_ record: PendingRunRecord) -> Bool {
        fileLock.lock()
        defer { fileLock.unlock() }
        do {
            try ensureDirectoriesUnlocked()
            let encoded = try JSONEncoder().encode(record)
            let all = listPendingRunsUnlocked().filter { $0.runId != record.runId }

            var evictIds = Set<String>()

            // 1. Plan rejected trimming beyond maxRejectedFiles (oldest playedAt first)
            let rejected = all.filter { $0.state == .rejected }.sorted { $0.playedAt < $1.playedAt }
            if rejected.count > Self.maxRejectedFiles {
                for drop in rejected.prefix(rejected.count - Self.maxRejectedFiles) {
                    evictIds.insert(drop.runId)
                }
            }

            let remaining = all.filter { !evictIds.contains($0.runId) }
            var totalBytes = encoded.count
            var sizes: [String: Int] = [:]
            for r in remaining {
                let sz = (try? Data(contentsOf: pendingFileURL(for: r.runId)).count) ?? 0
                sizes[r.runId] = sz
                totalBytes += sz
            }

            var count = remaining.count
            if count >= Self.maxPendingFiles || totalBytes > Self.maxPendingBytes {
                // Never evict a higher-scoring unacknowledged run for a lower-scoring one
                let evictable = remaining
                    .filter {
                        $0.state == .rejected ||
                        $0.score < record.score ||
                        ($0.score == record.score && $0.depth < record.depth)
                    }
                    .sorted {
                        if $0.state == .rejected && $1.state != .rejected { return true }
                        if $1.state == .rejected && $0.state != .rejected { return false }
                        if $0.score != $1.score { return $0.score < $1.score }
                        return $0.depth < $1.depth
                    }
                for cand in evictable {
                    if count < Self.maxPendingFiles && totalBytes <= Self.maxPendingBytes { break }
                    evictIds.insert(cand.runId)
                    totalBytes -= sizes[cand.runId] ?? 0
                    count -= 1
                }
            }

            // Refuse without deleting anything if replacement still cannot fit
            guard count < Self.maxPendingFiles && totalBytes <= Self.maxPendingBytes else {
                Self.logger.error("Pending queue budget full; refused run=\(String(record.runId.prefix(8)), privacy: .public) score=\(record.score) count=\(count) bytes=\(totalBytes)")
                return false
            }

            // Write replacement atomically FIRST, then delete planned evictions so a write error loses nothing
            try encoded.write(to: pendingFileURL(for: record.runId), options: .atomic)
            for id in evictIds {
                try? FileManager.default.removeItem(at: pendingFileURL(for: id))
            }
            return true
        } catch {
            let nsErr = error as NSError
            Self.logger.error("Pending run write failed run=\(String(record.runId.prefix(8)), privacy: .public) domain=\(nsErr.domain, privacy: .public) code=\(nsErr.code) detail=\(error.localizedDescription, privacy: .private)")
            return false
        }
    }

    @discardableResult
    public func persistCompletedRunSync(
        runId: String,
        seed: String,
        simV: Int,
        score: Int,
        depth: Int,
        end: ReplayEndKind,
        snapshot: CanonicalTickArrays,
        defaultName: String,
        client: String = LeaderboardService.defaultClientTag
    ) -> PendingRunRecord? {
        let wire = ReplayCodec.encodeForWire(snapshot)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let record = PendingRunRecord(
            q: 1,
            runId: runId,
            state: .awaitingInitials,
            name: Self.sanitizeInitials(defaultName),
            seed: Self.sanitizeSeed(seed),
            simV: simV,
            ticks: snapshot.ticks,
            score: max(0, score),
            depth: max(0, depth),
            end: end,
            enc: wire.enc,
            inputs: wire.inputs,
            requestDigest: "",
            client: client,
            playedAt: nowMs,
            attempts: 0,
            nextAttemptAt: 0
        )
        return savePendingRun(record) ? record : nil
    }

    @discardableResult
    public func finalizePendingRunForUpload(runId: String, initials: String) -> PendingRunRecord? {
        guard var existing = getPendingRun(runId), existing.state == .awaitingInitials else { return nil }
        let cleanName = Self.sanitizeInitials(initials)
        let digest = ReplayCodec.computeRequestDigest(
            runId: existing.runId,
            name: cleanName,
            seed: existing.seed,
            simV: existing.simV,
            ticks: existing.ticks,
            score: existing.score,
            depth: existing.depth,
            end: existing.end,
            enc: existing.enc,
            inputs: existing.inputs
        )
        existing.state = .queued
        existing.name = cleanName
        existing.requestDigest = digest
        existing.nextAttemptAt = 0

        updatePersonalBest(PersonalBestRecord(
            name: cleanName,
            score: existing.score,
            depth: existing.depth,
            seed: existing.seed,
            playedAt: existing.playedAt,
            runId: existing.runId
        ))

        return savePendingRun(existing) ? existing : nil
    }

    public static func mergeLeaderboardDisplay(
        globalScores: [HighScoreEntry],
        pendingRuns: [PendingRunRecord]
    ) -> [HighScoreEntry] {
        var seenRids = Set<String>()
        var combined: [HighScoreEntry] = []
        combined.reserveCapacity(globalScores.count + pendingRuns.count)

        for var s in globalScores {
            if let rid = s.rid, !rid.isEmpty { seenRids.insert(rid) }
            s.pending = false
            combined.append(s)
        }

        for p in pendingRuns where p.state == .queued {
            let rid = String(p.runId.prefix(8))
            if seenRids.contains(rid) { continue }
            seenRids.insert(rid)
            combined.append(HighScoreEntry(
                name: p.name,
                score: p.score,
                depth: p.depth,
                seed: p.seed,
                ts: p.playedAt,
                verified: false,
                pending: true,
                rid: rid
            ))
        }

        combined.sort {
            if $0.score != $1.score { return $0.score > $1.score }
            return $0.depth > $1.depth
        }
        return Array(combined.prefix(5))
    }

    // MARK: - Remote Global Leaderboard API

    private func requeueRejectedIfVerifierUpdated(_ serverVerifier: String?) {
        guard let serverVerifier, !serverVerifier.isEmpty else { return }
        var meta = loadGlobalCacheMeta()
        if meta.verifier == serverVerifier { return }
        meta.verifier = serverVerifier
        saveGlobalCacheMeta(meta)

        let requeued = listPendingRuns().filter { $0.state == .rejected && $0.lastVerifier != serverVerifier && !$0.requestDigest.isEmpty }
        if !requeued.isEmpty {
            Self.logger.notice("Verifier updated; requeuing \(requeued.count) rejected run(s) verifier=\(serverVerifier, privacy: .private)")
        }
        for var rec in requeued {
            rec.state = .queued
            rec.attempts = 0
            rec.nextAttemptAt = 0
            rec.lastVerifier = serverVerifier
            savePendingRun(rec)
        }
    }

    public func fetchGlobalScores() async -> LeaderboardResponse? {
        var request = URLRequest(url: endpointURL)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = timeoutInterval
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        do {
            let (data, response) = try await session.data(for: request)
            if let http = response as? HTTPURLResponse {
                requeueRejectedIfVerifierUpdated(http.value(forHTTPHeaderField: "X-TT-Verifier"))
            }
            return Self.parseRemoteResponse(data: data, response: response)
        } catch {
            return nil
        }
    }

    public func postGlobalScore(_ entry: HighScoreEntry) async -> LeaderboardResponse? {
        let payload = HighScoreEntry(
            name: Self.sanitizeInitials(entry.name),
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

    public func syncPendingRuns(
        forceRetryDue: Bool = false,
        onAck: (@Sendable (SyncAckEvent) -> Void)? = nil,
        onQueueChanged: (@Sendable () -> Void)? = nil
    ) async {
        await syncActor.run { [weak self] in
            guard let self else { return }
            await self.drainPendingQueueOnce(
                forceRetryDue: forceRetryDue,
                onAck: onAck,
                onQueueChanged: onQueueChanged
            )
        }
    }

    public func nextPendingRetryDelaySeconds() -> TimeInterval? {
        let queued = listPendingRuns().filter { $0.state == .queued && !$0.requestDigest.isEmpty }
        guard !queued.isEmpty else { return nil }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        var minDue = Int64.max
        for r in queued where r.nextAttemptAt < minDue {
            minDue = r.nextAttemptAt
        }
        return max(1.0, Double(minDue - nowMs) / 1000.0)
    }

    private func drainPendingQueueOnce(
        forceRetryDue: Bool,
        onAck: (@Sendable (SyncAckEvent) -> Void)?,
        onQueueChanged: (@Sendable () -> Void)?
    ) async {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let candidates = listPendingRuns().filter {
            $0.state == .queued &&
            !$0.requestDigest.isEmpty &&
            (forceRetryDue || $0.nextAttemptAt <= nowMs)
        }
        guard !candidates.isEmpty else { return }

        for candidate in candidates {
            guard var current = getPendingRun(candidate.runId), current.state == .queued else { continue }

            let bodyDict: [String: Any] = [
                "v": ReplayConst.protoVersion,
                "runId": current.runId,
                "name": current.name,
                "seed": current.seed,
                "simV": current.simV,
                "ticks": current.ticks,
                "score": current.score,
                "depth": current.depth,
                "end": current.end.rawValue,
                "enc": current.enc.rawValue,
                "inputs": current.inputs,
                "client": current.client,
                "playedAt": current.playedAt,
            ]
            let runPrefix = String(current.runId.prefix(8))
            let offlineDelayMs = max(0, Int64(Date().timeIntervalSince1970 * 1000.0) - current.playedAt)

            guard let bodyData = try? JSONSerialization.data(withJSONObject: bodyDict) else {
                Self.logger.error("Failed to serialize pending run JSON run=\(runPrefix, privacy: .public)")
                continue
            }

            var request = URLRequest(url: endpointURL)
            request.httpMethod = "POST"
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.timeoutInterval = timeoutInterval
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            request.httpBody = bodyData

            do {
                let (data, response) = try await session.data(for: request)
                guard let http = response as? HTTPURLResponse else {
                    Self.logger.warning("Sync invalid URLResponse run=\(runPrefix, privacy: .public) attempts=\(current.attempts + 1) delayMs=\(offlineDelayMs)")
                    scheduleRetry(&current, error: "invalid_response", retryAfterMs: nil)
                    onQueueChanged?()
                    break
                }

                let verifier = http.value(forHTTPHeaderField: "X-TT-Verifier")
                requeueRejectedIfVerifierUpdated(verifier)
                let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]

                // 1. GUARANTEED SAFE TO FLUSH: 200/201 + matching proto v2 final receipt
                if http.statusCode == 200 || http.statusCode == 201 {
                    if let matched = Self.parseMatchingFinalReceipt(root: root, entry: current) {
                        // Commit order: (1) PB, (2) global cache, (3) delete pending file
                        updatePersonalBest(PersonalBestRecord(
                            name: matched.ack.name,
                            score: matched.ack.score,
                            depth: matched.ack.depth,
                            seed: current.seed,
                            playedAt: current.playedAt,
                            runId: current.runId
                        ))
                        if !matched.scores.isEmpty {
                            let meta = loadGlobalCacheMeta()
                            if matched.boardRevision == 0 || matched.boardRevision >= meta.boardRevision {
                                saveLocalHighScores(matched.scores)
                                saveGlobalCacheMeta(GlobalCacheMeta(
                                    boardRevision: max(meta.boardRevision, matched.boardRevision),
                                    fetchedAt: Int64(Date().timeIntervalSince1970 * 1000.0),
                                    verifier: verifier ?? meta.verifier
                                ))
                            }
                        }
                        deletePendingRun(current.runId)
                        if offlineDelayMs >= 60_000 || current.attempts > 0 || matched.ack.disposition == .duplicateOfVerified {
                            Self.logger.notice("Synced run=\(runPrefix, privacy: .public) disp=\(matched.ack.disposition.rawValue, privacy: .public) rank=\(matched.ack.rank ?? -1) score=\(matched.ack.score) attempts=\(current.attempts) delayMs=\(offlineDelayMs)")
                        }
                        onAck?(SyncAckEvent(
                            entry: current,
                            ack: matched.ack,
                            scores: matched.scores,
                            boardRevision: matched.boardRevision
                        ))
                        onQueueChanged?()
                        continue
                    }

                    // Bare 2xx without matching v2 receipt (e.g. captive portal): MUST KEEP
                    Self.logger.warning("Sync missing v2 receipt ack run=\(runPrefix, privacy: .public) status=\(http.statusCode) attempts=\(current.attempts + 1) delayMs=\(offlineDelayMs)")
                    scheduleRetry(&current, error: "missing_receipt_ack", retryAfterMs: nil)
                    onQueueChanged?()
                    break
                }

                // 2. Permanent proto v2 rejection (400 / 409 / 413 / 422): preserve locally in rejected state
                let isProtoV2 = (root?["proto"] as? Int) == 2
                if isProtoV2 && (http.statusCode == 400 || http.statusCode == 409 || http.statusCode == 413 || http.statusCode == 422) {
                    let errCode = (root?["error"] as? String) ?? "http_\(http.statusCode)"
                    let srvScore = root?["serverScore"] as? Int
                    let srvDepth = root?["serverDepth"] as? Int
                    let srvEnd = root?["serverEnd"] as? String
                    let srvReason = root?["reason"] as? String
                    let srvMsg = root?["message"] as? String
                    let detail: String? = {
                        if let srvScore {
                            return "srv=\(srvScore)/\(srvDepth.map(String.init) ?? "?")/\(srvEnd ?? "?")"
                        }
                        return srvReason ?? srvMsg
                    }()
                    let storedErr = detail.map { String("\(errCode)(\($0))".prefix(140)) } ?? errCode
                    current.state = .rejected
                    current.attempts += 1
                    current.lastError = storedErr
                    current.lastVerifier = verifier
                    let persisted = savePendingRun(current)
                    if !persisted {
                        Self.logger.error("Failed to persist rejected state run=\(runPrefix, privacy: .public)")
                    }
                    Self.logger.error("Run permanently rejected run=\(runPrefix, privacy: .public) status=\(http.statusCode) code=\(errCode, privacy: .public) srvScore=\(srvScore ?? -1) srvDepth=\(srvDepth ?? -1) claimed=\(current.score)/\(current.depth)/\(current.end.rawValue, privacy: .public) seed=\(current.seed, privacy: .public) ticks=\(current.ticks) delayMs=\(offlineDelayMs) detail=\(detail ?? "none", privacy: .private) verifier=\(verifier ?? "none", privacy: .private)")
                    onQueueChanged?()
                    continue
                }

                // 3. Transient failure (408, 429, 5xx, 401/403/404, etc.): keep & retry with backoff
                let retryAfterMs = Self.parseRetryAfterMs(http.value(forHTTPHeaderField: "Retry-After"))
                Self.logger.warning("Sync transient HTTP failure run=\(runPrefix, privacy: .public) status=\(http.statusCode) attempts=\(current.attempts + 1) delayMs=\(offlineDelayMs)")
                scheduleRetry(&current, error: "http_\(http.statusCode)", retryAfterMs: retryAfterMs)
                onQueueChanged?()
                break
            } catch {
                let nsErr = error as NSError
                Self.logger.info("Sync network error run=\(runPrefix, privacy: .public) attempts=\(current.attempts + 1) delayMs=\(offlineDelayMs) domain=\(nsErr.domain, privacy: .public) code=\(nsErr.code) detail=\(error.localizedDescription, privacy: .private)")
                scheduleRetry(&current, error: "network_error", retryAfterMs: nil)
                onQueueChanged?()
                break
            }
        }
    }

    private func scheduleRetry(_ rec: inout PendingRunRecord, error: String, retryAfterMs: Int64?) {
        rec.attempts += 1
        rec.lastError = error
        let idx = min(max(0, rec.attempts - 1), Self.backoffScheduleMs.count - 1)
        let base = Double(Self.backoffScheduleMs[idx])
        let jittered = Int64(base * Double.random(in: 0.8...1.2))
        let delayMs = retryAfterMs.map { max($0, jittered) } ?? jittered
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        rec.nextAttemptAt = nowMs + delayMs
        savePendingRun(rec)
    }

    private static func parseRetryAfterMs(_ raw: String?) -> Int64? {
        guard let raw else { return nil }
        if let sec = Double(raw), sec.isFinite, sec > 0 {
            return min(300_000, Int64(sec * 1000.0))
        }
        return nil
    }

    private static func parseMatchingFinalReceipt(
        root: [String: Any]?,
        entry: PendingRunRecord
    ) -> (ack: ServerReceiptAck, scores: [HighScoreEntry], boardRevision: Int)? {
        guard let root,
              (root["proto"] as? Int) == 2,
              (root["global"] as? Bool) == true,
              let ackDict = root["ack"] as? [String: Any],
              let ackRunId = ackDict["runId"] as? String,
              ackRunId == entry.runId,
              let ackReqDigest = ackDict["requestDigest"] as? String,
              ackReqDigest == entry.requestDigest,
              let dispRaw = ackDict["disposition"] as? String,
              let disposition = ReceiptDisposition(rawValue: dispRaw) else {
            return nil
        }

        let scores = (root["scores"] as? [Any]).map { sanitizeRawJSONArray($0, limit: maxCachedEntries) } ?? []
        let boardRev = (root["boardRevision"] as? Int) ?? (ackDict["boardRevision"] as? Int) ?? 0
        let ack = ServerReceiptAck(
            runId: ackRunId,
            requestDigest: ackReqDigest,
            proofDigest: ackDict["proofDigest"] as? String,
            canonicalRunId: (ackDict["canonicalRunId"] as? String) ?? entry.runId,
            disposition: disposition,
            score: (ackDict["score"] as? Int) ?? entry.score,
            depth: (ackDict["depth"] as? Int) ?? entry.depth,
            name: (ackDict["name"] as? String) ?? entry.name,
            rank: ackDict["rank"] as? Int,
            boardRevision: boardRev
        )
        return (ack, scores, boardRev)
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
        let cleanScores = sanitizeRawJSONArray(rawScores, limit: maxCachedEntries)
        guard !cleanScores.isEmpty else {
            return nil
        }
        let isGlobal = (root["global"] as? Bool) ?? false
        let boardRev = (root["boardRevision"] as? Int) ?? 0
        return LeaderboardResponse(scores: cleanScores, isGlobal: isGlobal, boardRevision: boardRev)
    }
}
