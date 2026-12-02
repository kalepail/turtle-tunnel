// =============================================================================
// TERRAPIN TUNNEL — DETERMINISTIC SEEDED CORE SIMULATION
// Pure ES module (zero DOM / Canvas / Audio). Runs identically in Browser & Node.
// =============================================================================

import type {
  Collectible,
  CollectibleType,
  Current,
  CurrentKind,
  GameState,
  Interval,
  Obstacle,
  OpenSpan,
  Projectile,
  SimEvent,
  SimInput,
  SimOptions,
  TunnelRow,
  TurtleState,
} from './types.ts';
import {
  BANK_ALPHA_FIXED,
  DAMP_GLACIAL_FIXED,
  DAMP_NORMAL_FIXED,
  DAMP_SKY_FIXED,
  DET_PI,
  DET_TWO_PI,
  detAtan2,
  detCos,
  detHypot,
  detSin,
} from './detmath.ts';

export const SIM_VERSION = 2;

export const COLS = 54;
export const ROWS = 42;
export const HUD_TOP_ROWS = 3;
export const HUD_BOT_ROWS = 2;
export const PLAY_TOP = HUD_TOP_ROWS;
export const PLAY_BOT = ROWS - HUD_BOT_ROWS;
export const PLAY_ROWS = PLAY_BOT - PLAY_TOP;
// Keep 5 rows buffered above PLAY_TOP (SPAWN_Y = -4.5) so the 3-row obstacle/collectible
// conflict-clearance window (c.y < -1.5) completes strictly off-screen before any entity draws.
export const TOP_BUFFER_ROWS = 5;
export const SPAWN_Y = -(TOP_BUFFER_ROWS - 0.5);
export const COLLECTIBLE_OBS_CLEAR_Y = SPAWN_Y + 3.0;
export const BUFFER_ROWS = PLAY_ROWS + TOP_BUFFER_ROWS + 4;

export const FIXED_DT = 1 / 60;
export const BASE_SPEED = 12.8;
export const ZONE_COUNT = 8;                  // 8 distinct subterranean biomes before finale
export const ZONE_LENGTH = 420;               // meters per zone
export const FINALE_ZONE_IDX = 8;             // 9th cavern: SOLAR CORONA breach gauntlet
export const FINALE_ALTITUDE = ZONE_COUNT * ZONE_LENGTH; // 3,360m (1 full 8-biome ascent)
export const SUMMIT_ALTITUDE = FINALE_ALTITUDE + ZONE_LENGTH; // 3,780m (all 9 caverns, ~3.7 min 1CC)
export const SUMMIT_APPROACH_ALT = SUMMIT_ALTITUDE - 300;     // surface warning banner (3,480m)
export const SUMMIT_OPEN_ALT = SUMMIT_ALTITUDE - 65;          // cavern walls begin flaring open into sky (3,715m)
export const SUMMIT_CLEAR_BONUS = 10000;
export const SHELL_HALF = 1.55;

// V3 razor-sharp arcade kinematics:
// - Keyboard: high top speed, ~67ms ramp, instant opposite-direction snap reversal, crisp stop
// - Touch / Mouse: direct 1:1 locked-anchor tracking with continuous multi-substep swept collision
export const TURTLE_ACCEL = 640;
export const TURTLE_MAX_VX = 46;
export const TURTLE_MAX_VY = 30;
export const POINTER_MAX_VX = 320;
export const POINTER_MAX_VY = 220;
export const TURTLE_MIN_X = 2.5;
export const TURTLE_MAX_X = COLS - 3.5;
export const TURTLE_MIN_Y = 1.6;
export const TURTLE_MAX_Y = PLAY_ROWS - 1.8;
export const SKY_MIN_Y = 1.6;
export const SKY_MAX_Y = PLAY_ROWS - 1.8;

export const LASER_PERIOD = 2.25;
export const LASER_WARN_AT = 0.65;
export const LASER_ACTIVE_AT = 1.30;

export const STATES: Readonly<Record<GameState, GameState>> = Object.freeze({
  ATTRACT: 'ATTRACT',
  PLAYING: 'PLAYING',
  PAUSED: 'PAUSED',
  CRASHING: 'CRASHING',
  GAMEOVER: 'GAMEOVER',
  FREE_SKY: 'FREE_SKY',
});

// =============================================================================
// SEEDED PRNG (FNV-1a hash + Mulberry32)
// =============================================================================
export function normalizeSeedLabel(seed?: string | number | null): string {
  if (seed === undefined || seed === null || seed === '') return 'TERRAPIN-01';
  const str = String(seed).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
  return str || 'TERRAPIN-01';
}

export function hashSeed(seed: string | number): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (seed >>> 0) || 0x9e3779b9;
  }
  const str = normalizeSeedLabel(seed);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 0x9e3779b9;
}

export function createRng(seedUint32: number): () => number {
  let state = seedUint32 >>> 0;
  return function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// =============================================================================
// PURE GEOMETRY & COLLISION HELPERS
// =============================================================================
export const SWEEP_Y_SCALE = 0.62;
export const SEEKER_Y_SCALE = 0.72;

export function zoneForDistance(m: number): { idx: number; loop: number; isFinale: boolean } {
  if (m >= FINALE_ALTITUDE) {
    return { idx: FINALE_ZONE_IDX, loop: 1, isFinale: true };
  }
  const raw = Math.floor(m / ZONE_LENGTH);
  return {
    idx: raw % ZONE_COUNT,
    loop: Math.floor(raw / ZONE_COUNT) + 1,
    isFinale: false,
  };
}

export function getSweepLaserAngle(
  ob: { baseAngle?: number; amp?: number; phase?: number },
  phaseOverride: number = ob.phase ?? 0,
): number {
  return (ob.baseAngle ?? 0) + detSin(phaseOverride) * (ob.amp ?? 0);
}

export function getSweepLaserSegment(
  ob: { x: number; y: number; baseAngle?: number; amp?: number; phase?: number; len?: number },
  yOverride: number = ob.y,
  phaseOverride: number = ob.phase ?? 0,
): { ax: number; ay: number; bx: number; by: number; ang: number } {
  const ang = getSweepLaserAngle(ob, phaseOverride);
  const ax = ob.x;
  const ay = yOverride;
  const len = ob.len ?? 0;
  const bx = ax + detCos(ang) * len;
  const by = ay + detSin(ang) * len * SWEEP_Y_SCALE;
  return { ax, ay, bx, by, ang };
}

export function segmentEllipseDistSq(
  px: number, py: number,
  ax: number, ay: number,
  bx: number, by: number,
  rx: number, ry: number,
): number {
  // Project in normalized ellipse coordinates so closest-point minimizes exact
  // ellipse distance without ~2% angled-beam forgiveness.
  const pax = (px - ax) / rx;
  const pay = (py - ay) / ry;
  const dx = (bx - ax) / rx;
  const dy = (by - ay) / ry;
  const lenSq = dx * dx + dy * dy;
  let u = 0;
  if (lenSq > 1e-6) {
    u = (pax * dx + pay * dy) / lenSq;
    if (u < 0) u = 0;
    else if (u > 1) u = 1;
  }
  const ex = pax - dx * u;
  const ey = pay - dy * u;
  return ex * ex + ey * ey;
}

export function isLaserActiveAt(phase: number, period = LASER_PERIOD): boolean {
  const t = ((phase % period) + period) % period;
  return t >= LASER_ACTIVE_AT;
}

export function isLaserWarningAt(phase: number, period = LASER_PERIOD): boolean {
  const t = ((phase % period) + period) % period;
  return t >= LASER_WARN_AT && t < LASER_ACTIVE_AT;
}

export function isLaserActive(ob: { phase?: number; period?: number }): boolean {
  return isLaserActiveAt(ob.phase ?? 0, ob.period);
}

export function isLaserWarning(ob: { phase?: number; period?: number }): boolean {
  return isLaserWarningAt(ob.phase ?? 0, ob.period);
}

export function getOpenSpans(row: TunnelRow): OpenSpan[] {
  if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
    return [
      { a: row.left + 2, b: row.forkLeft - 2, wallLeft: row.left, wallRight: row.forkLeft },
      { a: row.forkRight + 2, b: row.right - 2, wallLeft: row.forkRight, wallRight: row.right },
    ].filter((s) => s.b - s.a >= 5);
  }
  return [{ a: row.left + 2, b: row.right - 2, wallLeft: row.left, wallRight: row.right }];
}

/**
 * Exact navigable turtle center-X intervals for a tunnel row (with optional safety pad).
 */
export function getNavigableIntervals(row: TunnelRow, pad = 0): Interval[] {
  const margin = SHELL_HALF + pad;
  if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
    const out: Interval[] = [];
    const l0 = row.left + margin;
    const r0 = row.forkLeft - margin;
    if (r0 > l0) out.push([l0, r0]);
    const l1 = row.forkRight + margin;
    const r1 = row.right - margin;
    if (r1 > l1) out.push([l1, r1]);
    return out;
  }
  const lo = row.left + margin;
  const hi = row.right - margin;
  return hi > lo ? [[lo, hi]] : [];
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length <= 1) return intervals;
  intervals.sort((a, b) => a[0] - b[0]);
  const out: Interval[] = [[intervals[0][0], intervals[0][1]]];
  for (let i = 1; i < intervals.length; i++) {
    const prev = out[out.length - 1];
    if (intervals[i][0] <= prev[1] + 1e-6) {
      prev[1] = Math.max(prev[1], intervals[i][1]);
    } else {
      out.push([intervals[i][0], intervals[i][1]]);
    }
  }
  return out;
}

function intersectIntervals(aList: Interval[], bList: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const a of aList) {
    for (const b of bList) {
      const lo = Math.max(a[0], b[0]);
      const hi = Math.min(a[1], b[1]);
      if (hi > lo) out.push([lo, hi]);
    }
  }
  return mergeIntervals(out);
}

function subtractInterval(list: Interval[], cutLo: number, cutHi: number): Interval[] {
  const out: Interval[] = [];
  for (const [lo, hi] of list) {
    if (cutHi <= lo || cutLo >= hi) {
      out.push([lo, hi]);
    } else {
      if (cutLo > lo) out.push([lo, cutLo]);
      if (cutHi < hi) out.push([cutHi, hi]);
    }
  }
  return out;
}

function expandIntervals(list: Interval[], delta: number): Interval[] {
  return mergeIntervals(list.map(([lo, hi]): Interval => [lo - delta, hi + delta]));
}

function maxIntervalWidth(list: Interval[]): number {
  let best = 0;
  for (const [lo, hi] of list) {
    const w = hi - lo;
    if (w > best) best = w;
  }
  return best;
}

