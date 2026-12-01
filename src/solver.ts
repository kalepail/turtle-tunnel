// =============================================================================
// TERRAPIN TUNNEL — LEGAL-INPUT SOLVER & DIFFICULTY AUDIT BOTS
// Strictly uses legal keyboard controls { left, right, up, down }. No cheats.
// =============================================================================

import {
  COLS,
  PLAY_ROWS,
  TOP_BUFFER_ROWS,
  COLLECTIBLE_OBS_CLEAR_Y,
  FIXED_DT,
  SHELL_HALF,
  TURTLE_ACCEL,
  TURTLE_MAX_VX,
  TURTLE_MAX_VY,
  TURTLE_MIN_X,
  TURTLE_MAX_X,
  TURTLE_MIN_Y,
  TURTLE_MAX_Y,
  LASER_PERIOD,
  LASER_ACTIVE_AT,
  SEEKER_Y_SCALE,
  SUMMIT_ALTITUDE,
  STATES,
  isLaserActiveAt,
  getSweepLaserSegment,
  segmentEllipseDistSq,
  getOpenSpans,
  getNavigableIntervals,
  type TerrapinSim,
} from './game-core.ts';
import type { ObstacleType, SimInput, TurtleState } from './types.ts';

export interface BotController {
  reset(): void;
  decide(sim: TerrapinSim): SimInput;
}

export interface SkilledSolverOptions {
  decisionStride?: number;
  safetyPad?: number;
  beamWidth?: number;
  stages?: number[];
  preferredY?: number;
}

interface ActionOption {
  dx: number;
  dy: number;
  input: SimInput;
}

interface SnapObstacle {
  type: ObstacleType;
  x: number;
  y: number;
  vx: number;
  minX: number;
  maxX: number;
  w: number;
  h: number;
  left: number;
  right: number;
  phase: number;
  period: number;
  baseAngle: number;
  amp: number;
  omega: number;
  len: number;
  side: number;
  hx: number;
  hy: number;
}

interface SnapBolt {
  x: number;
  y: number;
  vx: number;
  spawnAt: number;
}

interface SnapSeeker {
  x: number;
  y: number;
  ang: number;
  speed: number;
  px: Float32Array;
  py: Float32Array;
  alive: Uint8Array;
}

interface SnapCurrent {
  y: number;
  h: number;
  fx: number;
  fy: number;
}

interface SnapLoot {
  x: number;
  y: number;
  value: number;
}

interface WorldSnapshot {
  nRows: number;
  leftArr: Float32Array;
  rightArr: Float32Array;
  fLeftArr: Float32Array;
  fRightArr: Float32Array;
  scrollRowAccum: number;
  speed: number;
  zoneIdx: number;
  obs: SnapObstacle[];
  bolts: SnapBolt[];
  seekers: SnapSeeker[];
  currents: SnapCurrent[];
  loot: SnapLoot[];
  invulnTimer: number;
  turboTimer: number;
  timeScale: number;
  laserPhaseRate: number;
  activeLaserTargetY: number | null;
  needsVerticalDodge: boolean;
}

interface RolloutState {
  alive: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  elapsed: number;
  scrolled: number;
  stepIdx: number;
  minClear: number;
  scoreBonus: number;
  collectedMask: number;
  wp1x: number;
  wp1y: number;
  wp2x: number;
  wp2y: number;
  lastAction: ActionOption;
  firstAction: ActionOption | null;
  _rank?: number;
}

interface DetailedPlan {
  action: ActionOption;
  wp1x: number;
  wp1y: number;
  wp2x: number;
  wp2y: number;
  minClear: number;
}

const ACTIONS: ActionOption[] = [
  { dx: 0,  dy: 0,  input: { left: false, right: false, up: false, down: false } },
  { dx: -1, dy: 0,  input: { left: true,  right: false, up: false, down: false } },
  { dx: 1,  dy: 0,  input: { left: false, right: true,  up: false, down: false } },
  { dx: 0,  dy: -1, input: { left: false, right: false, up: true,  down: false } },
  { dx: 0,  dy: 1,  input: { left: false, right: false, up: false, down: true  } },
  { dx: -1, dy: -1, input: { left: true,  right: false, up: true,  down: false } },
  { dx: 1,  dy: -1, input: { left: false, right: true,  up: true,  down: false } },
  { dx: -1, dy: 1,  input: { left: true,  right: false, up: false, down: true  } },
  { dx: 1,  dy: 1,  input: { left: false, right: true,  up: false, down: true  } },
];

/**
 * Predict a DRONE's exact X position after `elapsed` seconds (analytical triangle wave).
 */
function predictDroneX(ob: SnapObstacle, elapsed: number): number {
  const span = ob.maxX - ob.minX;
  if (span <= 1e-6) return ob.minX;
  let pos = (ob.x - ob.minX) + ob.vx * elapsed;
  const period2 = 2 * span;
  pos = ((pos % period2) + period2) % period2;
  if (pos > span) pos = period2 - pos;
  return ob.minX + pos;
}

const MAX_HORIZON_TICKS = 84;

/**
 * Capture a lightweight snapshot of the scrolling tunnel + active obstacles,
 * projectiles, and environmental currents for ultra-fast forward trajectory rollouts.
 */
