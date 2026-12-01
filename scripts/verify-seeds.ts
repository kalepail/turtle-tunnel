#!/usr/bin/env node
// =============================================================================
// TERRAPIN TUNNEL — END-TO-END SEED VERIFICATION & DIFFICULTY AUDIT CLI
//
// Proves every published seed is:
//   1. Deterministically reproducible (exact fixed-step simulation)
//   2. Definitely winnable from 0m all the way to SUMMIT / FREE_SKY (3,780m)
//      using legal keyboard controls only, ZERO power-ups required
//   3. Challenging & properly paced across all 9 escalating caverns
//      ("not too easy" audit via baseline bots + pressure telemetry)
// =============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { TerrapinSim, STATES, FIXED_DT, SUMMIT_ALTITUDE, normalizeSeedLabel } from '../src/game-core.ts';
import {
  SkilledSolver,
  HumanAutopilot,
  CenterBot,
  GreedyShortBot,
  wouldStraightLineCrash,
  measureCurrentClearance,
  type BotController,
} from '../src/solver.ts';
import type { ObstacleType, SeedManifest } from '../src/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'public', 'seeds.json');
const CACHE_PATH = path.join(ROOT, '.verify-cache.json');
const CACHE_VERSION = 1;
const DETERMINISM_HORIZON_METERS = 1500;

// Deterministic core subset for default pointer-path verification (<15s total).
// Pass --pointer to verify every seed with HumanAutopilot pointer steering.
const POINTER_CORE_SEEDS = new Set([
  'TERRAPIN-01',
  'TERRAPIN-04',
  'TERRAPIN-15',
  'TERRAPIN-35',
]);

type PointerMode = 'core' | 'all' | 'off';

interface CliOptions {
  seeds: string[] | null;
  fuzz: number;
  horizon: number;
  humanCheck: boolean;
  powerupCheck: boolean;
  pointerMode: PointerMode;
  writeManifest: boolean;
  cached: boolean;
  jobs: number;
}

interface DeterminismCheckpoint {
  distance: number;
  score: number;
  ticks: number;
  finalX: number;
  finalY: number;
}

interface CacheSeedEntry {
  horizon: number;
  humanCheck: boolean;
  powerupCheck: boolean;
  pointerChecked: boolean;
  verifiedAt: string;
}

interface VerifyCache {
  version: number;
  simHash: string;
  nodeVersion: string;
  passed: Record<string, CacheSeedEntry>;
}

interface WorkerRequest {
  index: number;
  seed: string;
  opts: CliOptions;
}

interface WorkerResponse {
  index: number;
  result: VerifyResult;
}

interface TelemetrySummary {
  obsCounts: Record<ObstacleType, number>;
  projCounts: { BOLT: number; SEEKER: number };
  obsPer100m: number;
  minClearance: number;
  tightMoments: number;
  lethalPressurePct: number;
  loopLethalPct: number[];
}

interface RunResult {
  seed: string;
  survived: boolean;
  clearedSummit: boolean;
  distance: number;
  score: number;
  ticks: number;
  pointerTicks: number;
  realMinutes: number;
  zoneReached: number;
  loopReached: number;
  missilesBaited: number;
  missileKills: number;
  crashCause: string | null;
  finalX: number;
  finalY: number;
  checkpoint: DeterminismCheckpoint | null;
  telemetry: TelemetrySummary | null;
}

