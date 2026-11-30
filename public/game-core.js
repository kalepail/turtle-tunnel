// =============================================================================
// TERRAPIN TUNNEL — DETERMINISTIC SEEDED CORE SIMULATION
// Pure ES module (zero DOM / Canvas / Audio). Runs identically in Browser & Node.
// =============================================================================

export const COLS = 54;
export const ROWS = 38;
export const HUD_TOP_ROWS = 3;
export const HUD_BOT_ROWS = 2;
export const PLAY_TOP = HUD_TOP_ROWS;
export const PLAY_BOT = ROWS - HUD_BOT_ROWS;
export const PLAY_ROWS = PLAY_BOT - PLAY_TOP;
export const BUFFER_ROWS = PLAY_ROWS + 6;

export const FIXED_DT = 1 / 60;
export const BASE_SPEED = 11.5;
export const SUMMIT_ALTITUDE = 10500;       // 5 full loops x 5 zones x 420m (~8-9 min 1CC clear)
export const SUMMIT_APPROACH_ALT = 10200;   // surface warning banner
export const SUMMIT_OPEN_ALT = 10435;       // cavern walls begin flaring open into sky
export const SUMMIT_CLEAR_BONUS = 10000;
export const SHELL_HALF = 1.55;

export const TURTLE_ACCEL = 135;
export const TURTLE_MAX_VX = 28;
export const TURTLE_MAX_VY = 18;
export const TURTLE_MIN_X = 2.5;
export const TURTLE_MAX_X = COLS - 3.5;
export const TURTLE_MIN_Y = 1.6;
export const TURTLE_MAX_Y = PLAY_ROWS - 1.8;
export const SKY_MIN_Y = 1.6;
export const SKY_MAX_Y = PLAY_ROWS - 1.8;

export const LASER_PERIOD = 2.5;
export const LASER_WARN_AT = 0.75;
export const LASER_ACTIVE_AT = 1.45;