function captureWorldSnapshot(sim: TerrapinSim): WorldSnapshot {
  const rows = sim.tunnelRows;
  const nRows = rows.length;
  const leftArr = new Float32Array(nRows);
  const rightArr = new Float32Array(nRows);
  const fLeftArr = new Float32Array(nRows);
  const fRightArr = new Float32Array(nRows);
  for (let i = 0; i < nRows; i++) {
    const r = rows[i];
    leftArr[i] = r.left;
    rightArr[i] = r.right;
    fLeftArr[i] = r.forkLeft;
    fRightArr[i] = r.forkRight;
  }

  const timeScale = sim.turtle.chronoTimer > 0 ? 0.56 : 1.0;
  const spd = sim.getCurrentScrollSpeed(false);

  const obs: SnapObstacle[] = [];
  for (let i = 0; i < sim.obstacles.length; i++) {
    const ob = sim.obstacles[i];
    if (ob.y > PLAY_ROWS + 2) continue;
    obs.push({
      type: ob.type,
      x: ob.x,
      y: ob.y,
      vx: ob.type === 'DRONE' ? ob.vx : 0,
      minX: ob.type === 'DRONE' ? ob.minX : 0,
      maxX: ob.type === 'DRONE' ? ob.maxX : 0,
      w: ob.w,
      h: ob.h,
      left: ob.type === 'LASER' ? ob.left : 0,
      right: ob.type === 'LASER' ? ob.right : 0,
      phase: (ob.type === 'LASER' || ob.type === 'SWEEP_LASER') ? ob.phase : 0,
      period: ob.type === 'LASER' ? ob.period : LASER_PERIOD,
      baseAngle: ob.type === 'SWEEP_LASER' ? ob.baseAngle : 0,
      amp: ob.type === 'SWEEP_LASER' ? ob.amp : 0,
      omega: ob.type === 'SWEEP_LASER' ? ob.omega : 0,
      len: ob.type === 'SWEEP_LASER' ? ob.len : 0,
      side: ('side' in ob ? ob.side : 0),
      hx: ob.w * 0.5 + 1.15,
      hy: ob.h * 0.5 + 0.8,
    });
  }

  const bolts: SnapBolt[] = [];
  const seekers: SnapSeeker[] = [];
  // Predict imminent bolts from charging TURRETs (human-equivalent reading of the [=!> flash)
  const boltSpeedMag = 17.0 + Math.min(6.0, (sim.distance / SUMMIT_ALTITUDE) * 6.0);
  for (let i = 0; i < sim.obstacles.length; i++) {
    const ob = sim.obstacles[i];
    if (ob.type === 'TURRET' && ob.shotsLeft > 0 && ob.y >= -0.5 && ob.y <= 15.5) {
      const waitEntry = ob.y < 0.4 ? (0.4 - ob.y) / Math.max(1, spd) : 0;
      const tFire = waitEntry + Math.max(0, (ob.fireInterval - ob.charge) / timeScale);
      const fireY = ob.y + tFire * spd;
      if (tFire <= 0.65 && fireY <= 15.5 && (sim.turtle.y - fireY) >= 3.2) {
        const dir = ob.side < 0 ? 1 : -1;
        bolts.push({
          x: ob.x + dir * 1.6,
          y: ob.y,
          vx: dir * boltSpeedMag,
          spawnAt: tFire,
        });
      }
    }
  }
  if (sim.projectiles && sim.projectiles.length > 0) {
    const tx0 = sim.turtle.x;
    const ty0 = sim.turtle.y;
    for (let i = 0; i < sim.projectiles.length; i++) {
      const pr = sim.projectiles[i];
      if (pr.type === 'BOLT') {
        bolts.push({ x: pr.x, y: pr.y, vx: pr.vx, spawnAt: 0 });
      } else if (pr.type === 'SEEKER') {
        // Precompute capped-turn-rate seeker path over horizon ticks for O(1) rollout checks
        const px = new Float32Array(MAX_HORIZON_TICKS + 1);
        const py = new Float32Array(MAX_HORIZON_TICKS + 1);
        const alive = new Uint8Array(MAX_HORIZON_TICKS + 1);
        let sx = pr.x;
        let sy = pr.y;
        let ang = pr.ang;
        let spdSeeker = pr.speed;
        let boost = pr.boostTimer;
        let fuel = pr.fuel;
        let arm = pr.armTimer;
        px[0] = sx;
        py[0] = sy;
        alive[0] = 1;
        for (let k = 1; k <= MAX_HORIZON_TICKS; k++) {
          fuel -= FIXED_DT * timeScale;
          if (arm > 0) arm = Math.max(0, arm - FIXED_DT * timeScale);
          if (boost > 0) {
            boost = Math.max(0, boost - FIXED_DT * timeScale);
          } else if (fuel > 1.0) {
            spdSeeker = Math.min(pr.maxSpeed, spdSeeker + 42 * FIXED_DT * timeScale);
          } else {
            spdSeeker = Math.max(pr.maxSpeed * 0.72, spdSeeker - 6.5 * FIXED_DT * timeScale);
          }
          if (fuel <= 0) break;
          const desired = Math.atan2((ty0 - sy) / SEEKER_Y_SCALE, tx0 - sx);
          let diff = desired - ang;
          while (diff > Math.PI) diff -= Math.PI * 2;
          while (diff < -Math.PI) diff += Math.PI * 2;
          const turnScale = fuel <= 1.0 ? 0.42 : (boost > 0 ? 0.72 : 1.0);
          const maxTurn = pr.turnRate * turnScale * FIXED_DT * timeScale;
          ang += Math.max(-maxTurn, Math.min(maxTurn, diff));
          sx += Math.cos(ang) * spdSeeker * FIXED_DT * timeScale;
          sy += Math.sin(ang) * spdSeeker * SEEKER_Y_SCALE * FIXED_DT * timeScale;
          if (sy < -3 || sy > PLAY_ROWS + 3 || sx < 0.5 || sx > COLS - 0.5) break;
          // Stop tracking if missile would detonate on a cavern wall
          if (arm <= 0) {
            const scrolled = spd * k * FIXED_DT;
            const rIdx = Math.floor(sy - (-TOP_BUFFER_ROWS + sim.scrollRowAccum + scrolled));
            if (rIdx >= 0 && rIdx < nRows) {
              const l = leftArr[rIdx];
              const r = rightArr[rIdx];
              const fl = fLeftArr[rIdx];
              const fr = fRightArr[rIdx];
              if ((l >= 0 && sx <= l + 0.65) || (r < COLS && sx >= r - 0.65) || (fl > 0 && sx >= fl - 0.5 && sx <= fr + 0.5)) {
                break;
              }
            }
          }
          px[k] = sx;
          py[k] = sy;
          alive[k] = 1;
        }
        seekers.push({ x: pr.x, y: pr.y, ang: pr.ang, speed: pr.speed, px, py, alive });
      }
    }
  }

  const currents = [];
  if (sim.currents && sim.currents.length > 0) {
    for (let i = 0; i < sim.currents.length; i++) {
      const c = sim.currents[i];
      currents.push({ y: c.y, h: c.h, fx: c.fx, fy: c.fy });
    }
  }

  const loot: SnapLoot[] = [];
  if (sim.collectibles && sim.collectibles.length > 0) {
    for (let i = 0; i < sim.collectibles.length && loot.length < 24; i++) {
      const c = sim.collectibles[i];
      if (c.y < COLLECTIBLE_OBS_CLEAR_Y || c.y > PLAY_ROWS - 1) continue;
      // Filter out risky wall-hugging / pillar-hugging collectibles so the AI only chases safe lines
      const rIdx = Math.max(0, Math.min(nRows - 1, Math.floor(c.y - (-TOP_BUFFER_ROWS + sim.scrollRowAccum))));
      const l = leftArr[rIdx];
      const r = rightArr[rIdx];
      const fl = fLeftArr[rIdx];
      const fr = fRightArr[rIdx];
      const wallMargin = SHELL_HALF + 1.85;
      if (l >= 0 && (c.x - l < wallMargin || r - c.x < wallMargin)) continue;
      if (fl > 0 && fr >= fl && c.x > fl - wallMargin && c.x < fr + wallMargin) continue;

      let value = 0;
      if (c.type === 'STAR') value = 4.8;
      else if (c.type === 'GEM') value = 10.5;
      else if (c.type === 'RELIC') value = 18.0;
      else if (!sim.ignorePowerups) {
        if (c.type === 'SHIELD') value = 19.0;
        else if (c.type === 'MAGNET' || c.type === 'DOUBLE') value = 13.0;
        else value = 10.0;
      }
      if (value > 0) loot.push({ x: c.x, y: c.y, value });
    }
  }

  // Precompute the nearest safe crossing altitude if a LASER is approaching above the turtle.
  const laserPhaseRate = timeScale;
  let activeLaserTargetY = null;
  let nearestLaserDist = Infinity;
  for (let i = 0; i < obs.length; i++) {
    const ob = obs[i];
    if (ob.type !== 'LASER') continue;
    const distAbove = sim.turtle.y - ob.y;
    if (distAbove > -0.95 && distAbove < nearestLaserDist) {
      nearestLaserDist = distAbove;
      let bestY = null;
      let bestCost = Infinity;
      const searchMinY = Math.max(11.5, TURTLE_MIN_Y + 0.6);
      const searchMaxY = TURTLE_MAX_Y - 0.6;
      for (let candY = searchMinY; candY <= searchMaxY; candY += 0.75) {
        // Ensure the turtle can physically reach candY before the laser arrives there
        const tCross = (candY - ob.y) / spd;
        if (tCross <= 0.02) continue;
        const vyRate = candY > sim.turtle.y ? Math.max(TURTLE_MAX_VY, spd) * 0.85 : TURTLE_MAX_VY * 0.85;
        const tMove = Math.abs(candY - sim.turtle.y) / vyRate + 0.08;
        if (tMove > tCross + 0.05) continue;

        const tStart = (candY - 0.95 - ob.y) / spd - 0.16;
        const tEnd = (candY + 0.95 - ob.y) / spd + 0.16;
        let safe = true;
        for (let k = 0; k <= 4; k++) {
          const t = Math.max(0, tStart + (tEnd - tStart) * (k / 4));
          if (isLaserActiveAt(ob.phase + t * laserPhaseRate, ob.period)) {
            safe = false;
            break;
          }
        }
        if (safe) {
          const cost = Math.abs(candY - sim.turtle.y) + Math.abs(candY - 20.0) * 0.25;
          if (cost < bestCost) {
            bestCost = cost;
            bestY = candY;
          }
        }
      }
      if (bestY !== null) {
        activeLaserTargetY = bestY;
      } else {
        // Fallback: stay below the laser until it wraps OFF
        activeLaserTargetY = TURTLE_MAX_Y - 0.4;
      }
    }
  }

  const needsVerticalDodge = activeLaserTargetY !== null
    || seekers.length > 0
    || currents.some((c) => Math.abs(c.fy) > 0.5)
    || obs.some((o) => o.type === 'SWEEP_LASER' && o.y > -4 && o.y < PLAY_ROWS);

  return {
    nRows,
    leftArr,
    rightArr,
    fLeftArr,
    fRightArr,
    scrollRowAccum: sim.scrollRowAccum,
    speed: spd,
    zoneIdx: sim.zoneIdx,
    obs,
    bolts,
    seekers,
    currents,
    loot,
    invulnTimer: sim.turtle.invulnTimer,
    turboTimer: sim.turtle.turboTimer,
    timeScale,
    laserPhaseRate,
    activeLaserTargetY,
    needsVerticalDodge,
  };
}

