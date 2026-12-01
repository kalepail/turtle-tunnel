import Foundation
import Metal
import CoreGraphics
import CoreText
import Accelerate
import UIKit

// =============================================================================
// 16x6 3-CHANNEL RGB ASCII GLYPH ATLAS FOR METAL
// Mirrors src/webgl-renderer.ts syncAtlas():
//   R = crisp SF Mono Bold CoreText core
//   G = 7pt CSS-equivalent phosphor halo (DPR-scaled Gaussian via Accelerate vImage)
//   B = 14pt CSS-equivalent wide bloom (DPR-scaled Gaussian via Accelerate vImage)
//   A = 255
// Baked once per (cellW, cellH, dpr, fontSize, glowScale) change; zero allocs during play.
// =============================================================================

public final class GlyphAtlasMetal {
    public static let atlasCols: Int = 16
    public static let atlasRows: Int = 6

    private struct ConfigKey: Equatable {
        var cellW100: Int
        var cellH100: Int
        var dpr100: Int
        var fontSize100: Int
        var glowScale20: Int
    }

    public struct Metrics: Equatable, Sendable {
        public var atlasW: Int = 0
        public var atlasH: Int = 0
        public var slotPxW: Int = 0
        public var slotPxH: Int = 0
        public var glyphDrawW: Float = 0
        public var glyphDrawH: Float = 0
        public var glyphHalfW: Float = 0
        public var glyphHalfH: Float = 0
        public var tightDrawW: Float = 0
        public var tightDrawH: Float = 0
        public var tightHalfW: Float = 0
        public var tightHalfH: Float = 0
        public var tightInsetUniformX: Float = 0.5
        public var tightInsetUniformY: Float = 0.5
        public var haloBlurPx: Double = 0
        public var wideBlurPx: Double = 0
    }

    private let device: MTLDevice
    public private(set) var texture: MTLTexture?
    public private(set) var metrics: Metrics = Metrics()
    public private(set) var bakeCount: Int = 0
    private var configKey: ConfigKey?

    public init(device: MTLDevice) {
        self.device = device
    }

    /// Returns SF Mono Bold CTFont matching main.ts `700 ... 'SF Mono'`.
    public static func makeMonospaceFont(size: CGFloat) -> CTFont {
        UIFont.monospacedSystemFont(ofSize: max(1.0, size), weight: .bold) as CTFont
    }

    /// Computes optimal monospace glyph font size via CoreText `'#'` advance measurement,
    /// matching src/main.ts lines 470-477 so glyphs never collide horizontally.
    public static func computeGlyphFontSize(cellW: Double, cellH: Double) -> Double {
        var fontPx = min(cellH * 0.88, cellW * 1.52)
        if fontPx < 1.0 { return 5.5 }
        let ctFont = makeMonospaceFont(size: CGFloat(fontPx))
        var ch: UniChar = 35 // '#'
        var glyph: CGGlyph = 0
        if CTFontGetGlyphsForCharacters(ctFont, &ch, &glyph, 1) {
            var advance = CGSize.zero
            let sampleW = Double(CTFontGetAdvancesForGlyphs(ctFont, .horizontal, &glyph, &advance, 1))
            if sampleW > cellW * 0.96 && sampleW > 0 {
                fontPx *= (cellW * 0.96) / sampleW
            }
        }
        return max(5.5, fontPx)
    }

    /// Computes proportional CRT glow scale matching src/main.ts line 486.
    public static func computeGlowScale(cellH: Double) -> Double {
        max(0.32, min(2.2, cellH / 19.0))
    }

