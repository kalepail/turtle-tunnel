#!/usr/bin/env node
// =============================================================================
// TERRAPIN TUNNEL — HEADLESS SEED VERIFICATION & DIFFICULTY AUDIT CLI
//
// Proves every published seed is:
//   1. Deterministically reproducible (exact fixed-step simulation)
//   2. Definitely winnable / infinitely runnable under exact game rules
//      (legal keyboard controls only, ZERO power-ups required)
//   3. Challenging & properly paced ("not too easy" audit via baseline bots +
//      zone-by-zone lethal pressure & clearance telemetry)
// =============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerrapinSim, STATES, FIXED_DT } from '../public/game-core.js';
import {
  SkilledSolver,
  CenterBot,
  GreedyShortBot,
  wouldStraightLineCrash,
  measureCurrentClearance,
} from '../public/solver.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'public', 'seeds.json');

function parseArgs(argv) {
  const opts = {
    seeds: null,
    fuzz: 0,
    horizon: 12000,
    humanCheck: true,
    powerupCheck: true,
    writeManifest: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seeds' && argv[i + 1]) opts.seeds = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--fuzz' && argv[i + 1]) opts.fuzz = Number(argv[++i]);
    else if (a === '--horizon' && argv[i + 1]) opts.horizon = Number(argv[++i]);
    else if (a === '--no-human-check') opts.humanCheck = false;
    else if (a === '--human-check') opts.humanCheck = true;
    else if (a === '--no-powerup-check') opts.powerupCheck = false;
    else if (a === '--powerup-check') opts.powerupCheck = true;
    else if (a === '--write-manifest') opts.writeManifest = true;
    else if (a === '--verbose') opts.verbose = true;
  }
  return opts;
}

function runAgent(seed, bot, { horizonMeters, ignorePowerups = true, collectTelemetry = false }) {
  const sim = new TerrapinSim({
    seed,
    initialState: STATES.PLAYING,
    emitEvents: false,
    ignorePowerups,
  });
  bot.reset();

  const seenObs = new Set();
  const obsCounts = { SPIKE: 0, ROCK: 0, DRONE: 0, LASER: 0 };
  const zonePressure = Array.from({ length: 5 }, () => ({ samples: 0, lethal: 0 }));
  let minClearance = 99;
  let tightMoments = 0;
  let pressureSamples = 0;
  let lethalSamples = 0;

  // Hard cap on ticks so a buggy bot can never hang
  const maxTicks = Math.ceil((horizonMeters / (11.5 * 0.85)) * 60 * 1.5) + 6000;

  while (sim.state === STATES.PLAYING && sim.distance < horizonMeters && sim.tick < maxTicks) {
    const input = bot.decide(sim);
    sim.step(FIXED_DT, input);

    if (collectTelemetry && sim.state === STATES.PLAYING) {
      // Track unique obstacles spawned
      for (let i = 0; i < sim.obstacles.length; i++) {
        const ob = sim.obstacles[i];
        if (!seenObs.has(ob)) {
          seenObs.add(ob);
          if (obsCounts[ob.type] !== undefined) obsCounts[ob.type]++;
        }
      }

      // Sample clearance & lethal pressure every 15 ticks (4 Hz)
      if (sim.tick % 15 === 0) {
        const c = measureCurrentClearance(sim);
        if (c >= 0 && c < minClearance) minClearance = c;
        if (c >= 0 && c < 2.2) tightMoments++;

        const lethal = wouldStraightLineCrash(sim, 30);
        pressureSamples++;
        if (lethal) lethalSamples++;
        const zp = zonePressure[sim.zoneIdx];
        zp.samples++;
        if (lethal) zp.lethal++;
      }
    }
  }

  return {
    seed: sim.seedLabel,
    survived: sim.state === STATES.PLAYING && sim.distance >= horizonMeters,
    distance: Math.floor(sim.distance),
    score: Math.floor(sim.score),
    ticks: sim.tick,
    zoneReached: sim.zoneIdx + 1,
    loopReached: sim.loopCount,
    crashCause: sim.state === STATES.PLAYING ? null : sim.crashCause,
    finalX: Number(sim.turtle.x.toFixed(4)),
    finalY: Number(sim.turtle.y.toFixed(4)),
    telemetry: collectTelemetry
      ? {
          obsCounts,
          obsPer100m: Number(((seenObs.size / Math.max(1, sim.distance)) * 100).toFixed(2)),
          minClearance: Number(minClearance.toFixed(2)),
          tightMoments,
          lethalPressurePct: Number(((lethalSamples / Math.max(1, pressureSamples)) * 100).toFixed(1)),
          zoneLethalPct: zonePressure.map(z =>
            z.samples > 0 ? Number(((z.lethal / z.samples) * 100).toFixed(1)) : 0
          ),
        }
      : null,
  };
}

