import Foundation
import Metal
import MetalKit
import QuartzCore
import simd

// =============================================================================
// METAL GPU-ACCELERATED INSTANCED ASCII + SINGLE-PASS CRT RENDERER
// 1:1 native Metal port of src/webgl-renderer.ts with:
//   - Triple-buffered MTLBuffers (DispatchSemaphore(value: 3))
//   - Dynamic buffer growth without dropping glyphs or corrupting mid-frame draws
//   - Offscreen private scene MTLTexture + single-pass fullscreen-triangle CRT pass
//   - Top-left Metal scissor clipping for playfield shake parity
//   - Zero per-frame heap allocations during steady-state gameplay
// =============================================================================

public struct GlyphInstance {
    public var rect: SIMD4<Float>
    public var color: SIMD4<Float>
    public var meta: SIMD2<Float>
    public var _pad: SIMD2<Float>

    @inlinable
    public init(rect: SIMD4<Float>, color: SIMD4<Float>, meta: SIMD2<Float>) {
        self.rect = rect
        self.color = color
        self.meta = meta
        self._pad = .zero
    }
}

public struct GlyphUniforms {
    public var cssSize: SIMD2<Float>
    public var shake: SIMD2<Float>
    public var slotSize: SIMD2<Float>
    public var atlasSize: SIMD2<Float>
    public var tightInset: SIMD2<Float>
    public var _pad: SIMD2<Float> = .zero
}

public struct LineVertex {
    public var pos: SIMD2<Float>
    public var _pad: SIMD2<Float>
    public var color: SIMD4<Float>

    @inlinable
    public init(pos: SIMD2<Float>, color: SIMD4<Float>) {
        self.pos = pos
        self._pad = .zero
        self.color = color
    }
}

public struct LineUniforms {
    public var cssSize: SIMD2<Float>
    public var shake: SIMD2<Float>
}

public struct CrtUniforms {
    public var texSize: SIMD2<Float>
    public var dpr: Float
    public var scanPitch: Float
    public var scanAlpha: Float
    public var isMono: Float
    public var time: Float
    public var rollAmp: Float
    public var accent: SIMD4<Float>
}

public final class MetalRenderer: SceneDrawSink, CrtRenderer {
    public static let maxInFlightFrames: Int = 3
    public static let initialInstanceCapacity: Int = 4096
    public static let initialLineVertCapacity: Int = 1024

    public let device: MTLDevice
    public let commandQueue: MTLCommandQueue
    public let pixelFormat: MTLPixelFormat
    public let atlas: GlyphAtlasMetal

    private let glyphPipeline: MTLRenderPipelineState
    private let linePipeline: MTLRenderPipelineState
    private let crtPipeline: MTLRenderPipelineState
    private let linearSampler: MTLSamplerState

    // Triple-buffered GPU pools
    private let frameSemaphore = DispatchSemaphore(value: MetalRenderer.maxInFlightFrames)
    private var inFlightIndex: Int = 0
    private var instanceBuffers: [MTLBuffer] = []
    private var instanceCapacities: [Int] = []
    private var lineBuffers: [MTLBuffer] = []
    private var lineCapacities: [Int] = []

    // Offscreen scene render target for CRT post-processing
    private var sceneTexture: MTLTexture?
    private var sceneTexW: Int = 0
    private var sceneTexH: Int = 0

    // Pre-allocated render pass descriptors (mutated in-place, zero per-frame ObjC allocs)
    private let scenePassDesc = MTLRenderPassDescriptor()
    private let crtPassDesc = MTLRenderPassDescriptor()

    // Shared scene traversal state
    public let sceneState = SceneState()

    // Active frame state (valid during encodeFrame)
    private var activeCommandBuffer: MTLCommandBuffer?
    private var activeEncoder: MTLRenderCommandEncoder?
    private var activeFinalTexture: MTLTexture?
    private var activeInstancePtr: UnsafeMutablePointer<GlyphInstance>?
    private var activeLinePtr: UnsafeMutablePointer<LineVertex>?
    private var activeInstanceCapacity: Int = 0
    private var activeLineCapacity: Int = 0

    private var instanceCursor: Int = 0
    private var instanceCount: Int = 0
    private var lineCursor: Int = 0
    private var lineVertCount: Int = 0

    private var cellW: Double = 12
    private var cellH: Double = 19
    private var currentAlpha: Float = 1.0
    private var activeCssW: Float = 648
    private var activeCssH: Float = 798
    private var activeBufW: Int = 0
    private var activeBufH: Int = 0
    private var activeDpr: Double = 2.0
    private var activeShakeX: Float = 0
    private var activeShakeY: Float = 0
    private var activeUseCrtPass: Bool = false
    private var clipEmpty: Bool = false

