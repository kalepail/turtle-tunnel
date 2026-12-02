#!/usr/bin/env node
// =============================================================================
// TERRAPIN TUNNEL — CROSS-LANGUAGE DETERMINISM PARITY VECTOR EXPORTER
//
// Runs the canonical TypeScript simulation (TerrapinSim + Mulberry32 + SkilledSolver)
// and writes golden checkpoints to ios/Tests/UnitTests/Fixtures/parity-vectors.json
// so the native Swift TerrapinCore test suite can prove exact bit-for-bit parity.
// =============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TerrapinSim,
  STATES,
  FIXED_DT,
  hashSeed,
  createRng,
} from '../src/game-core.ts';
import { detSin, detCos } from '../src/detmath.ts';
import { SkilledSolver } from '../src/solver.ts';
import type { SimInput } from '../src/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'ios', 'Tests', 'UnitTests', 'Fixtures', 'parity-vectors.json');

const PARITY_SEEDS = [
  'TERRAPIN-01',
  'TERRAPIN-04',
  'TERRAPIN-08',
  'TERRAPIN-15',
  'TERRAPIN-35',
];

function snapState(sim: TerrapinSim) {
  const firstRow = sim.tunnelRows[0];
  const lastRow = sim.tunnelRows[sim.tunnelRows.length - 1];
  return {
    tick: sim.tick,
    state: sim.state,
    distance: sim.distance,
    score: sim.score,
    zoneIdx: sim.zoneIdx,
    loopCount: sim.loopCount,
    speed: sim.baseSpeed,
    totalScroll: sim.scrollRowAccum,
    globalTime: sim.globalTime,
    combo: sim.combo,
    turtleX: sim.turtle.x,
    turtleY: sim.turtle.y,
    turtleVx: sim.turtle.vx,
    turtleVy: sim.turtle.vy,
    turtleBank: sim.turtle.bank,
    shield: sim.turtle.shield,
    turboTimer: sim.turtle.turboTimer,
    chronoTimer: sim.turtle.chronoTimer,
    magnetTimer: sim.turtle.magnetTimer,
    doubleTimer: sim.turtle.doubleTimer,
    rowCount: sim.tunnelRows.length,
    firstRowNum: firstRow ? firstRow.rowNum : -1,
    firstRowLeft: firstRow ? firstRow.left : 0,
    firstRowRight: firstRow ? firstRow.right : 0,
    lastRowNum: lastRow ? lastRow.rowNum : -1,
    lastRowLeft: lastRow ? lastRow.left : 0,
    lastRowRight: lastRow ? lastRow.right : 0,
    obstacleCount: sim.obstacles.length,
    collectibleCount: sim.collectibles.length,
    projectileCount: sim.projectiles.length,
    currentCount: sim.currents.length,
    missilesBaited: sim.missilesBaited,
    missileKills: sim.missileKills,
    crashCause: sim.crashCause,
  };
}

function scriptedKeyboardInput(tick: number): SimInput {
  // Deterministic non-trivial keyboard zig-zag + vertical weave
  const phase = tick % 90;
  return {
    left: phase >= 10 && phase < 32,
    right: phase >= 45 && phase < 70,
    up: phase >= 20 && phase < 40,
    down: phase >= 65 && phase < 82,
  };
}

function scriptedPointerInput(tick: number): SimInput {
  // Deterministic pointer sweep across the tunnel
  const angle = tick * 0.08;
  return {
    pointerActive: tick % 120 < 105,
    pointerTargetX: 27 + detSin(angle) * 7.5,
    pointerTargetY: 22 + detCos(angle * 0.6) * 4.0,
  };
}

const prngVectors = PARITY_SEEDS.map((seed) => {
  const hash = hashSeed(seed);
  const rng = createRng(hash);
  const samples: number[] = [];
  for (let i = 0; i < 16; i++) samples.push(rng());
  return { seed, hash, samples };
});