export const STATES = Object.freeze({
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
export function normalizeSeedLabel(seed) {
  if (seed === undefined || seed === null || seed === '') return 'TERRAPIN-01';
  const str = String(seed).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
  return str || 'TERRAPIN-01';
}

export function hashSeed(seed) {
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

export function createRng(seedUint32) {
  let state = seedUint32 >>> 0;
  return function next() {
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
export function zoneForDistance(m) {
  const raw = Math.floor(m / 420);
  return {
    idx: raw % 5,
    loop: Math.floor(raw / 5) + 1,
  };
}

export function isLaserActiveAt(phase, period = LASER_PERIOD) {
  const t = ((phase % period) + period) % period;
  return t >= LASER_ACTIVE_AT;
}

export function isLaserWarningAt(phase, period = LASER_PERIOD) {
  const t = ((phase % period) + period) % period;
  return t >= LASER_WARN_AT && t < LASER_ACTIVE_AT;
}

export function isLaserActive(ob) {
  return isLaserActiveAt(ob.phase, ob.period);
}

export function isLaserWarning(ob) {
  return isLaserWarningAt(ob.phase, ob.period);
}

export function getOpenSpans(row) {
  if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
    return [
      { a: row.left + 2, b: row.forkLeft - 2, wallLeft: row.left, wallRight: row.forkLeft },
      { a: row.forkRight + 2, b: row.right - 2, wallLeft: row.forkRight, wallRight: row.right },
    ].filter(s => s.b - s.a >= 5);
  }
  return [{ a: row.left + 2, b: row.right - 2, wallLeft: row.left, wallRight: row.right }];
}

/**
 * Exact navigable turtle center-X intervals for a tunnel row (with optional safety pad).
 */
export function getNavigableIntervals(row, pad = 0) {
  const margin = SHELL_HALF + pad;
  if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
    const out = [];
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

function mergeIntervals(intervals) {
  if (intervals.length <= 1) return intervals;
  intervals.sort((a, b) => a[0] - b[0]);
  const out = [intervals[0].slice()];
  for (let i = 1; i < intervals.length; i++) {
    const prev = out[out.length - 1];
    if (intervals[i][0] <= prev[1] + 1e-6) {
      prev[1] = Math.max(prev[1], intervals[i][1]);
    } else {
      out.push(intervals[i].slice());
    }
  }
  return out;
}

function intersectIntervals(aList, bList) {
  const out = [];
  for (const a of aList) {
    for (const b of bList) {
      const lo = Math.max(a[0], b[0]);
      const hi = Math.min(a[1], b[1]);
      if (hi > lo) out.push([lo, hi]);
    }
  }
  return mergeIntervals(out);
}

function subtractInterval(list, cutLo, cutHi) {
  const out = [];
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

function expandIntervals(list, delta) {
  return mergeIntervals(list.map(([lo, hi]) => [lo - delta, hi + delta]));
}

function maxIntervalWidth(list) {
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
  constructor(options = {}) {
    this.emitEvents = options.emitEvents !== false;
    this.ignorePowerups = Boolean(options.ignorePowerups);
    this.seedLabel = normalizeSeedLabel(options.seed ?? 'TERRAPIN-01');
    this.seedUint32 = hashSeed(this.seedLabel);
    this.rng = createRng(this.seedUint32);
    this.reset(options.initialState || STATES.ATTRACT, options.seed);
  }

  reset(targetState = STATES.PLAYING, seedOverride = undefined) {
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
    this.nearMissCount = 0;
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
    };

    this.tunnelRows = [];
    for (let i = 0; i < BUFFER_ROWS; i++) {
      this.tunnelRows.unshift(this.makeTunnelRow(this.generatedRows++, true));
    }
  }

  emit(ev) {
    if (this.emitEvents) this.events.push(ev);
  }

  drainEvents() {
    if (this.events.length === 0) return [];
    const out = this.events;
    this.events = [];
    return out;
  }

  /**
   * 5-loop escalation curve up to SUMMIT_ALTITUDE (10,500m):
   * - Loop 1 (0..2100m): 11.5 -> 22.8 rows/s
   * - Loops 2-5 (2100..10500m): continues climbing to 33.2 rows/s
   */
  getNominalScrollSpeed(dist = this.distance) {
    const early = Math.min(1, dist / 2100);
    const late = Math.max(0, Math.min(1, (dist - 2100) / (SUMMIT_ALTITUDE - 2100)));
    return this.baseSpeed * (1 + early * 0.98 + late * 0.90);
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
    this.collectibles = [];
    this.turtle.x = COLS / 2;
    this.turtle.y = 20.5;
    this.turtle.vx = 0;
    this.turtle.vy = 0;
    this.turtle.invulnTimer = 3.5;
  }

  getMultiplier() {
    const comboMult = Math.min(5, 1 + Math.floor(this.combo / 5));
    return comboMult * (this.turtle.doubleTimer > 0 ? 2 : 1);
  }

  getRowAtY(py) {
    const idx = Math.floor(py - (-2 + this.scrollRowAccum));
    if (idx < 0 || idx >= this.tunnelRows.length) return null;
    return this.tunnelRows[idx];
  }

  // ---------------------------------------------------------------------------
  // PROCEDURAL TUNNEL & OBSTACLE GENERATOR (WITH KINEMATIC FEASIBILITY GUARD)
  // ---------------------------------------------------------------------------
  makeTunnelRow(rowNum, isSafeIntro = false) {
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
          zone: 4,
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

    // 5-loop escalation: tunnel narrows from 28 -> 18 in Loop 1, then down to 15 in Loops 4-5
    const diff = Math.min(1, this.distance / 2400);
    const lateRamp = Math.max(0, Math.min(1, (this.distance - 2100) / (SUMMIT_ALTITUDE - 2100)));
    const minW = Math.max(15, Math.round(28 - diff * 10 - lateRamp * 3));
    const maxW = Math.max(20, Math.round(34 - diff * 10 - lateRamp * 4));

    if (isSafeIntro) {
      this.tunnelCenter = COLS / 2;
      this.tunnelWidth = 32;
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
    if (rowNum % 14 === 0) {
      const margin = 6;
      const halfW = this.tunnelWidth / 2;
      const minC = margin + halfW;
      const maxC = COLS - margin - halfW;
      const swing = 8 + diff * 9;
      this.tunnelTargetCenter = Math.max(
        minC,
        Math.min(maxC, this.tunnelCenter + (rng() * 2 - 1) * swing)
      );
      this.tunnelTargetWidth = minW + rng() * (maxW - minW);
    }

    // Smoothly steer center with curvature bounded strictly below turtle's max lateral velocity
    const nominalSpeedNow = this.getNominalScrollSpeed(this.distance);
    const maxStep = Math.min(0.58 + diff * 0.28, (TURTLE_MAX_VX * 0.78) / nominalSpeedNow);
    const dc = Math.max(
      -maxStep,
      Math.min(
        maxStep,
        (this.tunnelTargetCenter - this.tunnelCenter) * 0.12 + Math.sin(this.tunnelNoisePhase) * 0.22
      )
    );
    this.tunnelCenter += dc;
    this.tunnelWidth += (this.tunnelTargetWidth - this.tunnelWidth) * 0.08;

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
          y: -1.5,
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
      this.rowsSinceObstacle >= 4 &&
      (right - left) >= 28 &&
      rowNum > 55 &&
      rng() < 0.035
    ) {
      this.forkRemaining = 14 + Math.floor(rng() * 10);
      this.forkCenter = Math.round((left + right) / 2 + (rng() * 4 - 2));
      this.forkHalfW = 2;
      this.forkCooldown = 65;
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
    const maxLateralPerRow = 15.5 / nominalSpeed;
    const rowNav = getNavigableIntervals({ ...row, left: baseLeft, right: baseRight }, 0.45);
    const expanded = expandIntervals(this.safeIntervals, maxLateralPerRow);
    const nextSafe = intersectIntervals(expanded, rowNav);
    this.safeIntervals = nextSafe.length > 0 ? nextSafe : rowNav;

    this.rowsSinceObstacle++;
    if (this.laserCooldown > 0) this.laserCooldown--;

    // Stop spawning new hazards right before the summit breach so the cavern mouth clears cleanly
    if ((this.state === STATES.PLAYING || this.state === STATES.ATTRACT) && this.distance < SUMMIT_OPEN_ALT - 25) {
      this.spawnForRow(row, diff);
    }

    return row;
  }

  /**
   * Check whether placing a static obstacle (SPIKE/ROCK) still leaves a kinematically
   * reachable lane of at least `minLane` cols in `this.safeIntervals`.
   */
  testStaticObstacleFeasible(x, w, minLane = 1.9, extraPad = 0.65) {
    const cutHalf = w * 0.5 + 1.15 + extraPad;
    const remaining = subtractInterval(this.safeIntervals, x - cutHalf, x + cutHalf);
    if (maxIntervalWidth(remaining) >= minLane) {
      return remaining;
    }
    return null;
  }

  /**
   * Pick an initial LASER phase so at least one altitude in [16.0, 27.5] stays
   * OFF/WARNING across its crossing window (+/- 0.20s) at nominal scroll speed.
   */
  pickLegalLaserPhase(rng, nominalSpeed) {
    const margin = 0.20;
    const bandMinY = 16.0;
    const bandMaxY = 27.5;
    const isPhasePassable = (p0) => {
      for (let y = bandMinY; y <= bandMaxY; y += 1.0) {
        const tStart = (y - 0.95 - (-1.5)) / nominalSpeed - margin;
        const tEnd = (y + 0.95 - (-1.5)) / nominalSpeed + margin;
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
    const targetY = rng() < 0.5 ? 17.0 : 26.5;
    const tMid = (targetY + 1.5) / nominalSpeed;
    return (((0.65 - tMid) % LASER_PERIOD) + LASER_PERIOD) % LASER_PERIOD;
  }

  spawnForRow(row, diff) {
    const rng = this.rng;
    const spans = getOpenSpans(row);
    if (spans.length === 0) return;

    // 1. Flowing star/gem flight lines
    if (this.gemLineRemaining > 0) {
      this.gemLineCol += this.gemLineDrift;
      const span = spans.reduce((best, s) => {
        const mid = (s.a + s.b) / 2;
        return Math.abs(mid - this.gemLineCol) < Math.abs((best.a + best.b) / 2 - this.gemLineCol) ? s : best;
      }, spans[0]);
      this.gemLineCol = Math.max(span.a + 1, Math.min(span.b - 1, this.gemLineCol));
      const nearObs = this.obstacles.some(ob => ob.y < 1.5 && Math.abs(ob.x - this.gemLineCol) < ob.w * 0.65 + 2.2);
      if (!nearObs) {
        this.collectibles.push({
          type: (this.gemLineRemaining === 1 && rng() < 0.45) ? 'GEM' : 'STAR',
          x: this.gemLineCol,
          y: -1.5,
          vx: 0,
          pulse: rng() * 6,
        });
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
        y: -1.5,
        vx: 0,
        pulse: rng() * 6,
      });
    }

    // 2. Power-ups
    this.powerupCooldown--;
    if (this.powerupCooldown <= 0 && rng() < 0.08) {
      const span = spans[Math.floor(rng() * spans.length)];
      const types = ['SHIELD', 'MAGNET', 'TURBO', 'CHRONO', 'DOUBLE'];
      let pick = types[Math.floor(rng() * types.length)];
      // Keep power-up RNG independent of player shield state so seeds stay deterministic
      if (rng() < 0.12) pick = 'SHIELD';
      this.collectibles.push({
        type: pick,
        x: (span.a + span.b) / 2 + (rng() * 4 - 2),
        y: -1.5,
        vx: 0,
        pulse: 0,
      });
      this.powerupCooldown = 52 + Math.floor(rng() * 34);
    }

    // 3. Obstacles — intense density, with surgical anti-impossibility invariants
    this.obstacleCooldown--;
    const minCd = Math.max(7, Math.round(14 - diff * 7));
    if (this.obstacleCooldown <= 0 && row.rowNum > 22) {
      const span = spans[Math.floor(rng() * spans.length)];
      const spanW = span.b - span.a;
      if (spanW >= 11) {
        const roll = rng();
        let spawned = null;

        // A. Pulsing Laser Gate (Zone 3+, no fork, strictly spaced + guaranteed legal crossing altitude)
        if (
          row.zone >= 2 &&
          row.forkLeft < 0 &&
          spanW >= 14 &&
          this.laserCooldown <= 0 &&
          this.rowsSinceObstacle >= 8 &&
          roll < 0.18
        ) {
          const nominalSpeed = this.getNominalScrollSpeed(this.distance);
          spawned = {
            type: 'LASER',
            x: (row.left + row.right) / 2,
            y: -1.5,
            left: row.left + 1,
            right: row.right - 1,
            phase: this.pickLegalLaserPhase(rng, nominalSpeed),
            period: LASER_PERIOD,
            w: row.right - row.left - 2,
            h: 1,
            nearMissed: false,
          };
          this.obstacleCooldown = minCd + 8;
          this.laserCooldown = 48; // guarantees full vertical recovery before next laser
        }
        // B. Patrol Sentinel Drone (Zone 2+, requires clear patrol width & no tight back-to-back jam)
        else if (row.zone >= 1 && spanW >= 12 && this.rowsSinceObstacle >= 7 && roll < 0.42) {
          const minX = span.a + 2.5;
          const maxX = span.b - 2.5;
          if (maxX - minX >= 3.5) {
            spawned = {
              type: 'DRONE',
              x: (minX + maxX) / 2,
              y: -1.5,
              minX,
              maxX,
              vx: (rng() < 0.5 ? -1 : 1) * (5.5 + diff * 4.5),
              w: 4.2,
              h: 1.0,
              nearMissed: false,
            };
            this.obstacleCooldown = minCd + 4;
          }
        }
        // C. Wall Spike / Stalactite (attached to the chosen span wall)
        else if (roll < 0.72) {
          const firstLeft = rng() < 0.5;
          const len = Math.min(6, Math.max(3, Math.floor(spanW * 0.28)));
          const sides = firstLeft ? [true, false] : [false, true];
          const alcoveActive = this.alcoveRemaining > 0 || this.alcoveExitCooldown > 0;
          for (const fromLeft of sides) {
            if (alcoveActive && ((fromLeft && this.alcoveSide < 0) || (!fromLeft && this.alcoveSide > 0))) {
              continue;
            }
            const sx = fromLeft
              ? span.wallLeft + len / 2 + 0.5
              : span.wallRight - len / 2 - 0.5;
            const surviving = this.testStaticObstacleFeasible(sx, len);
            if (surviving) {
              this.safeIntervals = surviving;
              spawned = {
                type: 'SPIKE',
                side: fromLeft ? -1 : 1,
                x: sx,
                y: -1.5,
                w: len,
                h: 1.2,
                nearMissed: false,
              };
              this.obstacleCooldown = minCd;
              break;
            }
          }
        }
        // D. Floating Boulder / Stalactite Pillar
        else {
          const rockW = 3.8;
          const alcoveActive = this.alcoveRemaining > 0 || this.alcoveExitCooldown > 0;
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
                y: -1.5,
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
          if (spawned.type !== 'LASER') {
            this.collectibles = this.collectibles.filter(c =>
              !(c.y < 1.5 && Math.abs(c.x - spawned.x) < spawned.w * 0.65 + 2.2)
            );
          }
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
  awardPoints(base, x, y, kind = 'POINTS', labelPrefix = '+') {
    const mult = this.getMultiplier();
    const gained = Math.round(base * mult);
    this.score += gained;
    this.emit({ type: 'FLOAT', x, y, text: `${labelPrefix}${gained}`, kind });
    return gained;
  }

  collectItem(item) {
    if (item.type === 'STAR' || item.type === 'GEM' || item.type === 'RELIC') {
      this.combo++;
      this.comboTimer = 3.2;
      if (this.combo > this.maxCombo) this.maxCombo = this.combo;
      this.gemsCollected++;

      if (item.type === 'STAR') {
        const gained = this.awardPoints(25, item.x, item.y, 'star');
        this.emit({ type: 'STAR', x: item.x, y: item.y, gained, combo: this.combo });
      } else if (item.type === 'GEM') {
        const gained = this.awardPoints(100, item.x, item.y, 'gem');
        this.emit({ type: 'GEM', x: item.x, y: item.y, gained, combo: this.combo });
      } else {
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

  handleCrash(cause, obstacleIdx = -1) {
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
            Math.abs((a.a + a.b) / 2 - t.x) < Math.abs((b.a + b.b) / 2 - t.x) ? a : b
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
  step(dt = FIXED_DT, input = null) {
    this.tick++;
    this.globalTime += dt;

    if (this.state === STATES.PAUSED || this.state === STATES.GAMEOVER) {
      return;
    }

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

      // Free-flight steering across the full open sky (keyboard or relative touch)
      const inp = input || {};
      if (inp.pointerActive) {
        const desiredVx = Math.max(-TURTLE_MAX_VX, Math.min(TURTLE_MAX_VX, (inp.pointerTargetX - t.x) * 14));
        const desiredVy = Math.max(-TURTLE_MAX_VY, Math.min(TURTLE_MAX_VY, (inp.pointerTargetY - t.y) * 12));
        const maxDvX = TURTLE_ACCEL * dt;
        const maxDvY = TURTLE_ACCEL * 0.9 * dt;
        t.vx += Math.max(-maxDvX, Math.min(maxDvX, desiredVx - t.vx));
        t.vy += Math.max(-maxDvY, Math.min(maxDvY, desiredVy - t.vy));
      } else {
        let ax = 0;
        let ay = 0;
        if (inp.left) ax -= TURTLE_ACCEL * 0.85;
        if (inp.right) ax += TURTLE_ACCEL * 0.85;
        if (inp.up) ay -= TURTLE_ACCEL * 0.75;
        if (inp.down) ay += TURTLE_ACCEL * 0.75;

        if (ax !== 0) {
          t.vx = Math.max(-TURTLE_MAX_VX * 0.85, Math.min(TURTLE_MAX_VX * 0.85, t.vx + ax * dt));
        } else {
          t.vx *= Math.pow(0.015, dt);
          if (Math.abs(t.vx) < 0.2) t.vx = 0;
        }
        if (ay !== 0) {
          t.vy = Math.max(-TURTLE_MAX_VY * 0.85, Math.min(TURTLE_MAX_VY * 0.85, t.vy + ay * dt));
        } else {
          t.vy *= Math.pow(0.015, dt);
          if (Math.abs(t.vy) < 0.2) t.vy = 0;
        }
      }

      t.x = Math.max(TURTLE_MIN_X + 0.5, Math.min(TURTLE_MAX_X - 0.5, t.x + t.vx * dt));
      t.y = Math.max(SKY_MIN_Y, Math.min(SKY_MAX_Y, t.y + t.vy * dt));
      t.bank = Math.max(-1, Math.min(1, t.vx / 14));

      // Let any leftover cavern entities finish drifting peacefully offscreen
      for (let i = this.collectibles.length - 1; i >= 0; i--) {
        this.collectibles[i].y += deltaRows;
        if (this.collectibles[i].y > PLAY_ROWS + 3) this.collectibles.splice(i, 1);
      }
      for (let i = this.obstacles.length - 1; i >= 0; i--) {
        this.obstacles[i].y += deltaRows;
        if (this.obstacles[i].y > PLAY_ROWS + 4) this.obstacles.splice(i, 1);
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
        this.collectibles = [];
        this.emit({ type: 'SUMMIT_CLEAR', score: this.victoryScore, distance: SUMMIT_ALTITUDE });
        return;
      }

      const zInfo = zoneForDistance(this.distance);
      if (zInfo.idx !== this.zoneIdx || zInfo.loop !== this.loopCount) {
        this.zoneIdx = zInfo.idx;
        this.loopCount = zInfo.loop;
        this.emit({ type: 'ZONE_UP', zoneIdx: this.zoneIdx, loopCount: this.loopCount });
      }
    }

    while (this.scrollRowAccum >= 1) {
      this.scrollRowAccum -= 1;
      this.tunnelRows.pop();
      this.tunnelRows.unshift(this.makeTunnelRow(this.generatedRows++, false));
    }

    // Steer turtle
    if (isAttract) {
      const lookRow = this.getRowAtY(t.y - 6) || this.getRowAtY(t.y);
      if (lookRow) {
        const spans = getOpenSpans(lookRow);
        const span = spans[0] || { a: 12, b: COLS - 12 };
        let targetX = (span.a + span.b) / 2 + Math.sin(this.globalTime * 1.7) * 2.5;
        for (const ob of this.obstacles) {
          if (ob.y > t.y - 10 && ob.y < t.y + 1 && Math.abs(ob.x - targetX) < ob.w) {
            targetX += ob.x > (span.a + span.b) / 2 ? -5 : 5;
          }
        }
        targetX = Math.max(span.a + 3, Math.min(span.b - 3, targetX));
        const dx = targetX - t.x;
        t.vx = Math.max(-22, Math.min(22, dx * 6));
        t.x += t.vx * dt;
        t.y = PLAY_ROWS - 6.5 + Math.sin(this.globalTime * 2.4) * 1.1;
        t.bank = Math.max(-1, Math.min(1, t.vx / 12));
      }
    } else {
      const inp = input || {};
      // Downward speed matches current scroll speed so pulling back down stays crisp even in Loop 5
      const maxVyUp = TURTLE_MAX_VY;
      const maxVyDown = Math.max(TURTLE_MAX_VY, speed);
      const accelDown = Math.max(TURTLE_ACCEL * 0.85, maxVyDown * 8.0);

      if (inp.pointerActive) {
        const desiredVx = Math.max(-TURTLE_MAX_VX, Math.min(TURTLE_MAX_VX, (inp.pointerTargetX - t.x) * 16));
        const desiredVy = Math.max(-maxVyUp, Math.min(maxVyDown, (inp.pointerTargetY - t.y) * 16));
        const maxDvX = TURTLE_ACCEL * dt;
        const maxDvY = (desiredVy > t.vy ? Math.max(TURTLE_ACCEL * 0.9, accelDown) : TURTLE_ACCEL * 0.9) * dt;
        t.vx += Math.max(-maxDvX, Math.min(maxDvX, desiredVx - t.vx));
        t.vy += Math.max(-maxDvY, Math.min(maxDvY, desiredVy - t.vy));
      } else {
        let ax = 0;
        let ay = 0;
        if (inp.left) ax -= TURTLE_ACCEL;
        if (inp.right) ax += TURTLE_ACCEL;
        if (inp.up) ay -= TURTLE_ACCEL * 0.85;
        if (inp.down) ay += accelDown;

        if (ax !== 0) {
          t.vx = Math.max(-TURTLE_MAX_VX, Math.min(TURTLE_MAX_VX, t.vx + ax * dt));
        } else {
          t.vx *= Math.pow(0.0005, dt);
          if (Math.abs(t.vx) < 0.25) t.vx = 0;
        }

        if (ay !== 0) {
          t.vy = Math.max(-maxVyUp, Math.min(maxVyDown, t.vy + ay * dt));
        } else {
          t.vy *= Math.pow(0.001, dt);
          if (Math.abs(t.vy) < 0.25) t.vy = 0;
        }
      }

      t.x += t.vx * dt;
      t.y += t.vy * dt;
      t.x = Math.max(TURTLE_MIN_X, Math.min(TURTLE_MAX_X, t.x));
      t.y = Math.max(TURTLE_MIN_Y, Math.min(TURTLE_MAX_Y, t.y));
      t.bank = Math.max(-1, Math.min(1, t.vx / 14));
    }

    // Update & check collectibles
    for (let i = this.collectibles.length - 1; i >= 0; i--) {
      const c = this.collectibles[i];
      c.y += deltaRows;
      c.pulse += dt * 7;

      if (!isAttract && t.magnetTimer > 0 && (c.type === 'STAR' || c.type === 'GEM' || c.type === 'RELIC')) {
        const dx = t.x - c.x;
        const dy = t.y - c.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 13 && dist > 0.1) {
          const pull = (1 - dist / 13) * 38 + 14;
          c.x += (dx / dist) * pull * dt;
          c.y += (dy / dist) * pull * dt;
        }
      }

      if (!isAttract) {
        if (Math.abs(c.x - t.x) < 2.6 && Math.abs(c.y - t.y) < 1.85) {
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
      ob.y += deltaRows;

      if (ob.type === 'DRONE') {
        ob.x += ob.vx * dt;
        if (ob.x < ob.minX) { ob.x = ob.minX; ob.vx = Math.abs(ob.vx); }
        if (ob.x > ob.maxX) { ob.x = ob.maxX; ob.vx = -Math.abs(ob.vx); }
      } else if (ob.type === 'LASER') {
        // Scale laser pulse with CHRONO so slow-mo never invalidates a laser's crossing window
        ob.phase += dt * (t.chronoTimer > 0 ? 0.56 : 1.0);
      }

      if (!isAttract) {
        let hit = false;
        let close = false;

        if (ob.type === 'LASER') {
          if (isLaserActive(ob) && Math.abs(t.y - ob.y) < 0.95 && t.x > ob.left && t.x < ob.right) {
            hit = true;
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

        if (hit) {
          const causeMap = {
            SPIKE: 'IMPALED ON STALACTITE',
            ROCK: 'CRUSHED BY CAVERN BOULDER',
            DRONE: 'COLLIDED WITH SENTINEL DRONE',
            LASER: 'VAPORIZED BY LASER GATE',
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

    // Check tunnel wall & fork pillar collision
    if (!isAttract) {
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
    }
  }
}