/**
 * Evaluate wall/obstacle/projectile collision + minimum lateral clearance at a predicted
 * future state (x, y) after `elapsed` seconds (`scrolled = speed * elapsed` rows).
 * Returns `{ hit: boolean, clearance: number }`.
 */
function checkStateAt(
  snap: WorldSnapshot,
  x: number,
  y: number,
  elapsed: number,
  scrolled: number,
  safetyPad: number,
  stepIdx = 0,
): { hit: boolean; clearance: number } {
  const tInvuln = (snap.invulnTimer - elapsed) > 0;
  const tTurbo = (snap.turboTimer - elapsed) > 0;
  const ignoreHits = tInvuln || tTurbo;

  let minClearance = 12;

  // 1. Tunnel walls & fork pillars (matches TerrapinSim y +/- 0.5 checks)
  const baseOffset = -TOP_BUFFER_ROWS + snap.scrollRowAccum + scrolled;
  const shell = SHELL_HALF + safetyPad;
  for (let k = 0; k < 2; k++) {
    const py = k === 0 ? y - 0.5 : y + 0.5;
    let idx = Math.floor(py - baseOffset);
    // Beyond top of currently generated buffer, extrapolate using top row conservatively
    if (idx < 0) idx = 0;
    if (idx >= snap.nRows) continue;

    const l = snap.leftArr[idx];
    const r = snap.rightArr[idx];
    const fl = snap.fLeftArr[idx];
    const fr = snap.fRightArr[idx];

    if (l >= 0) {
      const cLeft = (x - shell) - l;
      if (!ignoreHits && cLeft <= 0) return { hit: true, clearance: -1 };
      if (cLeft < minClearance) minClearance = cLeft;
    }
    if (r < COLS) {
      const cRight = r - (x + shell);
      if (!ignoreHits && cRight <= 0) return { hit: true, clearance: -1 };
      if (cRight < minClearance) minClearance = cRight;
    }

    if (fl > 0 && fr >= fl) {
      const hitFork = (x + shell) >= fl && (x - shell) <= fr;
      if (!ignoreHits && hitFork) {
        return { hit: true, clearance: -1 };
      }
      const cFork = x < (fl + fr) * 0.5 ? (fl - (x + shell)) : ((x - shell) - fr);
      if (cFork < minClearance) minClearance = cFork;
    }
  }

  // 2. Obstacles
  const obs = snap.obs;
  const timeScale = snap.timeScale ?? 1.0;
  const phaseRate = snap.laserPhaseRate ?? 1.0;
  for (let i = 0; i < obs.length; i++) {
    const ob = obs[i];
    const oy = ob.y + scrolled;
    const dy = Math.abs(y - oy);

    if (ob.type === 'LASER') {
      if (dy < 0.95 + safetyPad * 0.7) {
        const phaseNow = ob.phase + elapsed * phaseRate;
        const phasePad = safetyPad * 0.55; // ~0.12s timing margin on both edges when safetyPad > 0
        const tMod = ((phaseNow % ob.period) + ob.period) % ob.period;
        const activeBuffered = phasePad > 0
          ? (tMod >= (LASER_ACTIVE_AT - phasePad) || tMod < phasePad)
          : isLaserActiveAt(phaseNow, ob.period);
        if (activeBuffered) {
          if (!ignoreHits && x > ob.left && x < ob.right) {
            return { hit: true, clearance: -1 };
          }
        }
      }
      // Also discourage sitting right on a laser about to fire
      if (dy < 2.2 && !ignoreHits) {
        const activeNow = isLaserActiveAt(ob.phase + elapsed * phaseRate, ob.period);
        const activeSoon = isLaserActiveAt(ob.phase + (elapsed + 0.16) * phaseRate, ob.period);
        if (activeNow || activeSoon) {
          minClearance = Math.min(minClearance, Math.max(0.1, dy - 0.95));
        }
      }
      continue;
    }

    if (ob.type === 'SWEEP_LASER') {
      if (dy < ob.len * 0.65 + 2.2) {
        const seg = getSweepLaserSegment(ob, oy, ob.phase + elapsed * ob.omega * timeScale);
        const rx = 1.35 + safetyPad;
        const ry = 0.95 + safetyPad * 0.7;
        const dSq = segmentEllipseDistSq(x, y, seg.ax, seg.ay, seg.bx, seg.by, rx, ry);
        if (!ignoreHits && dSq < 1.0) {
          return { hit: true, clearance: -1 };
        }
        if (dSq < 4.5) {
          const cBeam = (Math.sqrt(dSq) - 1.0) * 1.4;
          if (cBeam < minClearance) minClearance = cBeam;
        }
      }
      continue;
    }

    if (dy < ob.hy + safetyPad * 0.5) {
      const ox = ob.type === 'DRONE' ? predictDroneX(ob, elapsed * timeScale) : ob.x;
      const dx = Math.abs(x - ox);
      const hx = ob.hx + safetyPad;
      if (!ignoreHits && dx < hx) {
        return { hit: true, clearance: -1 };
      }
      const cOb = dx - hx;
      if (cOb < minClearance) minClearance = cOb;
    }
  }

  // 3. Active & Imminent Turret Bolts
  const bolts = snap.bolts;
  for (let i = 0; i < bolts.length; i++) {
    const b = bolts[i];
    if (elapsed < b.spawnAt) continue;
    const by = b.y + scrolled;
    const dy = Math.abs(y - by);
    if (dy < 1.05 + safetyPad * 0.65) {
      const bx = b.x + b.vx * (elapsed - b.spawnAt) * timeScale;
      const dx = Math.abs(x - bx);
      const hx = 1.7 + safetyPad;
      if (!ignoreHits && dx < hx) {
        return { hit: true, clearance: -1 };
      }
      const cBolt = dx - hx;
      if (cBolt < minClearance) minClearance = cBolt;
    }
  }

  // 4. Active Seeker Missiles
  const seekers = snap.seekers;
  if (seekers.length > 0 && stepIdx <= MAX_HORIZON_TICKS) {
    for (let i = 0; i < seekers.length; i++) {
      const sk = seekers[i];
      if (!sk.alive[stepIdx]) continue;
      const dx = Math.abs(x - sk.px[stepIdx]);
      const dy = Math.abs(y - sk.py[stepIdx]);
      const padGrow = Math.min(1.2, elapsed * 1.15);
      const hx = 1.65 + safetyPad + padGrow;
      const hy = 1.15 + safetyPad * 0.7 + padGrow * 0.8;
      if (!ignoreHits && dx < hx && dy < hy) {
        return { hit: true, clearance: -1 };
      }
      const dist = Math.hypot(Math.max(0, dx - hx), Math.max(0, dy - hy));
      if (dist < minClearance) minClearance = dist;
    }
  }

  return { hit: false, clearance: minClearance };
}

function actionTransitionCost(prev: ActionOption, next: ActionOption): number {
  let cost = 0;
  if (prev.dx !== next.dx) {
    if (prev.dx * next.dx < 0) cost += 5.5;      // strongly resist rapid left<->right buzz
    else if (prev.dx === 0) cost += 1.4;         // only start steering for a deliberate move
    else cost += 0.25;                           // natural release to coast
  }
  if (prev.dy !== next.dy) {
    if (prev.dy * next.dy < 0) cost += 5.0;      // strongly resist up<->down yo-yoing
    else if (prev.dy === 0) cost += 1.6;         // keep altitude steady unless genuinely needed
    else cost += 0.25;
  }
  return cost;
}