interface VerifyResult {
  seed: string;
  pass: boolean;
  failures: string[];
  elapsedMs: number;
  strict: RunResult;
  human: RunResult | null;
  withPowerups: RunResult | null;
  pointer: RunResult | null;
  center: RunResult;
  greedy: RunResult;
  deterministic: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const defaultJobs = Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
  const opts: CliOptions = {
    seeds: null,
    fuzz: 0,
    horizon: SUMMIT_ALTITUDE,
    humanCheck: true,
    powerupCheck: true,
    pointerMode: 'core',
    writeManifest: false,
    cached: false,
    jobs: defaultJobs,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seeds' && argv[i + 1]) opts.seeds = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--fuzz' && argv[i + 1]) opts.fuzz = Number(argv[++i]);
    else if (a === '--horizon' && argv[i + 1]) opts.horizon = Number(argv[++i]);
    else if (a === '--no-human-check') opts.humanCheck = false;
    else if (a === '--human-check') opts.humanCheck = true;
    else if (a === '--no-powerup-check') opts.powerupCheck = false;
    else if (a === '--powerup-check') opts.powerupCheck = true;
    else if (a === '--pointer') opts.pointerMode = 'all';
    else if (a === '--no-pointer') opts.pointerMode = 'off';
    else if (a === '--write-manifest') opts.writeManifest = true;
    else if (a === '--cached') opts.cached = true;
    else if (a === '--force' || a === '--no-cache') opts.cached = false;
    else if ((a === '--jobs' || a === '-j') && argv[i + 1]) {
      const parsed = Math.floor(Number(argv[++i]));
      if (Number.isFinite(parsed) && parsed >= 1) opts.jobs = parsed;
    }
  }
  return opts;
}

