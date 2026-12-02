import Foundation
import CryptoKit

// =============================================================================
// TERRAPIN TUNNEL — DETERMINISTIC REPLAY RECORDER & CODEC (Swift)
// Exact 1:1 binary & digest parity with src/replay.ts (protocol v2, tt1+deflate-raw).
// =============================================================================

public enum ReplayConst {
    public static let protoVersion: Int = 2
    public static let maxTicks: Int = 24_000
    public static let pointerQuantScale: Double = 256.0
    public static let pointerQuantMax: Int = 16_383
    public static let maxRawBytes: Int = 192 * 1024
    public static let maxWireBytes: Int = 128 * 1024

    static let flagLeft: UInt8 = 0x01
    static let flagRight: UInt8 = 0x02
    static let flagUp: UInt8 = 0x04
    static let flagDown: UInt8 = 0x08
    static let flagPointer: UInt8 = 0x10
    static let flagHasRunLen: UInt8 = 0x20
    static let flagReservedMask: UInt8 = 0xc0
}

public enum ReplayEncoding: String, Codable, Equatable, Sendable {
    case tt1 = "tt1"
    case tt1DeflateRaw = "tt1+deflate-raw"
}

public enum ReplayEndKind: String, Codable, Equatable, Sendable {
    case crash = "CRASH"
    case summit = "SUMMIT"
}

public struct CanonicalTickArrays: Sendable {
    public var ticks: Int
    public var flags: [UInt8]
    public var qx: [UInt16]
    public var qy: [UInt16]

    public init(ticks: Int, flags: [UInt8], qx: [UInt16], qy: [UInt16]) {
        self.ticks = ticks
        self.flags = flags
        self.qx = qx
        self.qy = qy
    }
}

public final class RunRecorder {
    public private(set) var runId: String = ""
    public private(set) var seed: String = "TERRAPIN-01"
    public private(set) var simV: Int = SimConst.simVersion
    public private(set) var active: Bool = false
    public private(set) var overflowed: Bool = false
    public private(set) var ticks: Int = 0

    private var flagsBuf: [UInt8] = Array(repeating: 0, count: ReplayConst.maxTicks)
    private var qxBuf: [UInt16] = Array(repeating: 0, count: ReplayConst.maxTicks)
    private var qyBuf: [UInt16] = Array(repeating: 0, count: ReplayConst.maxTicks)

    public init() {}

    public func start(seed: String, runId: String? = nil) {
        self.runId = runId ?? ReplayCodec.generateRunId()
        self.seed = normalizeSeedLabel(seed)
        self.simV = SimConst.simVersion
        self.active = true
        self.overflowed = false
        self.ticks = 0
    }

    public func abort() {
        self.active = false
        self.ticks = 0
    }

    /// Canonicalizes input BEFORE stepping TerrapinSim so live gameplay and replay
    /// consume exact bit-identical inputs. Records the tick when active.
    public func captureAndCanonicalize(_ raw: SimInput) -> SimInput {
        let (canonical, f, x, y) = ReplayCodec.canonicalizeInput(raw)
        if active {
            if ticks < ReplayConst.maxTicks {
                let idx = ticks
                ticks += 1
                flagsBuf[idx] = f
                qxBuf[idx] = x
                qyBuf[idx] = y
            } else {
                overflowed = true
                active = false
            }
        }
        return canonical
    }

    public func snapshot() -> CanonicalTickArrays? {
        guard !overflowed, ticks > 0 else { return nil }
        return CanonicalTickArrays(
            ticks: ticks,
            flags: Array(flagsBuf[0..<ticks]),
            qx: Array(qxBuf[0..<ticks]),
            qy: Array(qyBuf[0..<ticks])
        )
    }
}

public enum ReplayCodec {
    @inline(__always)
    public static func quantizeCoord(_ v: Double) -> UInt16 {
        guard v.isFinite else { return 0 }
        let q = Int(floor(v * ReplayConst.pointerQuantScale + 0.5))
        if q < 0 { return 0 }
        if q > ReplayConst.pointerQuantMax { return UInt16(ReplayConst.pointerQuantMax) }
        return UInt16(q)
    }