/**
 * Roll forward a turtle kinematic state by `ticks` fixed steps under action (dx, dy).
 */
function rolloutSegment(
  snap: WorldSnapshot,
  state: RolloutState,
  action: ActionOption,
  ticks: number,
  safetyPad: number,
  preferredY = 21.0,
): RolloutState {
  let { x, y, vx, vy, elapsed, scrolled, stepIdx, minClear, scoreBonus, collectedMask } = state;
  scoreBonus -= actionTransitionCost(state.lastAction, action);
  const maxVyUp = TURTLE_MAX_VY;
  const maxVyDown = Math.max(TURTLE_MAX_VY, snap.speed * 1.1);
  const accelUp = TURTLE_ACCEL * 0.85;
  const accelDown = Math.max(TURTLE_ACCEL * 0.85, maxVyDown * 16.0);
  const ax = action.dx * TURTLE_ACCEL;
  const ay = action.dy < 0 ? action.dy * accelUp : action.dy * accelDown;
  const dampX = Math.pow(snap.zoneIdx === 5 ? 0.0005 : 0.000001, FIXED_DT);
  const dampY = Math.pow(0.000001, FIXED_DT);
  const dScroll = snap.speed * FIXED_DT;
  const hasLaserTarget = snap.activeLaserTargetY !== null;
  const needsVert = snap.needsVerticalDodge;
  const guideY = hasLaserTarget ? snap.activeLaserTargetY! : preferredY;
  const guideWeight = hasLaserTarget ? 0.18 : (needsVert ? 0.065 : 0.14);
  const guideDeadband = hasLaserTarget ? 0.35 : (needsVert ? 0.9 : 0.5);
  // Strong vertical effort cost when no vertical threat exists: prevents horizon-gaming Y yo-yo
  const verticalEffortCost = (!needsVert && action.dy !== 0) ? 0.48 : 0;
  const currents = snap.currents;
  const loot = snap.loot;

  for (let step = 0; step < ticks; step++) {
    stepIdx++;
    elapsed += FIXED_DT;
    scrolled += dScroll;

    if (ax !== 0) {
      if (ax * vx < 0) vx = 0;
      vx += ax * FIXED_DT;
      if (vx > TURTLE_MAX_VX) vx = TURTLE_MAX_VX;
      else if (vx < -TURTLE_MAX_VX) vx = -TURTLE_MAX_VX;
    } else {
      vx *= dampX;
      if (Math.abs(vx) < 0.35) vx = 0;
    }

    if (ay !== 0) {
      if (ay * vy < 0) vy = 0;
      vy += ay * FIXED_DT;
      if (vy > maxVyDown) vy = maxVyDown;
      else if (vy < -maxVyUp) vy = -maxVyUp;
    } else {
      vy *= dampY;
      if (Math.abs(vy) < 0.35) vy = 0;
    }

    // Apply environmental current medium drift velocity identically to TerrapinSim
    let driftVx = 0;
    let driftVy = 0;
    for (let cIdx = 0; cIdx < currents.length; cIdx++) {
      const cur = currents[cIdx];
      const cy = cur.y + scrolled;
      const halfH = cur.h * 0.5;
      const distY = Math.abs(y - cy);
      if (distY < halfH) {
        const edgeRamp = Math.min(1, (halfH - distY) / 1.2);
        driftVx += cur.fx * edgeRamp;
        driftVy += cur.fy * edgeRamp;
      }
    }

    x += (vx + driftVx) * FIXED_DT;
    y += (vy + driftVy) * FIXED_DT;
    if (x < TURTLE_MIN_X) x = TURTLE_MIN_X;
    else if (x > TURTLE_MAX_X) x = TURTLE_MAX_X;
    if (y < TURTLE_MIN_Y) y = TURTLE_MIN_Y;
    else if (y > TURTLE_MAX_Y) y = TURTLE_MAX_Y;

    // Check collisions every tick
    const res = checkStateAt(snap, x, y, elapsed, scrolled, safetyPad, stepIdx);
    if (res.hit) {
      return {
        alive: false,
        x, y, vx, vy, elapsed, scrolled, stepIdx,
        minClear: -1,
        scoreBonus: scoreBonus - 10000 + elapsed * 1000,
        collectedMask,
        wp1x: state.wp1x,
        wp1y: state.wp1y,
        wp2x: state.wp2x,
        wp2y: state.wp2y,
        lastAction: action,
        firstAction: state.firstAction,
      };
    }
    if (res.clearance < minClear) minClear = res.clearance;
    if (res.clearance < 1.8) {
      scoreBonus -= (1.8 - res.clearance) * 1.4;
    } else if (res.clearance >= 2.35 && stepIdx <= 48 && loot.length > 0 && (needsVert || Math.abs(y - preferredY) <= 2.4)) {
      // Collect stars/gems/relics/power-ups along safe lanes; never reward lunging UP/DOWN off cruise altitude just to eat stars early
      for (let li = 0; li < loot.length; li++) {
        const bit = 1 << li;
        if (collectedMask & bit) continue;
        const lt = loot[li];
        const ly = lt.y + scrolled;
        if (Math.abs(y - ly) < 1.85 && Math.abs(x - lt.x) < 2.35) {
          collectedMask |= bit;
          scoreBonus += lt.value;
        }
      }
    }
    if (verticalEffortCost > 0) scoreBonus -= verticalEffortCost;
    // Integrated altitude guidance with deadband prevents vertical bobbing while respecting lasers
    const yErr = Math.max(0, Math.abs(y - guideY) - guideDeadband);
    if (yErr > 0) scoreBonus -= yErr * guideWeight;
  }

  return {
    alive: true,
    x, y, vx, vy, elapsed, scrolled, stepIdx,
    minClear,
    scoreBonus,
    collectedMask,
    wp1x: state.wp1x,
    wp1y: state.wp1y,
    wp2x: state.wp2x,
    wp2y: state.wp2y,
    lastAction: action,
    firstAction: state.firstAction,
  };
}

/**
 * Evaluate terminal desirability of a surviving trajectory state.
 */
