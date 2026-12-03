// =============================================================================
// TERRAPIN TUNNEL — DETERMINISTIC REPLAY RECORDER, CODEC & VERIFIER
// Pure ES module (zero DOM). Runs identically in Browser, Node, and Cloudflare Workers.
// =============================================================================

import {
  FIXED_DT,
  SIM_VERSION,
  STATES,
  TerrapinSim,
  normalizeSeedLabel,
} from './game-core.ts';
import type { SimInput } from './types.ts';

export const REPLAY_PROTO_VERSION = 2;
export const MAX_REPLAY_TICKS = 24_000;
export const POINTER_QUANT_SCALE = 256;
export const POINTER_QUANT_MAX = 16_383; // 63.99609375 cells (exact binary64 with /256)
export const MAX_RAW_REPLAY_BYTES = 192 * 1024;
export const MAX_WIRE_BODY_BYTES = 128 * 1024;

export type ReplayEncoding = 'tt1' | 'tt1+deflate-raw';
export type ReplayEndKind = 'CRASH' | 'SUMMIT';

export interface CanonicalTickArrays {
  ticks: number;
  flags: Uint8Array;
  qx: Uint16Array;
  qy: Uint16Array;
}

export interface ReplayEnvelopeV2 {
  v: 2;
  runId: string;
  name: string;
  seed: string;
  simV: number;
  ticks: number;
  score: number;
  depth: number;
  end: ReplayEndKind;
  enc: ReplayEncoding;
  inputs: string; // standard base64
  client: string;
  playedAt: number;
}

export interface ReplayVerificationResult {
  ok: true;
  score: number;
  depth: number;
  end: ReplayEndKind;
  ticks: number;
  seed: string;
  proofDigest: string;
}

export interface ReplayVerificationError {
  ok: false;
  code:
    | 'invalid_encoding'
    | 'invalid_ticks'
    | 'payload_too_large'
    | 'replay_truncated'
    | 'replay_trailing'
    | 'replay_mismatch'
    | 'zero_score';
  message: string;
  serverScore?: number;
  serverDepth?: number;
  serverEnd?: ReplayEndKind;
}

const FLAG_LEFT = 0x01;
const FLAG_RIGHT = 0x02;
const FLAG_UP = 0x04;
const FLAG_DOWN = 0x08;
const FLAG_POINTER = 0x10;
const FLAG_HAS_RUNLEN = 0x20;
const FLAG_RESERVED_MASK = 0xc0;

export function quantizeCoord(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const q = Math.floor(v * POINTER_QUANT_SCALE + 0.5);
  if (q < 0) return 0;
  if (q > POINTER_QUANT_MAX) return POINTER_QUANT_MAX;
  return q;
}

export function canonicalizeInput(
  raw: SimInput,
  out: SimInput = {},
): { input: SimInput; flags: number; qx: number; qy: number } {
  if (raw.pointerActive) {
    const qx = quantizeCoord(raw.pointerTargetX ?? 0);
    const qy = quantizeCoord(raw.pointerTargetY ?? 0);
    out.left = false;
    out.right = false;
    out.up = false;
    out.down = false;
    out.pointerActive = true;
    out.pointerTargetX = qx / POINTER_QUANT_SCALE;
    out.pointerTargetY = qy / POINTER_QUANT_SCALE;
    return { input: out, flags: FLAG_POINTER, qx, qy };
  }
  const l = Boolean(raw.left);
  const r = Boolean(raw.right);
  const u = Boolean(raw.up);
  const d = Boolean(raw.down);
  const left = l && !r;
  const right = r && !l;
  const up = u && !d;
  const down = d && !u;
  const flags =
    (left ? FLAG_LEFT : 0) |
    (right ? FLAG_RIGHT : 0) |
    (up ? FLAG_UP : 0) |
    (down ? FLAG_DOWN : 0);
  out.left = left;
  out.right = right;
  out.up = up;
  out.down = down;
  out.pointerActive = false;
  out.pointerTargetX = undefined;
  out.pointerTargetY = undefined;
  return { input: out, flags, qx: 0, qy: 0 };
}

