import Foundation

// =============================================================================
// ZERO-GC DELIVERED FRAME-INTERVAL & CPU RENDER TELEMETRY
// Tracks 120-frame raw display-link frameDtMs + 60-frame CPU Metal encode renderMs.
// =============================================================================

public final class PerfTelemetry {
    private var frameDtRing = ContiguousArray<Double>(repeating: 0, count: 120)
    private var frameDtIdx: Int = 0
    private var frameDtCount: Int = 0

    private var renderMsRing = ContiguousArray<Double>(repeating: 0, count: 60)
    private var renderMsIdx: Int = 0
    private var renderMsCount: Int = 0

    private var scratchFrame = ContiguousArray<Double>(repeating: 0, count: 120)
    private var scratchRender = ContiguousArray<Double>(repeating: 0, count: 60)

    public var lastInstanceCount: Int = 0
    public var overlayVisible: Bool = false

    public init() {}

    public func reset() {
        frameDtIdx = 0
        frameDtCount = 0
        renderMsIdx = 0
        renderMsCount = 0
        lastInstanceCount = 0
    }

    public func recordFrameDtMs(_ dtMs: Double) {
        guard dtMs > 0 && dtMs < 250 else { return }
        frameDtRing[frameDtIdx] = dtMs
        frameDtIdx = (frameDtIdx + 1) % frameDtRing.count
        if frameDtCount < frameDtRing.count { frameDtCount += 1 }
    }

    public func recordRenderMs(_ ms: Double) {
        guard ms >= 0 && ms < 250 else { return }
        renderMsRing[renderMsIdx] = ms
        renderMsIdx = (renderMsIdx + 1) % renderMsRing.count
        if renderMsCount < renderMsRing.count { renderMsCount += 1 }
    }

    public func snapshot() -> RenderPerfOverlayData {
        let nf = frameDtCount
        var fps: Double = 0
        var avgMs: Double = 0
        var p95Ms: Double = 0
        var slow20: Int = 0

        if nf > 0 {
            var sum: Double = 0
            for i in 0..<nf {
                let v = frameDtRing[i]
                scratchFrame[i] = v
                sum += v
                if v > 20.0 { slow20 += 1 }
            }
            avgMs = sum / Double(nf)
            if avgMs > 0 { fps = 1000.0 / avgMs }
            scratchFrame[0..<nf].sort()
            let p95Idx = min(nf - 1, Int(Double(nf) * 0.95))
            p95Ms = scratchFrame[p95Idx]
        }

        let nr = renderMsCount
        var renderP95: Double = 0
        if nr > 0 {
            for i in 0..<nr {
                scratchRender[i] = renderMsRing[i]
            }
            scratchRender[0..<nr].sort()
            let p95Idx = min(nr - 1, Int(Double(nr) * 0.95))
            renderP95 = scratchRender[p95Idx]
        }

        return RenderPerfOverlayData(
            visible: overlayVisible,
            fps: fps,
            frameDtAvgMs: avgMs,
            frameDtP95Ms: p95Ms,
            renderMsP95: renderP95,
            slow20Count: slow20,
            instanceCount: lastInstanceCount
        )
    }

    public func formattedSummary() -> String {
        let s = snapshot()
        return String(
            format: "FPS:%.1f dtAvg:%.2fms dtP95:%.2fms cpuP95:%.2fms slow20:%d inst:%d",
            s.fps, s.frameDtAvgMs, s.frameDtP95Ms, s.renderMsP95, s.slow20Count, s.instanceCount
        )
    }
}