    /// Synchronizes the GPU atlas texture for the given cell geometry and scale.
    /// Returns `true` if a bake occurred, or `false` (zero allocations) if cached.
    @discardableResult
    public func sync(
        cellW: Double,
        cellH: Double,
        dpr: Double,
        fontSize: Double,
        glowScale: Double
    ) -> Bool {
        let safeCellW = max(2.0, cellW)
        let safeCellH = max(2.0, cellH)
        let safeDpr = max(1.0, dpr)
        let safeFontSize = max(5.5, fontSize)
        let safeGlowScale = max(0.25, glowScale)

        let key = ConfigKey(
            cellW100: Int((safeCellW * 100.0).rounded()),
            cellH100: Int((safeCellH * 100.0).rounded()),
            dpr100: Int((safeDpr * 100.0).rounded()),
            fontSize100: Int((safeFontSize * 100.0).rounded()),
            glowScale20: Int((safeGlowScale * 20.0).rounded())
        )
        if key == configKey, texture != nil {
            return false
        }

        let (packed, newMetrics) = Self.bakePixels(
            cellW: safeCellW,
            cellH: safeCellH,
            dpr: safeDpr,
            fontSize: safeFontSize,
            glowScale: safeGlowScale
        )

        // Always allocate a fresh MTLTexture on rebake so up to 2 in-flight GPU frames
        // still sampling the prior atlas texture never observe torn glyphs mid-read.
        let desc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .rgba8Unorm,
            width: newMetrics.atlasW,
            height: newMetrics.atlasH,
            mipmapped: false
        )
        desc.usage = [.shaderRead]
        desc.storageMode = .shared
        let freshTexture = device.makeTexture(descriptor: desc)
        freshTexture?.label = "TerrapinGlyphAtlas"

        if let tex = freshTexture {
            packed.withUnsafeBytes { rawBuf in
                if let base = rawBuf.baseAddress {
                    tex.replace(
                        region: MTLRegionMake2D(0, 0, newMetrics.atlasW, newMetrics.atlasH),
                        mipmapLevel: 0,
                        withBytes: base,
                        bytesPerRow: newMetrics.atlasW * 4
                    )
                }
            }
        }