    // High-water & batch telemetry
    private var maxInstancesUsed: Int = 0
    private var maxLineVertsUsed: Int = 0
    private var totalBatchFlushes: Int = 0
    private var overflowFlushes: Int = 0
    private var lastFrameInstances: Int = 0
    private var lastFrameLineVerts: Int = 0
    private var lastFrameBatchFlushes: Int = 0
    private var frameInstances: Int = 0
    private var frameLineVerts: Int = 0
    private var frameBatchFlushes: Int = 0

    public init?(device: MTLDevice, pixelFormat: MTLPixelFormat = .bgra8Unorm) {
        guard let queue = device.makeCommandQueue() else { return nil }
        let library: MTLLibrary
        if let bundleLib = try? device.makeDefaultLibrary(bundle: Bundle(for: MetalRenderer.self)) {
            library = bundleLib
        } else if let defaultLib = device.makeDefaultLibrary() {
            library = defaultLib
        } else {
            return nil
        }

        guard let glyphVS = library.makeFunction(name: "glyphVertex"),
              let glyphFS = library.makeFunction(name: "glyphFragment"),
              let lineVS = library.makeFunction(name: "lineVertex"),
              let lineFS = library.makeFunction(name: "lineFragment"),
              let crtVS = library.makeFunction(name: "crtVertex"),
              let crtFS = library.makeFunction(name: "crtFragment") else {
            return nil
        }

        // 1. Glyph instanced pipeline (premultiplied alpha)
        let glyphDesc = MTLRenderPipelineDescriptor()
        glyphDesc.label = "TerrapinGlyphPipeline"
        glyphDesc.vertexFunction = glyphVS
        glyphDesc.fragmentFunction = glyphFS
        if let att = glyphDesc.colorAttachments[0] {
            att.pixelFormat = pixelFormat
            att.isBlendingEnabled = true
            att.rgbBlendOperation = .add
            att.alphaBlendOperation = .add
            att.sourceRGBBlendFactor = .one
            att.destinationRGBBlendFactor = .oneMinusSourceAlpha
            att.sourceAlphaBlendFactor = .one
            att.destinationAlphaBlendFactor = .oneMinusSourceAlpha
        }

        // 2. Line quad pipeline (premultiplied alpha)
        let lineDesc = MTLRenderPipelineDescriptor()
        lineDesc.label = "TerrapinLinePipeline"
        lineDesc.vertexFunction = lineVS
        lineDesc.fragmentFunction = lineFS
        if let att = lineDesc.colorAttachments[0] {
            att.pixelFormat = pixelFormat
            att.isBlendingEnabled = true
            att.rgbBlendOperation = .add
            att.alphaBlendOperation = .add
            att.sourceRGBBlendFactor = .one
            att.destinationRGBBlendFactor = .oneMinusSourceAlpha
            att.sourceAlphaBlendFactor = .one
            att.destinationAlphaBlendFactor = .oneMinusSourceAlpha
        }

        // 3. Single-pass CRT fullscreen-triangle pipeline (opaque overwrite)
        let crtDesc = MTLRenderPipelineDescriptor()
        crtDesc.label = "TerrapinCrtPipeline"
        crtDesc.vertexFunction = crtVS
        crtDesc.fragmentFunction = crtFS
        if let att = crtDesc.colorAttachments[0] {
            att.pixelFormat = pixelFormat
            att.isBlendingEnabled = false
        }

        do {
            self.glyphPipeline = try device.makeRenderPipelineState(descriptor: glyphDesc)
            self.linePipeline = try device.makeRenderPipelineState(descriptor: lineDesc)
            self.crtPipeline = try device.makeRenderPipelineState(descriptor: crtDesc)
        } catch {
            return nil
        }

        let samplerDesc = MTLSamplerDescriptor()
        samplerDesc.minFilter = .linear
        samplerDesc.magFilter = .linear
        samplerDesc.mipFilter = .notMipmapped
        samplerDesc.sAddressMode = .clampToEdge
        samplerDesc.tAddressMode = .clampToEdge
        guard let sampler = device.makeSamplerState(descriptor: samplerDesc) else { return nil }

        self.device = device
        self.commandQueue = queue
        self.pixelFormat = pixelFormat
        self.linearSampler = sampler
        self.atlas = GlyphAtlasMetal(device: device)

        // Pre-allocate triple-buffered instance & line GPU buffers
        let instBytes = Self.initialInstanceCapacity * MemoryLayout<GlyphInstance>.stride
        let lineBytes = Self.initialLineVertCapacity * MemoryLayout<LineVertex>.stride
        for i in 0..<Self.maxInFlightFrames {
            guard let ib = device.makeBuffer(length: instBytes, options: .storageModeShared),
                  let lb = device.makeBuffer(length: lineBytes, options: .storageModeShared) else {
                return nil
            }
            ib.label = "TerrapinInstances_\(i)"
            lb.label = "TerrapinLines_\(i)"
            self.instanceBuffers.append(ib)
            self.instanceCapacities.append(Self.initialInstanceCapacity)
            self.lineBuffers.append(lb)
            self.lineCapacities.append(Self.initialLineVertCapacity)
        }

        scenePassDesc.colorAttachments[0].loadAction = .clear
        scenePassDesc.colorAttachments[0].storeAction = .store
        crtPassDesc.colorAttachments[0].loadAction = .dontCare
        crtPassDesc.colorAttachments[0].storeAction = .store
    }

