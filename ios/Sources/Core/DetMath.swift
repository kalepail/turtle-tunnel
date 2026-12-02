import Foundation

// =============================================================================
// TERRAPIN TUNNEL — DETERMINISTIC IEEE-754 BINARY64 MATH KERNEL
//
// Exact 1:1 mirror of src/detmath.ts using only IEEE-754 binary64
// (+, -, *, /, floor, sqrt). Guarantees BIT-IDENTICAL results across V8
// (Chrome/Node/Cloudflare workerd), JavaScriptCore (Safari/WebKit), and
// Apple Swift (arm64/x86_64 -Onone & -O).
// =============================================================================

public enum DetMath {
    public static let pi: Double = 3.141592653589793 // 0x400921fb54442d18
    public static let halfPi: Double = 1.5707963267948966 // 0x3ff921fb54442d18
    public static let twoPi: Double = 6.283185307179586 // 0x401921fb54442d18

    // Exact IEEE-754 constants for fixed-dt (1/60) damping & pointer bank smoothing
    public static let dampNormalFixed: Double = 0.7943282347242815 // 0x3fe96b230bcdc434
    public static let dampGlacialFixed: Double = 0.8810140479978791 // 0x3fec31445f6ef579
    public static let dampSkyFixed: Double = 0.8576958985908941 // 0x3feb723eab4b8f23
    public static let bankAlphaFixed: Double = 0.2340716616353513 // 0x3fcdf60f69d27588

    // Cody-Waite pi/2 split
    private static let invPio2: Double = 0.6366197723675814 // 0x3fe45f306dc9c883
    private static let pio2_1: Double = 1.5707963267341256 // 0x3ff921fb54400000
    private static let pio2_2: Double = 6.077100506506192e-11 // 0x3dd0b4611a600000
    private static let pio2_3: Double = 2.0222662487959506e-21 // 0x3ba3198a2e037073

    // fdlibm __kernel_sin constants
    private static let s1: Double = -1.6666666666666632e-1
    private static let s2: Double = 8.33333333332249e-3
    private static let s3: Double = -1.984126982985795e-4
    private static let s4: Double = 2.7557313707070068e-6
    private static let s5: Double = -2.5050760253406863e-8
    private static let s6: Double = 1.58969099521155e-10

    // fdlibm __kernel_cos constants
    private static let c1: Double = 4.16666666666666e-2
    private static let c2: Double = -1.388888888887411e-3
    private static let c3: Double = 2.480158728947673e-5
    private static let c4: Double = -2.7557314351390663e-7
    private static let c5: Double = 2.087572321298175e-9
    private static let c6: Double = -1.1359647557788195e-11

    // fdlibm atan constants
    private static let atanHi0: Double = 0.0
    private static let atanHi1: Double = 0.4636476090008061
    private static let atanHi2: Double = 0.7853981633974483
    private static let atanHi3: Double = 0.982793723247329
    private static let atanHi4: Double = 1.5707963267948966

    private static let atanLo0: Double = 0.0
    private static let atanLo1: Double = 2.2698777452961687e-17
    private static let atanLo2: Double = 3.061616997868383e-17
    private static let atanLo3: Double = 1.3903311031230998e-17
    private static let atanLo4: Double = 6.123233995736766e-17

    private static let at0: Double = 0.3333333333333293
    private static let at1: Double = -0.19999999999876483
    private static let at2: Double = 0.14285714272503466
    private static let at3: Double = -0.11111110405462356
    private static let at4: Double = 0.09090887133436507
    private static let at5: Double = -0.0769187620504483
    private static let at6: Double = 0.06661073137387531
    private static let at7: Double = -0.058335701337905735
    private static let at8: Double = 0.049768779946159324
    private static let at9: Double = -0.036531572744216916
    private static let at10: Double = 0.016285820115365782

    @inline(__always)
    private static func kernelSin(_ x: Double) -> Double {
        let z = x * x
        let v = z * x
        let r = s2 + z * (s3 + z * (s4 + z * (s5 + z * s6)))
        return x + v * (s1 + z * r)
    }