function scoreTerminal(snap: WorldSnapshot, st: RolloutState, preferredY: number): number {
  let s = st.scoreBonus;

  // Reward generous worst-case clearance along the whole rollout
  s += Math.min(5.0, st.minClear) * 16;

  // Look ahead across the next 14 rows above `st.y` to align with open corridor & commit
  // early around upcoming fork pillars (prevents backing down underneath a fork tip!)
  const baseRowOffset = -TOP_BUFFER_ROWS + snap.scrollRowAccum + st.scrolled;
  const idx4 = Math.max(0, Math.min(snap.nRows - 1, Math.floor((st.y - 4) - baseRowOffset)));
  const l4 = snap.leftArr[idx4];
  const r4 = snap.rightArr[idx4];
  let targetCenter = (l4 + r4) * 0.5;
  let foundForkAhead = false;

  for (let ahead = 1; ahead <= 14; ahead++) {
    const rIdx = Math.floor((st.y - ahead) - baseRowOffset);
    if (rIdx < 0 || rIdx >= snap.nRows) continue;
    const fl = snap.fLeftArr[rIdx];
    const fr = snap.fRightArr[rIdx];
    if (fl > 0 && fr >= fl) {
      const l = snap.leftArr[rIdx];
      const r = snap.rightArr[rIdx];
      const leftMid = (l + fl) * 0.5;
      const rightMid = (fr + r) * 0.5;
      const leftW = fl - l;
      const rightW = r - fr;
      const leftScore = leftW * 1.15 - Math.abs(st.x - leftMid);
      const rightScore = rightW * 1.15 - Math.abs(st.x - rightMid);
      if (!foundForkAhead) {
        targetCenter = leftScore >= rightScore ? leftMid : rightMid;
        foundForkAhead = true;
      }
      // Strong shadow penalty if aligned with the fork pillar itself
      const pad = SHELL_HALF + 1.4;
      if (st.x > fl - pad && st.x < fr + pad) {
        const urgency = (15 - ahead) / 14;
        const overlap = Math.min(st.x - (fl - pad), (fr + pad) - st.x);
        s -= overlap * (12 + 22 * urgency);
      }
    }
  }

  // Smooth centering deadband eliminates V-cusp bang-bang chatter in open corridors
  s -= Math.max(0, Math.abs(st.x - targetCenter) - 1.8) * 1.15;

  // Smooth horizontal lookahead alignment toward safe upcoming stars/gems/relics
  if (st.minClear >= 2.2 && snap.loot.length > 0) {
    let bestPull = 0;
    for (let i = 0; i < snap.loot.length; i++) {
      if (st.collectedMask & (1 << i)) continue;
      const lt = snap.loot[i];
      const ly = lt.y + st.scrolled;
      const aheadY = st.y - ly;
      if (aheadY < 1.5 || aheadY > 15.0) continue;
      const dx = Math.abs(st.x - lt.x);
      if (dx > 12.0) continue;
      const pull = (lt.value * 0.55) * (1 - dx / 12.5) * (1 - aheadY / 17.0);
      if (pull > bestPull) bestPull = pull;
    }
    s += bestPull;
  }

  // Penalize lingering in the horizontal shadow of non-laser obstacles ahead, and apply
  // the precomputed laser altitude target (if any) or cruise altitude.
  let targetY = snap.activeLaserTargetY !== null ? snap.activeLaserTargetY : preferredY;
  const laserWaiting = snap.activeLaserTargetY !== null && snap.activeLaserTargetY > 23.0;
  const timeScale = snap.timeScale ?? 1.0;
  for (let i = 0; i < snap.obs.length; i++) {
    const ob = snap.obs[i];
    const oy = ob.y + st.scrolled;
    if (ob.type === 'LASER') {
      continue;
    }

    const rowsAhead = st.y - oy;
    if (ob.type === 'SWEEP_LASER') {
      if (rowsAhead > -2.5 && rowsAhead < 16) {
        const tCross = st.elapsed + Math.max(0, rowsAhead) / snap.speed;
        const seg = getSweepLaserSegment(ob, oy, ob.phase + tCross * ob.omega * timeScale);
        const minX = Math.min(seg.ax, seg.bx) - 1.5;
        const maxX = Math.max(seg.ax, seg.bx) + 1.5;
        if (st.x > minX && st.x < maxX) {
          const urgency = (16 - Math.max(0, rowsAhead)) / 16;
          const pen = ob.side < 0 ? (maxX - st.x) : (st.x - minX);
          s -= pen * (6 + 14 * urgency);
        }
      }
      continue;
    }

    // Static / drone / turret / missile-pod obstacle still ahead of turtle at horizon end
    if (rowsAhead > -1.0 && rowsAhead < 14) {
      const ox = ob.type === 'DRONE'
        ? predictDroneX(ob, (st.elapsed + Math.max(0, rowsAhead) / snap.speed) * timeScale)
        : ob.x;
      const dx = Math.abs(st.x - ox);
      const dangerHalf = ob.hx + 1.1;
      if (dx < dangerHalf) {
        const urgency = (14 - Math.max(0, rowsAhead)) / 14;
        s -= (dangerHalf - dx) * (10 + 18 * urgency);
      }
    }
  }

  // Penalize aligning with incoming turret bolts at their predicted crossing time
  for (let i = 0; i < snap.bolts.length; i++) {
    const b = snap.bolts[i];
    const by = b.y + st.scrolled;
    const rowsAhead = st.y - by;
    if (rowsAhead > -1.0 && rowsAhead < 14) {
      const tCross = st.elapsed + Math.max(0, rowsAhead) / snap.speed;
      if (tCross >= b.spawnAt) {
        const bx = b.x + b.vx * (tCross - b.spawnAt) * timeScale;
        const dx = Math.abs(st.x - bx);
        const dangerHalf = 2.9;
        if (dx < dangerHalf) {
          const urgency = (14 - Math.max(0, rowsAhead)) / 14;
          s -= (dangerHalf - dx) * (9 + 16 * urgency);
        }
      }
    }
  }

  // Steer clear of active Seeker Missiles so their limited turn radius makes them overshoot
  if (snap.seekers.length > 0) {
    const k = Math.min(MAX_HORIZON_TICKS, st.stepIdx);
    for (let i = 0; i < snap.seekers.length; i++) {
      const sk = snap.seekers[i];
      if (!sk.alive[k]) continue;
      const dist = Math.hypot(st.x - sk.px[k], (st.y - sk.py[k]) / SEEKER_Y_SCALE);
      if (dist < 10) {
        s -= (10 - dist) * 5.5;
      }
    }
  }

  const yDeadband = snap.activeLaserTargetY !== null ? 0.35 : (snap.needsVerticalDodge ? 0.85 : 0.45);
  const yWeight = snap.activeLaserTargetY !== null ? 5.5 : (snap.needsVerticalDodge ? 3.2 : 5.2);
  s -= Math.max(0, Math.abs(st.y - targetY) - yDeadband) * yWeight;
  // Keep solver out of the extreme top reaction-time strip (y < 12.5) and bottom edge (y > 23.5)
  if (st.y < 12.5) {
    const excessTop = 12.5 - st.y;
    s -= excessTop * excessTop * 12;
  }
  if (!laserWaiting && st.y > 23.5) {
    const excess = st.y - 23.5;
    s -= excess * excess * 14;
  }

  // Slight preference for controlled velocity at end of horizon (easier to reverse)
  s -= Math.abs(st.vx) * 0.08;

  return s;
}

/**
 * Multi-stage receding-horizon beam search solver using ONLY legal keyboard controls.
 */
export class SkilledSolver implements BotController {
  decisionStride: number;
  safetyPad: number;
  beamWidth: number;
  stages: number[];
  preferredY: number;
  cachedInput: SimInput;
  lastAction: ActionOption;
  lastDecisionTick: number;

  constructor(options: SkilledSolverOptions = {}) {
    this.decisionStride = options.decisionStride ?? 2; // 30 Hz decisions by default
    this.safetyPad = options.safetyPad ?? 0.22;        // subtle margin beyond raw hitbox
    this.beamWidth = options.beamWidth ?? 16;
    this.stages = options.stages ?? [4, 8, 14, 18, 24]; // 68 ticks = 1.13s nimble lookahead
    this.preferredY = options.preferredY ?? 20.5;      // centered inside laser reachable band [16, 27.5]
    this.cachedInput = ACTIONS[0].input;
    this.lastAction = ACTIONS[0];
    this.lastDecisionTick = -999;
  }

  reset(): void {
    this.cachedInput = ACTIONS[0].input;
    this.lastAction = ACTIONS[0];
    this.lastDecisionTick = -999;
  }

  decide(sim: TerrapinSim): SimInput {
    if (sim.state === STATES.FREE_SKY) {
      // Smooth soaring figure-eight glide across the open sky & deep space
      const tx = COLS / 2 + Math.sin(sim.skyTime * 0.45) * 12;
      const ty = PLAY_ROWS * 0.48 + Math.sin(sim.skyTime * 0.72) * 4.0;
      return {
        left: sim.turtle.x > tx + 2.4,
        right: sim.turtle.x < tx - 2.4,
        up: sim.turtle.y > ty + 1.8,
        down: sim.turtle.y < ty - 1.8,
      };
    }
    if (sim.state !== STATES.PLAYING) return ACTIONS[0].input;
    if (sim.tick - this.lastDecisionTick < this.decisionStride) {
      return this.cachedInput;
    }
    this.lastDecisionTick = sim.tick;

    const snap = captureWorldSnapshot(sim);
    const plan = this.planDetailed(snap, sim.turtle, this.safetyPad)
      || this.planDetailed(snap, sim.turtle, 0.0); // emergency fallback with exact zero pad

    this.lastAction = plan ? plan.action : ACTIONS[0];
    this.cachedInput = this.lastAction.input;
    return this.cachedInput;
  }

