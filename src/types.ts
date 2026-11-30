export type GameState =
  | 'ATTRACT'
  | 'PLAYING'
  | 'PAUSED'
  | 'CRASHING'
  | 'GAMEOVER'
  | 'FREE_SKY';

export type LayoutMode = 'desktop' | 'tablet' | 'portrait' | 'landscape';
export type TouchMode = 'relative' | 'offset';

export interface SimInput {
  left?: boolean;
  right?: boolean;
  up?: boolean;
  down?: boolean;
  pointerActive?: boolean;
  pointerTargetX?: number;
  pointerTargetY?: number;
}

export interface SimOptions {
  seed?: string | number;
  initialState?: GameState;
  emitEvents?: boolean;
  ignorePowerups?: boolean;
}

export interface TunnelRow {
  rowNum: number;
  left: number;
  right: number;
  forkLeft: number;
  forkRight: number;
  zone: number;
  seed: number;
  openSky?: boolean;
}

export interface OpenSpan {
  a: number;
  b: number;
  wallLeft: number;
  wallRight: number;
}

export type Interval = [number, number];

export type CollectibleType =
  | 'STAR'
  | 'GEM'
  | 'RELIC'
  | 'SHIELD'
  | 'MAGNET'
  | 'TURBO'
  | 'CHRONO'
  | 'DOUBLE';

export interface Collectible {
  type: CollectibleType;
  x: number;
  y: number;
  vx: number;
  pulse: number;
  _px?: number;
  _py?: number;
  _pphase?: number;
}

export type ObstacleType =
  | 'SPIKE'
  | 'ROCK'
  | 'DRONE'
  | 'LASER'
  | 'SWEEP_LASER'
  | 'TURRET'
  | 'MISSILE_POD';

export interface BaseObstacle {
  x: number;
  y: number;
  w: number;
  h: number;
  nearMissed: boolean;
  _px?: number;
  _py?: number;
  _pphase?: number;
}

export interface SpikeObstacle extends BaseObstacle {
  type: 'SPIKE';
  side: number;
}

export interface RockObstacle extends BaseObstacle {
  type: 'ROCK';
}

export interface DroneObstacle extends BaseObstacle {
  type: 'DRONE';
  minX: number;
  maxX: number;
  vx: number;
}

export interface LaserObstacle extends BaseObstacle {
  type: 'LASER';
  left: number;
  right: number;
  phase: number;
  period: number;
}

export interface SweepLaserObstacle extends BaseObstacle {
  type: 'SWEEP_LASER';
  side: number;
  baseAngle: number;
  amp: number;
  omega: number;
  phase: number;
  len: number;
}

export interface TurretObstacle extends BaseObstacle {
  type: 'TURRET';
  side: number;
  charge: number;
  fireInterval: number;
  reloadInterval: number;
  shotsLeft: number;
}

export interface MissilePodObstacle extends BaseObstacle {
  type: 'MISSILE_POD';
  side: number;
  armed: boolean;
  lockTimer: number;
  launched: boolean;
}

export type Obstacle =
  | SpikeObstacle
  | RockObstacle
  | DroneObstacle
  | LaserObstacle
  | SweepLaserObstacle
  | TurretObstacle
  | MissilePodObstacle;

export interface BoltProjectile {
  type: 'BOLT';
  x: number;
  y: number;
  vx: number;
  nearMissed: boolean;
  _px?: number;
  _py?: number;
  _pphase?: number;
}

export interface SeekerProjectile {
  type: 'SEEKER';
  x: number;
  y: number;
  ang: number;
  speed: number;
  maxSpeed: number;
  boostTimer: number;
  turnRate: number;
  fuel: number;
  armTimer: number;
  nearMissed: boolean;
  _px?: number;
  _py?: number;
  _pphase?: number;
}

export type Projectile = BoltProjectile | SeekerProjectile;

export type CurrentKind = 'WATER' | 'THERMAL' | 'GRAVITY' | 'SOLAR';

export interface Current {
  kind: CurrentKind;
  y: number;
  h: number;
  fx: number;
  fy: number;
  phase: number;
  _px?: number;
  _py?: number;
  _pphase?: number;
}

export interface TurtleState {
  x: number;
  y: number;
  vx: number;
  vy: number;
  bank: number;
  shield: boolean;
  invulnTimer: number;
  magnetTimer: number;
  turboTimer: number;
  chronoTimer: number;
  doubleTimer: number;
  nearMissCooldown: number;
  pointerDriven: boolean;
  _sweepPrevX: number;
  _sweepPrevY: number;
}

export interface SimEvent {
  type: string;
  x?: number;
  y?: number;
  text?: string;
  kind?: string;
  gained?: number;
  combo?: number;
  powerup?: string;
  cause?: string;
  zoneIdx?: number;
  loopCount?: number;
  isFinale?: boolean;
  distance?: number;
  score?: number;
  bonus?: number;
  targetType?: string;
}

export interface HighScoreEntry {
  name: string;
  score: number;
  depth: number;
  seed?: string;
  ts?: number;
}

export interface SeedManifestEntry {
  id: string;
  summitAltitudeMeters: number;
  clearTimeMinutes: number;
  obsPer100m: number;
  lethalPressurePct: number;
  loopPressurePct: number[];
  centerBotCrashMeters: number;
  greedyBotCrashMeters: number;
}

export interface SeedManifest {
  version: number;
  generatedAt: string;
  summitAltitudeMeters: number;
  seeds: (string | SeedManifestEntry)[];
}

export interface ZonePalette {
  name: string;
  hint: string;
  wall: string;
  wallEdge: string;
  wallDeep: string;
  accent: string;
}

export interface PhosphorPalette {
  id: string;
  label: string;
  bg: string;
  accent: string;
  glowRgba: string;
  hud: string;
  hudDim: string;
  hudBright: string;
  turtleHead: string;
  turtleShell: string;
  turtleFlipper: string;
  exhaust: string;
  exhaustHot: string;
  star: string;
  gem: string;
  relic: string;
  hazard: string;
  hazardHot: string;
  warning: string;
  shield: string;
  magnet: string;
  turbo: string;
  chrono: string;
  double: string;
  bgGlyph: string;
  white: string;
  zones: ZonePalette[];
}