export class RunRecorder {
  runId: string = '';
  seed: string = 'TERRAPIN-01';
  simV: number = SIM_VERSION;
  active: boolean = false;
  overflowed: boolean = false;
  ticks: number = 0;

  private readonly flagsBuf = new Uint8Array(MAX_REPLAY_TICKS);
  private readonly qxBuf = new Uint16Array(MAX_REPLAY_TICKS);
  private readonly qyBuf = new Uint16Array(MAX_REPLAY_TICKS);
  private readonly scratchInput: SimInput = {};

  start(seed: string, runId?: string): void {
    this.runId = runId || generateRunId();
    this.seed = normalizeSeedLabel(seed);
    this.simV = SIM_VERSION;
    this.active = true;
    this.overflowed = false;
    this.ticks = 0;
  }

  abort(): void {
    this.active = false;
    this.ticks = 0;
  }

  /**
   * Canonicalize input BEFORE stepping TerrapinSim so live gameplay and replay
   * consume exact bit-identical inputs. Records the tick if active.
   */
  captureAndCanonicalize(raw: SimInput): SimInput {
    const res = canonicalizeInput(raw, this.scratchInput);
    if (this.active) {
      if (this.ticks < MAX_REPLAY_TICKS) {
        const idx = this.ticks++;
        this.flagsBuf[idx] = res.flags;
        this.qxBuf[idx] = res.qx;
        this.qyBuf[idx] = res.qy;
      } else {
        this.overflowed = true;
        this.active = false;
      }
    }
    return res.input;
  }

  snapshot(): CanonicalTickArrays | null {
    if (this.overflowed || this.ticks <= 0) return null;
    return {
      ticks: this.ticks,
      flags: this.flagsBuf.slice(0, this.ticks),
      qx: this.qxBuf.slice(0, this.ticks),
      qy: this.qyBuf.slice(0, this.ticks),
    };
  }
}

export function generateRunId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function isValidRunId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/.test(id);
}

// =============================================================================
// BINARY ENCODING (tt1: RLE + ZIGZAG-VARINT DELTA)
// =============================================================================