// =============================================================================
// DETERMINISTIC GAME SIMULATION CLASS
// =============================================================================
export class TerrapinSim {
  emitEvents: boolean;
  ignorePowerups: boolean;
  seedLabel: string;
  seedUint32: number;
  rng: () => number;
  state!: GameState;
  tick!: number;
  globalTime!: number;
  score!: number;
  distance!: number;
  combo!: number;
  comboTimer!: number;
  maxCombo!: number;
  gemsCollected!: number;        // Total treasure pickups (STAR + GEM + RELIC) for HUD/Game Over compat
  starsCollected!: number;
  crystalsCollected!: number;    // Real GEM pickups (distinct from aggregate gemsCollected)
  relicsCollected!: number;
  zone1Ticks!: number;
  zone1BackTicks!: number;
  zone1StarsSpawned!: number;
  zone1StarsCollected!: number;
  nearMissCount!: number;
  missilesBaited!: number;
  missileKills!: number;
  zoneIdx!: number;
  loopCount!: number;
  crashCause!: string;
  crashTimer!: number;
  scrollRowAccum!: number;
  generatedRows!: number;
  baseSpeed!: number;
  tunnelCenter!: number;
  tunnelTargetCenter!: number;
  tunnelWidth!: number;
  tunnelTargetWidth!: number;
  tunnelNoisePhase!: number;
  forkRemaining!: number;
  forkCenter!: number;
  forkHalfW!: number;
  forkCooldown!: number;
  alcoveRemaining!: number;
  alcoveExitCooldown!: number;
  alcoveSide!: number;
  alcoveDepth!: number;
  obstacleCooldown!: number;
  laserCooldown!: number;
  turretCooldown!: number;
  missileCooldown!: number;
  currentCooldown!: number;
  rowsSinceObstacle!: number;
  powerupCooldown!: number;
  gemLineRemaining!: number;
  gemLineCol!: number;
  gemLineDrift!: number;
  summitApproachShown!: boolean;
  summitCleared!: boolean;
  victoryScore!: number;
  skyTime!: number;
  skyScrollSpeed!: number;
  breachFlareRows!: number;
  safeIntervals!: Interval[];
  collectibles!: Collectible[];
  obstacles!: Obstacle[];
  projectiles!: Projectile[];
  currents!: Current[];
  lastDriftX!: number;
  lastDriftY!: number;
  activeCurrentKind!: CurrentKind | null;
  events!: SimEvent[];
  turtle!: TurtleState;
  tunnelRows!: TunnelRow[];

  constructor(options: SimOptions = {}) {
    this.emitEvents = options.emitEvents !== false;
    this.ignorePowerups = Boolean(options.ignorePowerups);
    this.seedLabel = normalizeSeedLabel(options.seed ?? 'TERRAPIN-01');
    this.seedUint32 = hashSeed(this.seedLabel);
    this.rng = createRng(this.seedUint32);
    this.reset(options.initialState || STATES.ATTRACT, options.seed);
  }

  reset(targetState: GameState = STATES.PLAYING, seedOverride?: string | number): void {
    if (seedOverride !== undefined) {
      this.seedLabel = normalizeSeedLabel(seedOverride);
      this.seedUint32 = hashSeed(this.seedLabel);
    }
    this.rng = createRng(this.seedUint32);

    this.state = targetState;
    this.tick = 0;
    this.globalTime = 0;
    this.score = 0;
    this.distance = 0;
    this.combo = 0;
    this.comboTimer = 0;
    this.maxCombo = 0;
    this.gemsCollected = 0;
    this.starsCollected = 0;
    this.crystalsCollected = 0;
    this.relicsCollected = 0;
    this.zone1Ticks = 0;
    this.zone1BackTicks = 0;
    this.zone1StarsSpawned = 0;
    this.zone1StarsCollected = 0;
    this.nearMissCount = 0;
    this.missilesBaited = 0;
    this.missileKills = 0;
    this.zoneIdx = 0;
    this.loopCount = 1;
    this.crashCause = 'CAVERN IMPACT';
    this.crashTimer = 0;

    this.scrollRowAccum = 0;
    this.generatedRows = 0;
    this.baseSpeed = BASE_SPEED;

    // Procedural tunnel generator state
    this.tunnelCenter = COLS / 2;
    this.tunnelTargetCenter = COLS / 2;
    this.tunnelWidth = 32;
    this.tunnelTargetWidth = 30;
    this.tunnelNoisePhase = 0;
    this.forkRemaining = 0;
    this.forkCenter = COLS / 2;
    this.forkHalfW = 2;
    this.forkCooldown = 45;
    this.alcoveRemaining = 0;
    this.alcoveExitCooldown = 0;
    this.alcoveSide = 0;
    this.alcoveDepth = 0;
    this.obstacleCooldown = 14;
    this.laserCooldown = 28;
    this.turretCooldown = 22;
    this.missileCooldown = 36;
    this.currentCooldown = 26;
    this.rowsSinceObstacle = 99;
    this.powerupCooldown = 28;
    this.gemLineRemaining = 0;
    this.gemLineCol = COLS / 2;
    this.gemLineDrift = 0;

    // Summit & Free Sky state
    this.summitApproachShown = false;
    this.summitCleared = false;
    this.victoryScore = 0;
    this.skyTime = 0;
    this.skyScrollSpeed = BASE_SPEED;
    this.breachFlareRows = 0;

    // Kinematic reachability envelope tracked across generated rows.
    // Guarantees at least one legal lane always survives without widening tunnels.
    this.safeIntervals = [[COLS / 2 - 12, COLS / 2 + 12]];

    this.collectibles = [];
    this.obstacles = [];
    this.projectiles = [];
    this.currents = [];
    this.lastDriftX = 0;
    this.lastDriftY = 0;
    this.activeCurrentKind = null;
    this.events = [];

    this.turtle = {
      x: COLS / 2,
      y: PLAY_ROWS - 6.5,
      vx: 0,
      vy: 0,
      bank: 0,
      shield: false,
      invulnTimer: 0,
      magnetTimer: 0,
      turboTimer: 0,
      chronoTimer: 0,
      doubleTimer: 0,
      nearMissCooldown: 0,
      pointerDriven: false,
      _sweepPrevX: COLS / 2,
      _sweepPrevY: PLAY_ROWS - 6.5,
    };

    this.tunnelRows = [];
    for (let i = 0; i < BUFFER_ROWS; i++) {
      this.tunnelRows.unshift(this.makeTunnelRow(this.generatedRows++, true));
    }
  }

  emit(ev: SimEvent): void {
    if (this.emitEvents) this.events.push(ev);
  }

  drainEvents(): SimEvent[] {
    if (this.events.length === 0) return [];
    const out = this.events;
    this.events = [];
    return out;
  }

  /**
   * Single-pass 9-cavern escalation curve up to SUMMIT_ALTITUDE (3,780m):
   * Smoothly climbs from 12.8 rows/s (Moss Grotto) to 30.1 rows/s (Solar Corona breach).
   */
  getNominalScrollSpeed(dist = this.distance) {
    const p = Math.max(0, Math.min(1, dist / SUMMIT_ALTITUDE));
    return this.baseSpeed * (1 + p * 1.35);
  }

  getCurrentScrollSpeed(isAttract = this.state === STATES.ATTRACT) {
    if (this.state === STATES.FREE_SKY) return this.skyScrollSpeed;
    let speed = isAttract ? BASE_SPEED : this.getNominalScrollSpeed(this.distance);
    if (this.turtle.turboTimer > 0) speed *= 1.82;
    else if (this.turtle.chronoTimer > 0) speed *= 0.56;
    return speed;
  }

  /**
   * Jump near the summit for live previewing the cavern breach & Free Sky -> Space transition.
   */
  jumpNearSummit(startDistance = SUMMIT_OPEN_ALT - 20) {
    this.distance = Math.max(0, Math.min(SUMMIT_ALTITUDE - 20, startDistance));
    const zInfo = zoneForDistance(this.distance);
    this.zoneIdx = zInfo.idx;
    this.loopCount = zInfo.loop;
    this.summitApproachShown = this.distance >= SUMMIT_APPROACH_ALT;
    this.obstacles = [];
    this.projectiles = [];
    this.currents = [];
    this.collectibles = [];
    this.turtle.x = COLS / 2;
    this.turtle.y = 23.0;
    this.turtle.vx = 0;
    this.turtle.vy = 0;
    this.turtle.invulnTimer = 3.5;
  }

  getMultiplier() {
    const comboMult = Math.min(5, 1 + Math.floor(this.combo / 5));
    return comboMult * (this.turtle.doubleTimer > 0 ? 2 : 1);
  }

  getRowAtY(py: number): TunnelRow | null {
    const idx = Math.floor(py - (-TOP_BUFFER_ROWS + this.scrollRowAccum));
    if (idx < 0 || idx >= this.tunnelRows.length) return null;
    return this.tunnelRows[idx];
  }