function stripCommentsPreservingStrings(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i++;
        if (c === '\\' && i < src.length) {
          out += src[i];
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function resolveRelativeModule(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * Compute a deterministic SHA-256 fingerprint across verify-seeds.ts and every
 * local module it transitively imports (currently game-core.ts, solver.ts, types.ts).
 */
function computeSimHash(): { hash: string; files: string[] } {
  const visited = new Set<string>();
  const queue = [__filename];
  const importRe = /\b(?:from\s+|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g;

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const cleaned = stripCommentsPreservingStrings(fs.readFileSync(file, 'utf8'));
    importRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = importRe.exec(cleaned)) !== null) {
      const resolved = resolveRelativeModule(file, match[1]);
      if (resolved && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  const files = [...visited].sort((a, b) => path.relative(ROOT, a).localeCompare(path.relative(ROOT, b)));
  const hasher = crypto.createHash('sha256');
  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    hasher.update(rel);
    hasher.update('\0');
    hasher.update(fs.readFileSync(file));
    hasher.update('\0');
  }
  return {
    hash: hasher.digest('hex'),
    files: files.map((f) => path.relative(ROOT, f).split(path.sep).join('/')),
  };
}

function readVerifyCache(): VerifyCache | null {
  if (!fs.existsSync(CACHE_PATH)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) as Partial<VerifyCache>;
    if (
      raw.version !== CACHE_VERSION ||
      typeof raw.simHash !== 'string' ||
      typeof raw.nodeVersion !== 'string' ||
      !raw.passed ||
      typeof raw.passed !== 'object'
    ) {
      return null;
    }
    return raw as VerifyCache;
  } catch {
    return null;
  }
}

function isCacheEntryValid(
  cache: VerifyCache | null,
  simHash: string,
  seed: string,
  opts: CliOptions,
): boolean {
  if (!cache) return false;
  if (cache.simHash !== simHash || cache.nodeVersion !== process.versions.node) return false;
  const entry = cache.passed[normalizeSeedLabel(seed)];
  if (!entry) return false;
  if (entry.horizon < opts.horizon) return false;
  if (opts.humanCheck && !entry.humanCheck) return false;
  if (opts.powerupCheck && !entry.powerupCheck) return false;
  if (shouldRunPointerCheck(seed, opts) && !entry.pointerChecked) return false;
  return true;
}

function writeVerifyCache(
  existing: VerifyCache | null,
  simHash: string,
  results: VerifyResult[],
  opts: CliOptions,
): void {
  const passed: Record<string, CacheSeedEntry> =
    existing && existing.simHash === simHash && existing.nodeVersion === process.versions.node
      ? { ...existing.passed }
      : {};

  const now = new Date().toISOString();
  for (const r of results) {
    if (!r.pass || r.seed.startsWith('FUZZ-')) continue;
    const key = normalizeSeedLabel(r.seed);
    const prev = passed[key];
    if (!prev || opts.horizon > prev.horizon) {
      passed[key] = {
        horizon: opts.horizon,
        humanCheck: opts.humanCheck,
        powerupCheck: opts.powerupCheck,
        pointerChecked: r.pointer !== null,
        verifiedAt: now,
      };
    } else if (opts.horizon === prev.horizon) {
      passed[key] = {
        horizon: prev.horizon,
        humanCheck: Boolean(prev.humanCheck || opts.humanCheck),
        powerupCheck: Boolean(prev.powerupCheck || opts.powerupCheck),
        pointerChecked: Boolean(prev.pointerChecked || r.pointer !== null),
        verifiedAt: now,
      };
    }
  }

  const next: VerifyCache = {
    version: CACHE_VERSION,
    simHash,
    nodeVersion: process.versions.node,
    passed,
  };
  fs.writeFileSync(CACHE_PATH, JSON.stringify(next, null, 2) + '\n');
}

function runAgent(
  seed: string,
  bot: BotController,
  {
    horizonMeters,
    ignorePowerups = true,
    collectTelemetry = false,
    checkpointMeters = null,
  }: {
    horizonMeters: number;
    ignorePowerups?: boolean;
    collectTelemetry?: boolean;
    checkpointMeters?: number | null;
  },
): RunResult {
  const sim = new TerrapinSim({
    seed,
    initialState: STATES.PLAYING,
    emitEvents: false,
    ignorePowerups,
  });
  bot.reset();

  const seenObs = new Set<object>();
  const seenProj = new Set<object>();
  const obsCounts: Record<ObstacleType, number> = {
    SPIKE: 0,
    ROCK: 0,
    DRONE: 0,
    LASER: 0,
    SWEEP_LASER: 0,
    TURRET: 0,
    MISSILE_POD: 0,
  };
  const projCounts = { BOLT: 0, SEEKER: 0 };
  const loopPressure = Array.from({ length: 4 }, () => ({ samples: 0, lethal: 0 }));
  let minClearance = 99;
  let tightMoments = 0;
  let pressureSamples = 0;
  let lethalSamples = 0;

  const maxTicks = Math.ceil((horizonMeters / (11.5 * 0.85)) * 60 * 1.6) + 6000;
  let pointerTicks = 0;
  let checkpoint: DeterminismCheckpoint | null = null;

  while (sim.state === STATES.PLAYING && sim.distance < horizonMeters && sim.tick < maxTicks) {
    const input = bot.decide(sim);
    if (input.pointerActive) pointerTicks++;
    sim.step(FIXED_DT, input);

    if (checkpointMeters !== null && checkpoint === null && sim.distance >= checkpointMeters) {
      checkpoint = {
        distance: Math.floor(sim.distance),
        score: Math.floor(sim.score),
        ticks: sim.tick,
        finalX: Number(sim.turtle.x.toFixed(4)),
        finalY: Number(sim.turtle.y.toFixed(4)),
      };
    }

    if (collectTelemetry && sim.state === STATES.PLAYING) {
      for (let i = 0; i < sim.obstacles.length; i++) {
        const ob = sim.obstacles[i];
        if (!seenObs.has(ob)) {
          seenObs.add(ob);
          obsCounts[ob.type]++;
        }
      }
      for (let i = 0; i < sim.projectiles.length; i++) {
        const pr = sim.projectiles[i];
        if (!seenProj.has(pr)) {
          seenProj.add(pr);
          projCounts[pr.type]++;
        }
      }

      if (sim.tick % 15 === 0) {
        const c = measureCurrentClearance(sim);
        if (c >= 0 && c < minClearance) minClearance = c;
        if (c >= 0 && c < 2.2) tightMoments++;

        const lethal = wouldStraightLineCrash(sim, 30);
        pressureSamples++;
        if (lethal) lethalSamples++;
        const phaseIdx = sim.zoneIdx >= 8 ? 3 : sim.zoneIdx >= 5 ? 2 : sim.zoneIdx >= 2 ? 1 : 0;
        const lp = loopPressure[phaseIdx];
        lp.samples++;
        if (lethal) lp.lethal++;
      }
    }
  }

  if (checkpointMeters !== null && checkpoint === null) {
    checkpoint = {
      distance: Math.floor(sim.distance),
      score: Math.floor(sim.score),
      ticks: sim.tick,
      finalX: Number(sim.turtle.x.toFixed(4)),
      finalY: Number(sim.turtle.y.toFixed(4)),
    };
  }

  const clearedSummit = sim.state === STATES.FREE_SKY && sim.summitCleared;
  const survived = clearedSummit || (sim.state === STATES.PLAYING && sim.distance >= horizonMeters);

  return {
    seed: sim.seedLabel,
    survived,
    clearedSummit,
    distance: Math.floor(sim.distance),
    score: Math.floor(sim.score),
    ticks: sim.tick,
    pointerTicks,
    realMinutes: Number((sim.tick / 60 / 60).toFixed(1)),
    zoneReached: sim.zoneIdx + 1,
    loopReached: sim.loopCount,
    missilesBaited: sim.missilesBaited || 0,
    missileKills: sim.missileKills || 0,
    crashCause: survived ? null : sim.crashCause,
    finalX: Number(sim.turtle.x.toFixed(4)),
    finalY: Number(sim.turtle.y.toFixed(4)),
    checkpoint,
    telemetry: collectTelemetry
      ? {
          obsCounts,
          projCounts,
          obsPer100m: Number(((seenObs.size / Math.max(1, sim.distance)) * 100).toFixed(2)),
          minClearance: Number(minClearance.toFixed(2)),
          tightMoments,
          lethalPressurePct: Number(((lethalSamples / Math.max(1, pressureSamples)) * 100).toFixed(1)),
          loopLethalPct: loopPressure.map((l) =>
            l.samples > 0 ? Number(((l.lethal / l.samples) * 100).toFixed(1)) : 0,
          ),
        }
      : null,
  };
}

function checkDeterminism(
  seed: string,
  reference: DeterminismCheckpoint | null,
  horizonMeters: number,
): boolean {
  if (!reference) return false;
  const replay = runAgent(seed, new SkilledSolver({ decisionStride: 2, safetyPad: 0.22 }), {
    horizonMeters,
    ignorePowerups: true,
  });
  return (
    reference.distance === replay.distance &&
    reference.score === replay.score &&
    reference.ticks === replay.ticks &&
    reference.finalX === replay.finalX &&
    reference.finalY === replay.finalY
  );
}

function shouldRunPointerCheck(seed: string, opts: CliOptions): boolean {
  if (opts.pointerMode === 'off') return false;
  if (opts.pointerMode === 'all') return true;
  if (POINTER_CORE_SEEDS.has(normalizeSeedLabel(seed))) return true;
  return opts.seeds !== null && opts.seeds.length <= 4;
}

function verifySeed(seed: string, opts: CliOptions): VerifyResult {
  const t0 = performance.now();
  const detHorizon = Math.min(DETERMINISM_HORIZON_METERS, opts.horizon);

  const strict = runAgent(seed, new SkilledSolver({ decisionStride: 2, safetyPad: 0.22 }), {
    horizonMeters: opts.horizon,
    ignorePowerups: true,
    collectTelemetry: true,
    checkpointMeters: detHorizon,
  });

  const humanTarget = Math.min(opts.horizon, 6300);
  const human = opts.humanCheck
    ? runAgent(seed, new SkilledSolver({ decisionStride: 4, safetyPad: 0.25 }), {
        horizonMeters: humanTarget,
        ignorePowerups: true,
      })
    : null;

  const withPowerups = opts.powerupCheck
    ? runAgent(seed, new SkilledSolver({ decisionStride: 2, safetyPad: 0.22 }), {
        horizonMeters: opts.horizon,
        ignorePowerups: false,
      })
    : null;

  const pointer = shouldRunPointerCheck(seed, opts)
    ? runAgent(seed, new HumanAutopilot({ safetyPad: 0.25 }), {
        horizonMeters: opts.horizon,
        ignorePowerups: false,
      })
    : null;

  const center = runAgent(seed, new CenterBot(), { horizonMeters: 3000, ignorePowerups: true });
  const greedy = runAgent(seed, new GreedyShortBot(), { horizonMeters: 6000, ignorePowerups: true });
  const deterministic = checkDeterminism(seed, strict.checkpoint, detHorizon);

  const failures: string[] = [];
  if (!strict.survived) {
    failures.push(`STRICT_FAIL @ ${strict.distance}m (Z${strict.zoneReached} L${strict.loopReached}): ${strict.crashCause}`);
  }
  if (opts.horizon >= SUMMIT_ALTITUDE && !strict.clearedSummit) {
    failures.push('DID_NOT_REACH_FREE_SKY');
  }
  if (human && !human.survived) {
    failures.push(`HUMAN_CADENCE_FAIL @ ${human.distance}m: ${human.crashCause}`);
  }
  if (withPowerups && !withPowerups.survived) {
    failures.push(`POWERUP_MODE_FAIL @ ${withPowerups.distance}m: ${withPowerups.crashCause}`);
  }
  if (pointer) {
    if (!pointer.survived) {
      failures.push(`POINTER_FAIL @ ${pointer.distance}m (Z${pointer.zoneReached} L${pointer.loopReached}): ${pointer.crashCause}`);
    } else if (opts.horizon >= SUMMIT_ALTITUDE && !pointer.clearedSummit) {
      failures.push('POINTER_DID_NOT_REACH_FREE_SKY');
    }
    if (pointer.pointerTicks === 0) {
      failures.push('POINTER_PATH_NOT_EXERCISED');
    }
  }
  if (!deterministic) {
    failures.push('NON_DETERMINISTIC');
  }
  if (center.survived || center.distance > 1800) {
    failures.push(`TOO_EASY_CENTER_BOT (${center.distance}m)`);
  }
  if (greedy.survived) {
    failures.push(`TOO_EASY_GREEDY_BOT (${greedy.distance}m)`);
  }
  if (strict.telemetry && strict.telemetry.lethalPressurePct < 15) {
    failures.push(`LOW_LETHAL_PRESSURE (${strict.telemetry.lethalPressurePct}%)`);
  }
  if (strict.telemetry && opts.horizon >= SUMMIT_ALTITUDE) {
    const oc = strict.telemetry.obsCounts;
    const pc = strict.telemetry.projCounts;
    if (oc.SWEEP_LASER < 5 || oc.TURRET < 10 || oc.MISSILE_POD < 5 || pc.SEEKER < 5) {
      failures.push(`MISSING_NEW_CHALLENGES (SWEEP=${oc.SWEEP_LASER},TUR=${oc.TURRET},POD=${oc.MISSILE_POD},SKR=${pc.SEEKER})`);
    }
  }

  return {
    seed: strict.seed,
    pass: failures.length === 0,
    failures,
    elapsedMs: Math.round(performance.now() - t0),
    strict,
    human,
    withPowerups,
    pointer,
    center,
    greedy,
    deterministic,
  };
}

function formatResultRow(r: VerifyResult): string {
  const tel = r.strict.telemetry;
  const lCurve = tel ? tel.loopLethalPct.map((v) => `${Math.round(v)}%`).join('/') : '-';
  const strictTag = r.strict.clearedSummit ? `SKY(${r.strict.realMinutes}m)` : `${r.strict.distance}m`;
  const pwrTag = r.withPowerups ? (r.withPowerups.clearedSummit ? 'SKY' : `${r.withPowerups.distance}m`) : '-';
  let ptrTag = '-';
  if (r.pointer) {
    const ptrPct = Math.round((r.pointer.pointerTicks / Math.max(1, r.pointer.ticks)) * 100);
    ptrTag = r.pointer.clearedSummit ? `SKY(${ptrPct}%)` : `${r.pointer.distance}m`;
  }
  const baitTag = `${r.strict.missilesBaited}/${r.strict.missileKills}`;

  return (
    r.seed.padEnd(14) +
    (r.pass ? 'PASS' : 'FAIL').padEnd(8) +
    strictTag.padEnd(11) +
    pwrTag.padEnd(10) +
    ptrTag.padEnd(11) +
    (r.human ? `${r.human.distance}m` : '-').padEnd(9) +
    `${r.center.distance}m`.padEnd(8) +
    `${r.greedy.distance}m`.padEnd(8) +
    `${tel ? tel.obsPer100m : '-'}`.padEnd(10) +
    `${tel ? tel.lethalPressurePct + '%' : '-'}`.padEnd(8) +
    baitTag.padEnd(8) +
    `${lCurve} (${r.elapsedMs}ms)`
  );
}

async function runSeedsInPool(
  seeds: string[],
  opts: CliOptions,
  onOrderedResult: (result: VerifyResult) => void,
): Promise<VerifyResult[]> {
  if (seeds.length === 0) return [];

  const workerCount = Math.min(opts.jobs, seeds.length);
  if (workerCount <= 1) {
    const out: VerifyResult[] = [];
    for (const seed of seeds) {
      const r = verifySeed(seed, opts);
      out.push(r);
      onOrderedResult(r);
    }
    return out;
  }

  return await new Promise<VerifyResult[]>((resolve, reject) => {
    const results = new Array<VerifyResult>(seeds.length);
    const workers: Worker[] = [];
    let nextDispatch = 0;
    let nextFlush = 0;
    let completed = 0;
    let settled = false;

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      for (const w of workers) {
        void w.terminate();
      }
      reject(err);
    };

    const dispatch = (worker: Worker) => {
      if (nextDispatch < seeds.length) {
        const index = nextDispatch++;
        const msg: WorkerRequest = { index, seed: seeds[index], opts };
        worker.postMessage(msg);
      } else {
        worker.postMessage(null);
      }
    };

    const workerUrl = new URL(import.meta.url);
    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(workerUrl);
      workers.push(worker);

      worker.on('message', (msg: WorkerResponse) => {
        if (settled) return;
        results[msg.index] = msg.result;
        completed++;

        while (nextFlush < seeds.length && results[nextFlush] !== undefined) {
          onOrderedResult(results[nextFlush]);
          nextFlush++;
        }

        dispatch(worker);
        if (completed === seeds.length) {
          settled = true;
          resolve(results);
        }
      });

      worker.on('error', fail);
      worker.on('exit', (code) => {
        if (!settled && code !== 0) {
          fail(new Error(`Verification worker exited with code ${code}`));
        }
      });

      dispatch(worker);
    }
  });
}