function writeVarUint(out: number[], value: number): void {
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function writeZigZag(out: number[], delta: number): void {
  const zz = ((delta << 1) ^ (delta >> 31)) >>> 0;
  writeVarUint(out, zz);
}

export function encodeReplayTT1(data: CanonicalTickArrays): Uint8Array {
  const { ticks, flags, qx, qy } = data;
  const out: number[] = [];
  let prevQx = 0;
  let prevQy = 0;
  let i = 0;

  while (i < ticks) {
    const f = flags[i];
    const isPtr = (f & FLAG_POINTER) !== 0;
    const x = isPtr ? qx[i] : 0;
    const y = isPtr ? qy[i] : 0;
    let runLen = 1;
    while (i + runLen < ticks) {
      if (flags[i + runLen] !== f) break;
      if (isPtr && (qx[i + runLen] !== x || qy[i + runLen] !== y)) break;
      runLen++;
    }
    const hdr = f | (runLen > 1 ? FLAG_HAS_RUNLEN : 0);
    out.push(hdr);
    if (runLen > 1) {
      writeVarUint(out, runLen);
    }
    if (isPtr) {
      writeZigZag(out, x - prevQx);
      writeZigZag(out, y - prevQy);
      prevQx = x;
      prevQy = y;
    }
    i += runLen;
  }

  return new Uint8Array(out);
}

export type ReplayDecodeErrorReason =
  | 'invalid_base64'
  | 'unsupported_encoding'
  | 'inflate_unavailable'
  | 'inflate_too_large'
  | 'inflate_failed'
  | 'raw_too_large'
  | 'invalid_expected_ticks'
  | 'empty_or_oversized_raw'
  | 'reserved_flag_bits'
  | 'pointer_with_key_bits'
  | 'opposing_key_axes'
  | 'invalid_run_length'
  | 'tick_overflow'
  | 'truncated_pointer_varint'
  | 'pointer_coord_oob'
  | 'tick_underflow';

export type ReplayDecodeResult =
  | { ok: true; data: CanonicalTickArrays }
  | { ok: false; reason: ReplayDecodeErrorReason };

export function decodeReplayTT1Detailed(
  bytes: Uint8Array,
  expectedTicks: number,
): ReplayDecodeResult {
  if (
    !Number.isInteger(expectedTicks) ||
    expectedTicks < 1 ||
    expectedTicks > MAX_REPLAY_TICKS
  ) {
    return { ok: false, reason: 'invalid_expected_ticks' };
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_RAW_REPLAY_BYTES) {
    return { ok: false, reason: 'empty_or_oversized_raw' };
  }

  const flags = new Uint8Array(expectedTicks);
  const qx = new Uint16Array(expectedTicks);
  const qy = new Uint16Array(expectedTicks);

  let pos = 0;
  let tick = 0;
  let prevQx = 0;
  let prevQy = 0;

  const readVarUint = (): number => {
    let result = 0;
    let shift = 0;
    while (pos < bytes.byteLength) {
      const b = bytes[pos++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
      if (shift > 28) return -1;
    }
    return -1;
  };

  while (pos < bytes.byteLength) {
    const hdr = bytes[pos++];
    if ((hdr & FLAG_RESERVED_MASK) !== 0) return { ok: false, reason: 'reserved_flag_bits' };

    const f = hdr & 0x1f;
    const isPtr = (f & FLAG_POINTER) !== 0;
    if (isPtr) {
      // Canonical pointer frames must clear keyboard bits
      if ((f & 0x0f) !== 0) return { ok: false, reason: 'pointer_with_key_bits' };
    } else {
      // Canonical keyboard frames must cancel opposing axes
      if ((f & (FLAG_LEFT | FLAG_RIGHT)) === (FLAG_LEFT | FLAG_RIGHT)) {
        return { ok: false, reason: 'opposing_key_axes' };
      }
      if ((f & (FLAG_UP | FLAG_DOWN)) === (FLAG_UP | FLAG_DOWN)) {
        return { ok: false, reason: 'opposing_key_axes' };
      }
    }

    let runLen = 1;
    if ((hdr & FLAG_HAS_RUNLEN) !== 0) {
      runLen = readVarUint();
      if (runLen < 2) return { ok: false, reason: 'invalid_run_length' };
    }
    if (tick + runLen > expectedTicks) return { ok: false, reason: 'tick_overflow' };

    let x = 0;
    let y = 0;
    if (isPtr) {
      const zzX = readVarUint();
      const zzY = readVarUint();
      if (zzX < 0 || zzY < 0) return { ok: false, reason: 'truncated_pointer_varint' };
      const dx = (zzX >>> 1) ^ -(zzX & 1);
      const dy = (zzY >>> 1) ^ -(zzY & 1);
      x = prevQx + dx;
      y = prevQy + dy;
      if (x < 0 || x > POINTER_QUANT_MAX || y < 0 || y > POINTER_QUANT_MAX) {
        return { ok: false, reason: 'pointer_coord_oob' };
      }
      prevQx = x;
      prevQy = y;
    }

    for (let k = 0; k < runLen; k++) {
      flags[tick] = f;
      qx[tick] = x;
      qy[tick] = y;
      tick++;
    }
  }

  if (tick !== expectedTicks) return { ok: false, reason: 'tick_underflow' };
  return { ok: true, data: { ticks: expectedTicks, flags, qx, qy } };
}

export function decodeReplayTT1(
  bytes: Uint8Array,
  expectedTicks: number,
): CanonicalTickArrays | null {
  const res = decodeReplayTT1Detailed(bytes, expectedTicks);
  return res.ok ? res.data : null;
}

// =============================================================================
// DEFLATE-RAW & BASE64 HELPERS (Browser + Node + Cloudflare Workers)
// =============================================================================

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64ToBytes(b64: string, maxBytes = MAX_WIRE_BODY_BYTES): Uint8Array | null {
  if (typeof b64 !== 'string' || b64.length === 0) return null;
  if (b64.length > Math.ceil((maxBytes * 4) / 3) + 8) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  try {
    const binary = atob(b64);
    if (binary.length > maxBytes) return null;
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export async function compressDeflateRaw(raw: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    const writePromise = writer.write(copy).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

type DecompressResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: 'inflate_unavailable' | 'inflate_too_large' | 'inflate_failed' };

async function decompressDeflateRawDetailed(
  compressed: Uint8Array,
  maxBytes = MAX_RAW_REPLAY_BYTES,
): Promise<DecompressResult> {
  if (typeof DecompressionStream === 'undefined') {
    return { ok: false, reason: 'inflate_unavailable' };
  }
  try {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    const writePromise = writer.write(copy).then(() => writer.close()).catch(() => {});
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'inflate_too_large' };
        }
        chunks.push(value);
      }
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return { ok: true, bytes: out };
  } catch {
    return { ok: false, reason: 'inflate_failed' };
  }
}

export async function decompressDeflateRawBounded(
  compressed: Uint8Array,
  maxBytes = MAX_RAW_REPLAY_BYTES,
): Promise<Uint8Array | null> {
  const res = await decompressDeflateRawDetailed(compressed, maxBytes);
  return res.ok ? res.bytes : null;
}

export async function encodeReplayForWire(
  data: CanonicalTickArrays,
): Promise<{ enc: ReplayEncoding; inputs: string }> {
  const raw = encodeReplayTT1(data);
  const deflated = await compressDeflateRaw(raw);
  if (deflated && deflated.byteLength < raw.byteLength) {
    return { enc: 'tt1+deflate-raw', inputs: bytesToBase64(deflated) };
  }
  return { enc: 'tt1', inputs: bytesToBase64(raw) };
}

export async function decodeReplayFromWireDetailed(
  enc: ReplayEncoding,
  inputsB64: string,
  expectedTicks: number,
): Promise<ReplayDecodeResult> {
  const wireBytes = base64ToBytes(inputsB64, MAX_WIRE_BODY_BYTES);
  if (!wireBytes) return { ok: false, reason: 'invalid_base64' };
  let rawBytes: Uint8Array | null;
  if (enc === 'tt1+deflate-raw') {
    const inflated = await decompressDeflateRawDetailed(wireBytes, MAX_RAW_REPLAY_BYTES);
    if (!inflated.ok) return { ok: false, reason: inflated.reason };
    rawBytes = inflated.bytes;
  } else if (enc === 'tt1') {
    if (wireBytes.byteLength > MAX_RAW_REPLAY_BYTES) {
      return { ok: false, reason: 'raw_too_large' };
    }
    rawBytes = wireBytes;
  } else {
    return { ok: false, reason: 'unsupported_encoding' };
  }
  return decodeReplayTT1Detailed(rawBytes, expectedTicks);
}

export async function decodeReplayFromWire(
  enc: ReplayEncoding,
  inputsB64: string,
  expectedTicks: number,
): Promise<CanonicalTickArrays | null> {
  const res = await decodeReplayFromWireDetailed(enc, inputsB64, expectedTicks);
  return res.ok ? res.data : null;
}

// =============================================================================
// CRYPTOGRAPHIC DIGESTS (SHA-256)
// =============================================================================

async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Canonical encoding-independent proof digest.
 * Identical across RLE splits, compression levels, client platforms, initials, and runIds.
 */
export async function computeProofDigest(
  simV: number,
  seed: string,
  decoded: CanonicalTickArrays,
): Promise<string> {
  const headerStr = `tt-proof-v2\0${simV}\0${normalizeSeedLabel(seed)}\0${decoded.ticks}\0`;
  const headerBytes = new TextEncoder().encode(headerStr);
  let bodyLen = 0;
  for (let i = 0; i < decoded.ticks; i++) {
    bodyLen += (decoded.flags[i] & FLAG_POINTER) !== 0 ? 5 : 1;
  }
  const buf = new Uint8Array(headerBytes.byteLength + bodyLen);
  buf.set(headerBytes, 0);
  let p = headerBytes.byteLength;
  for (let i = 0; i < decoded.ticks; i++) {
    const f = decoded.flags[i];
    buf[p++] = f;
    if ((f & FLAG_POINTER) !== 0) {
      const x = decoded.qx[i];
      const y = decoded.qy[i];
      buf[p++] = x & 0xff;
      buf[p++] = (x >>> 8) & 0xff;
      buf[p++] = y & 0xff;
      buf[p++] = (y >>> 8) & 0xff;
    }
  }
  return sha256Hex(buf);
}

/**
 * Immutable submission envelope digest binding runId to exact claimed payload + submitted initials.
 * Computed BEFORE server profanity normalization so receipt verification matches even if name -> AAA.
 */
export async function computeRequestDigest(envelope: {
  runId: string;
  name: string;
  seed: string;
  simV: number;
  ticks: number;
  score: number;
  depth: number;
  end: ReplayEndKind;
  enc: ReplayEncoding;
  inputs: string;
}): Promise<string> {
  const canonical = [
    'tt-req-v2',
    envelope.runId,
    envelope.name,
    normalizeSeedLabel(envelope.seed),
    String(envelope.simV),
    String(envelope.ticks),
    String(envelope.score),
    String(envelope.depth),
    envelope.end,
    envelope.enc,
    envelope.inputs,
  ].join('|');
  return sha256Hex(new TextEncoder().encode(canonical));
}

// =============================================================================
// AUTHORITATIVE SERVER REPLAY VERIFIER
// =============================================================================

export async function verifyReplayRun(params: {
  seed: string;
  simV: number;
  ticks: number;
  claimedScore: number;
  claimedDepth: number;
  claimedEnd: ReplayEndKind;
  decoded: CanonicalTickArrays;
}): Promise<ReplayVerificationResult | ReplayVerificationError> {
  const { simV, ticks, claimedScore, claimedDepth, claimedEnd, decoded } = params;
  const seed = normalizeSeedLabel(params.seed);

  if (decoded.ticks !== ticks || ticks < 1 || ticks > MAX_REPLAY_TICKS) {
    return { ok: false, code: 'invalid_ticks', message: 'Invalid tick count' };
  }

  const proofDigest = await computeProofDigest(simV, seed, decoded);

  const sim = new TerrapinSim({
    seed,
    initialState: STATES.PLAYING,
    emitEvents: false,
    ignorePowerups: false,
  });

  const inp: SimInput = {};
  for (let i = 0; i < ticks; i++) {
    if (sim.state !== STATES.PLAYING) {
      return {
        ok: false,
        code: 'replay_trailing',
        message: `Run already terminated before tick ${i + 1}`,
      };
    }
    const f = decoded.flags[i];
    if ((f & FLAG_POINTER) !== 0) {
      inp.left = false;
      inp.right = false;
      inp.up = false;
      inp.down = false;
      inp.pointerActive = true;
      inp.pointerTargetX = decoded.qx[i] / POINTER_QUANT_SCALE;
      inp.pointerTargetY = decoded.qy[i] / POINTER_QUANT_SCALE;
    } else {
      inp.left = (f & FLAG_LEFT) !== 0;
      inp.right = (f & FLAG_RIGHT) !== 0;
      inp.up = (f & FLAG_UP) !== 0;
      inp.down = (f & FLAG_DOWN) !== 0;
      inp.pointerActive = false;
      inp.pointerTargetX = undefined;
      inp.pointerTargetY = undefined;
    }
    sim.step(FIXED_DT, inp);
  }

  if (sim.state === STATES.PLAYING) {
    return {
      ok: false,
      code: 'replay_truncated',
      message: 'Replay did not reach terminal state (CRASHING or FREE_SKY)',
    };
  }

  const serverEnd: ReplayEndKind = sim.state === STATES.FREE_SKY ? 'SUMMIT' : 'CRASH';
  const serverScore = Math.floor(sim.score);
  const serverDepth = Math.floor(sim.distance);

  if (serverScore < 1) {
    return {
      ok: false,
      code: 'zero_score',
      message: 'Verified run score must be positive',
      serverScore,
      serverDepth,
      serverEnd,
    };
  }

  if (
    serverScore !== claimedScore ||
    serverDepth !== claimedDepth ||
    serverEnd !== claimedEnd
  ) {
    return {
      ok: false,
      code: 'replay_mismatch',
      message: `Claimed (${claimedScore}/${claimedDepth}/${claimedEnd}) != verified (${serverScore}/${serverDepth}/${serverEnd})`,
      serverScore,
      serverDepth,
      serverEnd,
    };
  }

  return {
    ok: true,
    score: serverScore,
    depth: serverDepth,
    end: serverEnd,
    ticks,
    seed,
    proofDigest,
  };
}