  // ---------------------------------------------------------------------------
  // PROCEDURAL TUNNEL & OBSTACLE GENERATOR (WITH KINEMATIC FEASIBILITY GUARD)
  // ---------------------------------------------------------------------------
  makeTunnelRow(rowNum: number, isSafeIntro = false): TunnelRow {
    const rng = this.rng;
    this.tunnelNoisePhase += 0.11;

    // Open sky rows once in FREE_SKY or once the summit breach has flared completely open
    if (this.state === STATES.FREE_SKY || this.distance >= SUMMIT_OPEN_ALT) {
      if (this.state === STATES.FREE_SKY || this.breachFlareRows >= 18) {
        return {
          rowNum,
          left: -1,
          right: COLS,
          forkLeft: -1,
          forkRight: -1,
          zone: FINALE_ZONE_IDX,
          openSky: true,
          seed: ((rowNum * 2654435761) ^ this.seedUint32) >>> 0,
        };
      }
      // Dramatically peel cavern walls outward to carve the surface opening
      this.breachFlareRows++;
      const prev = this.tunnelRows[0];
      const prevL = prev ? prev.left : Math.round(this.tunnelCenter - this.tunnelWidth / 2);
      const prevR = prev ? prev.right : Math.round(this.tunnelCenter + this.tunnelWidth / 2);
      const step = this.breachFlareRows <= 4 ? 1 : 2;
      const nextL = prevL <= 0 ? -1 : prevL - step;
      const nextR = prevR >= COLS - 1 ? COLS : prevR + step;
      return {
        rowNum,
        left: nextL,
        right: nextR,
        forkLeft: -1,
        forkRight: -1,
        zone: zoneForDistance(this.distance).idx,
        openSky: nextL < 0 && nextR >= COLS,
        seed: ((rowNum * 2654435761) ^ this.seedUint32) >>> 0,
      };
    }

    // Single-pass 9-cavern escalation: tunnel narrows smoothly from 27..33 down to 15..20 by Solar Corona
    const diff = Math.min(1, this.distance / FINALE_ALTITUDE);
    const lateRamp = Math.max(0, Math.min(1, (this.distance - 1680) / (SUMMIT_ALTITUDE - 1680)));
    const minW = Math.max(15, Math.round(27 - diff * 9 - lateRamp * 3));
    const maxW = Math.max(20, Math.round(33 - diff * 9 - lateRamp * 4));

    if (isSafeIntro) {
      this.tunnelCenter = COLS / 2;
      this.tunnelWidth = 31;
      const row = {
        rowNum,
        left: Math.floor(this.tunnelCenter - this.tunnelWidth / 2),
        right: Math.ceil(this.tunnelCenter + this.tunnelWidth / 2),
        forkLeft: -1,
        forkRight: -1,
        zone: 0,
        seed: (rowNum * 7919) & 0xffff,
      };
      this.safeIntervals = getNavigableIntervals(row, 0.45);
      return row;
    }

    // Periodically pick a new tunnel target center & width
    if (rowNum % 12 === 0) {
      const margin = 5;
      const halfW = this.tunnelWidth / 2;
      const minC = margin + halfW;
      const maxC = COLS - margin - halfW;
      const swing = 9 + diff * 10;
      this.tunnelTargetCenter = Math.max(
        minC,
        Math.min(maxC, this.tunnelCenter + (rng() * 2 - 1) * swing)
      );
      this.tunnelTargetWidth = minW + rng() * (maxW - minW);
    }

    // Smoothly steer center with curvature bounded well below V3 turtle lateral agility
    const nominalSpeedNow = this.getNominalScrollSpeed(this.distance);
    const maxStep = Math.min(0.64 + diff * 0.30, (TURTLE_MAX_VX * 0.56) / nominalSpeedNow);
    const dc = Math.max(
      -maxStep,
      Math.min(
        maxStep,
        (this.tunnelTargetCenter - this.tunnelCenter) * 0.13 + detSin(this.tunnelNoisePhase) * 0.24
      )
    );
    this.tunnelCenter += dc;
    this.tunnelWidth += (this.tunnelTargetWidth - this.tunnelWidth) * 0.085;

    if (this.forkRemaining > 0) {
      this.tunnelWidth = Math.max(this.tunnelWidth, 30);
    }

    let left = Math.round(this.tunnelCenter - this.tunnelWidth / 2);
    let right = Math.round(this.tunnelCenter + this.tunnelWidth / 2);

    if (left < 3) {
      right += (3 - left);
      left = 3;
    }
    if (right > COLS - 4) {
      left -= (right - (COLS - 4));
      right = COLS - 4;
    }
    left = Math.max(3, left);
    right = Math.min(COLS - 4, right);
    this.tunnelCenter = (left + right) / 2;

    // Save un-carved base walls so safeIntervals never relies on a temporary alcove pocket
    const baseLeft = left;
    const baseRight = right;

    // Side treasure alcove
    if (this.alcoveRemaining <= 0 && this.forkRemaining <= 0 && rng() < 0.018 && rowNum > 30) {
      const canLeft = left >= 8;
      const canRight = right <= COLS - 9;
      if (canLeft || canRight) {
        this.alcoveSide = (canLeft && canRight) ? (rng() < 0.5 ? -1 : 1) : (canLeft ? -1 : 1);
        this.alcoveRemaining = 9;
        this.alcoveDepth = 4;
      }
    }
    if (this.alcoveRemaining > 0) {
      const shape = (this.alcoveRemaining === 9 || this.alcoveRemaining === 1) ? 2 : this.alcoveDepth;
      if (this.alcoveSide < 0) left = Math.max(2, left - shape);
      else right = Math.min(COLS - 3, right + shape);

      if (this.alcoveRemaining === 5 && this.state === STATES.PLAYING) {
        const rx = this.alcoveSide < 0 ? left + 2.5 : right - 2.5;
        this.collectibles.push({
          type: 'RELIC',
          x: rx,
          y: SPAWN_Y,
          vx: 0,
          pulse: rng() * 6,
        });
      }
      this.alcoveRemaining--;
      if (this.alcoveRemaining === 0) {
        this.alcoveExitCooldown = 5;
      }
    } else if (this.alcoveExitCooldown > 0) {
      this.alcoveExitCooldown--;
    }

    // Branching cavern fork
    let forkLeft = -1;
    let forkRight = -1;
    if (this.forkCooldown > 0) this.forkCooldown--;
    if (
      this.forkRemaining <= 0 &&
      this.forkCooldown <= 0 &&
      this.alcoveRemaining <= 0 &&
      this.rowsSinceObstacle >= 3 &&
      (right - left) >= 25 &&
      rowNum > 45 &&
      rng() < 0.055
    ) {
      this.forkRemaining = 14 + Math.floor(rng() * 10);
      this.forkCenter = Math.round((left + right) / 2 + (rng() * 4 - 2));
      this.forkHalfW = 2;
      this.forkCooldown = 46;
    }
    if (this.forkRemaining > 0) {
      const taper = (this.forkRemaining <= 2 || this.forkRemaining >= 13) ? 1 : this.forkHalfW;
      forkLeft = Math.max(left + 9, this.forkCenter - taper);
      forkRight = Math.min(right - 9, this.forkCenter + taper);
      if (forkRight < forkLeft) {
        forkLeft = -1;
        forkRight = -1;
      }
      this.forkRemaining--;
    }

    const zInfo = zoneForDistance(this.distance);
    const row = {
      rowNum,
      left,
      right,
      forkLeft,
      forkRight,
      zone: zInfo.idx,
      seed: ((rowNum * 2654435761) ^ this.seedUint32) >>> 0,
    };

    // Propagate conservative reachable safe X envelope for this new row using un-carved base walls.
    // Accounts for current speed + turnaround inertia and never treats a closing alcove pocket as permanent space.
    const nominalSpeed = this.getNominalScrollSpeed(this.distance);
    const maxLateralPerRow = 19.5 / nominalSpeed;
    const rowNav = getNavigableIntervals({ ...row, left: baseLeft, right: baseRight }, 0.45);
    const expanded = expandIntervals(this.safeIntervals, maxLateralPerRow);
    const nextSafe = intersectIntervals(expanded, rowNav);
    this.safeIntervals = nextSafe.length > 0 ? nextSafe : rowNav;

    this.rowsSinceObstacle++;
    if (this.laserCooldown > 0) this.laserCooldown--;
    if (this.turretCooldown > 0) this.turretCooldown--;
    if (this.missileCooldown > 0) this.missileCooldown--;
    if (this.currentCooldown > 0) this.currentCooldown--;

    // Stop spawning new hazards right before the summit breach so the cavern mouth clears cleanly
    if ((this.state === STATES.PLAYING || this.state === STATES.ATTRACT) && this.distance < SUMMIT_OPEN_ALT - 25) {
      this.spawnForRow(row, diff, zInfo.loop);
    }

    return row;
  }

  /**
   * Check whether placing a static obstacle (SPIKE/ROCK) still leaves a kinematically
   * reachable lane of at least `minLane` cols in `this.safeIntervals`.
   */
  testStaticObstacleFeasible(x: number, w: number, minLane = 1.9, extraPad = 0.65): Interval[] | null {
    const cutHalf = w * 0.5 + 1.15 + extraPad;
    const remaining = subtractInterval(this.safeIntervals, x - cutHalf, x + cutHalf);
    if (maxIntervalWidth(remaining) >= minLane) {
      return remaining;
    }
    return null;
  }

  /**
   * Pick an initial LASER phase so at least one altitude in [18.0, 31.5] stays
   * OFF/WARNING across its crossing window (+/- 0.20s) at nominal scroll speed.
   */
  pickLegalLaserPhase(rng: () => number, nominalSpeed: number): number {
    const margin = 0.20;
    const bandMinY = 18.0;
    const bandMaxY = 31.5;
    const isPhasePassable = (p0: number): boolean => {
      for (let y = bandMinY; y <= bandMaxY; y += 1.0) {
        const tStart = (y - 0.95 - SPAWN_Y) / nominalSpeed - margin;
        const tEnd = (y + 0.95 - SPAWN_Y) / nominalSpeed + margin;
        let ok = true;
        for (let k = 0; k <= 4; k++) {
          const t = tStart + (tEnd - tStart) * (k / 4);
          if (isLaserActiveAt(p0 + t, LASER_PERIOD)) {
            ok = false;
            break;
          }
        }
        if (ok) return true;
      }
      return false;
    };

    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = rng() * LASER_PERIOD;
      if (isPhasePassable(candidate)) return candidate;
    }