    @inline(__always)
    private static func kernelCos(_ x: Double) -> Double {
        let z = x * x
        let r = z * (c1 + z * (c2 + z * (c3 + z * (c4 + z * (c5 + z * c6)))))
        let hz = 0.5 * z
        let w = 1.0 - hz
        return w + ((1.0 - w) - hz) + z * r
    }

    @inline(__always)
    public static func sin(_ x: Double) -> Double {
        if !x.isFinite { return .nan }
        if x == 0.0 { return x }
        let k = floor(x * invPio2 + 0.5)
        let r = ((x - k * pio2_1) - k * pio2_2) - k * pio2_3
        let ki = Int64(k)
        let q = ((ki % 4) + 4) % 4
        if q == 0 { return kernelSin(r) }
        if q == 1 { return kernelCos(r) }
        if q == 2 { return -kernelSin(r) }
        return -kernelCos(r)
    }

    @inline(__always)
    public static func cos(_ x: Double) -> Double {
        if !x.isFinite { return .nan }
        if x == 0.0 { return 1.0 }
        let k = floor(x * invPio2 + 0.5)
        let r = ((x - k * pio2_1) - k * pio2_2) - k * pio2_3
        let ki = Int64(k)
        let q = ((ki % 4) + 4) % 4
        if q == 0 { return kernelCos(r) }
        if q == 1 { return -kernelSin(r) }
        if q == 2 { return -kernelCos(r) }
        return kernelSin(r)
    }

    private static func atanNonNeg(_ x: Double) -> Double {
        if x == 0.0 { return 0.0 }
        if x > 1.0e16 { return atanHi4 + atanLo4 }

        var id = 0
        var xr = x
        if x < 0.4375 {
            id = 0
            if x < 1.0e-8 { return x }
        } else if x < 0.6875 {
            id = 1
            xr = (2.0 * x - 1.0) / (2.0 + x)
        } else if x < 1.1875 {
            id = 2
            xr = (x - 1.0) / (x + 1.0)
        } else if x < 2.4375 {
            id = 3
            xr = (x - 1.5) / (1.0 + 1.5 * x)
        } else {
            id = 4
            xr = -1.0 / x
        }

        let z = xr * xr
        let w = z * z
        let s1 = z * (at0 + w * (at2 + w * (at4 + w * (at6 + w * (at8 + w * at10)))))
        let s2 = w * (at1 + w * (at3 + w * (at5 + w * (at7 + w * at9))))
        let poly = xr * (s1 + s2)

        if id == 0 { return xr - poly }
        let hi: Double
        let lo: Double
        if id == 1 {
            hi = atanHi1; lo = atanLo1
        } else if id == 2 {
            hi = atanHi2; lo = atanLo2
        } else if id == 3 {
            hi = atanHi3; lo = atanLo3
        } else {
            hi = atanHi4; lo = atanLo4
        }
        return hi - ((poly - lo) - xr)
    }

    @inline(__always)
    public static func atan2(_ y: Double, _ x: Double) -> Double {
        if y.isNaN || x.isNaN { return .nan }
        if x == 0.0 {
            if y > 0.0 { return halfPi }
            if y < 0.0 { return -halfPi }
            return 0.0
        }
        if y == 0.0 {
            return x < 0.0 ? pi : 0.0
        }
        let ax = x < 0.0 ? -x : x
        let ay = y < 0.0 ? -y : y
        var base: Double
        if ay <= ax {
            base = atanNonNeg(ay / ax)
        } else {
            base = halfPi - atanNonNeg(ax / ay)
        }
        if x < 0.0 {
            base = pi - base
        }
        return y < 0.0 ? -base : base
    }

    @inline(__always)
    public static func hypot(_ a: Double, _ b: Double) -> Double {
        return Foundation.sqrt(a * a + b * b)
    }
}