    // MARK: - Public Render Entry Points

    /// Synchronizes the glyph atlas for the frame's current metrics (call on debounced resize).
    @discardableResult
    public func syncAtlas(for f: RenderFrameState) -> Bool {
        atlas.sync(
            cellW: f.cellW,
            cellH: f.cellH,
            dpr: f.dpr,
            fontSize: f.glyphFontSize,
            glowScale: f.glowScale
        )
    }

    /// Renders a full frame into an MTKView drawable.
    /// Waits on the triple-buffer semaphore BEFORE acquiring `view.currentDrawable` so
    /// we never starve the CAMetalLayer drawable pool while a GPU frame is still retiring.
    /// Must be invoked from `MTKViewDelegate.draw(in:)` so `MTKView` releases its cached
    /// `_currentDrawable` after each frame.
    @MainActor
    @discardableResult
    public func render(frame f: RenderFrameState, in view: MTKView) -> SceneRenderResult {
        autoreleasepool {
            frameSemaphore.wait()
            guard let drawable = view.currentDrawable else {
                frameSemaphore.signal()
                return SceneRenderResult(interpA: f.alpha, visualBankDir: sceneState.visualBankDir)
            }
            return renderToTextureAcquired(
                frame: f,
                targetTexture: drawable.texture,
                presentDrawable: drawable,
                waitUntilCompleted: false
            )
        }
    }

    /// Renders a full frame into an arbitrary Metal texture (useful for offscreen tests & snapshots).
    @discardableResult
    public func renderOffscreen(
        frame f: RenderFrameState,
        targetTexture: MTLTexture,
        waitUntilCompleted: Bool = false
    ) -> SceneRenderResult {
        frameSemaphore.wait()
        return renderToTextureAcquired(
            frame: f,
            targetTexture: targetTexture,
            presentDrawable: nil,
            waitUntilCompleted: waitUntilCompleted
        )
    }

    private var cachedAtlasMetrics: GlyphAtlasMetal.Metrics = GlyphAtlasMetal.Metrics()

