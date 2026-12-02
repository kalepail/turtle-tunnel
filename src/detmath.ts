// =============================================================================
// TERRAPIN TUNNEL — DETERMINISTIC IEEE-754 BINARY64 MATH KERNEL
//
// Pure IEEE-754 binary64 arithmetic (+, -, *, /, floor, sqrt) implementing
// fdlibm-style sin, cos, atan2, hypot, and fixed-timestep damping constants.
// Guarantees BIT-IDENTICAL results across V8 (Chrome/Node/Cloudflare workerd),
// JavaScriptCore (Safari/WebKit), and Apple Swift (arm64/x86_64 -Onone & -O).
// =============================================================================

export const DET_PI = 3.141592653589793; // 0x400921fb54442d18
export const DET_HALF_PI = 1.5707963267948966; // 0x3ff921fb54442d18
export const DET_TWO_PI = 6.283185307179586; // 0x401921fb54442d18

// Exact IEEE-754 constants for fixed-dt (1/60) damping & pointer bank smoothing
export const DAMP_NORMAL_FIXED = 0.7943282347242815; // 0x3fe96b230bcdc434 = 0.000001 ** (1/60)
export const DAMP_GLACIAL_FIXED = 0.8810140479978791; // 0x3fec31445f6ef579 = 0.0005 ** (1/60)
export const DAMP_SKY_FIXED = 0.8576958985908941; // 0x3feb723eab4b8f23 = 0.0001 ** (1/60)
export const BANK_ALPHA_FIXED = 0.2340716616353513; // 0x3fcdf60f69d27588 = 1 - exp(-16/60)

// Cody-Waite pi/2 split (exact binary64 constants, accurate to 53 bits for |x| < 1e7)
const INV_PIO2 = 0.6366197723675814; // 0x3fe45f306dc9c883
const PIO2_1 = 1.5707963267341256; // 0x3ff921fb54400000
const PIO2_2 = 6.077100506506192e-11; // 0x3dd0b4611a600000
const PIO2_3 = 2.0222662487959506e-21; // 0x3ba3198a2e037073

// fdlibm __kernel_sin constants (Sun Microsystems / IEEE 754)
const S1 = -1.6666666666666632e-1; // 0xbfc5555555555549
const S2 = 8.33333333332249e-3; // 0x3f8111111110f8a6
const S3 = -1.984126982985795e-4; // 0xbf2a01a019c161d5
const S4 = 2.7557313707070068e-6; // 0x3ec71de357b1fe7d
const S5 = -2.5050760253406863e-8; // 0xbe5ae5e68a2b9ceb
const S6 = 1.58969099521155e-10; // 0x3de5d93a5acfd57c

// fdlibm __kernel_cos constants
const C1 = 4.16666666666666e-2; // 0x3fa555555555554c
const C2 = -1.388888888887411e-3; // 0xbf56c16c16c15177
const C3 = 2.480158728947673e-5; // 0x3efa01a019cb1590
const C4 = -2.7557314351390663e-7; // 0xbe927e4f809c52ad
const C5 = 2.087572321298175e-9; // 0x3e21ee9ebdb4b1c4
const C6 = -1.1359647557788195e-11; // 0xbda8fae9be8838d4

// fdlibm atan constants (4-interval reduction)
const ATAN_HI_0 = 0.0;
const ATAN_HI_1 = 0.4636476090008061; // atan(0.5)  0x3fddac670561bb4f
const ATAN_HI_2 = 0.7853981633974483; // atan(1.0)  0x3fe921fb54442d18
const ATAN_HI_3 = 0.982793723247329; // atan(1.5)  0x3fef730bd281f69b
const ATAN_HI_4 = 1.5707963267948966; // atan(inf)  0x3ff921fb54442d18

const ATAN_LO_0 = 0.0;
const ATAN_LO_1 = 2.2698777452961687e-17; // 0x3c7a2b7f222f65e2
const ATAN_LO_2 = 3.061616997868383e-17; // 0x3c81a62633145c07
const ATAN_LO_3 = 1.3903311031230998e-17; // 0x3c7007887af0cbbd
const ATAN_LO_4 = 6.123233995736766e-17; // 0x3c91a62633145c07