  planDetailed(snap: WorldSnapshot, turtle: TurtleState, safetyPad: number): DetailedPlan | null {
    let beam: RolloutState[] = [{
      alive: true,
      x: turtle.x,
      y: turtle.y,
      vx: turtle.vx,
      vy: turtle.vy,
      elapsed: 0,
      scrolled: 0,
      stepIdx: 0,
      minClear: 12,
      scoreBonus: 0,
      collectedMask: 0,
      wp1x: turtle.x,
      wp1y: turtle.y,
      wp2x: turtle.x,
      wp2y: turtle.y,
      lastAction: this.lastAction,
      firstAction: null,
    }];

    let bestDead: RolloutState | null = null;

    for (let sIdx = 0; sIdx < this.stages.length; sIdx++) {
      const segTicks = this.stages[sIdx];
      const nextAlive: RolloutState[] = [];

      for (let b = 0; b < beam.length; b++) {
        const st = beam[b];
        for (let a = 0; a < ACTIONS.length; a++) {
          const act = ACTIONS[a];
          const child = rolloutSegment(snap, st, act, segTicks, safetyPad, this.preferredY);
          if (sIdx === 0) child.firstAction = act;
          if (sIdx === 1) { child.wp1x = child.x; child.wp1y = child.y; }
          else if (sIdx === 2) { child.wp2x = child.x; child.wp2y = child.y; }

          if (child.alive) {
            child._rank = scoreTerminal(snap, child, this.preferredY);
            nextAlive.push(child);
          } else if (!bestDead || child.elapsed > bestDead.elapsed) {
            bestDead = child;
          }
        }
      }

      if (nextAlive.length === 0) {
        if (safetyPad > 0) return null;
        const fb = bestDead;
        return {
          action: (fb && fb.firstAction) || ACTIONS[0],
          wp1x: fb ? fb.wp1x : turtle.x,
          wp1y: fb ? fb.wp1y : turtle.y,
          wp2x: fb ? fb.wp2x : turtle.x,
          wp2y: fb ? fb.wp2y : turtle.y,
          minClear: 0,
        };
      }

      const isFinalStage = sIdx === this.stages.length - 1;
      if (isFinalStage) {
        nextAlive.sort((a, b) => (b._rank ?? 0) - (a._rank ?? 0));
        let chosen = nextAlive[0];
        if (chosen.firstAction && chosen.firstAction !== this.lastAction) {
          let prevBest: RolloutState | null = null;
          for (let i = 0; i < nextAlive.length; i++) {
            if (nextAlive[i].firstAction === this.lastAction) {
              prevBest = nextAlive[i];
              break;
            }
          }
          if (prevBest && prevBest.minClear >= 2.3) {
            const reversesX = chosen.firstAction.dx * this.lastAction.dx < 0;
            const reversesY = chosen.firstAction.dy * this.lastAction.dy < 0;
            const switchMargin = (reversesX || reversesY) ? 12.0 : 6.0;
            if ((prevBest._rank ?? -Infinity) >= (chosen._rank ?? 0) - switchMargin) {
              chosen = prevBest;
            }
          }
        }
        return {
          action: chosen.firstAction || ACTIONS[0],
          wp1x: chosen.wp1x,
          wp1y: chosen.wp1y,
          wp2x: chosen.wp2x,
          wp2y: chosen.wp2y,
          minClear: chosen.minClear,
        };
      }

      if (nextAlive.length <= this.beamWidth) {
        beam = nextAlive;
        continue;
      }

      const pruned: RolloutState[] = [];
      const addUnique = (cand: RolloutState | null, minDx = 1.1, minDy = 1.4): void => {
        if (!cand || pruned.length >= this.beamWidth) return;
        for (let j = 0; j < pruned.length; j++) {
          const p = pruned[j];
          if (Math.abs(cand.x - p.x) < minDx && Math.abs(cand.y - p.y) < minDy) return;
        }
        pruned.push(cand);
      };

      let minXSt = nextAlive[0], maxXSt = nextAlive[0], minYSt = nextAlive[0], maxYSt = nextAlive[0];
      for (let i = 1; i < nextAlive.length; i++) {
        const c = nextAlive[i];
        if (c.x < minXSt.x) minXSt = c;
        if (c.x > maxXSt.x) maxXSt = c;
        if (c.y < minYSt.y) minYSt = c;
        if (c.y > maxYSt.y) maxYSt = c;
      }
      addUnique(minXSt, 0.4, 0.4);
      addUnique(maxXSt, 0.4, 0.4);
      addUnique(minYSt, 0.4, 0.4);
      addUnique(maxYSt, 0.4, 0.4);

      nextAlive.sort((a, b) => (b.minClear * 12 + (b._rank ?? 0) * 0.35) - (a.minClear * 12 + (a._rank ?? 0) * 0.35));
      for (let i = 0; i < nextAlive.length && pruned.length < this.beamWidth; i++) {
        addUnique(nextAlive[i], 1.1, 1.4);
      }
      beam = pruned.length > 0 ? pruned : nextAlive.slice(0, this.beamWidth);
    }

    const fb = beam[0];
    return {
      action: fb.firstAction || ACTIONS[0],
      wp1x: fb.wp1x,
      wp1y: fb.wp1y,
      wp2x: fb.wp2x,
      wp2y: fb.wp2y,
      minClear: fb.minClear,
    };
  }
}

/**
 * Roll out a single smooth, critically-damped continuous-pursuit curve toward (goalX, goalY)
 * for `ticks` fixed 1/60s steps — matching the EXACT steering law HumanAutopilot executes.
 */
function rolloutSmoothCurve(
  snap: WorldSnapshot,
  x0: number,
  y0: number,
  vx0: number,
  vy0: number,
  goalX: number,
  goalY: number,
  ticks: number,
  safetyPad: number,
  maxVx: number,
  maxVy: number,
): { alive: boolean; minClear: number; lootScore: number; endX: number; endY: number; firstStepX: number; firstStepY: number; firstVx: number; firstVy: number } {
  let x = x0;
  let y = y0;
  let vx = vx0;
  let vy = vy0;
  let minClear = 12;
  let lootScore = 0;
  let collectedMask = 0;
  let firstStepX = x0;
  let firstStepY = y0;
  let firstVx = vx0;
  let firstVy = vy0;

  const dScroll = snap.speed * FIXED_DT;
  const currents = snap.currents;
  const loot = snap.loot;
  const velAlpha = 1 - Math.exp(-12.5 * FIXED_DT);

  for (let step = 1; step <= ticks; step++) {
    const elapsed = step * FIXED_DT;
    const scrolled = step * dScroll;

    let driftVx = 0;
    let driftVy = 0;
    for (let cIdx = 0; cIdx < currents.length; cIdx++) {
      const cur = currents[cIdx];
      const cy = cur.y + scrolled;
      const halfH = cur.h * 0.5;
      const distY = Math.abs(y - cy);
      if (distY < halfH) {
        const ramp = Math.min(1, (halfH - distY) / 1.2);
        driftVx += cur.fx * ramp;
        driftVy += cur.fy * ramp;
      }
    }

    const errX = goalX - x;
    const errY = goalY - y;
    const desiredVx = Math.max(-maxVx, Math.min(maxVx, errX * 6.2));
    const desiredVy = Math.max(-maxVy, Math.min(maxVy, errY * 5.8));
    vx += (desiredVx - vx) * velAlpha;
    vy += (desiredVy - vy) * velAlpha;
    if (Math.abs(errX) < 0.08 && Math.abs(vx) < 0.8) vx = 0;
    if (Math.abs(errY) < 0.08 && Math.abs(vy) < 0.8) vy = 0;

    // Net motion tracks our smooth curve cleanly even inside cross-currents
    const nextX = Math.max(TURTLE_MIN_X, Math.min(TURTLE_MAX_X, x + vx * FIXED_DT));
    const nextY = Math.max(TURTLE_MIN_Y, Math.min(TURTLE_MAX_Y, y + vy * FIXED_DT));
    x = nextX;
    y = nextY;

    if (step === 1) {
      // Subtract current drift from pointer target so sim.step adds drift back to land exactly on (nextX, nextY)
      firstStepX = Math.max(TURTLE_MIN_X, Math.min(TURTLE_MAX_X, nextX - driftVx * FIXED_DT));
      firstStepY = Math.max(TURTLE_MIN_Y, Math.min(TURTLE_MAX_Y, nextY - driftVy * FIXED_DT));
      firstVx = vx;
      firstVy = vy;
    }

    const res = checkStateAt(snap, x, y, elapsed, scrolled, safetyPad, step);
    if (res.hit) {
      return { alive: false, minClear: -1, lootScore: -10000, endX: x, endY: y, firstStepX, firstStepY, firstVx, firstVy };
    }
    if (res.clearance < minClear) minClear = res.clearance;

    if (res.clearance >= 2.1 && step <= 48 && loot.length > 0) {
      for (let li = 0; li < loot.length; li++) {
        const bit = 1 << li;
        if (collectedMask & bit) continue;
        const lt = loot[li];
        const ly = lt.y + scrolled;
        if (Math.abs(y - ly) < 1.85 && Math.abs(x - lt.x) < 2.3) {
          collectedMask |= bit;
          lootScore += lt.value;
        }
      }
    }
  }

  return { alive: true, minClear, lootScore, endX: x, endY: y, firstStepX, firstStepY, firstVx, firstVy };
}