    private func renderToTextureAcquired(
        frame f: RenderFrameState,
        targetTexture: MTLTexture,
        presentDrawable: MTLDrawable?,
        waitUntilCompleted: Bool
    ) -> SceneRenderResult {
        var committed = false
        defer {
            if !committed {
                frameSemaphore.signal()
            }
        }

        let bufW = targetTexture.width
        let bufH = targetTexture.height
        guard bufW > 0 && bufH > 0 else {
            return SceneRenderResult(interpA: f.alpha, visualBankDir: sceneState.visualBankDir)
        }

        guard let cmdBuf = commandQueue.makeCommandBuffer() else {
            return SceneRenderResult(interpA: f.alpha, visualBankDir: sceneState.visualBankDir)
        }
        #if DEBUG
        cmdBuf.label = "TerrapinFrame_\(inFlightIndex)"
        #endif

        let slot = inFlightIndex
        inFlightIndex = (inFlightIndex + 1) % Self.maxInFlightFrames

        // Sync glyph atlas (zero-alloc early exit when metrics unchanged) & offscreen CRT texture
        atlas.sync(
            cellW: f.cellW,
            cellH: f.cellH,
            dpr: f.dpr,
            fontSize: f.glyphFontSize,
            glowScale: f.glowScale
        )
        cachedAtlasMetrics = atlas.metrics
        if f.crtEffectsOn {
            syncSceneTexture(width: bufW, height: bufH)
        }
        activeUseCrtPass = f.crtEffectsOn && (sceneTexture != nil)

        cellW = f.cellW
        cellH = f.cellH
        activeDpr = max(1.0, f.dpr)
        activeBufW = bufW
        activeBufH = bufH
        activeCommandBuffer = cmdBuf
        activeFinalTexture = targetTexture
        activeInstanceCapacity = instanceCapacities[slot]
        activeLineCapacity = lineCapacities[slot]
        activeInstancePtr = instanceBuffers[slot].contents().bindMemory(
            to: GlyphInstance.self,
            capacity: activeInstanceCapacity
        )
        activeLinePtr = lineBuffers[slot].contents().bindMemory(
            to: LineVertex.self,
            capacity: activeLineCapacity
        )
        let activeSlot = slot

        // Drive shared SceneDraw traversal through `self` (SceneDrawSink)
        let result = encodeScene(f, activeSlot: activeSlot)

        activeEncoder = nil
        activeCommandBuffer = nil
        activeFinalTexture = nil
        activeInstancePtr = nil
        activeLinePtr = nil

        if let drawable = presentDrawable {
            cmdBuf.present(drawable)
        }

        // Capture semaphore directly so it stays alive until GPU completes all in-flight work
        let sema = frameSemaphore
        cmdBuf.addCompletedHandler { _ in
            sema.signal()
        }
        cmdBuf.commit()
        committed = true

        if waitUntilCompleted {
            cmdBuf.waitUntilCompleted()
        }

        return result
    }

    private var currentFrameSlot: Int = 0

    private func encodeScene(_ f: RenderFrameState, activeSlot: Int) -> SceneRenderResult {
        currentFrameSlot = activeSlot
        return renderScene(f, sink: self, state: sceneState)
    }

    // MARK: - Offscreen Scene Texture & Dynamic Buffer Growth