const keyboardTraces = PARITY_SEEDS.slice(0, 3).map((seed) => {
  const sim = new TerrapinSim({
    seed,
    initialState: STATES.PLAYING,
    emitEvents: false,
    ignorePowerups: false,
  });
  const checkpoints: ReturnType<typeof snapState>[] = [snapState(sim)];
  const sampleTicks = new Set([1, 15, 60, 120, 240, 480]);
  for (let t = 1; t <= 480; t++) {
    sim.step(FIXED_DT, scriptedKeyboardInput(t));
    if (sampleTicks.has(t) || sim.state !== STATES.PLAYING) {
      checkpoints.push(snapState(sim));
      if (sim.state !== STATES.PLAYING) break;
    }
  }
  return { seed, checkpoints };
});

const pointerTraces = PARITY_SEEDS.slice(0, 2).map((seed) => {
  const sim = new TerrapinSim({
    seed,
    initialState: STATES.PLAYING,
    emitEvents: false,
    ignorePowerups: false,
  });
  const checkpoints: ReturnType<typeof snapState>[] = [snapState(sim)];
  const sampleTicks = new Set([1, 30, 90, 180, 360]);
  for (let t = 1; t <= 360; t++) {
    sim.step(FIXED_DT, scriptedPointerInput(t));
    if (sampleTicks.has(t) || sim.state !== STATES.PLAYING) {
      checkpoints.push(snapState(sim));
      if (sim.state !== STATES.PLAYING) break;
    }
  }
  return { seed, checkpoints };
});

// Record an actual SkilledSolver Summit Clear input bitmask trace on TERRAPIN-07
// so Swift can replay the EXACT recorded inputs without even needing solver parity first,
// proving full 0m -> 3,780m Summit Clear determinism!
const summitSeed = 'TERRAPIN-01';
const summitSim = new TerrapinSim({
  seed: summitSeed,
  initialState: STATES.PLAYING,
  emitEvents: false,
  ignorePowerups: true,
});
const solver = new SkilledSolver({ decisionStride: 2, safetyPad: 0.22 });
const summitInputs: number[] = []; // bitmask: 1=left, 2=right, 4=up, 8=down
const summitCheckpoints: ReturnType<typeof snapState>[] = [snapState(summitSim)];
const summitSampleInterval = 1500;

for (let t = 1; t <= 30000; t++) {
  const inp = solver.decide(summitSim);
  const mask =
    (inp.left ? 1 : 0) |
    (inp.right ? 2 : 0) |
    (inp.up ? 4 : 0) |
    (inp.down ? 8 : 0);
  summitInputs.push(mask);
  summitSim.step(FIXED_DT, inp);
  if (t % summitSampleInterval === 0 || summitSim.state === STATES.FREE_SKY || summitSim.state === STATES.CRASHING) {
    summitCheckpoints.push(snapState(summitSim));
    if (summitSim.state === STATES.FREE_SKY || summitSim.state === STATES.CRASHING) break;
  }
}

const payload = {
  version: 1,
  sourceCommit: '62784d6',
  fixedDt: FIXED_DT,
  prngVectors,
  keyboardTraces,
  pointerTraces,
  summitReplay: {
    seed: summitSeed,
    ignorePowerups: true,
    totalTicks: summitInputs.length,
    reachedFreeSky: summitSim.state === STATES.FREE_SKY,
    // Run-length encoded [mask, count] pairs to keep fixture compact
    rleInputs: (() => {
      const rle: [number, number][] = [];
      for (const m of summitInputs) {
        if (rle.length > 0 && rle[rle.length - 1][0] === m) {
          rle[rle.length - 1][1]++;
        } else {
          rle.push([m, 1]);
        }
      }
      return rle;
    })(),
    checkpoints: summitCheckpoints,
  },
};

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
console.log(
  `Wrote ${OUT_PATH} (${(fs.statSync(OUT_PATH).size / 1024).toFixed(1)} KB) — summitReplay: ${summitSim.state} at ${summitSim.distance.toFixed(1)}m in ${summitInputs.length} ticks (${payload.summitReplay.rleInputs.length} RLE runs)`,
);