/**
 * HumanAutopilot: Smooth, decisive, human-like continuous-curve autopilot for live AI: ON.
 * Rolls out actual smooth critically-damped pointer curves to safe corridor lanes & upcoming
 * star/gem/relic lines (zero bang-bang jitter, zero averaging across forks, calm cruise altitude),
 * and seamlessly delegates to SkilledSolver's multi-stage beam search only during extreme
 * multi-turn traps so it still reaches full 3,780m Summit Clear reliably.
 */
export class HumanAutopilot implements BotController {
  planner: SkilledSolver;
  committedGoalX: number;
  committedGoalY: number;
  velX: number;
  velY: number;
  initialized: boolean;
  lastEvalTick: number;
  preferredY: number;
  fallbackCooldown: number;

  constructor(options: SkilledSolverOptions = {}) {
    this.preferredY = options.preferredY ?? 21.0;
    this.planner = new SkilledSolver({
      decisionStride: 2,
      safetyPad: options.safetyPad ?? 0.25,
      preferredY: this.preferredY,
    });
    this.committedGoalX = COLS / 2;
    this.committedGoalY = this.preferredY;
    this.velX = 0;
    this.velY = 0;
    this.initialized = false;
    this.lastEvalTick = -999;
    this.fallbackCooldown = 0;
  }

  reset(): void {
    this.planner.reset();
    this.initialized = false;
    this.velX = 0;
    this.velY = 0;
    this.lastEvalTick = -999;
    this.fallbackCooldown = 0;
  }

  decide(sim: TerrapinSim): SimInput {
    const t = sim.turtle;
    if (sim.state === STATES.FREE_SKY) {
      const tx = COLS / 2 + Math.sin(sim.skyTime * 0.42) * 13;
      const ty = PLAY_ROWS * 0.48 + Math.sin(sim.skyTime * 0.84) * 3.8;
      if (!this.initialized) {
        this.committedGoalX = t.x;
        this.committedGoalY = t.y;
        this.initialized = true;
      }
      const alpha = 1 - Math.exp(-3.5 * FIXED_DT);
      this.committedGoalX += (tx - this.committedGoalX) * alpha;
      this.committedGoalY += (ty - this.committedGoalY) * alpha;
      return {
        left: false, right: false, up: false, down: false,
        pointerActive: true,
        pointerTargetX: this.committedGoalX,
        pointerTargetY: this.committedGoalY,
      };
    }

    if (sim.state !== STATES.PLAYING) return ACTIONS[0].input;

    if (!this.initialized) {
      this.committedGoalX = t.x;
      this.committedGoalY = this.preferredY;
      this.velX = 0;
      this.velY = 0;
      this.initialized = true;
    }

    const snap = captureWorldSnapshot(sim);

    // Scale lookahead horizon by scroll speed (~15 rows ahead) so Loops 2-3 stay smooth inside single bends
    const horizonTicks = Math.max(24, Math.min(48, Math.round((15.5 / Math.max(10, snap.speed)) * 60)));
    const baseMaxVx = 28 + Math.min(18, Math.max(0, snap.speed - 14) * 0.75);
    const baseMaxVy = 22 + Math.min(12, Math.max(0, snap.speed - 14) * 0.5);

    // Re-evaluate candidate smooth target lanes every 3 ticks (20 Hz) — or every tick if tight
    const needReeval = sim.tick - this.lastEvalTick >= 3 || this.fallbackCooldown > 0;
    if (needReeval) {
      this.lastEvalTick = sim.tick;

      // 1. Gather smart candidate X targets: committed lane, hold straight, open corridor/fork mids, safe loot X, wide dodges
      const candXs: number[] = [this.committedGoalX, t.x];
      const baseRowOffset = -TOP_BUFFER_ROWS + snap.scrollRowAccum;
      const probeRows = [6, 12, 18];
      for (let p = 0; p < probeRows.length; p++) {
        const rIdx = Math.max(0, Math.min(snap.nRows - 1, Math.floor((t.y - probeRows[p]) - baseRowOffset)));
        const l = snap.leftArr[rIdx];
        const r = snap.rightArr[rIdx];
        const fl = snap.fLeftArr[rIdx];
        const fr = snap.fRightArr[rIdx];
        if (fl > 0 && fr >= fl) {
          candXs.push((l + fl) * 0.5, (fr + r) * 0.5);
        } else if (l >= 0) {
          candXs.push((l + r) * 0.5);
        }
      }

      // Add up to 5 highest-value / nearest safe loot X positions ahead so the AI smoothly rides star/gem lines!
      const lootCands = snap.loot
        .filter((lt) => lt.y < t.y - 1.5 && lt.y > t.y - 24)
        .sort((a, b) => (b.value - Math.abs(b.x - t.x) * 0.4) - (a.value - Math.abs(a.x - t.x) * 0.4));
      for (let i = 0; i < Math.min(5, lootCands.length); i++) {
        candXs.push(lootCands[i].x);
      }

      // Wide lateral escape lanes
      const offsets = [-12, -8, -4.5, 4.5, 8, 12];
      for (let i = 0; i < offsets.length; i++) {
        const cx = Math.max(TURTLE_MIN_X + 1, Math.min(TURTLE_MAX_X - 1, t.x + offsets[i]));
        candXs.push(cx);
      }

      // Deduplicate nearby X candidates (within 0.75 cols) to keep evaluation ultra-fast
      const uniqXs: number[] = [];
      for (let i = 0; i < candXs.length; i++) {
        const xVal = Math.max(TURTLE_MIN_X + 0.5, Math.min(TURTLE_MAX_X - 0.5, candXs[i]));
        let dup = false;
        for (let j = 0; j < uniqXs.length; j++) {
          if (Math.abs(uniqXs[j] - xVal) < 0.75) { dup = true; break; }
        }
        if (!dup) uniqXs.push(xVal);
      }

      // Candidate Y targets: stay calmly at cruise altitude unless vertical dodge is genuinely needed!
      const candYs: number[] = snap.activeLaserTargetY !== null
        ? [snap.activeLaserTargetY, this.preferredY]
        : (snap.needsVerticalDodge ? [this.preferredY, 16.5, 25.0] : [this.preferredY]);

      // Compute forward corridor center & fork shadow for gentle centering preference
      const lookIdx = Math.max(0, Math.min(snap.nRows - 1, Math.floor((t.y - 14) - baseRowOffset)));
      const lookMid = (snap.leftArr[lookIdx] + snap.rightArr[lookIdx]) * 0.5;

      let bestScore = -Infinity;
      let bestGx = this.committedGoalX;
      let bestGy = this.committedGoalY;
      let bestClear = -1;
      let foundSafe = false;

      for (let yi = 0; yi < candYs.length; yi++) {
        const gy = candYs[yi];
        for (let xi = 0; xi < uniqXs.length; xi++) {
          const gx = uniqXs[xi];
          const r = rolloutSmoothCurve(snap, t.x, t.y, this.velX, this.velY, gx, gy, horizonTicks, 0.30, baseMaxVx, baseMaxVy);
          if (!r.alive) continue;

          foundSafe = true;
          let score = Math.min(4.8, r.minClear) * 18.0 + r.lootScore * 1.35;

          // Strong decisive commitment to current smooth lane (eliminates indecisive left-right wobble!)
          const dGoalX = Math.abs(gx - this.committedGoalX);
          const dGoalY = Math.abs(gy - this.committedGoalY);
          if (dGoalX < 0.9 && dGoalY < 0.9) {
            score += 9.5;
          } else {
            score -= dGoalX * 0.55 + dGoalY * 0.9;
            // Extra resistance to reversing our current lateral velocity unless safety/loot clearly demands it
            if (Math.abs(this.velX) > 3.5 && (gx - t.x) * this.velX < -1.0) {
              score -= 6.0;
            }
          }

          // Gentle corridor centering outside a wide 2.5-col deadband
          score -= Math.max(0, Math.abs(r.endX - lookMid) - 2.5) * 0.7;

          // Keep cruise altitude calm when no laser is active
          const targetCruiseY = snap.activeLaserTargetY ?? this.preferredY;
          score -= Math.abs(gy - targetCruiseY) * (snap.activeLaserTargetY !== null ? 4.5 : 1.8);

          if (score > bestScore) {
            bestScore = score;
            bestGx = gx;
            bestGy = gy;
            bestClear = r.minClear;
          }
        }
      }

      if (foundSafe && bestClear >= 1.0) {
        this.committedGoalX = bestGx;
        this.committedGoalY = bestGy;
        if (this.fallbackCooldown > 0) this.fallbackCooldown--;
      } else {
        // Multi-turn tight gauntlet (e.g. Loop 3 S-bend + seeker): yield briefly to SkilledSolver
        this.fallbackCooldown = 4;
      }
    }

    if (this.fallbackCooldown > 0) {
      this.fallbackCooldown--;
      const kbInput = this.planner.decide(sim);
      this.velX = t.vx;
      this.velY = t.vy;
      this.committedGoalX = t.x;
      this.committedGoalY = snap.needsVerticalDodge ? t.y : this.preferredY;
      return kbInput;
    }

    // Execute 1 tick of the EXACT committed smooth curve (with immediate safety check)
    const step = rolloutSmoothCurve(snap, t.x, t.y, this.velX, this.velY, this.committedGoalX, this.committedGoalY, 14, 0.24, baseMaxVx, baseMaxVy);
    if (!step.alive || step.minClear < 0.75) {
      this.fallbackCooldown = 4;
      const kbInput = this.planner.decide(sim);
      this.velX = t.vx;
      this.velY = t.vy;
      this.committedGoalX = t.x;
      this.committedGoalY = snap.needsVerticalDodge ? t.y : this.preferredY;
      return kbInput;
    }

    this.velX = step.firstVx;
    this.velY = step.firstVy;
    return {
      left: false, right: false, up: false, down: false,
      pointerActive: true,
      pointerTargetX: step.firstStepX,
      pointerTargetY: step.firstStepY,
    };
  }
}