    private func syncSceneTexture(width: Int, height: Int) {
        if sceneTexture != nil && sceneTexW == width && sceneTexH == height {
            return
        }
        let desc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: pixelFormat,
            width: width,
            height: height,
            mipmapped: false
        )
        desc.usage = [.renderTarget, .shaderRead]
        desc.storageMode = .private
        sceneTexture = device.makeTexture(descriptor: desc)
        sceneTexture?.label = "TerrapinSceneTarget"
        sceneTexW = width
        sceneTexH = height
    }

    @discardableResult
    private func growInstanceBuffer() -> Bool {
        let slot = currentFrameSlot
        let newCapacity = max(activeInstanceCapacity * 2, instanceCount + 256)
        let newBytes = newCapacity * MemoryLayout<GlyphInstance>.stride
        guard let newBuf = device.makeBuffer(length: newBytes, options: .storageModeShared) else {
            // Critically out of memory: flush current batch and refuse OOB write
            overflowFlushes += 1
            flushGlyphBatch()
            return false
        }
        newBuf.label = "TerrapinInstances_\(slot)_\(newCapacity)"
        if let oldPtr = activeInstancePtr, instanceCount > 0 {
            memcpy(newBuf.contents(), oldPtr, instanceCount * MemoryLayout<GlyphInstance>.stride)
        }
        instanceBuffers[slot] = newBuf
        instanceCapacities[slot] = newCapacity
        activeInstanceCapacity = newCapacity
        activeInstancePtr = newBuf.contents().bindMemory(to: GlyphInstance.self, capacity: newCapacity)
        overflowFlushes += 1
        return true
    }

    @discardableResult
    private func growLineBuffer(neededVerts: Int) -> Bool {
        let slot = currentFrameSlot
        let newCapacity = max(activeLineCapacity * 2, lineVertCount + neededVerts + 256)
        let newBytes = newCapacity * MemoryLayout<LineVertex>.stride
        guard let newBuf = device.makeBuffer(length: newBytes, options: .storageModeShared) else {
            overflowFlushes += 1
            if instanceCount > instanceCursor { flushGlyphBatch() }
            flushLineBatch()
            return false
        }
        newBuf.label = "TerrapinLines_\(slot)_\(newCapacity)"
        if let oldPtr = activeLinePtr, lineVertCount > 0 {
            memcpy(newBuf.contents(), oldPtr, lineVertCount * MemoryLayout<LineVertex>.stride)
        }
        lineBuffers[slot] = newBuf
        lineCapacities[slot] = newCapacity
        activeLineCapacity = newCapacity
        activeLinePtr = newBuf.contents().bindMemory(to: LineVertex.self, capacity: newCapacity)
        overflowFlushes += 1
        return true
    }

    // MARK: - Batch Flushing

    private func flushGlyphBatch() {
        let batchCount = instanceCount - instanceCursor
        guard batchCount > 0 else { return }
        guard let enc = activeEncoder, let atlasTex = atlas.texture else {
            instanceCursor = instanceCount
            return
        }

        frameInstances += batchCount
        frameBatchFlushes += 1
        totalBatchFlushes += 1

        let m = atlas.metrics
        var uniforms = GlyphUniforms(
            cssSize: SIMD2<Float>(activeCssW, activeCssH),
            shake: SIMD2<Float>(activeShakeX, activeShakeY),
            slotSize: SIMD2<Float>(Float(m.slotPxW), Float(m.slotPxH)),
            atlasSize: SIMD2<Float>(Float(m.atlasW), Float(m.atlasH)),
            tightInset: SIMD2<Float>(m.tightInsetUniformX, m.tightInsetUniformY)
        )

        let byteOffset = instanceCursor * MemoryLayout<GlyphInstance>.stride
        enc.setRenderPipelineState(glyphPipeline)
        enc.setVertexBuffer(instanceBuffers[currentFrameSlot], offset: byteOffset, index: 0)
        enc.setVertexBytes(&uniforms, length: MemoryLayout<GlyphUniforms>.stride, index: 1)
        enc.setFragmentTexture(atlasTex, index: 0)
        enc.setFragmentSamplerState(linearSampler, index: 0)
        enc.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4, instanceCount: batchCount)

        instanceCursor = instanceCount
    }

    private func flushLineBatch() {
        let batchVerts = lineVertCount - lineCursor
        guard batchVerts > 0 else { return }
        guard let enc = activeEncoder else {
            lineCursor = lineVertCount
            return
        }

        frameLineVerts += batchVerts
        frameBatchFlushes += 1
        totalBatchFlushes += 1

        var uniforms = LineUniforms(
            cssSize: SIMD2<Float>(activeCssW, activeCssH),
            shake: SIMD2<Float>(activeShakeX, activeShakeY)
        )

        let byteOffset = lineCursor * MemoryLayout<LineVertex>.stride
        enc.setRenderPipelineState(linePipeline)
        enc.setVertexBuffer(lineBuffers[currentFrameSlot], offset: byteOffset, index: 0)
        enc.setVertexBytes(&uniforms, length: MemoryLayout<LineUniforms>.stride, index: 1)
        enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: batchVerts)

        lineCursor = lineVertCount
    }

    // MARK: - Primitive Queue Helpers

    @inline(__always)
    private func pushRect(x: Float, y: Float, w: Float, h: Float, color: RgbaColor, alphaScale: Float) {
        if clipEmpty { return }
        if instanceCount >= activeInstanceCapacity {
            guard growInstanceBuffer(), instanceCount < activeInstanceCapacity else { return }
        }
        guard let ptr = activeInstancePtr else { return }
        ptr[instanceCount] = GlyphInstance(
            rect: SIMD4<Float>(x, y, w, h),
            color: SIMD4<Float>(color.r, color.g, color.b, color.a * alphaScale * currentAlpha),
            meta: SIMD2<Float>(0, 0)
        )
        instanceCount += 1
    }

    @inline(__always)
    private func pushGlyph(ascii: UInt8, centerX: Float, centerY: Float, color: RgbaColor, glow: Float) {
        if clipEmpty || ascii <= 32 || ascii > 126 { return }
        if instanceCount >= activeInstanceCapacity {
            guard growInstanceBuffer(), instanceCount < activeInstanceCapacity else { return }
        }
        guard let ptr = activeInstancePtr else { return }
        let glowNorm: Float = glow > 0 ? min(1.0, glow / 15.0) : 0.0
        let m = cachedAtlasMetrics
        let rect: SIMD4<Float>
        if glowNorm > 0.001 {
            rect = SIMD4<Float>(centerX - m.glyphHalfW, centerY - m.glyphHalfH, m.glyphDrawW, m.glyphDrawH)
        } else {
            rect = SIMD4<Float>(centerX - m.tightHalfW, centerY - m.tightHalfH, m.tightDrawW, m.tightDrawH)
        }
        ptr[instanceCount] = GlyphInstance(
            rect: rect,
            color: SIMD4<Float>(color.r, color.g, color.b, color.a * currentAlpha),
            meta: SIMD2<Float>(Float(ascii - 32), glowNorm)
        )
        instanceCount += 1
    }

    @inline(__always)
    private func pushLineSeg(
        x0: Float,
        y0: Float,
        x1: Float,
        y1: Float,
        color: RgbaColor,
        alpha: Float,
        lineWidth: Float
    ) {
        if clipEmpty { return }
        let dx = x1 - x0
        let dy = y1 - y0
        let len = hypot(dx, dy)
        if len < 1e-4 { return }

        if lineVertCount + 6 > activeLineCapacity {
            guard growLineBuffer(neededVerts: 6), lineVertCount + 6 <= activeLineCapacity else { return }
        }
        guard let ptr = activeLinePtr else { return }

        let halfLw = max(0.5, lineWidth * 0.5)
        let nx = (-dy / len) * halfLw
        let ny = (dx / len) * halfLw

        let a = SIMD2<Float>(x0 + nx, y0 + ny)
        let b = SIMD2<Float>(x0 - nx, y0 - ny)
        let c = SIMD2<Float>(x1 + nx, y1 + ny)
        let e = SIMD2<Float>(x1 - nx, y1 - ny)
        let col = SIMD4<Float>(color.r, color.g, color.b, color.a * alpha)

        let base = lineVertCount
        // Tri 1: a, b, c
        ptr[base + 0] = LineVertex(pos: a, color: col)
        ptr[base + 1] = LineVertex(pos: b, color: col)
        ptr[base + 2] = LineVertex(pos: c, color: col)
        // Tri 2: c, b, e
        ptr[base + 3] = LineVertex(pos: c, color: col)
        ptr[base + 4] = LineVertex(pos: b, color: col)
        ptr[base + 5] = LineVertex(pos: e, color: col)
        lineVertCount += 6
    }

    // MARK: - SceneDrawSink Conformance

    public func setAlpha(_ alpha: Float) {
        currentAlpha = alpha
    }

    public func drawGlyphPx(ascii: UInt8, centerX: Float, centerY: Float, color: RgbaColor, glow: Float) {
        pushGlyph(ascii: ascii, centerX: centerX, centerY: centerY, color: color, glow: glow)
    }

    public func beginFrame(_ f: RenderFrameState, sx: Float, sy: Float) {
        activeCssW = Float(max(1.0, f.canvasCssW))
        activeCssH = Float(max(1.0, f.canvasCssH))
        activeShakeX = sx
        activeShakeY = sy
        currentAlpha = 1.0
        clipEmpty = false

        instanceCursor = 0
        instanceCount = 0
        lineCursor = 0
        lineVertCount = 0
        frameInstances = 0
        frameLineVerts = 0
        frameBatchFlushes = 0

        guard let cmdBuf = activeCommandBuffer else { return }
        let targetTex = activeUseCrtPass ? (sceneTexture ?? activeFinalTexture) : activeFinalTexture
        guard let colorTex = targetTex else { return }

        let bg = f.palette.bg
        scenePassDesc.colorAttachments[0].texture = colorTex
        scenePassDesc.colorAttachments[0].clearColor = MTLClearColor(
            red: Double(bg.r),
            green: Double(bg.g),
            blue: Double(bg.b),
            alpha: 1.0
        )

        guard let enc = cmdBuf.makeRenderCommandEncoder(descriptor: scenePassDesc) else { return }
        enc.label = "TerrapinScenePass"
        enc.setViewport(MTLViewport(
            originX: 0,
            originY: 0,
            width: Double(activeBufW),
            height: Double(activeBufH),
            znear: 0,
            zfar: 1
        ))
        enc.setScissorRect(MTLScissorRect(x: 0, y: 0, width: activeBufW, height: activeBufH))
        activeEncoder = enc
    }

    public func beginPlayfieldClip(_ f: RenderFrameState, sx: Float, sy: Float) {
        if instanceCount > instanceCursor { flushGlyphBatch() }
        if lineVertCount > lineCursor { flushLineBatch() }

        let shakePxX = Int((Double(sx) * activeDpr).rounded())
        let clampedLeft = max(0, min(activeBufW, shakePxX))
        let clampedRight = max(clampedLeft, min(activeBufW, activeBufW + shakePxX))

        let topPx = Int(((Double(SimConst.playTop) * cellH + Double(sy)) * activeDpr).rounded())
        let botPx = Int(((SceneDrawConst.playClipBot * cellH + Double(sy)) * activeDpr).rounded())
        let clampedTop = max(0, min(activeBufH, topPx))
        let clampedBot = max(clampedTop, min(activeBufH, botPx))

        let scisW = clampedRight - clampedLeft
        let scisH = clampedBot - clampedTop
        if scisW <= 0 || scisH <= 0 {
            clipEmpty = true
            return
        }
        clipEmpty = false
        // Metal scissor origin is top-left (no bottom-up Y flip unlike OpenGL/WebGL)
        activeEncoder?.setScissorRect(MTLScissorRect(
            x: clampedLeft,
            y: clampedTop,
            width: scisW,
            height: scisH
        ))
    }

    public func endPlayfieldClip() {
        if instanceCount > instanceCursor { flushGlyphBatch() }
        if lineVertCount > lineCursor { flushLineBatch() }
        clipEmpty = false
        activeEncoder?.setScissorRect(MTLScissorRect(x: 0, y: 0, width: activeBufW, height: activeBufH))
        currentAlpha = 1.0
    }

    public func endFrame(_ f: RenderFrameState, sx: Float, sy: Float) {
        if instanceCount > instanceCursor { flushGlyphBatch() }
        if lineVertCount > lineCursor { flushLineBatch() }

        activeEncoder?.endEncoding()
        activeEncoder = nil

        // Pass 2: Single-pass fullscreen-triangle CRT post-processing
        if activeUseCrtPass,
           let cmdBuf = activeCommandBuffer,
           let srcScene = sceneTexture,
           let dstFinal = activeFinalTexture {
            crtPassDesc.colorAttachments[0].texture = dstFinal
            if let crtEnc = cmdBuf.makeRenderCommandEncoder(descriptor: crtPassDesc) {
                crtEnc.label = "TerrapinCrtPostPass"
                crtEnc.setViewport(MTLViewport(
                    originX: 0,
                    originY: 0,
                    width: Double(activeBufW),
                    height: Double(activeBufH),
                    znear: 0,
                    zfar: 1
                ))
                crtEnc.setRenderPipelineState(crtPipeline)
                crtEnc.setFragmentTexture(srcScene, index: 0)
                crtEnc.setFragmentSamplerState(linearSampler, index: 0)

                let p = f.palette
                let scanPitch: Float = cellH < 12.0 ? 2.0 : (cellH > 32.0 ? 6.0 : 4.0)
                let scanAlpha: Float = cellH < 12.0 ? 0.16 : 0.26
                var crtUniforms = CrtUniforms(
                    texSize: SIMD2<Float>(Float(activeBufW), Float(activeBufH)),
                    dpr: Float(activeDpr),
                    scanPitch: scanPitch,
                    scanAlpha: scanAlpha,
                    isMono: p.isMono ? 1.0 : 0.0,
                    time: Float(CACurrentMediaTime().truncatingRemainder(dividingBy: 7.5)),
                    rollAmp: f.reduceMotion ? 0.0 : 0.024,
                    accent: SIMD4<Float>(p.accent.r, p.accent.g, p.accent.b, 1.0)
                )
                crtEnc.setFragmentBytes(&crtUniforms, length: MemoryLayout<CrtUniforms>.stride, index: 0)
                crtEnc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
                crtEnc.endEncoding()
            }
        }

        if frameInstances > maxInstancesUsed { maxInstancesUsed = frameInstances }
        if frameLineVerts > maxLineVertsUsed { maxLineVertsUsed = frameLineVerts }
        lastFrameInstances = frameInstances
        lastFrameLineVerts = frameLineVerts
        lastFrameBatchFlushes = frameBatchFlushes
    }

    public func fillRect(x: Float, y: Float, w: Float, h: Float, color: RgbaColor, alphaScale: Float = 1.0) {
        pushRect(x: x, y: y, w: w, h: h, color: color, alphaScale: alphaScale)
    }

    public func fillVerticalGradient(
        x: Float,
        y: Float,
        w: Float,
        h: Float,
        r: Float,
        g: Float,
        b: Float,
        topAlpha: Float
    ) {
        let gradColor = RgbaColor(r / 255.0, g / 255.0, b / 255.0, topAlpha)
        let bands = 16
        let bandH = h / Float(bands)
        for bIdx in 0..<bands {
            let frac = 1.0 - (Float(bIdx) + 0.5) / Float(bands)
            pushRect(x: x, y: y + Float(bIdx) * bandH, w: w, h: bandH + 0.5, color: gradColor, alphaScale: frac)
        }
    }

    public func drawTunnelRow(_ row: TunnelRow, screenRow: Double, p: PhosphorPalette) {
        drawTunnelRowGlyphs(
            target: self,
            row: row,
            pyCss: Float(screenRow * cellH + cellH * 0.5),
            cellW: Float(cellW),
            p: p
        )
    }

    public func drawLine(
        x0: Float,
        y0: Float,
        x1: Float,
        y1: Float,
        color: RgbaColor,
        alpha: Float,
        lineWidth: Float
    ) {
        pushLineSeg(x0: x0, y0: y0, x1: x1, y1: y1, color: color, alpha: alpha, lineWidth: lineWidth)
    }

    public func drawDashedLine(
        x0: Float,
        y0: Float,
        x1: Float,
        y1: Float,
        dashPx: Float,
        gapPx: Float,
        color: RgbaColor,
        alpha: Float,
        lineWidth: Float
    ) {
        let dx = x1 - x0
        let dy = y1 - y0
        let len = hypot(dx, dy)
        if len < 1e-3 { return }
        let ux = dx / len
        let uy = dy / len
        let period = max(1.0, dashPx + gapPx)
        var dist: Float = 0
        while dist < len {
            let end = min(len, dist + dashPx)
            pushLineSeg(
                x0: x0 + ux * dist,
                y0: y0 + uy * dist,
                x1: x0 + ux * end,
                y1: y0 + uy * end,
                color: color,
                alpha: alpha,
                lineWidth: lineWidth
            )
            dist += period
        }
    }

    public func drawCircle(
        cx: Float,
        cy: Float,
        radius: Float,
        segments: Int,
        color: RgbaColor,
        alpha: Float,
        lineWidth: Float
    ) {
        guard segments >= 3 else { return }
        let step = (Float.pi * 2.0) / Float(segments)
        var px = cx + radius
        var py = cy
        for i in 1...segments {
            let a = Float(i) * step
            let nx = cx + cos(a) * radius
            let ny = cy + sin(a) * radius
            pushLineSeg(x0: px, y0: py, x1: nx, y1: ny, color: color, alpha: alpha, lineWidth: lineWidth)
            px = nx
            py = ny
        }
    }

    public func flushLines() {
        // Only split the playfield batch when lines are actually queued; preserves
        // single-draw-call fast path when no lock-on/seeker/pointer lines are active.
        if lineVertCount > lineCursor {
            if instanceCount > instanceCursor { flushGlyphBatch() }
            flushLineBatch()
        }
    }

    // MARK: - CrtRenderer Conformance

    public func hitTestVictoryButton(
        sim: TerrapinSim,
        showVictoryPlaque: Bool,
        hasSeenTouch: Bool,
        localX: Double,
        localY: Double,
        canvasW: Double,
        canvasH: Double
    ) -> VictoryAction? {
        hitTestVictoryButtons(
            sim: sim,
            state: sceneState,
            canvasW: canvasW,
            canvasH: canvasH,
            showVictoryPlaque: showVictoryPlaque,
            hasSeenTouch: hasSeenTouch,
            localX: localX,
            localY: localY
        )
    }

    public func hitTestAttractSfx(
        sim: TerrapinSim,
        hasSeenTouch: Bool,
        layoutMode: LayoutMode,
        localX: Double,
        localY: Double,
        canvasW: Double,
        canvasH: Double
    ) -> Bool {
        sceneHitTestAttractSfx(
            sim: sim,
            hasSeenTouch: hasSeenTouch,
            layoutMode: layoutMode,
            localX: localX,
            localY: localY,
            canvasW: canvasW,
            canvasH: canvasH
        )
    }

    public func resetVisualState() {
        resetSceneState(sceneState)
        maxInstancesUsed = 0
        maxLineVertsUsed = 0
        totalBatchFlushes = 0
        overflowFlushes = 0
        lastFrameInstances = 0
        lastFrameLineVerts = 0
        lastFrameBatchFlushes = 0
    }

    public func getVisualBankDir() -> Int {
        sceneState.visualBankDir
    }

    public func getStats() -> RendererStats {
        let maxInstCap = instanceCapacities.max() ?? Self.initialInstanceCapacity
        let maxLineCap = lineCapacities.max() ?? Self.initialLineVertCapacity
        return RendererStats(
            backend: "metal",
            maxInstancesUsed: maxInstancesUsed,
            maxLineVertsUsed: maxLineVertsUsed,
            batchFlushes: totalBatchFlushes,
            overflowFlushes: overflowFlushes,
            lastFrameInstances: lastFrameInstances,
            lastFrameLineVerts: lastFrameLineVerts,
            lastFrameBatchFlushes: lastFrameBatchFlushes,
            instanceCapacity: maxInstCap,
            lineVertCapacity: maxLineCap
        )
    }

    public func destroy() {
        sceneTexture = nil
        sceneTexW = 0
        sceneTexH = 0
        atlas.invalidate()
        resetSceneState(sceneState)
    }
}