async function main(): Promise<void> {
  const wallStart = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  const useCache = opts.cached && !opts.writeManifest;

  let seedList = opts.seeds;
  if (!seedList) {
    if (fs.existsSync(MANIFEST_PATH)) {
      const data = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as SeedManifest;
      seedList = (data.seeds || []).map((s) => (typeof s === 'string' ? s : s.id));
    } else {
      seedList = Array.from({ length: 16 }, (_, i) => `TERRAPIN-${String(i + 1).padStart(2, '0')}`);
    }
  }

  if (opts.fuzz > 0) {
    for (let i = 1; i <= opts.fuzz; i++) {
      seedList.push(`FUZZ-${String(i).padStart(3, '0')}`);
    }
  }

  if (seedList.length === 0) {
    console.error('No seeds found to verify.');
    process.exit(1);
  }

  const { hash: simHash, files: hashedFiles } = computeSimHash();
  const cache = readVerifyCache();
  const cachedSeeds: string[] = [];
  const seedsToRun: string[] = [];

  for (const seed of seedList) {
    if (useCache && isCacheEntryValid(cache, simHash, seed, opts)) {
      cachedSeeds.push(seed);
    } else {
      seedsToRun.push(seed);
    }
  }

  if (useCache && seedsToRun.length === 0) {
    const elapsedMs = Math.round(performance.now() - wallStart);
    console.log(
      `[verify] Cache hit: ${cachedSeeds.length}/${seedList.length} seeds already verified for simHash ${simHash.slice(0, 12)} (${hashedFiles.length} files, Node v${process.versions.node}) in ${elapsedMs}ms — skipping beam search (run "npm run verify" to force).`,
    );
    return;
  }

  const activeWorkers = Math.min(opts.jobs, Math.max(1, seedsToRun.length));
  console.log('\nTERRAPIN TUNNEL // SUMMIT CLEAR VERIFICATION & DIFFICULTY AUDIT');
  console.log(
    `Target: ${opts.horizon}m (Summit=${SUMMIT_ALTITUDE}m) | Seeds: ${seedsToRun.length}/${seedList.length}${cachedSeeds.length > 0 ? ` (${cachedSeeds.length} cached)` : ''} | Workers: ${activeWorkers} | Human-15Hz: ${opts.humanCheck} | Powerup-Clear: ${opts.powerupCheck} | Pointer: ${opts.pointerMode}`,
  );
  console.log('='.repeat(132));
  console.log(
    'SEED'.padEnd(14) +
    'STATUS'.padEnd(8) +
    'STRICT'.padEnd(11) +
    'PWR_CLR'.padEnd(10) +
    'POINTER'.padEnd(11) +
    'HUMAN15'.padEnd(9) +
    'CENTER'.padEnd(8) +
    'GREEDY'.padEnd(8) +
    'OBS/100m'.padEnd(10) +
    'PRESS'.padEnd(8) +
    'BAIT/K'.padEnd(8) +
    'Z1-2/3-5/6-8/FIN',
  );
  console.log('-'.repeat(132));

  let passed = cachedSeeds.length;
  let pointerTested = 0;
  let pointerPassed = 0;

  const results = await runSeedsInPool(seedsToRun, opts, (r) => {
    if (r.pass) passed++;
    if (r.pointer) {
      pointerTested++;
      const ptrOk = r.pointer.survived
        && (opts.horizon < SUMMIT_ALTITUDE || r.pointer.clearedSummit)
        && r.pointer.pointerTicks > 0;
      if (ptrOk) pointerPassed++;
    }

    console.log(formatResultRow(r));
    if (!r.pass) {
      console.log(`   -> ${r.failures.join(' | ')}`);
    }
  });

  const wallSec = ((performance.now() - wallStart) / 1000).toFixed(2);
  console.log('='.repeat(132));
  console.log(
    `SUMMARY: ${passed}/${seedList.length} seeds passed full Summit Clear & challenge gates (${wallSec}s wall, simHash=${simHash.slice(0, 12)}).`,
  );
  if (pointerTested > 0) {
    console.log(`POINTER: ${pointerPassed}/${pointerTested} seeds passed HumanAutopilot pointer-path check (mode=${opts.pointerMode}).`);
  }
  console.log('');

  if (results.some((r) => r.pass && !r.seed.startsWith('FUZZ-'))) {
    writeVerifyCache(cache, simHash, results, opts);
  }

  if (opts.writeManifest) {
    const skipReasons: string[] = [];
    if (opts.seeds !== null) {
      skipReasons.push('--seeds subset specified');
    }
    if (opts.horizon < SUMMIT_ALTITUDE) {
      skipReasons.push(`--horizon ${opts.horizon}m < SUMMIT_ALTITUDE (${SUMMIT_ALTITUDE}m)`);
    }
    if (passed !== seedList.length) {
      skipReasons.push(`${seedList.length - passed} seed(s) failed verification`);
    }
    if (skipReasons.length > 0) {
      console.log(`Manifest write skipped (${MANIFEST_PATH}): ${skipReasons.join('; ')}`);
    } else {
      const verified = results
        .filter((r) => r.pass && !r.seed.startsWith('FUZZ-'))
        .map((r) => ({
          id: r.seed,
          summitAltitudeMeters: SUMMIT_ALTITUDE,
          clearTimeMinutes: r.strict.realMinutes,
          obsPer100m: r.strict.telemetry!.obsPer100m,
          lethalPressurePct: r.strict.telemetry!.lethalPressurePct,
          loopPressurePct: r.strict.telemetry!.loopLethalPct,
          centerBotCrashMeters: r.center.distance,
          greedyBotCrashMeters: r.greedy.distance,
        }));
      const manifest: SeedManifest = {
        version: 3,
        generatedAt: new Date().toISOString(),
        summitAltitudeMeters: SUMMIT_ALTITUDE,
        seeds: verified,
      };
      fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
      console.log(`Wrote ${verified.length} verified seeds to ${MANIFEST_PATH}`);
    }
  }

  if (passed !== seedList.length) {
    process.exit(1);
  }
}

if (isMainThread) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (parentPort) {
  parentPort.on('message', (msg: WorkerRequest | null) => {
    if (msg === null) {
      parentPort?.close();
      return;
    }
    const result = verifySeed(msg.seed, msg.opts);
    const response: WorkerResponse = { index: msg.index, result };
    parentPort?.postMessage(response);
  });
}