        texture = freshTexture
        metrics = newMetrics
        configKey = key
        bakeCount += 1
        return true
    }

    public func invalidate() {
        configKey = nil
        texture = nil
    }

    /// Bakes the 16x6 printable ASCII 32..127 3-channel RGBA8 buffer on CPU.
    /// Exposed as internal/public for deterministic pixel-level verification in unit tests.
    public static func bakePixels(
        cellW: Double,
        cellH: Double,
        dpr: Double,
        fontSize: Double,
        glowScale: Double
    ) -> (rgba: [UInt8], metrics: Metrics) {
        var m = Metrics()
        let padCss = max(6.0, min(22.0, ceil(15.0 * glowScale * 1.1)))
        let slotPxW = min(192, max(8, Int(ceil((cellW + padCss * 2.0) * dpr))))
        let slotPxH = min(192, max(8, Int(ceil((cellH + padCss * 2.0) * dpr))))

        m.slotPxW = slotPxW
        m.slotPxH = slotPxH
        m.glyphDrawW = Float(Double(slotPxW) / dpr)
        m.glyphDrawH = Float(Double(slotPxH) / dpr)
        m.glyphHalfW = m.glyphDrawW * 0.5
        m.glyphHalfH = m.glyphDrawH * 0.5

        let availPadPx = max(
            2.0,
            min((Double(slotPxW) - cellW * dpr) * 0.5, (Double(slotPxH) - cellH * dpr) * 0.5)
        )
        let maxBlurPx = min(48.0, availPadPx * 0.95)
        let haloBlurPx = (min(maxBlurPx, 7.0 * glowScale * dpr) * 10.0).rounded() / 10.0
        let wideBlurPx = (min(maxBlurPx, 14.0 * glowScale * dpr) * 10.0).rounded() / 10.0
        m.haloBlurPx = haloBlurPx
        m.wideBlurPx = wideBlurPx

        let atlasW = atlasCols * slotPxW
        let atlasH = atlasRows * slotPxH
        m.atlasW = atlasW
        m.atlasH = atlasH

        var packed = [UInt8](repeating: 0, count: atlasW * atlasH * 4)
        // Initialize alpha channel to 255 across the entire atlas
        let totalPixels = atlasW * atlasH
        packed.withUnsafeMutableBufferPointer { dst in
            var i = 3
            while i < totalPixels * 4 {
                dst[i] = 255
                i += 4
            }
        }

        // Slot 0 (ASCII 32): solid white tile (R=255, G=0, B=0, A=255)
        for y in 0..<slotPxH {
            let rowStart = y * atlasW * 4
            for x in 0..<slotPxW {
                let idx = rowStart + x * 4
                packed[idx] = 255
                packed[idx + 1] = 0
                packed[idx + 2] = 0
                packed[idx + 3] = 255
            }
        }

        let pxFontSize = CGFloat(fontSize * dpr)
        let ctFont = makeMonospaceFont(size: pxFontSize)
        let ascent = CTFontGetAscent(ctFont)
        let descent = CTFontGetDescent(ctFont)
        // Center em box vertically inside slotPxH matching Canvas2D textBaseline = 'middle'
        let baselineY = (CGFloat(slotPxH) - (ascent - descent)) * 0.5

        let slotPixels = slotPxW * slotPxH
        var crispBuf = [UInt8](repeating: 0, count: slotPixels)
        var haloBuf = [UInt8](repeating: 0, count: slotPixels)
        var wideBuf = [UInt8](repeating: 0, count: slotPixels)
        var pingBuf = [UInt8](repeating: 0, count: slotPixels)
        var pongBuf = [UInt8](repeating: 0, count: slotPixels)

        let haloKernel = gaussianBoxKernel(blurPx: haloBlurPx)
        let wideKernel = gaussianBoxKernel(blurPx: wideBlurPx)
        let maxKernel = max(haloKernel, wideKernel)

        // Query temporary workspace size once for vImageBoxConvolve_Planar8
        var tempWorkspaceSize = 0
        if maxKernel >= 3 {
            crispBuf.withUnsafeMutableBytes { srcPtr in
                pingBuf.withUnsafeMutableBytes { dstPtr in
                    var srcV = vImage_Buffer(
                        data: srcPtr.baseAddress,
                        height: vImagePixelCount(slotPxH),
                        width: vImagePixelCount(slotPxW),
                        rowBytes: slotPxW
                    )
                    var dstV = vImage_Buffer(
                        data: dstPtr.baseAddress,
                        height: vImagePixelCount(slotPxH),
                        width: vImagePixelCount(slotPxW),
                        rowBytes: slotPxW
                    )
                    let needed = vImageBoxConvolve_Planar8(
                        &srcV,
                        &dstV,
                        nil,
                        0,
                        0,
                        UInt32(maxKernel),
                        UInt32(maxKernel),
                        0,
                        vImage_Flags(kvImageBackgroundColorFill | kvImageGetTempBufferSize)
                    )
                    if needed > 0 {
                        tempWorkspaceSize = Int(needed)
                    }
                }
            }
        }
        var vImageTemp = [UInt8](repeating: 0, count: max(1, tempWorkspaceSize))

        let colorSpace = CGColorSpaceCreateDeviceGray()
        let slotCenterPxX = Double(slotPxW) * 0.5
        let slotCenterPxY = Double(slotPxH) * 0.5
        var maxHalfPxX: Double = 0
        var maxHalfPxY: Double = 0
        var foundInk = false

        // Render printable ASCII 33..126 into slots 1..94
        for code in 33...126 {
            let slot = code - 32
            let sCol = slot % atlasCols
            let sRow = slot / atlasCols

            // Clear crisp single-slot buffer
            crispBuf.withUnsafeMutableBytes { ptr in
                if let base = ptr.baseAddress {
                    memset(base, 0, slotPixels)
                }
            }

            // Draw single CoreText glyph into grayscale CGContext (top-down row 0 = top of glyph)
            crispBuf.withUnsafeMutableBytes { ptr in
                guard let ctx = CGContext(
                    data: ptr.baseAddress,
                    width: slotPxW,
                    height: slotPxH,
                    bitsPerComponent: 8,
                    bytesPerRow: slotPxW,
                    space: colorSpace,
                    bitmapInfo: CGImageAlphaInfo.none.rawValue
                ) else { return }

                ctx.setAllowsAntialiasing(true)
                ctx.setShouldAntialias(true)
                ctx.setAllowsFontSmoothing(false)
                ctx.setAllowsFontSubpixelPositioning(true)
                ctx.setShouldSubpixelPositionFonts(true)
                ctx.setFillColor(gray: 1.0, alpha: 1.0)

                var uniChar = UniChar(code)
                var glyph: CGGlyph = 0
                if CTFontGetGlyphsForCharacters(ctFont, &uniChar, &glyph, 1) {
                    var advance = CGSize.zero
                    let advW = CTFontGetAdvancesForGlyphs(ctFont, .horizontal, &glyph, &advance, 1)
                    var pos = CGPoint(x: (CGFloat(slotPxW) - advW) * 0.5, y: baselineY)
                    CTFontDrawGlyphs(ctFont, &glyph, &pos, 1, ctx)
                }
            }

            // Measure tight ink bounds across all printable glyphs (matching webgl-renderer.ts)
            for ly in 0..<slotPxH {
                let rowBase = ly * slotPxW
                var rowHasInk = false
                for lx in 0..<slotPxW {
                    if crispBuf[rowBase + lx] > 0 {
                        rowHasInk = true
                        let dx = max(slotCenterPxX - Double(lx), Double(lx + 1) - slotCenterPxX)
                        if dx > maxHalfPxX { maxHalfPxX = dx }
                    }
                }
                if rowHasInk {
                    foundInk = true
                    let dy = max(slotCenterPxY - Double(ly), Double(ly + 1) - slotCenterPxY)
                    if dy > maxHalfPxY { maxHalfPxY = dy }
                }
            }

            // Generate G (7px halo) & B (14px wide bloom) via 3-pass vImage box blur (Gaussian)
            gaussianBlurPlanar8(
                src: &crispBuf,
                dst: &haloBuf,
                ping: &pingBuf,
                pong: &pongBuf,
                temp: &vImageTemp,
                width: slotPxW,
                height: slotPxH,
                kernel: haloKernel
            )
            gaussianBlurPlanar8(
                src: &crispBuf,
                dst: &wideBuf,
                ping: &pingBuf,
                pong: &pongBuf,
                temp: &vImageTemp,
                width: slotPxW,
                height: slotPxH,
                kernel: wideKernel
            )

            // Pack R (crisp), G (halo composite), B (wide composite), A (255) into atlas tile
            let tileX = sCol * slotPxW
            let tileY = sRow * slotPxH
            for ly in 0..<slotPxH {
                let srcRow = ly * slotPxW
                let dstRow = ((tileY + ly) * atlasW + tileX) * 4
                for lx in 0..<slotPxW {
                    let sIdx = srcRow + lx
                    let c = Int(crispBuf[sIdx])
                    let gBlur = Int(haloBuf[sIdx])
                    let bBlur = Int(wideBuf[sIdx])
                    // Match Canvas2D white fillText composited over white shadowBlur
                    let gOut = min(255, c + gBlur - (c * gBlur) / 255)
                    let bOut = min(255, c + bBlur - (c * bBlur) / 255)
                    let dIdx = dstRow + lx * 4
                    packed[dIdx] = UInt8(c)
                    packed[dIdx + 1] = UInt8(gOut)
                    packed[dIdx + 2] = UInt8(bOut)
                    packed[dIdx + 3] = 255
                }
            }
        }

        // Compute exact symmetric integer pixel inset for glow-0 tight quads
        if !foundInk {
            maxHalfPxX = min(slotCenterPxX, cellW * dpr * 0.5 + 1.0)
            maxHalfPxY = min(slotCenterPxY, cellH * dpr * 0.5 + 1.0)
        }
        let rawInsetX = max(0, Int(floor(slotCenterPxX - maxHalfPxX)) - 1)
        let rawInsetY = max(0, Int(floor(slotCenterPxY - maxHalfPxY)) - 1)
        let tightInsetPxX = min(rawInsetX, max(0, (slotPxW - 2) >> 1))
        let tightInsetPxY = min(rawInsetY, max(0, (slotPxH - 2) >> 1))
        let tightPxW = slotPxW - 2 * tightInsetPxX
        let tightPxH = slotPxH - 2 * tightInsetPxY
        m.tightDrawW = Float(Double(tightPxW) / dpr)
        m.tightDrawH = Float(Double(tightPxH) / dpr)
        m.tightHalfW = m.tightDrawW * 0.5
        m.tightHalfH = m.tightDrawH * 0.5
        m.tightInsetUniformX = tightInsetPxX > 0 ? Float(tightInsetPxX) : 0.5
        m.tightInsetUniformY = tightInsetPxY > 0 ? Float(tightInsetPxY) : 0.5

        return (packed, m)
    }

    /// Odd box-filter kernel width whose 3-pass convolution approximates Gaussian sigma = blurPx / 2.
    private static func gaussianBoxKernel(blurPx: Double) -> Int {
        guard blurPx > 0.5 else { return 1 }
        let sigma = blurPx * 0.5
        // W3C SVG feGaussianBlur 3-pass box approximation: d = floor(sigma * 3 * sqrt(2*pi) / 4 + 0.5)
        var k = Int(floor(sigma * 1.8799712059732503 + 0.5))
        if k < 3 { k = 3 }
        if (k & 1) == 0 { k += 1 }
        return min(k, 99)
    }

    private static func gaussianBlurPlanar8(
        src: inout [UInt8],
        dst: inout [UInt8],
        ping: inout [UInt8],
        pong: inout [UInt8],
        temp: inout [UInt8],
        width: Int,
        height: Int,
        kernel: Int
    ) {
        if kernel < 3 {
            dst.withUnsafeMutableBytes { dstPtr in
                src.withUnsafeBytes { srcPtr in
                    if let d = dstPtr.baseAddress, let s = srcPtr.baseAddress {
                        memcpy(d, s, width * height)
                    }
                }
            }
            return
        }

        let k = UInt32(kernel)
        let flags = vImage_Flags(kvImageBackgroundColorFill)
        let h = vImagePixelCount(height)
        let w = vImagePixelCount(width)

        temp.withUnsafeMutableBytes { tmpPtr in
            let tempBase = tmpPtr.baseAddress
            // Pass 1: src -> ping
            src.withUnsafeMutableBytes { sPtr in
                ping.withUnsafeMutableBytes { pPtr in
                    var sBuf = vImage_Buffer(data: sPtr.baseAddress, height: h, width: w, rowBytes: width)
                    var pBuf = vImage_Buffer(data: pPtr.baseAddress, height: h, width: w, rowBytes: width)
                    vImageBoxConvolve_Planar8(&sBuf, &pBuf, tempBase, 0, 0, k, k, 0, flags)
                }
            }
            // Pass 2: ping -> pong
            ping.withUnsafeMutableBytes { pPtr in
                pong.withUnsafeMutableBytes { qPtr in
                    var pBuf = vImage_Buffer(data: pPtr.baseAddress, height: h, width: w, rowBytes: width)
                    var qBuf = vImage_Buffer(data: qPtr.baseAddress, height: h, width: w, rowBytes: width)
                    vImageBoxConvolve_Planar8(&pBuf, &qBuf, tempBase, 0, 0, k, k, 0, flags)
                }
            }
            // Pass 3: pong -> dst
            pong.withUnsafeMutableBytes { qPtr in
                dst.withUnsafeMutableBytes { dPtr in
                    var qBuf = vImage_Buffer(data: qPtr.baseAddress, height: h, width: w, rowBytes: width)
                    var dBuf = vImage_Buffer(data: dPtr.baseAddress, height: h, width: w, rowBytes: width)
                    vImageBoxConvolve_Planar8(&qBuf, &dBuf, tempBase, 0, 0, k, k, 0, flags)
                }
            }
        }
    }
}