    // Deterministic fallback: align safe window to cross either upper-mid or lower-mid
    const targetY = rng() < 0.5 ? 19.0 : 30.5;
    const tMid = (targetY - SPAWN_Y) / nominalSpeed;
    return (((0.65 - tMid) % LASER_PERIOD) + LASER_PERIOD) % LASER_PERIOD;
  }

  spawnForRow(row: TunnelRow, diff: number, loop = 1): void {
    const rng = this.rng;
    const spans = getOpenSpans(row);
    if (spans.length === 0) return;

    // 0. Non-lethal environmental streams (Cross-Currents, Thermal Updrafts, Gravity & Solar Winds)
    // fx/fy are true medium drift velocities (cols/s, rows/s) so gusts push unmistakably on both keyboard & pointer.
    if (this.currentCooldown <= 0 && row.rowNum > 28 && row.forkLeft < 0) {
      let curKind: CurrentKind | null = null;
      let fx = 0;
      let fy = 0;
      let h = 9.0;
      if (row.zone === 1 && rng() < 0.055) {
        curKind = 'WATER';
        fx = (rng() < 0.5 ? -1 : 1) * (9.5 + diff * 3.0);
        h = 8.0;
      } else if (row.zone === 4 && rng() < 0.055) {
        curKind = 'THERMAL';
        fy = (rng() < 0.5 ? -1 : 1) * (9.5 + diff * 2.5);
        h = 8.5;
      } else if (row.zone === 7 && rng() < 0.065) {
        curKind = 'GRAVITY';
        fx = (rng() < 0.5 ? -1 : 1) * (11.5 + diff * 3.0);
        h = 8.5;
      } else if (row.zone === FINALE_ZONE_IDX && rng() < 0.085) {
        curKind = 'SOLAR';
        fy = (rng() < 0.5 ? -1 : 1) * 12.5;
        h = 9.0;
      }
      if (curKind) {
        this.currents.push({
          kind: curKind,
          y: -h * 0.5,
          h,
          fx,
          fy,
          phase: rng() * Math.PI * 2,
        });
        this.currentCooldown = 36 + Math.floor(rng() * 18);
      }
    }

    // 1. Flowing star/gem flight lines
    if (this.gemLineRemaining > 0) {
      this.gemLineCol += this.gemLineDrift;
      const span = spans.reduce((best, s) => {
        const mid = (s.a + s.b) / 2;
        return Math.abs(mid - this.gemLineCol) < Math.abs((best.a + best.b) / 2 - this.gemLineCol) ? s : best;
      }, spans[0]);
      this.gemLineCol = Math.max(span.a + 1, Math.min(span.b - 1, this.gemLineCol));
      const nearObs = this.obstacles.some(ob => ob.y < COLLECTIBLE_OBS_CLEAR_Y && Math.abs(ob.x - this.gemLineCol) < ob.w * 0.65 + 2.2);
      if (!nearObs) {
        const itemType: CollectibleType = (this.gemLineRemaining === 1 && rng() < 0.45) ? 'GEM' : 'STAR';
        this.collectibles.push({
          type: itemType,
          x: this.gemLineCol,
          y: SPAWN_Y,
          vx: 0,
          pulse: rng() * 6,
        });
        if (this.state === STATES.PLAYING && itemType === 'STAR' && loop === 1 && row.zone === 0) {
          this.zone1StarsSpawned++;
        }
      }
      this.gemLineRemaining--;
    } else if (rng() < 0.14) {
      const span = spans[Math.floor(rng() * spans.length)];
      this.gemLineRemaining = 3 + Math.floor(rng() * 4);
      this.gemLineCol = span.a + 1 + rng() * Math.max(1, span.b - span.a - 2);
      this.gemLineDrift = (rng() * 2 - 1) * 0.7;
    } else if (rng() < 0.045) {
      const span = spans[Math.floor(rng() * spans.length)];
      this.collectibles.push({
        type: 'GEM',
        x: span.a + 1 + rng() * Math.max(1, span.b - span.a - 2),
        y: SPAWN_Y,
        vx: 0,
        pulse: rng() * 6,
      });
    }

    // 2. Power-ups
    this.powerupCooldown--;
    if (this.powerupCooldown <= 0 && rng() < 0.08) {
      const span = spans[Math.floor(rng() * spans.length)];
      const types: CollectibleType[] = ['SHIELD', 'MAGNET', 'TURBO', 'CHRONO', 'DOUBLE'];
      let pick: CollectibleType = types[Math.floor(rng() * types.length)];
      // Keep power-up RNG independent of player shield state so seeds stay deterministic
      if (rng() < 0.12) pick = 'SHIELD';
      this.collectibles.push({
        type: pick,
        x: (span.a + span.b) / 2 + (rng() * 4 - 2),
        y: SPAWN_Y,
        vx: 0,
        pulse: 0,
      });
      this.powerupCooldown = 52 + Math.floor(rng() * 34);
    }

    // 3. Obstacles — V3 8-biome escalation + Solar Corona finale with kinematic safety invariants
    this.obstacleCooldown--;
    const minCd = Math.max(6, Math.round(12 - diff * 6));
    if (this.obstacleCooldown <= 0 && row.rowNum > 20) {
      const span = spans[Math.floor(rng() * spans.length)];
      const spanW = span.b - span.a;
      if (spanW >= 11) {
        const z = row.zone;
        const roll = rng();
        const alcoveActive = this.alcoveRemaining > 0 || this.alcoveExitCooldown > 0;
        let spawned: Obstacle | null = null;
        let pincher: Obstacle | null = null;

        // Zone unlocks (Loop 1 introduces each biome's signature challenge quickly; Loop 2+ combines them)
        const allowDrone = z >= 1 || loop >= 2 || this.distance >= 260;
        const allowLaser = z === 2 || z === 6 || z === 7 || z === FINALE_ZONE_IDX || (loop >= 2 && z >= 2);
        const allowSweep = z === 3 || z === 5 || z === 7 || z === FINALE_ZONE_IDX || (loop >= 2 && z >= 1);
        const allowTurret = z === 2 || z === 3 || z === 5 || z === 7 || z === FINALE_ZONE_IDX || loop >= 2;
        const allowMissile = z >= 2 || loop >= 2;

        const tryWallMount = <T extends Obstacle>(
          width: number,
          _height: number,
          makeObj: (side: number, mx: number) => T,
        ): T | null => {
          const firstLeft = rng() < 0.5;
          const sides = firstLeft ? [true, false] : [false, true];
          for (const fromLeft of sides) {
            if (alcoveActive && ((fromLeft && this.alcoveSide < 0) || (!fromLeft && this.alcoveSide > 0))) {
              continue;
            }
            const mx = fromLeft
              ? span.wallLeft + width / 2 + 0.45
              : span.wallRight - width / 2 - 0.45;
            const surviving = this.testStaticObstacleFeasible(mx, width);
            if (surviving) {
              this.safeIntervals = surviving;
              return makeObj(fromLeft ? -1 : 1, mx);
            }
          }
          return null;
        };

        // A. Sweeping / Swaying Laser (Clockwork Z4, Glacial Z6, Astral Z8, Solar Corona, Loop 2+)
        const sweepChance = (z === 3 || z === 5 || z === FINALE_ZONE_IDX) ? 0.18 : 0.11;
        if (
          allowSweep &&
          row.forkLeft < 0 &&
          spanW >= 14 &&
          this.laserCooldown <= 0 &&
          this.rowsSinceObstacle >= 6 &&
          roll < sweepChance
        ) {
          const beamLen = Math.min(11, Math.max(7, Math.floor(spanW * 0.48)));
          const firstLeft = rng() < 0.5;
          const sides = firstLeft ? [true, false] : [false, true];
          for (const fromLeft of sides) {
            if (alcoveActive && ((fromLeft && this.alcoveSide < 0) || (!fromLeft && this.alcoveSide > 0))) {
              continue;
            }
            const ax = fromLeft ? row.left + 1.0 : row.right - 1.0;
            // Ensure beam sweep still leaves >= 4.0 cols clear on the far side AND keeps safeIntervals open
            const farGap = fromLeft ? (row.right - (ax + beamLen)) : ((ax - beamLen) - row.left);
            if (farGap < SHELL_HALF * 2 + 2.4) continue;
            const cutX = fromLeft ? (ax + beamLen * 0.5) : (ax - beamLen * 0.5);
            const surviving = this.testStaticObstacleFeasible(cutX, beamLen, 2.2, 0.35);
            if (!surviving) continue;
            this.safeIntervals = surviving;
            spawned = {
              type: 'SWEEP_LASER',
              side: fromLeft ? -1 : 1,
              x: ax,
              y: SPAWN_Y,
              baseAngle: fromLeft ? 0 : Math.PI,
              amp: 0.57,
              omega: 1.75 + diff * 0.55 + (loop > 1 ? 0.20 : 0),
              phase: rng() * Math.PI * 2,
              len: beamLen,
              w: 2.2,
              h: 1.2,
              nearMissed: false,
            };
            this.obstacleCooldown = minCd + 7;
            this.laserCooldown = 34;
            break;
          }
        }
        // B. Pulsing Laser Gate (Ancient Ruins Z3, Abyss Z7, Astral Z8, Finale, Loop 2+)
        else if (
          allowLaser &&
          row.forkLeft < 0 &&
          spanW >= 14 &&
          this.laserCooldown <= 0 &&
          this.rowsSinceObstacle >= 7 &&
          roll < 0.25
        ) {
          const nominalSpeed = this.getNominalScrollSpeed(this.distance);
          spawned = {
            type: 'LASER',
            x: (row.left + row.right) / 2,
            y: SPAWN_Y,
            left: row.left + 1,
            right: row.right - 1,
            phase: this.pickLegalLaserPhase(rng, nominalSpeed),
            period: LASER_PERIOD,
            w: row.right - row.left - 2,
            h: 1,
            nearMissed: false,
          };
          this.obstacleCooldown = minCd + 7;
          this.laserCooldown = 42;
          this.missileCooldown = Math.max(this.missileCooldown, 20);
          this.turretCooldown = Math.max(this.turretCooldown, 12);
        }
        // C. Heat-Seeking Missile Turret (Ancient Ruins Z3+ onward; signature in Magma Z5, Abyss Z7, Astral Z8, Solar Corona)
        else if (
          allowMissile &&
          row.forkLeft < 0 &&
          spanW >= 14 &&
          this.missileCooldown <= 0 &&
          this.rowsSinceObstacle >= 6 &&
          roll < ((z === 4 || z === 6 || z === FINALE_ZONE_IDX) ? 0.44 : (z <= 3 ? 0.28 : 0.36))
        ) {
          spawned = tryWallMount(2.6, 1.5, (side, mx) => ({
            type: 'MISSILE_POD',
            side,
            x: mx,
            y: SPAWN_Y,
            w: 2.6,
            h: 1.5,
            armed: false,
            lockTimer: 0,
            launched: false,
            nearMissed: false,
          }));
          if (spawned) {
            this.obstacleCooldown = minCd + 4;
            this.missileCooldown = loop >= 2 ? 26 : (z <= 3 ? 42 : 34);
            this.laserCooldown = Math.max(this.laserCooldown, 18);
          }
        }
        // D. Wall Turret (Ancient Ruins Z3, Clockwork Z4, Glacial Z6, Astral Z8, Finale, Loop 2+)
        else if (
          allowTurret &&
          spanW >= 13 &&
          this.turretCooldown <= 0 &&
          this.rowsSinceObstacle >= 5 &&
          roll < ((z === 2 || z === 3 || z === 5) ? 0.56 : 0.48)
        ) {
          spawned = tryWallMount(2.6, 1.4, (side, mx) => ({
            type: 'TURRET',
            side,
            x: mx,
            y: SPAWN_Y,
            w: 2.6,
            h: 1.4,
            charge: 0,
            fireInterval: 0.28, // crisp 0.28s flash telegraph near top entry before firing
            reloadInterval: 0.72,
            shotsLeft: 2,
            nearMissed: false,
          }));
          if (spawned) {
            this.obstacleCooldown = minCd + 3;
            this.turretCooldown = loop >= 2 ? 18 : 24;
          }
        }
        // E. Patrol Sentinel Drone (late Zone 1 / Zone 2+, brisk patrol)
        else if (allowDrone && spanW >= 12 && this.rowsSinceObstacle >= 6 && roll < 0.66) {
          const minX = span.a + 2.5;
          const maxX = span.b - 2.5;
          if (maxX - minX >= 3.5) {
            spawned = {
              type: 'DRONE',
              x: (minX + maxX) / 2,
              y: SPAWN_Y,
              minX,
              maxX,
              vx: (rng() < 0.5 ? -1 : 1) * (6.8 + diff * 5.2),
              w: 4.2,
              h: 1.0,
              nearMissed: false,
            };
            this.obstacleCooldown = minCd + 4;
          }
        }
        // F. Wall Spike / Stalactite (with optional V3 opposite-wall pincher when wide enough)
        else if (roll < 0.83) {
          const len = Math.min(6, Math.max(3, Math.floor(spanW * 0.29)));
          spawned = tryWallMount(len, 1.2, (side, mx) => ({
            type: 'SPIKE',
            side,
            x: mx,
            y: SPAWN_Y,
            w: len,
            h: 1.2,
            nearMissed: false,
          }));
          if (spawned) {
            this.obstacleCooldown = minCd;
            // V3 Pincher: in Zone 2+ / Loop 2+, occasionally pair an opposite-wall spike if generous safe lane remains
            if (spanW >= 18 && (z >= 1 || loop >= 2) && !alcoveActive && rng() < 0.26) {
              const oppSide = -spawned.side;
              const oppLen = Math.min(5, Math.max(3, Math.floor(spanW * 0.21)));
              const oppX = oppSide < 0
                ? span.wallLeft + oppLen / 2 + 0.45
                : span.wallRight - oppLen / 2 - 0.45;
              const surviving2 = this.testStaticObstacleFeasible(oppX, oppLen, 2.6, 0.65);
              if (surviving2) {
                this.safeIntervals = surviving2;
                pincher = {
                  type: 'SPIKE',
                  side: oppSide,
                  x: oppX,
                  y: SPAWN_Y,
                  w: oppLen,
                  h: 1.2,
                  nearMissed: false,
                };
                this.obstacles.push(pincher);
              }
            }
          }
        }
        // G. Floating Boulder / Stalactite Pillar
        else {
          const rockW = 3.8;
          for (let attempt = 0; attempt < 4; attempt++) {
            const bx = span.a + 3 + rng() * Math.max(1, spanW - 6);
            // Keep alcove exit mouth clear so diving for a relic never turns into a wall-crush pinch
            if (alcoveActive) {
              if (this.alcoveSide < 0 && bx < row.left + 8) continue;
              if (this.alcoveSide > 0 && bx > row.right - 8) continue;
            }
            const surviving = this.testStaticObstacleFeasible(bx, rockW);
            if (surviving) {
              this.safeIntervals = surviving;
              spawned = {
                type: 'ROCK',
                x: bx,
                y: SPAWN_Y,
                w: rockW,
                h: 2.0,
                nearMissed: false,
              };
              this.obstacleCooldown = minCd + 1;
              break;
            }
          }
        }

        if (spawned) {
          this.obstacles.push(spawned);
          this.rowsSinceObstacle = 0;
          const clearCollectiblesNear = (ob: Obstacle): void => {
            if (ob.type === 'LASER' || ob.type === 'SWEEP_LASER') return;
            this.collectibles = this.collectibles.filter((c) => {
              const overlap = c.y < COLLECTIBLE_OBS_CLEAR_Y && Math.abs(c.x - ob.x) < ob.w * 0.65 + 2.2;
              if (overlap && this.state === STATES.PLAYING && c.type === 'STAR' && loop === 1 && row.zone === 0) {
                this.zone1StarsSpawned = Math.max(0, this.zone1StarsSpawned - 1);
              }
              return !overlap;
            });
          };
          clearCollectiblesNear(spawned);
          if (pincher) clearCollectiblesNear(pincher);
        } else {
          // Wait 2 rows before trying again so density stays lively
          this.obstacleCooldown = 2;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // SCORING, POWERUPS & CRASH HANDLING
  // ---------------------------------------------------------------------------
  awardPoints(base: number, x: number, y: number, kind = 'POINTS', labelPrefix = '+'): number {
    const mult = this.getMultiplier();
    const gained = Math.round(base * mult);
    this.score += gained;
    this.emit({ type: 'FLOAT', x, y, text: `${labelPrefix}${gained}`, kind });
    return gained;
  }

  collectItem(item: Collectible): void {
    if (item.type === 'STAR' || item.type === 'GEM' || item.type === 'RELIC') {
      this.combo++;
      this.comboTimer = 3.2;
      if (this.combo > this.maxCombo) this.maxCombo = this.combo;
      this.gemsCollected++;

      if (item.type === 'STAR') {
        this.starsCollected++;
        if (this.loopCount === 1 && this.zoneIdx === 0) {
          this.zone1StarsCollected++;
        }
        const gained = this.awardPoints(25, item.x, item.y, 'star');
        this.emit({ type: 'STAR', x: item.x, y: item.y, gained, combo: this.combo });
      } else if (item.type === 'GEM') {
        this.crystalsCollected++;
        const gained = this.awardPoints(100, item.x, item.y, 'gem');
        this.emit({ type: 'GEM', x: item.x, y: item.y, gained, combo: this.combo });
      } else {
        this.relicsCollected++;
        const gained = this.awardPoints(300, item.x, item.y, 'relic', 'RELIC +');
        this.emit({ type: 'RELIC', x: item.x, y: item.y, gained, combo: this.combo });
      }
      return;
    }

    if (this.ignorePowerups) {
      return;
    }

    const t = this.turtle;
    if (item.type === 'SHIELD') {
      if (t.shield) {
        this.awardPoints(250, item.x, item.y, 'shield', 'SHIELD +');
      } else {
        t.shield = true;
        this.emit({ type: 'FLOAT', x: item.x, y: item.y, text: 'SHELL SHIELD!', kind: 'shield' });
      }
    } else if (item.type === 'MAGNET') {
      t.magnetTimer = 8.5;
      this.emit({ type: 'FLOAT', x: item.x, y: item.y, text: 'STAR MAGNET!', kind: 'magnet' });
    } else if (item.type === 'TURBO') {
      t.turboTimer = 5.2;
      this.emit({ type: 'FLOAT', x: item.x, y: item.y, text: 'TURBO SHELL!!', kind: 'turbo' });
    } else if (item.type === 'CHRONO') {
      t.chronoTimer = 7.0;
      this.emit({ type: 'FLOAT', x: item.x, y: item.y, text: 'CHRONO DRIFT', kind: 'chrono' });
    } else if (item.type === 'DOUBLE') {
      t.doubleTimer = 10.0;
      this.emit({ type: 'FLOAT', x: item.x, y: item.y, text: '2X OVERDRIVE!', kind: 'double' });
    }
    this.emit({ type: 'POWERUP', powerup: item.type, x: item.x, y: item.y });
  }

  handleCrash(cause: string, obstacleIdx = -1): void {
    const t = this.turtle;

    if (t.turboTimer > 0) {
      if (obstacleIdx >= 0) {
        const ob = this.obstacles[obstacleIdx];
        this.awardPoints(150, ob.x, ob.y, 'turbo', 'SMASH +');
        this.obstacles.splice(obstacleIdx, 1);
        this.emit({ type: 'SMASH', x: ob.x, y: ob.y });
      }
      return;
    }

    if (t.invulnTimer > 0) return;

    if (t.shield) {
      t.shield = false;
      t.invulnTimer = 1.65;
      if (obstacleIdx >= 0) {
        this.obstacles.splice(obstacleIdx, 1);
      }
      const row = this.getRowAtY(t.y);
      if (row) {
        const spans = getOpenSpans(row);
        if (spans.length > 0) {
          const best = spans.reduce((a, b) =>
            Math.abs((a.a + a.b) / 2 - t.x) <= Math.abs((b.a + b.b) / 2 - t.x) ? a : b
          );
          const mid = (best.a + best.b) / 2;
          t.x += (mid - t.x) * 0.45;
        }
      }
      this.emit({ type: 'SHIELD_SAVE', x: t.x, y: t.y });
      return;
    }

    this.state = STATES.CRASHING;
    this.crashCause = cause;
    this.crashTimer = 1.15;
    this.emit({ type: 'CRASH', cause, x: t.x, y: t.y });
  }

  // ---------------------------------------------------------------------------
  // FIXED-TIMESTEP UPDATE
  // input = { left, right, up, down, pointerActive, pointerTargetX, pointerTargetY }
  // ---------------------------------------------------------------------------
  step(dt = FIXED_DT, input: SimInput | null = null): void {
    if (this.state === STATES.PAUSED) {
      return;
    }
    if (this.state === STATES.GAMEOVER) {
      // Keep blinking game-over prompt alive without advancing deterministic sim ticks
      this.globalTime += dt;
      return;
    }

    this.tick++;
    this.globalTime += dt;

    if (this.state === STATES.CRASHING) {
      this.crashTimer -= dt;
      if (this.crashTimer <= 0) {
        this.state = STATES.GAMEOVER;
        this.emit({ type: 'GAMEOVER', score: Math.floor(this.score), distance: Math.floor(this.distance) });
      }
      return;
    }

    const isAttract = this.state === STATES.ATTRACT;
    const isFreeSky = this.state === STATES.FREE_SKY;
    const t = this.turtle;
    this.lastDriftX = 0;
    this.lastDriftY = 0;
    this.activeCurrentKind = null;

    if (isFreeSky) {
      this.skyTime += dt;
      // Gently ease scroll speed down into serene sky/space glide
      this.skyScrollSpeed += (7.2 - this.skyScrollSpeed) * Math.min(1, dt * 1.4);
      const deltaRows = this.skyScrollSpeed * dt;
      this.scrollRowAccum += deltaRows;
      while (this.scrollRowAccum >= 1) {
        this.scrollRowAccum -= 1;
        this.tunnelRows.pop();
        this.tunnelRows.unshift(this.makeTunnelRow(this.generatedRows++, false));
      }

      // Free-flight steering across the full open sky (V3 snappy keyboard + direct 1:1 pointer)
      const inp = input || {};
      const skyMaxVx = TURTLE_MAX_VX * 0.85;
      const skyMaxVy = TURTLE_MAX_VY * 0.85;
      const skyAccelX = TURTLE_ACCEL * 0.85;
      const skyAccelY = TURTLE_ACCEL * 0.75;
      if (inp.pointerActive) {
        const maxStepX = POINTER_MAX_VX * dt;
        const maxStepY = POINTER_MAX_VY * dt;
        const stepX = Math.max(-maxStepX, Math.min(maxStepX, (inp.pointerTargetX ?? t.x) - t.x));
        const stepY = Math.max(-maxStepY, Math.min(maxStepY, (inp.pointerTargetY ?? t.y) - t.y));
        t.vx = stepX / dt;
        t.vy = stepY / dt;
        t.pointerDriven = true;
      } else {
        if (t.pointerDriven) {
          t.vx = 0;
          t.vy = 0;
          t.pointerDriven = false;
        }
        let ax = 0;
        let ay = 0;
        if (inp.left) ax -= skyAccelX;
        if (inp.right) ax += skyAccelX;
        if (inp.up) ay -= skyAccelY;
        if (inp.down) ay += skyAccelY;

        if (ax !== 0) {
          if (ax * t.vx < 0) t.vx = 0;
          t.vx = Math.max(-skyMaxVx, Math.min(skyMaxVx, t.vx + ax * dt));
        } else {
          t.vx *= dt === FIXED_DT ? DAMP_SKY_FIXED : Math.pow(0.0001, dt);
          if (Math.abs(t.vx) < 0.25) t.vx = 0;
        }
        if (ay !== 0) {
          if (ay * t.vy < 0) t.vy = 0;
          t.vy = Math.max(-skyMaxVy, Math.min(skyMaxVy, t.vy + ay * dt));
        } else {
          t.vy *= dt === FIXED_DT ? DAMP_SKY_FIXED : Math.pow(0.0001, dt);
          if (Math.abs(t.vy) < 0.25) t.vy = 0;
        }
      }

      t._sweepPrevX = t.x;
      t._sweepPrevY = t.y;
      t.x = Math.max(TURTLE_MIN_X + 0.5, Math.min(TURTLE_MAX_X - 0.5, t.x + t.vx * dt));
      t.y = Math.max(SKY_MIN_Y, Math.min(SKY_MAX_Y, t.y + t.vy * dt));
      const targetSkyBank = Math.max(-1, Math.min(1, t.vx / 14));
      if (inp.pointerActive) {
        const bankAlpha = dt === FIXED_DT ? BANK_ALPHA_FIXED : 1 - Math.exp(-16 * dt);
        t.bank += (targetSkyBank - t.bank) * bankAlpha;
        if (Math.abs(t.bank) < 0.02 && Math.abs(targetSkyBank) < 0.02) t.bank = 0;
      } else {
        t.bank = targetSkyBank;
      }

      // Let any leftover cavern entities finish drifting peacefully offscreen
      for (let i = this.collectibles.length - 1; i >= 0; i--) {
        this.collectibles[i].y += deltaRows;
        if (this.collectibles[i].y > PLAY_ROWS + 3) this.collectibles.splice(i, 1);
      }
      for (let i = this.obstacles.length - 1; i >= 0; i--) {
        this.obstacles[i].y += deltaRows;
        if (this.obstacles[i].y > PLAY_ROWS + 4) this.obstacles.splice(i, 1);
      }
      for (let i = this.projectiles.length - 1; i >= 0; i--) {
        this.projectiles[i].y += deltaRows;
        if (this.projectiles[i].y > PLAY_ROWS + 4) this.projectiles.splice(i, 1);
      }
      for (let i = this.currents.length - 1; i >= 0; i--) {
        this.currents[i].y += deltaRows;
        if (this.currents[i].y > PLAY_ROWS + 6) this.currents.splice(i, 1);
      }
      return;
    }

    const hadMagnet = t.magnetTimer > 0;
    const hadTurbo = t.turboTimer > 0;
    const hadChrono = t.chronoTimer > 0;
    const hadDouble = t.doubleTimer > 0;
    if (t.invulnTimer > 0) t.invulnTimer = Math.max(0, t.invulnTimer - dt);
    if (t.magnetTimer > 0) t.magnetTimer = Math.max(0, t.magnetTimer - dt);
    if (t.turboTimer > 0) t.turboTimer = Math.max(0, t.turboTimer - dt);
    if (t.chronoTimer > 0) t.chronoTimer = Math.max(0, t.chronoTimer - dt);
    if (t.doubleTimer > 0) t.doubleTimer = Math.max(0, t.doubleTimer - dt);
    if (t.nearMissCooldown > 0) t.nearMissCooldown = Math.max(0, t.nearMissCooldown - dt);

    // Emit drop-off events when timed power-ups expire
    if (hadMagnet && t.magnetTimer <= 0) this.emit({ type: 'POWERUP_END', powerup: 'MAGNET', x: t.x, y: t.y });
    if (hadTurbo && t.turboTimer <= 0) {
      // Brief post-Turbo grace window so dropping out of 51 rows/s never instakills on frame 0
      t.invulnTimer = Math.max(t.invulnTimer, 0.45);
      this.emit({ type: 'POWERUP_END', powerup: 'TURBO', x: t.x, y: t.y });
    }
    if (hadChrono && t.chronoTimer <= 0) this.emit({ type: 'POWERUP_END', powerup: 'CHRONO', x: t.x, y: t.y });
    if (hadDouble && t.doubleTimer <= 0) this.emit({ type: 'POWERUP_END', powerup: 'DOUBLE', x: t.x, y: t.y });

    if (this.comboTimer > 0) {
      this.comboTimer -= dt;
      if (this.comboTimer <= 0) this.combo = 0;
    }

    const speed = this.getCurrentScrollSpeed(isAttract);
    const deltaRows = speed * dt;
    this.scrollRowAccum += deltaRows;

    if (!isAttract) {
      this.distance += deltaRows * 0.85;
      this.score += deltaRows * 1.4 * (t.doubleTimer > 0 ? 2 : 1);

      if (!this.summitApproachShown && this.distance >= SUMMIT_APPROACH_ALT) {
        this.summitApproachShown = true;
        this.emit({ type: 'SUMMIT_APPROACH' });
      }

      if (this.distance >= SUMMIT_ALTITUDE) {
        this.distance = SUMMIT_ALTITUDE;
        this.score += SUMMIT_CLEAR_BONUS;
        this.summitCleared = true;
        this.victoryScore = Math.floor(this.score);
        this.state = STATES.FREE_SKY;
        this.skyTime = 0;
        this.skyScrollSpeed = Math.min(20, speed);
        // Clear active power-up timers cleanly for peaceful free flight
        t.shield = false;
        t.invulnTimer = 0;
        t.magnetTimer = 0;
        t.turboTimer = 0;
        t.chronoTimer = 0;
        t.doubleTimer = 0;
        this.obstacles = [];
        this.projectiles = [];
        this.currents = [];
        this.collectibles = [];
        this.emit({ type: 'SUMMIT_CLEAR', score: this.victoryScore, distance: SUMMIT_ALTITUDE });
        return;
      }

      const zInfo = zoneForDistance(this.distance);
      if (zInfo.idx !== this.zoneIdx || zInfo.loop !== this.loopCount) {
        this.zoneIdx = zInfo.idx;
        this.loopCount = zInfo.loop;
        this.emit({ type: 'ZONE_UP', zoneIdx: this.zoneIdx, loopCount: this.loopCount, isFinale: Boolean(zInfo.isFinale) });
      }
    }

    while (this.scrollRowAccum >= 1) {
      this.scrollRowAccum -= 1;
      this.tunnelRows.pop();
      this.tunnelRows.unshift(this.makeTunnelRow(this.generatedRows++, false));
    }

    // Steer turtle
    if (isAttract) {
      for (let i = this.currents.length - 1; i >= 0; i--) {
        this.currents[i].y += deltaRows;
        this.currents[i].phase += dt * 7;
        if (this.currents[i].y > PLAY_ROWS + 6) this.currents.splice(i, 1);
      }
      const lookRow = this.getRowAtY(t.y - 6) || this.getRowAtY(t.y);
      if (lookRow) {
        const spans = getOpenSpans(lookRow);
        const span = spans[0] || { a: 12, b: COLS - 12 };
        let targetX = (span.a + span.b) / 2 + detSin(this.globalTime * 1.7) * 2.5;
        for (const ob of this.obstacles) {
          if (ob.y > t.y - 10 && ob.y < t.y + 1 && Math.abs(ob.x - targetX) < ob.w) {
            targetX += ob.x > (span.a + span.b) / 2 ? -5 : 5;
          }
        }
        targetX = Math.max(span.a + 3, Math.min(span.b - 3, targetX));
        const dx = targetX - t.x;
        t.vx = Math.max(-22, Math.min(22, dx * 6));
        t.x += t.vx * dt;
        t.y = PLAY_ROWS - 6.5 + detSin(this.globalTime * 2.4) * 1.1;
        t.bank = Math.max(-1, Math.min(1, t.vx / 12));
      }
    } else {
      // Update environmental currents & sum true medium drift velocity on the turtle
      let curFx = 0;
      let curFy = 0;
      let hitKind: CurrentKind | null = null;
      for (let i = this.currents.length - 1; i >= 0; i--) {
        const cur = this.currents[i];
        cur.y += deltaRows;
        cur.phase += dt * 4.5;
        const halfH = cur.h * 0.5;
        const distY = Math.abs(t.y - cur.y);
        if (distY < halfH) {
          // Smooth 1.2-row entry/exit feather so gusts feel forceful without sudden teleport jolts
          const edgeRamp = Math.min(1, (halfH - distY) / 1.2);
          curFx += cur.fx * edgeRamp;
          curFy += cur.fy * edgeRamp;
          hitKind = cur.kind;
        }
        if (cur.y > PLAY_ROWS + halfH + 4) {
          this.currents.splice(i, 1);
        }
      }
      this.activeCurrentKind = hitKind;

      const inp = input || {};
      // V3 snappy vertical bounds: downward speed always outpaces scroll speed cleanly
      const maxVyUp = TURTLE_MAX_VY;
      const maxVyDown = Math.max(TURTLE_MAX_VY, speed * 1.1);
      const accelUp = TURTLE_ACCEL * 0.85;
      const accelDown = Math.max(TURTLE_ACCEL * 0.85, maxVyDown * 16.0);
      // Crisp arcade stop (subtle texture hint in Glacial Rift Zone 6 without frustrating slide)
      const dampXBase = this.zoneIdx === 5 ? 0.0005 : 0.000001;
      const dampYBase = 0.000001;

      if (inp.pointerActive) {
        // V3 Direct 1:1 locked-anchor tracking: instant responsiveness as fast as your finger
        // or mouse moves, guarded by continuous multi-substep swept collision below.
        const maxStepX = POINTER_MAX_VX * dt;
        const maxStepY = POINTER_MAX_VY * dt;
        const stepX = Math.max(-maxStepX, Math.min(maxStepX, (inp.pointerTargetX ?? t.x) - t.x));
        const stepY = Math.max(-maxStepY, Math.min(maxStepY, (inp.pointerTargetY ?? t.y) - t.y));
        t.vx = stepX / dt;
        t.vy = stepY / dt;
        t.pointerDriven = true;
      } else {
        if (t.pointerDriven) {
          t.vx = 0;
          t.vy = 0;
          t.pointerDriven = false;
        }
        let ax = 0;
        let ay = 0;
        if (inp.left) ax -= TURTLE_ACCEL;
        if (inp.right) ax += TURTLE_ACCEL;
        if (inp.up) ay -= accelUp;
        if (inp.down) ay += accelDown;

        if (ax !== 0) {
          // Arcade snap-reversal: cancel opposing inertia immediately when snapping back and forth
          if (ax * t.vx < 0) t.vx = 0;
          t.vx = Math.max(-TURTLE_MAX_VX, Math.min(TURTLE_MAX_VX, t.vx + ax * dt));
        } else {
          const dampX = dt === FIXED_DT
            ? (this.zoneIdx === 5 ? DAMP_GLACIAL_FIXED : DAMP_NORMAL_FIXED)
            : Math.pow(dampXBase, dt);
          t.vx *= dampX;
          if (Math.abs(t.vx) < 0.35) t.vx = 0;
        }

        if (ay !== 0) {
          if (ay * t.vy < 0) t.vy = 0;
          t.vy = Math.max(-maxVyUp, Math.min(maxVyDown, t.vy + ay * dt));
        } else {
          const dampY = dt === FIXED_DT ? DAMP_NORMAL_FIXED : Math.pow(dampYBase, dt);
          t.vy *= dampY;
          if (Math.abs(t.vy) < 0.35) t.vy = 0;
        }
      }

      const driftDx = curFx * dt;
      const driftDy = curFy * dt;
      this.lastDriftX = driftDx;
      this.lastDriftY = driftDy;

      t._sweepPrevX = t.x;
      t._sweepPrevY = t.y;
      t.x += t.vx * dt + driftDx;
      t.y += t.vy * dt + driftDy;
      t.x = Math.max(TURTLE_MIN_X, Math.min(TURTLE_MAX_X, t.x));
      t.y = Math.max(TURTLE_MIN_Y, Math.min(TURTLE_MAX_Y, t.y));
      const targetBank = Math.max(-1, Math.min(1, (t.vx + curFx * 0.45) / 14));
      if (inp.pointerActive) {
        const bankAlpha = dt === FIXED_DT ? BANK_ALPHA_FIXED : 1 - Math.exp(-16 * dt);
        t.bank += (targetBank - t.bank) * bankAlpha;
        if (Math.abs(t.bank) < 0.02 && Math.abs(targetBank) < 0.02) t.bank = 0;
      } else {
        t.bank = targetBank;
      }

      if (this.loopCount === 1 && this.zoneIdx === 0) {
        this.zone1Ticks++;
        if (t.y - t._sweepPrevY > 0.01 && t.vy > 0.25) {
          this.zone1BackTicks++;
        }
      }
    }

    const timeScale = t.chronoTimer > 0 ? 0.56 : 1.0;
    const swDx = t.pointerDriven ? (t.x - t._sweepPrevX) : 0;
    const swDy = t.pointerDriven ? (t.y - t._sweepPrevY) : 0;
    // Dynamic substep count for fast sweeps: guarantees <= 0.50 col X / <= 0.40 row Y
    // sample spacing even at 320 cols/s, eliminating tunneling through collectibles, walls, lasers, or bolts.
    const pointerSweepSteps = (Math.abs(swDx) > 0.50 || Math.abs(swDy) > 0.40)
      ? Math.min(12, Math.ceil(Math.max(Math.abs(swDx) / 0.50, Math.abs(swDy) / 0.40)))
      : 1;

    // Update & check collectibles
    for (let i = this.collectibles.length - 1; i >= 0; i--) {
      const c = this.collectibles[i];
      const prevCx = c.x;
      const prevCy = c.y;
      c.y += deltaRows;
      c.pulse += dt * 7;

      if (!isAttract && t.magnetTimer > 0 && c.y >= COLLECTIBLE_OBS_CLEAR_Y && (c.type === 'STAR' || c.type === 'GEM' || c.type === 'RELIC')) {
        const dx = t.x - c.x;
        const dy = t.y - c.y;
        const dist = detHypot(dx, dy);
        if (dist < 13 && dist > 0.1) {
          const pull = (1 - dist / 13) * 38 + 14;
          c.x += (dx / dist) * pull * dt;
          c.y += (dy / dist) * pull * dt;
        }
      }

      if (!isAttract) {
        let collected = false;
        if (pointerSweepSteps === 1) {
          collected = Math.abs(c.x - t.x) < 2.6 && Math.abs(c.y - t.y) < 1.85;
        } else {
          for (let si = 1; si <= pointerSweepSteps; si++) {
            const frac = si / pointerSweepSteps;
            const sx = t._sweepPrevX + swDx * frac;
            const sy = t._sweepPrevY + swDy * frac;
            const cx = prevCx + (c.x - prevCx) * frac;
            const cy = prevCy + (c.y - prevCy) * frac;
            if (Math.abs(cx - sx) < 2.6 && Math.abs(cy - sy) < 1.85) {
              collected = true;
              break;
            }
          }
        }
        if (collected) {
          this.collectItem(c);
          this.collectibles.splice(i, 1);
          continue;
        }
      }

      if (c.y > PLAY_ROWS + 3) {
        this.collectibles.splice(i, 1);
      }
    }

    // Update & check obstacles
    for (let i = this.obstacles.length - 1; i >= 0; i--) {
      const ob = this.obstacles[i];
      const prevObX = ob.x;
      const prevObY = ob.y;
      const prevObPhase = (ob.type === 'LASER' || ob.type === 'SWEEP_LASER') ? ob.phase : 0;
      ob.y += deltaRows;

      if (ob.type === 'DRONE') {
        ob.x += ob.vx * dt * timeScale;
        if (ob.x < ob.minX) { ob.x = ob.minX; ob.vx = Math.abs(ob.vx); }
        if (ob.x > ob.maxX) { ob.x = ob.maxX; ob.vx = -Math.abs(ob.vx); }
      } else if (ob.type === 'LASER') {
        // Scale laser pulse with CHRONO so slow-mo never invalidates a laser's crossing window
        ob.phase += dt * timeScale;
      } else if (ob.type === 'SWEEP_LASER') {
        ob.phase += ob.omega * dt * timeScale;
      } else if (ob.type === 'TURRET' && !isAttract) {
        if (ob.shotsLeft > 0 && ob.y >= 0.4 && ob.y <= 15.5) {
          ob.charge += dt * timeScale;
          if (ob.charge >= ob.fireInterval) {
            // Only fire with clear vertical lead above the turtle (never point-blank)
            if (t.y - ob.y >= 3.8) {
              ob.charge = 0;
              ob.fireInterval = ob.reloadInterval || 0.90;
              ob.shotsLeft--;
              const dir = ob.side < 0 ? 1 : -1;
              const boltVx = dir * (17.0 + Math.min(6.0, (this.distance / SUMMIT_ALTITUDE) * 6.0));
              this.projectiles.push({
                type: 'BOLT',
                x: ob.x + dir * 1.6,
                y: ob.y,
                vx: boltVx,
                nearMissed: false,
              });
              this.emit({ type: 'TURRET_FIRE', x: ob.x, y: ob.y });
            } else {
              ob.shotsLeft = 0; // passed too close to turtle; hold fire cleanly
            }
          }
        }
      } else if (ob.type === 'MISSILE_POD' && !isAttract) {
        if (!ob.launched && ob.y >= 1.0 && ob.y <= 13.0) {
          if (!ob.armed) {
            let activeSeekers = 0;
            for (let pIdx = 0; pIdx < this.projectiles.length; pIdx++) {
              if (this.projectiles[pIdx].type === 'SEEKER') activeSeekers++;
            }
            if (activeSeekers < 2) {
              ob.armed = true;
              ob.lockTimer = 0.42; // clear 0.42s laser sightline lock-on telegraph
              this.emit({ type: 'MISSILE_LOCK', x: ob.x, y: ob.y });
            }
          } else {
            ob.lockTimer -= dt * timeScale;
            if (ob.lockTimer <= 0) {
              ob.launched = true;
              const dir = ob.side < 0 ? 1 : -1;
              // Angle ~32 deg downward into the open tunnel lane so missiles clear the barrel & actively chase
              const baseAng = dir > 0 ? 0.55 : DET_PI - 0.55;
              const rawAim = detAtan2((t.y - ob.y) / SEEKER_Y_SCALE, t.x - ob.x);
              let aimDelta = rawAim - baseAng;
              while (aimDelta > DET_PI) aimDelta -= DET_TWO_PI;
              while (aimDelta < -DET_PI) aimDelta += DET_TWO_PI;
              const initAng = baseAng + Math.max(-0.52, Math.min(0.52, aimDelta));
              const nominalSpd = this.getNominalScrollSpeed(this.distance);
              const maxSpd = Math.min(24.5, Math.max(18.5, nominalSpd * 0.62 + 6.5));
              this.projectiles.push({
                type: 'SEEKER',
                x: ob.x + dir * 1.85,
                y: ob.y,
                ang: initAng,
                speed: 10.5,         // Stage 1: gentle tube ejection before booster ignites
                maxSpeed: maxSpd,    // Stage 2: brisk booster chase speed
                boostTimer: 0.24,
                turnRate: 2.55,      // Fair capped turn rate (~2.4 deg/frame): fast enough to chase, escapable via sharp cuts
                fuel: 4.4,
                armTimer: 0.26,
                nearMissed: false,
              });
              this.emit({ type: 'MISSILE_LAUNCH', x: ob.x, y: ob.y });
            }
          }
        }
      }

      if (!isAttract) {
        let hit = false;
        let close = false;

        if (pointerSweepSteps === 1) {
          if (ob.type === 'LASER') {
            if (isLaserActive(ob) && Math.abs(t.y - ob.y) < 0.95 && t.x > ob.left && t.x < ob.right) {
              hit = true;
            }
          } else if (ob.type === 'SWEEP_LASER') {
            const seg = getSweepLaserSegment(ob);
            const dSq = segmentEllipseDistSq(t.x, t.y, seg.ax, seg.ay, seg.bx, seg.by, 1.35, 0.95);
            if (dSq < 1.0) {
              hit = true;
            } else if (!ob.nearMissed && dSq < 2.65 && ob.y > t.y) {
              close = true;
            }
          } else {
            const dx = Math.abs(t.x - ob.x);
            const dy = Math.abs(t.y - ob.y);
            const hx = ob.w * 0.5 + 1.15;
            const hy = ob.h * 0.5 + 0.8;
            if (dx < hx && dy < hy) {
              hit = true;
            } else if (!ob.nearMissed && dx < hx + 2.3 && dy < hy + 1.1 && ob.y > t.y) {
              close = true;
            }
          }
        } else {
          // Continuous-time multi-substep sweep: evaluates turtle, drone X, laser phase,
          // sweeping laser angle, and vertical scroll at each intermediate frac in (0, 1].
          for (let si = 1; si <= pointerSweepSteps; si++) {
            const frac = si / pointerSweepSteps;
            const sx = t._sweepPrevX + swDx * frac;
            const sy = t._sweepPrevY + swDy * frac;
            const obX = prevObX + (ob.x - prevObX) * frac;
            const obY = prevObY + (ob.y - prevObY) * frac;

            if (ob.type === 'LASER') {
              const sPhase = prevObPhase + (ob.phase - prevObPhase) * frac;
              if (isLaserActiveAt(sPhase, ob.period) && Math.abs(sy - obY) < 0.95 && sx > ob.left && sx < ob.right) {
                hit = true;
                break;
              }
            } else if (ob.type === 'SWEEP_LASER') {
              const sPhase = prevObPhase + (ob.phase - prevObPhase) * frac;
              const seg = getSweepLaserSegment(ob, obY, sPhase);
              const dSq = segmentEllipseDistSq(sx, sy, seg.ax, seg.ay, seg.bx, seg.by, 1.35, 0.95);
              if (dSq < 1.0) {
                hit = true;
                break;
              } else if (si === pointerSweepSteps && !ob.nearMissed && dSq < 2.65 && ob.y > t.y) {
                close = true;
              }
            } else {
              const dx = Math.abs(sx - obX);
              const dy = Math.abs(sy - obY);
              const hx = ob.w * 0.5 + 1.15;
              const hy = ob.h * 0.5 + 0.8;
              if (dx < hx && dy < hy) {
                hit = true;
                break;
              } else if (si === pointerSweepSteps && !ob.nearMissed && dx < hx + 2.3 && dy < hy + 1.1 && ob.y > t.y) {
                close = true;
              }
            }
          }
        }

        if (hit) {
          const causeMap = {
            SPIKE: 'IMPALED ON STALACTITE',
            ROCK: 'CRUSHED BY CAVERN BOULDER',
            DRONE: 'COLLIDED WITH SENTINEL DRONE',
            LASER: 'VAPORIZED BY LASER GATE',
            SWEEP_LASER: 'SLICED BY SWEEPING LASER',
            TURRET: 'SMASHED INTO WALL TURRET',
            MISSILE_POD: 'SMASHED INTO MISSILE POD',
          };
          this.handleCrash(causeMap[ob.type] || 'CAVERN OBSTACLE', i);
          if (this.state !== STATES.PLAYING) return;
          continue;
        } else if (close && t.nearMissCooldown <= 0) {
          ob.nearMissed = true;
          t.nearMissCooldown = 0.45;
          this.nearMissCount++;
          this.awardPoints(50, t.x, t.y - 2, 'hudBright', 'CLOSE SHAVE +');
          this.emit({ type: 'NEAR_MISS', x: t.x, y: t.y });
        }
      }

      if (ob.y > PLAY_ROWS + 4) {
        this.obstacles.splice(i, 1);
      }
    }

    // Update & check projectiles (Turret BOLTs & Heat-Seeking SEEKERs)
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const pr = this.projectiles[i];
      if (!pr) continue;

      if (pr.type === 'BOLT') {
        const prevPrX = pr.x;
        const prevPrY = pr.y;
        pr.x += pr.vx * dt * timeScale;
        pr.y += deltaRows;

        if (pr.y > PLAY_ROWS + 3 || pr.x < 1 || pr.x > COLS - 1) {
          this.projectiles.splice(i, 1);
          continue;
        }

        // Bolt hits cavern wall or fork pillar
        const bRow = this.getRowAtY(pr.y);
        if (bRow && !bRow.openSky) {
          const hitWall = (bRow.left >= 0 && pr.x <= bRow.left + 0.5)
            || (bRow.right < COLS && pr.x >= bRow.right - 0.5)
            || (bRow.forkLeft > 0 && pr.x >= bRow.forkLeft - 0.4 && pr.x <= bRow.forkRight + 0.4);
          if (hitWall) {
            this.emit({ type: 'BOLT_IMPACT', x: pr.x, y: pr.y });
            this.projectiles.splice(i, 1);
            continue;
          }
        }

        if (!isAttract) {
          let hitBolt = false;
          if (pointerSweepSteps === 1) {
            hitBolt = Math.abs(t.x - pr.x) < 1.7 && Math.abs(t.y - pr.y) < 1.05;
          } else {
            for (let si = 1; si <= pointerSweepSteps; si++) {
              const frac = si / pointerSweepSteps;
              const sx = t._sweepPrevX + swDx * frac;
              const sy = t._sweepPrevY + swDy * frac;
              const px = prevPrX + (pr.x - prevPrX) * frac;
              const py = prevPrY + (pr.y - prevPrY) * frac;
              if (Math.abs(sx - px) < 1.7 && Math.abs(sy - py) < 1.05) {
                hitBolt = true;
                break;
              }
            }
          }
          const dx = Math.abs(t.x - pr.x);
          const dy = Math.abs(t.y - pr.y);
          if (hitBolt) {
            if (t.turboTimer > 0) {
              this.awardPoints(100, pr.x, pr.y, 'turbo', 'SMASH +');
              this.emit({ type: 'SMASH', x: pr.x, y: pr.y });
              this.projectiles.splice(i, 1);
              continue;
            }
            const hadShield = t.shield;
            this.handleCrash('HIT BY TURRET BOLT', -1);
            if (this.state !== STATES.PLAYING) return;
            if (hadShield || t.invulnTimer > 0) {
              this.projectiles.splice(i, 1);
              continue;
            }
          } else if (!pr.nearMissed && dx < 3.1 && dy < 1.9 && t.nearMissCooldown <= 0) {
            pr.nearMissed = true;
            t.nearMissCooldown = 0.45;
            this.nearMissCount++;
            this.awardPoints(50, t.x, t.y - 2, 'hudBright', 'CLOSE SHAVE +');
            this.emit({ type: 'NEAR_MISS', x: t.x, y: t.y });
          }
        }
        continue;
      }

      if (pr.type === 'SEEKER') {
        pr.fuel -= dt * timeScale;
        if (pr.armTimer > 0) pr.armTimer = Math.max(0, pr.armTimer - dt * timeScale);
        if (pr.boostTimer > 0) {
          pr.boostTimer = Math.max(0, pr.boostTimer - dt * timeScale);
        } else if (pr.fuel > 1.0) {
          // Stage 2 booster acceleration up to maxSpeed
          pr.speed = Math.min(pr.maxSpeed, pr.speed + 42 * dt * timeScale);
        } else {
          // Low-fuel sputter phase (final 1.0s): speed & homing taper as fuel drains
          pr.speed = Math.max(pr.maxSpeed * 0.72, pr.speed - 6.5 * dt * timeScale);
        }
        if (pr.fuel <= 0) {
          if (!isAttract) {
            this.comboTimer = Math.max(this.comboTimer, 3.2);
            this.awardPoints(120, pr.x, pr.y, 'hudBright', 'OUTRAN +');
          }
          this.emit({ type: 'MISSILE_FIZZLE', x: pr.x, y: pr.y });
          this.projectiles.splice(i, 1);
          continue;
        }

        // Smooth capped-turn-rate homing toward the turtle (weakens in low-fuel sputter window)
        const desiredAng = detAtan2((t.y - pr.y) / SEEKER_Y_SCALE, t.x - pr.x);
        let angDiff = desiredAng - pr.ang;
        while (angDiff > DET_PI) angDiff -= DET_TWO_PI;
        while (angDiff < -DET_PI) angDiff += DET_TWO_PI;
        const turnScale = pr.fuel <= 1.0 ? 0.42 : (pr.boostTimer > 0 ? 0.72 : 1.0);
        const maxTurn = pr.turnRate * turnScale * dt * timeScale;
        pr.ang += Math.max(-maxTurn, Math.min(maxTurn, angDiff));

        const prevPrX = pr.x;
        const prevPrY = pr.y;
        pr.x += detCos(pr.ang) * pr.speed * dt * timeScale;
        pr.y += detSin(pr.ang) * pr.speed * SEEKER_Y_SCALE * dt * timeScale;

        if (pr.y < -3 || pr.y > PLAY_ROWS + 3 || pr.x < 0.5 || pr.x > COLS - 0.5) {
          this.projectiles.splice(i, 1);
          continue;
        }

        // Matador friendly-fire detonations once armed (out of launcher barrel)
        if (pr.armTimer <= 0) {
          // 1. Detonate against cavern walls or fork pillars
          const sRow = this.getRowAtY(pr.y);
          if (sRow && !sRow.openSky) {
            const hitWall = (sRow.left >= 0 && pr.x <= sRow.left + 0.65)
              || (sRow.right < COLS && pr.x >= sRow.right - 0.65)
              || (sRow.forkLeft > 0 && pr.x >= sRow.forkLeft - 0.5 && pr.x <= sRow.forkRight + 0.5);
            if (hitWall) {
              this.comboTimer = Math.max(this.comboTimer, 3.2);
              this.missilesBaited++;
              this.awardPoints(150, pr.x, pr.y, 'warning', 'BAITED +');
              this.emit({ type: 'MISSILE_BAIT', kind: 'WALL', x: pr.x, y: pr.y });
              this.projectiles.splice(i, 1);
              continue;
            }
          }

          // 2. Detonate against obstacles (kills boulders/drones/spikes/turrets/pods; zapped by lasers!)
          let consumed = false;
          for (let j = this.obstacles.length - 1; j >= 0; j--) {
            const ob = this.obstacles[j];
            if (ob.type === 'LASER') {
              if (isLaserActive(ob) && Math.abs(pr.y - ob.y) < 0.9 && pr.x > ob.left && pr.x < ob.right) {
                this.comboTimer = Math.max(this.comboTimer, 3.2);
                this.missilesBaited++;
                this.awardPoints(200, pr.x, pr.y, 'gem', 'ZAPPED +');
                this.emit({ type: 'MISSILE_BAIT', kind: 'LASER', x: pr.x, y: pr.y });
                this.projectiles.splice(i, 1);
                consumed = true;
                break;
              }
            } else if (ob.type === 'SWEEP_LASER') {
              const seg = getSweepLaserSegment(ob);
              if (segmentEllipseDistSq(pr.x, pr.y, seg.ax, seg.ay, seg.bx, seg.by, 1.05, 0.8) < 1.0) {
                this.comboTimer = Math.max(this.comboTimer, 3.2);
                this.missilesBaited++;
                this.awardPoints(200, pr.x, pr.y, 'gem', 'ZAPPED +');
                this.emit({ type: 'MISSILE_BAIT', kind: 'LASER', x: pr.x, y: pr.y });
                this.projectiles.splice(i, 1);
                consumed = true;
                break;
              }
            } else if (Math.abs(pr.x - ob.x) < ob.w * 0.5 + 0.9 && Math.abs(pr.y - ob.y) < ob.h * 0.5 + 0.8) {
              this.combo++;
              this.comboTimer = 3.2;
              if (this.combo > this.maxCombo) this.maxCombo = this.combo;
              this.missilesBaited++;
              this.missileKills++;
              this.awardPoints(300, ob.x, ob.y, 'turbo', 'DETONATE +');
              this.emit({ type: 'MISSILE_KILL', targetType: ob.type, x: ob.x, y: ob.y });
              this.obstacles.splice(j, 1);
              this.projectiles.splice(i, 1);
              consumed = true;
              break;
            }
          }
          if (consumed) continue;

          // 3. Mid-air clash with another Seeker Missile
          let clashed = false;
          for (let k = i - 1; k >= 0; k--) {
            const other = this.projectiles[k];
            if (other && other.type === 'SEEKER' && other.armTimer <= 0) {
              if (detHypot(pr.x - other.x, (pr.y - other.y) / SEEKER_Y_SCALE) < 1.85) {
                this.combo += 2;
                this.comboTimer = 3.2;
                if (this.combo > this.maxCombo) this.maxCombo = this.combo;
                this.missilesBaited += 2;
                this.missileKills++;
                this.awardPoints(400, pr.x, pr.y, 'relic', 'CLASH +');
                this.emit({ type: 'MISSILE_KILL', targetType: 'SEEKER', x: pr.x, y: pr.y });
                this.projectiles.splice(i, 1);
                this.projectiles.splice(k, 1);
                i--;
                clashed = true;
                break;
              }
            }
          }
          if (clashed) continue;
        }

        // 4. Seeker vs Turtle
        if (!isAttract) {
          let hitSeeker = false;
          if (pointerSweepSteps === 1) {
            hitSeeker = Math.abs(t.x - pr.x) < 1.65 && Math.abs(t.y - pr.y) < 1.15;
          } else {
            for (let si = 1; si <= pointerSweepSteps; si++) {
              const frac = si / pointerSweepSteps;
              const sx = t._sweepPrevX + swDx * frac;
              const sy = t._sweepPrevY + swDy * frac;
              const px = prevPrX + (pr.x - prevPrX) * frac;
              const py = prevPrY + (pr.y - prevPrY) * frac;
              if (Math.abs(sx - px) < 1.65 && Math.abs(sy - py) < 1.15) {
                hitSeeker = true;
                break;
              }
            }
          }
          const dx = Math.abs(t.x - pr.x);
          const dy = Math.abs(t.y - pr.y);
          if (hitSeeker) {
            if (t.turboTimer > 0) {
              this.awardPoints(150, pr.x, pr.y, 'turbo', 'SMASH +');
              this.emit({ type: 'SMASH', x: pr.x, y: pr.y });
              this.projectiles.splice(i, 1);
              continue;
            }
            const hadShield = t.shield;
            this.handleCrash('STRUCK BY SEEKER MISSILE', -1);
            if (this.state !== STATES.PLAYING) return;
            if (hadShield || t.invulnTimer > 0) {
              this.projectiles.splice(i, 1);
              continue;
            }
          } else if (!pr.nearMissed && dx < 3.3 && dy < 2.1 && t.nearMissCooldown <= 0) {
            pr.nearMissed = true;
            t.nearMissCooldown = 0.45;
            this.nearMissCount++;
            this.awardPoints(60, t.x, t.y - 2, 'hudBright', 'EVADED +');
            this.emit({ type: 'NEAR_MISS', x: t.x, y: t.y });
          }
        }
      }
    }

    // Check tunnel wall & fork pillar collision
    if (!isAttract) {
      if (pointerSweepSteps === 1) {
        // Exact original sequential wall-row check (preserves 100% keyboard/solver/turbo determinism)
        const checkRows = [this.getRowAtY(t.y - 0.5), this.getRowAtY(t.y + 0.5)];
        for (const row of checkRows) {
          if (!row || row.openSky) continue;
          const hitLeftWall = row.left >= 0 && (t.x - SHELL_HALF) <= row.left;
          const hitRightWall = row.right < COLS && (t.x + SHELL_HALF) >= row.right;
          const hitFork = row.forkLeft > 0 && (t.x + SHELL_HALF) >= row.forkLeft && (t.x - SHELL_HALF) <= row.forkRight;

          if (hitLeftWall || hitRightWall || hitFork) {
            if (t.turboTimer > 0) {
              if (hitLeftWall) { t.x = row.left + SHELL_HALF + 0.5; t.vx = Math.abs(t.vx) * 0.5 + 4; }
              if (hitRightWall) { t.x = row.right - SHELL_HALF - 0.5; t.vx = -Math.abs(t.vx) * 0.5 - 4; }
              if (hitFork) {
                const midFork = (row.forkLeft + row.forkRight) / 2;
                t.x = t.x < midFork ? row.forkLeft - SHELL_HALF - 0.5 : row.forkRight + SHELL_HALF + 0.5;
              }
              this.emit({ type: 'WALL_BOUNCE', x: t.x, y: t.y });
              if (t.pointerDriven) break; // prevent double-bounce / WALL_BOUNCE flood on touch
            } else {
              this.handleCrash(hitFork ? 'SMASHED INTO FORK PILLAR' : 'SCRAPED CAVERN WALL');
              if (this.state !== STATES.PLAYING) return;
              break;
            }
          } else if (t.nearMissCooldown <= 0) {
            const nearLeft = (t.x - SHELL_HALF) - row.left < 1.1;
            const nearRight = row.right - (t.x + SHELL_HALF) < 1.1;
            // Deterministic wall-skim trigger (no gameplay RNG burn)
            if ((nearLeft || nearRight) && (this.tick % 13 === 0)) {
              t.nearMissCooldown = 0.9;
              this.nearMissCount++;
              this.awardPoints(35, t.x, t.y - 2, 'hudBright', 'WALL SKIM +');
              this.emit({ type: 'NEAR_MISS', x: t.x, y: t.y });
            }
          }
        }
      } else {
        // Continuous-time pointer wall/fork sweep in scrolling coordinates
        let bouncedThisTick = false;
        for (let si = 1; si <= pointerSweepSteps && !bouncedThisTick; si++) {
          const frac = si / pointerSweepSteps;
          let wx = t._sweepPrevX + swDx * frac;
          // Evaluate row lookup at intermediate scroll time (rows shifted down by deltaRows * (1 - frac))
          const wyScroll = (t._sweepPrevY + swDy * frac) + deltaRows * (1 - frac);
          const checkRows = [this.getRowAtY(wyScroll - 0.5), this.getRowAtY(wyScroll + 0.5)];
          for (const row of checkRows) {
            if (!row || row.openSky) continue;
            const hitLeftWall = row.left >= 0 && (wx - SHELL_HALF) <= row.left;
            const hitRightWall = row.right < COLS && (wx + SHELL_HALF) >= row.right;
            const hitFork = row.forkLeft > 0 && (wx + SHELL_HALF) >= row.forkLeft && (wx - SHELL_HALF) <= row.forkRight;

            if (hitLeftWall || hitRightWall || hitFork) {
              if (t.turboTimer > 0) {
                if (hitLeftWall) { t.x = row.left + SHELL_HALF + 0.5; t.vx = Math.abs(t.vx) * 0.5 + 4; }
                if (hitRightWall) { t.x = row.right - SHELL_HALF - 0.5; t.vx = -Math.abs(t.vx) * 0.5 - 4; }
                if (hitFork) {
                  const midFork = (row.forkLeft + row.forkRight) / 2;
                  t.x = wx < midFork ? row.forkLeft - SHELL_HALF - 0.5 : row.forkRight + SHELL_HALF + 0.5;
                }
                wx = t.x;
                this.emit({ type: 'WALL_BOUNCE', x: t.x, y: t.y });
                bouncedThisTick = true;
                break;
              } else {
                this.handleCrash(hitFork ? 'SMASHED INTO FORK PILLAR' : 'SCRAPED CAVERN WALL');
                if (this.state !== STATES.PLAYING) return;
                bouncedThisTick = true;
                break;
              }
            } else if (si === pointerSweepSteps && t.nearMissCooldown <= 0) {
              const nearLeft = (t.x - SHELL_HALF) - row.left < 1.1;
              const nearRight = row.right - (t.x + SHELL_HALF) < 1.1;
              if ((nearLeft || nearRight) && (this.tick % 13 === 0)) {
                t.nearMissCooldown = 0.9;
                this.nearMissCount++;
                this.awardPoints(35, t.x, t.y - 2, 'hudBright', 'WALL SKIM +');
                this.emit({ type: 'NEAR_MISS', x: t.x, y: t.y });
              }
            }
          }
        }
      }
    }
  }
}