function checkDeterminism(seed) {
  const r1 = runAgent(seed, new SkilledSolver(), { horizonMeters: 1500, ignorePowerups: true });
  const r2 = runAgent(seed, new SkilledSolver(), { horizonMeters: 1500, ignorePowerups: true });
  return (
    r1.distance === r2.distance &&
    r1.score === r2.score &&
    r1.ticks === r2.ticks &&
    r1.finalX === r2.finalX &&
    r1.finalY === r2.finalY
  );
}

function verifySeed(seed, opts) {
  const t0 = performance.now();

  // 1. Primary strict survivability proof (legal WASD, zero powerups)
  const strict = runAgent(seed, new SkilledSolver({ decisionStride: 2, safetyPad: 0.22 }), {
    horizonMeters: opts.horizon,
    ignorePowerups: true,
    collectTelemetry: true,
  });

  // 2. Human-cadence survivability check (15 Hz decisions)
  const humanHorizon = Math.min(opts.horizon, 6000);
  const human = opts.humanCheck
    ? runAgent(seed, new SkilledSolver({ decisionStride: 4, safetyPad: 0.25 }), {
        horizonMeters: humanHorizon,
        ignorePowerups: true,
      })
    : null;

  // 3. Power-up active check (ensure Turbo/Chrono/Shield don't break survivability)
  const powerupHorizon = Math.min(opts.horizon, 6000);
  const withPowerups = opts.powerupCheck
    ? runAgent(seed, new SkilledSolver({ decisionStride: 2, safetyPad: 0.22 }), {
        horizonMeters: powerupHorizon,
        ignorePowerups: false,
      })
    : null;

  // 4. Difficulty calibration baselines ("not too easy" gate)
  const center = runAgent(seed, new CenterBot(), { horizonMeters: 3000, ignorePowerups: true });
  const greedy = runAgent(seed, new GreedyShortBot(), { horizonMeters: 6000, ignorePowerups: true });

  // 5. Determinism check
  const deterministic = checkDeterminism(seed);

  const failures = [];
  if (!strict.survived) {
    failures.push(`STRICT_FAIL @ ${strict.distance}m (Z${strict.zoneReached} L${strict.loopReached}): ${strict.crashCause}`);
  }
  if (human && !human.survived) {
    failures.push(`HUMAN_CADENCE_FAIL @ ${human.distance}m: ${human.crashCause}`);
  }
  if (withPowerups && !withPowerups.survived) {
    failures.push(`POWERUP_MODE_FAIL @ ${withPowerups.distance}m: ${withPowerups.crashCause}`);
  }
  if (!deterministic) {
    failures.push('NON_DETERMINISTIC');
  }
  // Challenge gates: ensure seed isn't an empty/trivial hallway
  if (center.survived || center.distance > 1800) {
    failures.push(`TOO_EASY_CENTER_BOT (${center.distance}m)`);
  }
  if (greedy.survived) {
    failures.push(`TOO_EASY_GREEDY_BOT (${greedy.distance}m)`);
  }
  if (strict.telemetry && strict.telemetry.lethalPressurePct < 15) {
    failures.push(`LOW_LETHAL_PRESSURE (${strict.telemetry.lethalPressurePct}%)`);
  }

  const elapsedMs = Math.round(performance.now() - t0);
  return {
    seed: strict.seed,
    pass: failures.length === 0,
    failures,
    elapsedMs,
    strict,
    human,
    withPowerups,
    center,
    greedy,
    deterministic,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  let seedList = opts.seeds;
  if (!seedList) {
    if (fs.existsSync(MANIFEST_PATH)) {
      const data = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
      seedList = (data.seeds || []).map(s => (typeof s === 'string' ? s : s.id));
    } else {
      seedList = [
        'TERRAPIN-01',
        'TERRAPIN-02',
        'TERRAPIN-03',
        'TERRAPIN-04',
        'TERRAPIN-05',
        'TERRAPIN-06',
        'TERRAPIN-07',
        'TERRAPIN-08',
        'TERRAPIN-09',
        'TERRAPIN-10',
        'TERRAPIN-11',
        'TERRAPIN-12',
      ];
    }
  }

  if (opts.fuzz > 0) {
    for (let i = 1; i <= opts.fuzz; i++) {
      seedList.push(`FUZZ-${String(i).padStart(3, '0')}`);
    }
  }

  console.log(`\nTERRAPIN TUNNEL // SEED VERIFICATION & DIFFICULTY AUDIT`);
  console.log(`Horizon: ${opts.horizon}m | Seeds: ${seedList.length} | Human-15Hz: ${opts.humanCheck} | Powerup-Check: ${opts.powerupCheck}`);
  console.log('='.repeat(108));
  console.log(
    'SEED'.padEnd(14) +
    'STATUS'.padEnd(8) +
    'STRICT'.padEnd(10) +
    'HUMAN15'.padEnd(10) +
    'CENTER'.padEnd(9) +
    'GREEDY'.padEnd(9) +
    'OBS/100m'.padEnd(10) +
    'PRESSURE'.padEnd(10) +
    'MIN_CLR'.padEnd(9) +
    'Z1->Z5 PRESSURE'
  );
  console.log('-'.repeat(108));

  const results = [];
  let passed = 0;

  for (const seed of seedList) {
    const r = verifySeed(seed, opts);
    results.push(r);
    if (r.pass) passed++;

    const tel = r.strict.telemetry;
    const zCurve = tel ? tel.zoneLethalPct.map(v => `${Math.round(v)}%`).join('/') : '-';
    console.log(
      r.seed.padEnd(14) +
      (r.pass ? 'PASS' : 'FAIL').padEnd(8) +
      `${r.strict.distance}m`.padEnd(10) +
      (r.human ? `${r.human.distance}m` : '-').padEnd(10) +
      `${r.center.distance}m`.padEnd(9) +
      `${r.greedy.distance}m`.padEnd(9) +
      `${tel ? tel.obsPer100m : '-'}`.padEnd(10) +
      `${tel ? tel.lethalPressurePct + '%' : '-'}`.padEnd(10) +
      `${tel ? tel.minClearance : '-'}`.padEnd(9) +
      `${zCurve} (${r.elapsedMs}ms)`
    );

    if (!r.pass) {
      console.log(`   -> ${r.failures.join(' | ')}`);
    }
  }

  console.log('='.repeat(108));
  console.log(`SUMMARY: ${passed}/${results.length} seeds passed all survivability & challenge gates.\n`);

  if (opts.writeManifest) {
    const verified = results
      .filter(r => r.pass && !r.seed.startsWith('FUZZ-'))
      .map(r => ({
        id: r.seed,
        verifiedHorizonMeters: opts.horizon,
        obsPer100m: r.strict.telemetry.obsPer100m,
        lethalPressurePct: r.strict.telemetry.lethalPressurePct,
        centerBotCrashMeters: r.center.distance,
        greedyBotCrashMeters: r.greedy.distance,
      }));
    const manifest = {
      version: 2,
      generatedAt: new Date().toISOString(),
      horizonMeters: opts.horizon,
      seeds: verified,
    };
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Wrote ${verified.length} verified seeds to ${MANIFEST_PATH}`);
  }

  if (passed !== results.length) {
    process.exit(1);
  }
}

main();