    public static func canonicalizeInput(_ raw: SimInput) -> (input: SimInput, flags: UInt8, qx: UInt16, qy: UInt16) {
        if raw.pointerActive {
            let qx = quantizeCoord(raw.pointerTargetX)
            let qy = quantizeCoord(raw.pointerTargetY)
            let out = SimInput(
                left: false,
                right: false,
                up: false,
                down: false,
                pointerActive: true,
                pointerTargetX: Double(qx) / ReplayConst.pointerQuantScale,
                pointerTargetY: Double(qy) / ReplayConst.pointerQuantScale
            )
            return (out, ReplayConst.flagPointer, qx, qy)
        }
        let left = raw.left && !raw.right
        let right = raw.right && !raw.left
        let up = raw.up && !raw.down
        let down = raw.down && !raw.up
        var f: UInt8 = 0
        if left { f |= ReplayConst.flagLeft }
        if right { f |= ReplayConst.flagRight }
        if up { f |= ReplayConst.flagUp }
        if down { f |= ReplayConst.flagDown }
        let out = SimInput(
            left: left,
            right: right,
            up: up,
            down: down,
            pointerActive: false,
            pointerTargetX: 0,
            pointerTargetY: 0
        )
        return (out, f, 0, 0)
    }

    /// Generates a 128-bit random 22-character base64url runId matching `^[A-Za-z0-9_-]{22}$`.
    public static func generateRunId() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func writeVarUint(_ out: inout [UInt8], _ value: UInt32) {
        var v = value
        while v >= 0x80 {
            out.append(UInt8((v & 0x7f) | 0x80))
            v >>= 7
        }
        out.append(UInt8(v))
    }

    private static func writeZigZag(_ out: inout [UInt8], _ delta: Int32) {
        let zz = UInt32(bitPattern: (delta << 1) ^ (delta >> 31))
        writeVarUint(&out, zz)
    }

    public static func encodeTT1(_ data: CanonicalTickArrays) -> Data {
        var out: [UInt8] = []
        out.reserveCapacity(min(data.ticks * 3, 48 * 1024))
        var prevQx: Int32 = 0
        var prevQy: Int32 = 0
        var i = 0

        while i < data.ticks {
            let f = data.flags[i]
            let isPtr = (f & ReplayConst.flagPointer) != 0
            let x: Int32 = isPtr ? Int32(data.qx[i]) : 0
            let y: Int32 = isPtr ? Int32(data.qy[i]) : 0
            var runLen = 1
            while i + runLen < data.ticks {
                if data.flags[i + runLen] != f { break }
                if isPtr && (Int32(data.qx[i + runLen]) != x || Int32(data.qy[i + runLen]) != y) { break }
                runLen += 1
            }
            let hdr: UInt8 = f | (runLen > 1 ? ReplayConst.flagHasRunLen : 0)
            out.append(hdr)
            if runLen > 1 {
                writeVarUint(&out, UInt32(runLen))
            }
            if isPtr {
                writeZigZag(&out, x - prevQx)
                writeZigZag(&out, y - prevQy)
                prevQx = x
                prevQy = y
            }
            i += runLen
        }
        return Data(out)
    }

    public static func encodeForWire(_ data: CanonicalTickArrays) -> (enc: ReplayEncoding, inputs: String) {
        let raw = encodeTT1(data)
        if let compressed = try? (raw as NSData).compressed(using: .zlib) as Data,
           compressed.count < raw.count {
            return (.tt1DeflateRaw, compressed.base64EncodedString())
        }
        return (.tt1, raw.base64EncodedString())
    }

    public static func sha256Hex(_ data: Data) -> String {
        let digest = SHA256.hash(data: data)
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    public static func computeRequestDigest(
        runId: String,
        name: String,
        seed: String,
        simV: Int,
        ticks: Int,
        score: Int,
        depth: Int,
        end: ReplayEndKind,
        enc: ReplayEncoding,
        inputs: String
    ) -> String {
        let canonical = [
            "tt-req-v2",
            runId,
            name,
            normalizeSeedLabel(seed),
            String(simV),
            String(ticks),
            String(score),
            String(depth),
            end.rawValue,
            enc.rawValue,
            inputs,
        ].joined(separator: "|")
        return sha256Hex(Data(canonical.utf8))
    }
}