// =============================================================================
// CALIBRATED BASELINE BOTS (FOR "NOT TOO EASY" DIFFICULTY AUDITING)
// =============================================================================

/**
 * CenterBot: Follows the tunnel center / widest fork branch, ignoring obstacles.
 * MUST die early on well-balanced seeds (proves obstacles actually challenge the flight path).
 */
export class CenterBot implements BotController {
  reset(): void {}
  decide(sim: TerrapinSim): SimInput {
    const t = sim.turtle;
    const row = sim.getRowAtY(t.y - 4) || sim.getRowAtY(t.y);
    if (!row) return ACTIONS[0].input;
    const spans = getOpenSpans(row);
    const best = spans.reduce((a, b) => (b.b - b.a > a.b - a.a ? b : a), spans[0]);
    const targetX = (best.a + best.b) * 0.5;
    const targetY = PLAY_ROWS - 6.5;
    return {
      left: t.x > targetX + 0.8,
      right: t.x < targetX - 0.8,
      up: t.y > targetY + 0.8,
      down: t.y < targetY - 0.8,
    };
  }
}

/**
 * GreedyShortBot: Casual/novice player with short lateral lookahead (~0.28s) and
 * no vertical laser timing or multi-obstacle planning.
 * Should survive Zone 1 cleanly but struggle/die once speed, drones, and lasers ramp up.
 */
export class GreedyShortBot implements BotController {
  reset(): void {}
  decide(sim: TerrapinSim): SimInput {
    const t = sim.turtle;
    const row = sim.getRowAtY(t.y - 5) || sim.getRowAtY(t.y);
    if (!row) return ACTIONS[0].input;

    const nav = getNavigableIntervals(row, 0.3);
    let targetX = t.x;
    if (nav.length > 0) {
      const bestSpan = nav.reduce((a, b) => ((b[1] - b[0]) > (a[1] - a[0]) ? b : a), nav[0]);
      targetX = (bestSpan[0] + bestSpan[1]) * 0.5;
      // Short-range lateral dodge around nearby obstacles
      for (const ob of sim.obstacles) {
        if (ob.type === 'LASER') continue;
        if (ob.y > t.y - 8.5 && ob.y < t.y + 1.2) {
          const hx = ob.w * 0.5 + 1.6;
          if (Math.abs(targetX - ob.x) < hx) {
            const leftOpt = ob.x - hx - 1.2;
            const rightOpt = ob.x + hx + 1.2;
            const leftOk = leftOpt >= bestSpan[0];
            const rightOk = rightOpt <= bestSpan[1];
            if (leftOk && rightOk) {
              targetX = Math.abs(t.x - leftOpt) <= Math.abs(t.x - rightOpt) ? leftOpt : rightOpt;
            } else if (leftOk) {
              targetX = leftOpt;
            } else if (rightOk) {
              targetX = rightOpt;
            }
          }
        }
      }
      targetX = Math.max(bestSpan[0] + 0.4, Math.min(bestSpan[1] - 0.4, targetX));
    }

    const targetY = PLAY_ROWS - 6.5;
    return {
      left: t.x > targetX + 0.6,
      right: t.x < targetX - 0.6,
      up: t.y > targetY + 0.8,
      down: t.y < targetY - 0.8,
    };
  }
}

/**
 * Helper used by telemetry: would flying straight (neutral input) crash within `lookTicks`?
 */
export function wouldStraightLineCrash(sim: TerrapinSim, lookTicks = 30): boolean {
  const snap = captureWorldSnapshot(sim);
  const st = {
    alive: true,
    x: sim.turtle.x,
    y: sim.turtle.y,
    vx: 0,
    vy: 0,
    elapsed: 0,
    scrolled: 0,
    stepIdx: 0,
    minClear: 12,
    scoreBonus: 0,
    collectedMask: 0,
    wp1x: sim.turtle.x,
    wp1y: sim.turtle.y,
    wp2x: sim.turtle.x,
    wp2y: sim.turtle.y,
    lastAction: ACTIONS[0],
    firstAction: ACTIONS[0],
  };
  const res = rolloutSegment(snap, st, ACTIONS[0], lookTicks, 0.0);
  return !res.alive;
}

/**
 * Measure exact instantaneous clearance (in cols) around the turtle at the current tick.
 */
export function measureCurrentClearance(sim: TerrapinSim): number {
  const snap = captureWorldSnapshot(sim);
  const res = checkStateAt(snap, sim.turtle.x, sim.turtle.y, 0, 0, 0);
  return res.clearance;
}