const AT0 = 0.3333333333333293; // 0x3fd555555555550d
const AT1 = -0.19999999999876483; // 0xbfc999999998ebc4
const AT2 = 0.14285714272503466; // 0x3fc24924920083ff
const AT3 = -0.11111110405462356; // 0xbfbc71c6fe231671
const AT4 = 0.09090887133436507; // 0x3fb745cdc54c206e
const AT5 = -0.0769187620504483; // 0xbfb3b0f2af749a6d
const AT6 = 0.06661073137387531; // 0x3fb10d66a0d03d51
const AT7 = -0.058335701337905735; // 0xbfadde2d52defd9a
const AT8 = 0.049768779946159324; // 0x3fa97b4b24760deb
const AT9 = -0.036531572744216916; // 0xbfa2b4442c6a6c2f
const AT10 = 0.016285820115365782; // 0x3f90ad3ae322da11

function kernelSin(x: number): number {
  const z = x * x;
  const v = z * x;
  const r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
  return x + v * (S1 + z * r);
}

function kernelCos(x: number): number {
  const z = x * x;
  const r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
  const hz = 0.5 * z;
  const w = 1.0 - hz;
  return w + ((1.0 - w) - hz) + z * r;
}

export function detSin(x: number): number {
  if (!Number.isFinite(x)) return Number.NaN;
  if (x === 0) return x;
  const k = Math.floor(x * INV_PIO2 + 0.5);
  const r = ((x - k * PIO2_1) - k * PIO2_2) - k * PIO2_3;
  const q = ((k % 4) + 4) % 4;
  if (q === 0) return kernelSin(r);
  if (q === 1) return kernelCos(r);
  if (q === 2) return -kernelSin(r);
  return -kernelCos(r);
}

export function detCos(x: number): number {
  if (!Number.isFinite(x)) return Number.NaN;
  if (x === 0) return 1.0;
  const k = Math.floor(x * INV_PIO2 + 0.5);
  const r = ((x - k * PIO2_1) - k * PIO2_2) - k * PIO2_3;
  const q = ((k % 4) + 4) % 4;
  if (q === 0) return kernelCos(r);
  if (q === 1) return -kernelSin(r);
  if (q === 2) return -kernelCos(r);
  return kernelSin(r);
}

function detAtanNonNeg(x: number): number {
  if (x === 0) return 0.0;
  if (x > 1.0e16) return ATAN_HI_4 + ATAN_LO_4;

  let id = 0;
  let xr = x;
  if (x < 0.4375) {
    // < 7/16
    id = 0;
    if (x < 1.0e-8) return x;
  } else if (x < 0.6875) {
    // [7/16, 11/16)
    id = 1;
    xr = (2.0 * x - 1.0) / (2.0 + x);
  } else if (x < 1.1875) {
    // [11/16, 19/16)
    id = 2;
    xr = (x - 1.0) / (x + 1.0);
  } else if (x < 2.4375) {
    // [19/16, 39/16)
    id = 3;
    xr = (x - 1.5) / (1.0 + 1.5 * x);
  } else {
    // >= 39/16
    id = 4;
    xr = -1.0 / x;
  }

  const z = xr * xr;
  const w = z * z;
  const s1 = z * (AT0 + w * (AT2 + w * (AT4 + w * (AT6 + w * (AT8 + w * AT10)))));
  const s2 = w * (AT1 + w * (AT3 + w * (AT5 + w * (AT7 + w * AT9))));
  const poly = xr * (s1 + s2);

  if (id === 0) return xr - poly;
  let hi = ATAN_HI_0;
  let lo = ATAN_LO_0;
  if (id === 1) {
    hi = ATAN_HI_1;
    lo = ATAN_LO_1;
  } else if (id === 2) {
    hi = ATAN_HI_2;
    lo = ATAN_LO_2;
  } else if (id === 3) {
    hi = ATAN_HI_3;
    lo = ATAN_LO_3;
  } else {
    hi = ATAN_HI_4;
    lo = ATAN_LO_4;
  }
  return hi - ((poly - lo) - xr);
}

export function detAtan2(y: number, x: number): number {
  if (Number.isNaN(y) || Number.isNaN(x)) return Number.NaN;
  if (x === 0) {
    if (y > 0) return DET_HALF_PI;
    if (y < 0) return -DET_HALF_PI;
    return 0.0;
  }
  if (y === 0) {
    return x < 0 ? DET_PI : 0.0;
  }
  const ax = x < 0 ? -x : x;
  const ay = y < 0 ? -y : y;
  let base: number;
  if (ay <= ax) {
    base = detAtanNonNeg(ay / ax);
  } else {
    base = DET_HALF_PI - detAtanNonNeg(ax / ay);
  }
  if (x < 0) {
    base = DET_PI - base;
  }
  return y < 0 ? -base : base;
}

export function detHypot(a: number, b: number): number {
  return Math.sqrt(a * a + b * b);
}
