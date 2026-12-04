import './styles.css';
import {
  COLS,
  ROWS,
  PLAY_ROWS,
  FIXED_DT,
  TURTLE_MIN_X,
  TURTLE_MAX_X,
  TURTLE_MIN_Y,
  TURTLE_MAX_Y,
  SKY_MIN_Y,
  SKY_MAX_Y,
  FINALE_ZONE_IDX,
  SUMMIT_ALTITUDE,
  STATES,
  TerrapinSim,
  normalizeSeedLabel,
} from './game-core.ts';
import {
  RunRecorder,
  type CanonicalTickArrays,
  type ReplayEndKind,
} from './replay.ts';
import { isVerifiedRankedSeed } from './verified-seeds.ts';
import type { HumanAutopilot } from './solver.ts';
import { PHOSPHOR_MODES } from './palettes.ts';
import { createAudioEngine } from './audio.ts';
import {
  createMobileFullscreenController,
  type MobileFullscreenController,
} from './mobile-fullscreen.ts';
import {
  loadLocalHighScores,
  saveLocalHighScores,
  loadGlobalCacheMeta,
  saveGlobalCacheMeta,
  loadPersonalBest,
  updatePersonalBest,
  listPendingRuns,
  getPendingRun,
  deletePendingRun,
  persistCompletedRunSync,
  finalizePendingRunForUpload,
  mergeLeaderboardDisplay,
  fetchGlobalScores as fetchGlobalScoresApi,
  syncPendingRuns,
  nextPendingRetryDelayMs,
  type SyncAckEvent,
  type SyncDiagnosticEvent,
} from './leaderboard.ts';
import {
  createRenderer,
  type BgDust,
  type CrtRenderer,
  type EntityPrevPos,
  type FloatText,
  type Particle,
  type RenderFrameState,
  type SkyCloud,
  type SpaceLandmark,
  type SpaceStar,
  type VictoryAction,
} from './renderer.ts';
import { createWebGLRenderer } from './webgl-renderer.ts';
import { ATTRACT_SFX_CENTER_ROW, PLAY_CLIP_ROWS } from './scene-draw.ts';
import type {
  GameState,
  HighScoreEntry,
  LayoutMode,
  PhosphorPalette,
  SeedManifest,
  SimInput,
} from './types.ts';

const WEB_CLIENT_TAG = `web-v3/${typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '3.0.1'}`;
const LAST_CRASH_STORAGE_KEY = 'tt.last_crash.v1';

interface ClientDiagEvent {
  ts: number;
  kind: 'crash' | 'webgl' | 'sync' | 'storage';
  event: string;
  detail?: string;
}

const CLIENT_DIAG_MAX = 30;
const clientDiagRing: ClientDiagEvent[] = [];

function readPersistedLastCrash(): ClientDiagEvent | null {
  try {
    const raw = sessionStorage.getItem(LAST_CRASH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ClientDiagEvent>;
    if (parsed && typeof parsed.ts === 'number' && typeof parsed.event === 'string') {
      return {
        ts: parsed.ts,
        kind: 'crash',
        event: parsed.event,
        detail: typeof parsed.detail === 'string' ? parsed.detail : undefined,
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function recordClientDiag(
  kind: ClientDiagEvent['kind'],
  event: string,
  detail?: string,
): void {
  const entry: ClientDiagEvent = {
    ts: Date.now(),
    kind,
    event,
    detail: detail ? detail.slice(0, 240) : undefined,
  };
  clientDiagRing.push(entry);
  if (clientDiagRing.length > CLIENT_DIAG_MAX) {
    clientDiagRing.shift();
  }
  if (kind === 'crash') {
    try {
      sessionStorage.setItem(LAST_CRASH_STORAGE_KEY, JSON.stringify(entry));
    } catch {
      // ignore storage errors
    }
    console.error('[tt-crash]', entry);
  } else if (kind === 'webgl' || kind === 'storage') {
    console.warn(`[tt-${kind}]`, entry);
  }
}

window.addEventListener('error', (ev) => {
  const msg = ev.error instanceof Error
    ? `${ev.error.name}: ${ev.error.message}`
    : (ev.message || 'uncaught_error');
  const loc = ev.filename ? ` @${ev.filename.split('/').pop()}:${ev.lineno}:${ev.colno}` : '';
  recordClientDiag('crash', 'window_error', `${msg}${loc}`);
});

window.addEventListener('unhandledrejection', (ev) => {
  const r = ev.reason;
  const msg = r instanceof Error ? `${r.name}: ${r.message}` : String(r ?? 'unhandled_rejection');
  recordClientDiag('crash', 'unhandled_rejection', msg);
});

const AudioEngine = createAudioEngine();

function byId<T extends Element = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM element #${id}`);
  return el as unknown as T;
}

const cabinetWrap = byId<HTMLElement>('cabinetWrap');
const crtHousing = byId<HTMLDivElement>('crtHousing');
const crtTopBar = byId<HTMLElement>('crtTopBar');
const crtWell = byId<HTMLDivElement>('crtWell');
const crtControls = byId<HTMLDivElement>('crtControls');
let canvas = byId<HTMLCanvasElement>('gameCanvas');
const crtScreen = byId<HTMLDivElement>('crtScreen');

// Detached 1x1 canvas solely for monospace glyph width measurement during resize
const measureCanvas = document.createElement('canvas');
const measureCtx = measureCanvas.getContext('2d')!;

const initialParams = new URLSearchParams(window.location.search);
const rendererPref = (initialParams.get('renderer') || '').toLowerCase();
let perfHudEnabled = initialParams.get('perf') === '1' || initialParams.get('perf') === 'true';
const PERF_HUD_INTERVAL_MS = 250; // ~4 Hz
let perfHudEl: HTMLDivElement | null = null;
let perfHudLastUpdateTs = 0;
let perfHudLastText = '';
function syncPerfHudElement() {
  if (perfHudEnabled && !perfHudEl) {
    perfHudEl = document.createElement('div');
    perfHudEl.id = 'perfHud';
    perfHudEl.className = 'perf-hud';
    perfHudEl.setAttribute('aria-hidden', 'true');
    document.body.appendChild(perfHudEl);
  } else if (!perfHudEnabled && perfHudEl) {
    perfHudEl.remove();
    perfHudEl = null;
    perfHudLastText = '';
  }
}
syncPerfHudElement();

let ctx2d: CanvasRenderingContext2D | null = null;
let renderBackend: 'webgl2' | 'canvas2d' = 'canvas2d';
let renderer: CrtRenderer;
let glContextLost = false;

function replaceCanvasElement(): HTMLCanvasElement {
  const fresh = canvas.cloneNode(true) as HTMLCanvasElement;
  canvas.replaceWith(fresh);
  canvas = fresh;
  return fresh;
}

function attachCanvas2D(mustReplaceCanvas: boolean): void {
  if (mustReplaceCanvas) {
    replaceCanvasElement();
  }
  ctx2d = canvas.getContext('2d', { alpha: false })!;
  renderer = createRenderer(canvas, ctx2d);
  renderBackend = 'canvas2d';
  crtScreen.classList.remove('webgl-crt');
}

{
  let gl: WebGL2RenderingContext | null = null;
  let glRenderer: CrtRenderer | null = null;
  if (rendererPref !== '2d') {
    gl = canvas.getContext('webgl2', {
      alpha: false,
      depth: false,
      stencil: false,
      antialias: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
      failIfMajorPerformanceCaveat: rendererPref !== 'webgl',
    });
    if (gl) {
      glRenderer = createWebGLRenderer(canvas, gl);
    }
  }
  if (gl && glRenderer) {
    renderer = glRenderer;
    renderBackend = 'webgl2';
    crtScreen.classList.add('webgl-crt');
    const activeGl = gl;
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      glContextLost = true;
      recordClientDiag('webgl', 'webglcontextlost', `state=${sim.state} tick=${sim.tick}`);
      clearAllInputs();
      if (sim.state === STATES.PLAYING && !autoPlayEnabled) {
        sim.state = STATES.PAUSED;
        AudioEngine.setMusicMode('paused');
        syncPauseChrome();
        syncWakeLock(false);
      }
    });
    canvas.addEventListener('webglcontextrestored', () => {
      glContextLost = false;
      accumulator = FIXED_DT;
      clockResidual = 0;
      lastTs = 0;
      renderer.destroy?.();
      const rebuilt = createWebGLRenderer(canvas, activeGl);
      if (rebuilt) {
        renderer = rebuilt;
        renderBackend = 'webgl2';
        crtScreen.classList.add('webgl-crt');
        resizeCanvas();
        recordClientDiag('webgl', 'webglcontextrestored', 'backend=webgl2');
      } else {
        // Cannot acquire 2D context on a GL-bound canvas; swap the DOM node cleanly
        attachCanvas2D(true);
        resizeCanvas();
        recordClientDiag('webgl', 'webgl_restore_fallback_2d', 'backend=canvas2d');
      }
      schedulePipelineDrain();
    });
  } else {
    // If WebGL2 context acquisition succeeded but shader/resource init returned null,
    // HTML Canvas locks context type per element — replace <canvas> before requesting 2D.
    if (gl) {
      recordClientDiag('webgl', 'webgl_init_fallback_2d', 'shader_or_resource_init_failed');
    }
    attachCanvas2D(Boolean(gl));
  }
}
const seedLabelEl = byId<HTMLSpanElement>('seedLabel');
const btnSeed = byId<HTMLButtonElement>('btnSeed');
const btnAuto = byId<HTMLButtonElement>('btnAuto');
const btnPhosphor = byId<HTMLButtonElement>('btnPhosphor');
const btnSfx = byId<HTMLButtonElement>('btnSfx');
const btnAttractSfx = byId<HTMLButtonElement>('btnAttractSfx');
const btnPause = byId<HTMLButtonElement>('btnPause');
const btnFullscreen = byId<HTMLButtonElement>('btnFullscreen');
const btnQuickPause = byId<HTMLButtonElement>('btnQuickPause');
const btnQuickPlay = byId<HTMLButtonElement>('btnQuickPlay');
const btnPlayHeader = byId<HTMLButtonElement>('btnPlayHeader');
const btnSettings = byId<HTMLButtonElement>('btnSettings');
const touchDeck = byId<HTMLDivElement>('touchDeck');
const touchDeckLine = byId<SVGLineElement>('touchDeckLine');
const touchDeckAnchor = byId<HTMLDivElement>('touchDeckAnchor');
const touchDeckPuck = byId<HTMLDivElement>('touchDeckPuck');
const settingsOverlay = byId<HTMLDivElement>('settingsOverlay');
const btnMobSeed = byId<HTMLButtonElement>('btnMobSeed');
const btnMobAuto = byId<HTMLButtonElement>('btnMobAuto');
const btnMobPhosphor = byId<HTMLButtonElement>('btnMobPhosphor');
const btnMobSfx = byId<HTMLButtonElement>('btnMobSfx');
const btnMobPerf = byId<HTMLButtonElement>('btnMobPerf');
const btnMobInstall = byId<HTMLButtonElement>('btnMobInstall');
const a2hsTip = byId<HTMLDivElement>('a2hsTip');
const btnMobClose = byId<HTMLButtonElement>('btnMobClose');
const initialsOverlay = byId<HTMLDivElement>('initialsOverlay');
const initialsForm = byId<HTMLFormElement>('initialsForm');
const initialsInput = byId<HTMLInputElement>('initialsInput');
const initialsSub = byId<HTMLSpanElement>('initialsSub');
let pendingHighScore = false;

interface PointerRecord { clientX: number; clientY: number; pointerType: string; }
interface AnchorPointerOptions { skipRectRefresh?: boolean; preservePendingTarget?: boolean; }
declare global {
  interface Window {
    __TERRAPIN__?: {
      variant: 'v3';
      getState: () => Record<string, unknown>;
      getDiagnostics: () => Record<string, unknown>;
    };
  }
}

let cellW = 12;
let cellH = 19;
let canvasCssW = COLS * cellW;
let canvasCssH = ROWS * cellH;
let dpr = Math.min(window.devicePixelRatio || 1, 2);
let lastRawDpr = window.devicePixelRatio || 1;
let glyphFontSize = 16;
let glyphFont = "700 16px 'SF Mono', 'Menlo', 'Monaco', 'Consolas', 'Liberation Mono', 'Courier New', monospace";
let glowScale = 1.0;
let layoutMode: LayoutMode = 'desktop';
let lastViewportW = 0;
let chromeReady = false;
let crtBootComplete = false;
let crtPowerOnActive = false;
let finishCrtPowerOnFn: (() => void) | null = null;

// Chrome's cc::SchedulerStateMachine latches into a self-sustaining high-latency pipeline
// (main_thread_missed_last_deadline_ = true, +1–2 frames of presentation lag) whenever a heavy
// boot/warmup frame misses a BeginImplFrame deadline while rendering continuously on every rAF.
// Skipping render() + DOM writes for 2 consecutive rAFs after a commit emits
// BeginMainFrameAborted(kFinishedNoUpdates), clearing the latch back to low-latency LATE mode
// without dropping simulation steps or pointer input. Gated to Blink/Chromium engines only
// (excludes iOS WebKit browsers and Safari/Firefox, which do not have this scheduler latch).
const IS_CHROMIUM_ENGINE =
  /\b(?:Chrome|Chromium|Edg|OPR)\//i.test(navigator.userAgent) &&
  !/\b(?:CriOS|FxiOS|EdgiOS)\//i.test(navigator.userAgent);
const PIPELINE_DRAIN_SKIP_FRAMES = 2;
const PIPELINE_DRAIN_MAX_WAIT_FRAMES = 45;
let pipelineDrainDelay = 0;
let pipelineDrainFrames = 0;
let pipelineDrainWaitFrames = 0;
let lastAttractAutoDrainTs = 0;

function schedulePipelineDrain(): void {
  if (!IS_CHROMIUM_ENGINE) return;
  pipelineDrainDelay = 1;
  pipelineDrainFrames = PIPELINE_DRAIN_SKIP_FRAMES;
  pipelineDrainWaitFrames = 0;
}

function hasRunningFiniteCssAnimation(): boolean {
  if (typeof document.getAnimations !== 'function') return false;
  try {
    const anims = document.getAnimations();
    for (let i = 0; i < anims.length; i++) {
      const a = anims[i];
      if (a.playState !== 'running') continue;
      const effect = a.effect as KeyframeEffect | null;
      const timing = effect?.getTiming();
      if (timing && timing.iterations === Infinity) continue;
      // Don't defer active-gameplay drains for touch-deck hint/puck opacity transitions
      const target = effect?.target;
      if (target instanceof Node && touchDeck.contains(target)) continue;
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
let touchDeckVisible = false;
let canvasRect: DOMRect | null = null;
let touchDeckRect: DOMRect | null = null;
let rectsDirty = false;

const IDLE_RENDER_INTERVAL_MS = 1000 / 15; // ~15 Hz render throttle while PAUSED / GAMEOVER
let renderDirty = true;
let lastRenderTs = 0;
let lastRenderedState: GameState | null = null;
function markRenderDirty(): void {
  renderDirty = true;
}

let hasSeenTouch = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || ('ontouchstart' in window && navigator.maxTouchPoints > 0);
let mobileFullscreen: MobileFullscreenController | null = null;

let wakeLockSentinel: WakeLockSentinel | null = null;
let wakeLockWanted = false;
let wakeLockRequesting = false;
async function syncWakeLock(shouldHold: boolean): Promise<void> {
  wakeLockWanted = shouldHold;
  if (!('wakeLock' in navigator) || !navigator.wakeLock) return;
  try {
    if (wakeLockWanted && !document.hidden) {
      if (wakeLockSentinel || wakeLockRequesting) return;
      wakeLockRequesting = true;
      try {
        const sentinel = await navigator.wakeLock.request('screen');
        sentinel.addEventListener('release', () => {
          if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
        });
        if (!wakeLockWanted || document.hidden || wakeLockSentinel) {
          await sentinel.release();
        } else {
          wakeLockSentinel = sentinel;
        }
      } finally {
        wakeLockRequesting = false;
      }
    } else if (wakeLockSentinel) {
      const s = wakeLockSentinel;
      wakeLockSentinel = null;
      await s.release();
    }
  } catch {
    wakeLockRequesting = false;
    wakeLockSentinel = null;
  }
}

function haptic(pattern: VibratePattern): void {
  if (!hasSeenTouch || !AudioEngine.isEnabled()) return;
  if (navigator && typeof navigator.vibrate === 'function') {
    try { navigator.vibrate(pattern); } catch { /* ignore */ }
  }
}


let phosphorIdx = 0;
function pal(): PhosphorPalette { return PHOSPHOR_MODES[phosphorIdx]; }

function applyPhosphorChrome() {
  const p = pal();
  document.documentElement.style.setProperty('--crt-bg', p.bg);
  document.documentElement.style.setProperty('--accent', p.accent);
  document.documentElement.style.setProperty('--led-color', p.accent);
  document.documentElement.style.setProperty('--ambient-glow', p.glowRgba);
  crtScreen.dataset.phosphor = p.id;
  const labelHtml = `<span class="dot" aria-hidden="true"></span>${p.label}`;
  btnPhosphor.innerHTML = labelHtml;
  btnMobPhosphor.innerHTML = labelHtml;
  markRenderDirty();
}

function getViewportSize() {
  const vv = window.visualViewport;
  if (vv && !pendingHighScore && document.activeElement !== initialsInput) {
    return { vw: Math.floor(vv.width), vh: Math.floor(vv.height) };
  }
  return { vw: window.innerWidth, vh: window.innerHeight };
}

function sumPadBorder(el: Element, axis: 'x' | 'y'): number {
  const st = getComputedStyle(el);
  if (axis === 'x') {
    return (parseFloat(st.paddingLeft) || 0) + (parseFloat(st.paddingRight) || 0) +
           (parseFloat(st.borderLeftWidth) || 0) + (parseFloat(st.borderRightWidth) || 0);
  }
  return (parseFloat(st.paddingTop) || 0) + (parseFloat(st.paddingBottom) || 0) +
         (parseFloat(st.borderTopWidth) || 0) + (parseFloat(st.borderBottomWidth) || 0);
}

function resizeCanvas() {
  // Avoid collapsing canvas when high-score modal / mobile virtual keyboard is active
  if (pendingHighScore || document.activeElement === initialsInput) return;

  const { vw, vh } = getViewportSize();
  const prevLayoutMode = layoutMode;
  const prevVw = lastViewportW;
  lastViewportW = vw;
  const isCoarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const isShortLandscape = vh < 635 && vw > vh * 1.15;
  const isCompactPortrait = vw < 640 && !isShortLandscape;
  const isTablet = !isShortLandscape && !isCompactPortrait && (vw < 1080 || isCoarse);

  layoutMode = isShortLandscape ? 'landscape'
    : (isCompactPortrait ? 'portrait'
      : (isTablet ? 'tablet' : 'desktop'));
  cabinetWrap.dataset.layout = layoutMode;

  // Auto-pause cleanly when folding/unfolding or switching pose mid-flight (never on SVH/LVH bar shifts)
  if (
    chromeReady &&
    prevVw > 0 &&
    sim.state === STATES.PLAYING &&
    !autoPlayEnabled &&
    (layoutMode !== prevLayoutMode || Math.abs(vw - prevVw) >= 120)
  ) {
    clearAllInputs();
    sim.state = STATES.PAUSED;
    AudioEngine.setMusicMode('paused');
    syncPauseChrome();
    syncWakeLock(false);
  }

  // Proportional chrome scaling for large 1440p / 4K displays
  const uiScale = layoutMode === 'desktop'
    ? Math.max(0.88, Math.min(1.55, vh / 920))
    : (layoutMode === 'tablet' ? Math.max(0.92, Math.min(1.15, vh / 950)) : 1.0);
  document.documentElement.style.setProperty('--ui-scale', uiScale.toFixed(3));

  // Measure actual outer chrome after applying layoutMode
  const wrapPadX = sumPadBorder(cabinetWrap, 'x');
  const wrapPadY = sumPadBorder(cabinetWrap, 'y');
  const housingPadX = sumPadBorder(crtHousing, 'x');
  const housingPadY = sumPadBorder(crtHousing, 'y');
  const wellPadX = sumPadBorder(crtWell, 'x');
  const wellPadY = sumPadBorder(crtWell, 'y');
  const screenPadX = sumPadBorder(crtScreen, 'x');
  // In portrait mode, .crt-screen's conditional bottom safe-area padding depends on .touch-deck.visible;
  // exclude it from chromeY so landscape->portrait rotation and Duo Outer PWA never hit a feedback loop.
  const screenPadY = layoutMode === 'portrait' ? 0 : sumPadBorder(crtScreen, 'y');
  const edgeSlack = layoutMode === 'desktop' ? 2 : 0;

  const chromeX = wrapPadX + housingPadX + wellPadX + screenPadX + edgeSlack;
  const chromeY = wrapPadY + housingPadY + wellPadY + screenPadY + edgeSlack;

  let availW = Math.max(200, vw - chromeX);
  let availH = Math.max(180, vh - chromeY);
  let targetRatio = 0.605; // authentic CRT monospace cell width / height
  touchDeckVisible = false;

  if (layoutMode === 'portrait') {
    const topH = Math.max(40, crtTopBar.getBoundingClientRect().height || 48);
    availH = Math.max(180, vh - chromeY - topH);
    const maxPhoneDeckH = 92;
    const minPhoneDeckH = 64;
    // Slightly taller VGA-style monospace ratio maximizes glyph size on narrow phones;
    // with 42 rows (3:4 vertical arcade proportions), tall / standalone PWA viewports
    // keep the thumb pad sleek (<=92px) and fill vertical height cleanly down to 0.465.
    const baseRatio = vw <= 430 ? 0.565 : 0.585;
    targetRatio = baseRatio;

    const fullWidthCellW = availW / COLS;
    let fullWidthCanvasH = (fullWidthCellW / targetRatio) * ROWS;
    const targetCanvasH = availH - maxPhoneDeckH - 4;
    if (targetCanvasH > fullWidthCanvasH) {
      const idealRatio = (fullWidthCellW * ROWS) / targetCanvasH;
      targetRatio = Math.max(0.465, Math.min(baseRatio, idealRatio));
      fullWidthCanvasH = (fullWidthCellW / targetRatio) * ROWS;
    }
    const remainingH = availH - fullWidthCanvasH;

    if (remainingH >= 54) {
      touchDeckVisible = true;
      const deckReserve = Math.min(maxPhoneDeckH, Math.max(minPhoneDeckH, remainingH));
      availH = Math.max(152, availH - deckReserve);
    } else if (availH >= 420 + minPhoneDeckH) {
      // Wide/short portrait like iPhone Duo Outer (466x678): preserve a clean 64px+ thumb pad
      // and flex slightly wider up to 0.635 so the 42-row CRT stays edge-to-edge full-width.
      touchDeckVisible = true;
      availH = Math.max(152, availH - minPhoneDeckH);
      const wideRatio = (fullWidthCellW * ROWS) / availH;
      targetRatio = Math.min(0.635, Math.max(baseRatio, wideRatio));
    }
    touchDeck.style.height = '';
    touchDeck.classList.toggle('visible', touchDeckVisible);
  } else if (layoutMode === 'landscape') {
    touchDeck.style.height = '';
    touchDeck.classList.remove('visible');
    const railMin = Math.min(120, Math.max(76, Math.floor(vw * 0.135)));
    availW = Math.max(180, vw - chromeX - railMin * 2);
    availH = Math.max(160, vh - chromeY);
    targetRatio = 0.605;
  } else if (layoutMode === 'tablet') {
    // Tablet / iPad / Android Tablet / Duo Inner Flat: NO footer bar, NO thumb deck — all system controls
    // live inside SYS, giving maximal full-screen CRT height (flexing ratio smoothly down to 0.52).
    touchDeck.style.height = '';
    touchDeck.classList.remove('visible');
    const topH = Math.max(36, crtTopBar.getBoundingClientRect().height || 42);
    availH = Math.max(220, vh - chromeY - topH);
    targetRatio = 0.605;
    const fullWidthCellW = availW / COLS;
    const baseCanvasH = (fullWidthCellW / targetRatio) * ROWS;
    if (availH > baseCanvasH) {
      const idealRatio = (fullWidthCellW * ROWS) / availH;
      targetRatio = Math.max(0.52, Math.min(0.605, idealRatio));
    }
  } else {
    touchDeck.style.height = '';
    touchDeck.classList.remove('visible');
    // Measure top bar & bottom controls; temporarily ensure controls width doesn't bloat measurement
    const topH = Math.max(26, crtTopBar.getBoundingClientRect().height || 30);
    const ctrlH = Math.max(36, crtControls.getBoundingClientRect().height || 46);
    availH = Math.max(220, vh - chromeY - topH - ctrlH);
    targetRatio = 0.605;
  }

  // Continuous aspect-locked fit with ZERO artificial 8px min or 22px max clamps!
  let nextCellH = Math.min(availH / ROWS, availW / (COLS * targetRatio));
  let nextCellW = nextCellH * targetRatio;

  // Hard guarantee: never exceed available viewport bounds
  let cssW = Math.max(162, Math.floor(nextCellW * COLS));
  let cssH = Math.max(152, Math.floor(nextCellH * ROWS));
  if (cssW > availW) {
    const k = availW / cssW;
    cssW = Math.floor(cssW * k);
    cssH = Math.floor(cssH * k);
  }
  if (cssH > availH) {
    const k = availH / cssH;
    cssW = Math.floor(cssW * k);
    cssH = Math.floor(cssH * k);
  }

  // Apply provisional CSS dimensions so desktop controls wrap can be measured before buffer/DPR sizing
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';

  // Keep bezel width snug around CRT glass on desktop (eliminates dead black side gutters);
  // frameless tablet spans full viewport width cleanly without pinching hardware buttons.
  if (layoutMode === 'desktop') {
    crtControls.style.maxWidth = `${cssW + 18}px`;
    const actualCtrlH = crtControls.getBoundingClientRect().height;
    const housingRect = crtHousing.getBoundingClientRect();
    if (housingRect.height > vh - wrapPadY + 2 && actualCtrlH > 0) {
      const excess = housingRect.height - (vh - wrapPadY);
      const shrunkH = Math.max(152, Math.floor(cssH - excess - 2));
      const shrunkW = Math.floor(shrunkH * (cssW / cssH));
      cssW = shrunkW;
      cssH = shrunkH;
      canvas.style.width = cssW + 'px';
      canvas.style.height = cssH + 'px';
      crtControls.style.maxWidth = `${cssW + 18}px`;
    }
  } else {
    crtControls.style.maxWidth = '';
  }

  // Re-derive exact cell metrics from final post-shrink CSS size so COLS * cellW === cssW and ROWS * cellH === cssH
  canvasCssW = cssW;
  canvasCssH = cssH;
  cellW = cssW / COLS;
  cellH = cssH / ROWS;

  // Smart DPR cap: extra sharp on small phones (<= 2.5x), balanced on 4K (<= 1.5x) for locked 60fps
  const rawDpr = window.devicePixelRatio || 1;
  lastRawDpr = rawDpr;
  if (cssW <= 480) {
    dpr = Math.min(rawDpr, 2.5);
  } else if (cssW * cssH > 1_800_000) {
    dpr = Math.min(rawDpr, 1.5);
  } else {
    dpr = Math.min(rawDpr, 2);
  }

  const targetBufW = Math.max(1, Math.round(cssW * dpr));
  const targetBufH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== targetBufW || canvas.height !== targetBufH) {
    canvas.width = targetBufW;
    canvas.height = targetBufH;
  }
  if (ctx2d) ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Auto-calibrate crisp monospace font size via actual glyph measurement so glyphs NEVER collide
  let fontPx = Math.min(cellH * 0.88, cellW * 1.52);
  const fontFamily = "'SF Mono', 'Menlo', 'Monaco', 'Consolas', 'Liberation Mono', 'Courier New', monospace";
  measureCtx.font = `700 ${fontPx.toFixed(2)}px ${fontFamily}`;
  const sampleW = measureCtx.measureText('#').width;
  if (sampleW > cellW * 0.96) {
    fontPx *= (cellW * 0.96) / sampleW;
  }
  glyphFontSize = Math.max(5.5, fontPx);
  glyphFont = `700 ${glyphFontSize.toFixed(2)}px ${fontFamily}`;

  // Read geometry before mutating :root custom properties so style writes never force a second layout pass
  canvasRect = getCanvasBounds();
  touchDeckRect = touchDeckVisible ? touchDeck.getBoundingClientRect() : null;
  rectsDirty = false;

  // Proportional CRT glow & scanline pitch (computed after any desktop second shrink)
  glowScale = Math.max(0.32, Math.min(2.2, cellH / 19));
  const scanPitch = cellH < 12 ? 2 : (cellH > 32 ? 6 : 4);
  const scanAlpha = cellH < 12 ? 0.16 : 0.26;
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--scan-pitch', `${scanPitch}px`);
  rootStyle.setProperty('--scan-alpha', String(scanAlpha));
  rootStyle.setProperty('--crt-cell-w', `${cellW.toFixed(2)}px`);
  rootStyle.setProperty('--crt-cell-h', `${cellH.toFixed(2)}px`);
  rootStyle.setProperty('--crt-attract-sfx-y', `${(ATTRACT_SFX_CENTER_ROW * cellH).toFixed(2)}px`);

  if (chromeReady) updateSeedChrome();
  mobileFullscreen?.syncAfterResize();
  markRenderDirty();
}

const RESIZE_DEBOUNCE_MS = 120;
let resizeRaf = 0;
let resizeDebounceTimer = 0;

function scheduleImmediateResize() {
  if (resizeDebounceTimer) {
    window.clearTimeout(resizeDebounceTimer);
    resizeDebounceTimer = 0;
  }
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    resizeCanvas();
  });
}

function scheduleDebouncedResize() {
  if (resizeDebounceTimer) {
    window.clearTimeout(resizeDebounceTimer);
  }
  resizeDebounceTimer = window.setTimeout(() => {
    resizeDebounceTimer = 0;
    scheduleImmediateResize();
  }, RESIZE_DEBOUNCE_MS);
}

function syncInitialsOverlayViewport(): void {
  if (!pendingHighScore) {
    initialsOverlay.style.removeProperty('--initials-vv-top');
    initialsOverlay.style.removeProperty('--initials-vv-left');
    initialsOverlay.style.removeProperty('--initials-vv-width');
    initialsOverlay.style.removeProperty('--initials-vv-height');
    initialsOverlay.classList.remove('compact-kb');
    return;
  }
  const vv = window.visualViewport;
  if (!vv) return;
  const vvTop = Math.max(0, Math.round(vv.offsetTop));
  const vvLeft = Math.max(0, Math.round(vv.offsetLeft));
  const vvWidth = Math.max(1, Math.round(vv.width));
  const vvHeight = Math.max(1, Math.round(vv.height));
  initialsOverlay.style.setProperty('--initials-vv-top', `${vvTop}px`);
  initialsOverlay.style.setProperty('--initials-vv-left', `${vvLeft}px`);
  initialsOverlay.style.setProperty('--initials-vv-width', `${vvWidth}px`);
  initialsOverlay.style.setProperty('--initials-vv-height', `${vvHeight}px`);
  initialsOverlay.classList.toggle('compact-kb', vvHeight < 290);
}

mobileFullscreen = createMobileFullscreenController({
  btnFullscreen,
  btnMobInstall,
  a2hsTip,
  onResizeNeeded: scheduleImmediateResize,
});

window.addEventListener('resize', scheduleDebouncedResize);
window.addEventListener('scroll', () => { rectsDirty = true; }, { passive: true, capture: true });
window.addEventListener('orientationchange', () => {
  rectsDirty = true;
  mobileFullscreen?.scheduleOrientationSettle();
});
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => {
    if (pendingHighScore) syncInitialsOverlayViewport();
    scheduleDebouncedResize();
  });
  window.visualViewport.addEventListener('scroll', () => {
    rectsDirty = true;
    if (pendingHighScore) syncInitialsOverlayViewport();
  }, { passive: true });
}
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(scheduleDebouncedResize).observe(cabinetWrap);
}
resizeCanvas();


// =========================================================================
// VERIFIED SEED BANK + URL QUERY SUPPORT (?seed=...&autoplay=1&perf=1)
// =========================================================================
const urlParams = initialParams;
const SEED_STORAGE_KEY = 'terrapin_selected_seed';

function readSavedSeed(): string | null {
  try {
    const raw = localStorage.getItem(SEED_STORAGE_KEY);
    if (!raw || !raw.trim()) return null;
    return normalizeSeedLabel(raw);
  } catch {
    return null;
  }
}

function saveSelectedSeed(seed: string): void {
  try {
    localStorage.setItem(SEED_STORAGE_KEY, normalizeSeedLabel(seed));
  } catch {
    // ignore storage failures
  }
}

let verifiedSeeds = [
  'TERRAPIN-01', 'TERRAPIN-02', 'TERRAPIN-03', 'TERRAPIN-04',
  'TERRAPIN-05', 'TERRAPIN-08', 'TERRAPIN-09', 'TERRAPIN-12',
  'TERRAPIN-14', 'TERRAPIN-15', 'TERRAPIN-21', 'TERRAPIN-28',
  'TERRAPIN-31', 'TERRAPIN-35',
];
const urlSeedRaw = urlParams.get('seed');
const savedSeed = urlSeedRaw ? null : readSavedSeed();
let activeSeed = urlSeedRaw
  ? normalizeSeedLabel(urlSeedRaw)
  : (savedSeed || verifiedSeeds[0]);
let seedIdx = Math.max(0, verifiedSeeds.indexOf(activeSeed));
let autoPlayEnabled = urlParams.get('autoplay') === '1' || urlParams.get('autoplay') === 'true';
let previewSummitMode = urlParams.get('preview') === 'summit';
const startParamRaw = urlParams.get('start');
const startDistanceParam = startParamRaw !== null && Number.isFinite(Number(startParamRaw))
  ? Math.max(0, Math.min(SUMMIT_ALTITUDE - 20, Number(startParamRaw)))
  : null;

let solver: HumanAutopilot | null = null;
let solverPromise: Promise<HumanAutopilot> | null = null;

function ensureSolver(): Promise<HumanAutopilot> {
  if (solver) return Promise.resolve(solver);
  if (!solverPromise) {
    solverPromise = import('./solver.ts')
      .then(({ HumanAutopilot }) => {
        solver = new HumanAutopilot({ safetyPad: 0.25 });
        return solver;
      })
      .catch((err) => {
        solverPromise = null;
        throw err;
      });
  }
  return solverPromise;
}

function updateSeedChrome() {
  const shortTag = activeSeed.replace(/^TERRAPIN-/, '');
  seedLabelEl.textContent = layoutMode === 'portrait' || layoutMode === 'landscape'
    ? `S:${shortTag}`
    : `SEED: ${activeSeed}`;
  const seedHtml = `<span class="dot"></span>SEED: ${shortTag}`;
  const aiHtml = `<span class="dot"></span>AI: ${autoPlayEnabled ? 'ON' : 'OFF'}`;
  btnSeed.innerHTML = seedHtml;
  btnMobSeed.innerHTML = seedHtml;
  btnAuto.innerHTML = aiHtml;
  btnAuto.classList.toggle('off', !autoPlayEnabled);
  btnAuto.setAttribute('aria-pressed', String(autoPlayEnabled));
  btnMobAuto.innerHTML = aiHtml;
  btnMobAuto.classList.toggle('off', !autoPlayEnabled);
  btnMobAuto.setAttribute('aria-pressed', String(autoPlayEnabled));
  markRenderDirty();
}

let userCycledSeed = false;

async function loadVerifiedSeeds() {
  if (!window.location.protocol.startsWith('http')) return;
  try {
    const res = await fetch('./seeds.json');
    if (!res.ok) return;
    const data = (await res.json()) as SeedManifest;
    if (Array.isArray(data.seeds) && data.seeds.length > 0) {
      verifiedSeeds = data.seeds.map((s) => normalizeSeedLabel(typeof s === 'string' ? s : s.id));
      const existingIdx = verifiedSeeds.indexOf(activeSeed);
      if (existingIdx >= 0) {
        seedIdx = existingIdx;
      } else if (!urlSeedRaw && !userCycledSeed && sim.state === STATES.ATTRACT) {
        const nextSeed = verifiedSeeds[0];
        seedIdx = 0;
        if (nextSeed !== activeSeed) {
          activeSeed = nextSeed;
          resetGame(STATES.ATTRACT, activeSeed);
        }
      }
      updateSeedChrome();
    }
  } catch (_) {
    // Keep built-in fallback list
  }
}


let globalScoresCache: HighScoreEntry[] = loadLocalHighScores();
let highScores: HighScoreEntry[] = mergeLeaderboardDisplay(globalScoresCache, listPendingRuns());
let leaderboardGlobal = false;
let leaderboardSeq = 0;
let lastLeaderboardFetchAt = 0;
let pendingSyncTimer: number | null = null;

const recorder = new RunRecorder();
let activeCompletedRunId: string | null = null;
let activeCompletedSnapshot: CanonicalTickArrays | null = null;
let releaseInitialsLock: (() => void) | null = null;

function releaseActiveInitialsLock(): void {
  if (releaseInitialsLock) {
    const fn = releaseInitialsLock;
    releaseInitialsLock = null;
    fn();
  }
}

function tryClaimInitialsLock(runId: string): Promise<boolean> {
  releaseActiveInitialsLock();
  if (typeof navigator === 'undefined' || !navigator.locks || typeof navigator.locks.request !== 'function') {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    void navigator.locks.request(`tt-initials-${runId}`, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(false);
        return;
      }
      return new Promise<void>((release) => {
        releaseInitialsLock = release;
        resolve(true);
      });
    });
  });
}

function refreshDisplayedHighScores(): void {
  highScores = mergeLeaderboardDisplay(globalScoresCache, listPendingRuns());
  markRenderDirty();
}

function schedulePendingSyncTimer(): void {
  if (pendingSyncTimer !== null) {
    window.clearTimeout(pendingSyncTimer);
    pendingSyncTimer = null;
  }
  const delay = nextPendingRetryDelayMs();
  if (delay === null) return;
  pendingSyncTimer = window.setTimeout(() => {
    pendingSyncTimer = null;
    void triggerPendingSync(false);
  }, delay);
}

function handleSyncAck(ev: SyncAckEvent): void {
  if (ev.scores.length > 0) {
    const meta = loadGlobalCacheMeta();
    if (ev.boardRevision === 0 || ev.boardRevision >= meta.boardRevision) {
      globalScoresCache = ev.scores;
      leaderboardGlobal = true;
      lastLeaderboardFetchAt = performance.now();
    }
  }
  refreshDisplayedHighScores();
  if (ev.ack.disposition === 'ranked_at_commit' && ev.ack.rank !== null) {
    showBanner(`GLOBAL RANK #${ev.ack.rank}`, `${ev.ack.name} // ${ev.ack.score.toLocaleString()} PTS`);
  } else if (ev.ack.disposition === 'verified_unranked' || ev.ack.disposition === 'below_cutoff') {
    showBanner('OFFLINE RUN SYNCED', 'BELOW GLOBAL TOP 10');
  } else if (ev.ack.disposition === 'duplicate_of_verified') {
    showBanner('RUN SYNCED', 'REPLAY ALREADY ON BOARD');
  }
}

async function triggerPendingSync(forceRetryDue = false): Promise<void> {
  await syncPendingRuns({
    forceRetryDue,
    onAck: handleSyncAck,
    onQueueChanged: refreshDisplayedHighScores,
    onDiagnostic: (ev: SyncDiagnosticEvent) => {
      const info = `run=${ev.runId} err=${ev.error} status=${ev.status ?? '-'} att=${ev.attempts} delayMs=${ev.offlineDelayMs}${ev.detail ? ` ${ev.detail}` : ''}`;
      recordClientDiag('sync', `sync_${ev.kind}`, info);
    },
  });
  schedulePendingSyncTimer();
}

async function fetchGlobalScores(force = false): Promise<void> {
  const now = performance.now();
  if (!force && lastLeaderboardFetchAt > 0 && (now - lastLeaderboardFetchAt) < 30_000) return;
  const reqSeq = ++leaderboardSeq;
  const result = await fetchGlobalScoresApi();
  if (!result || reqSeq !== leaderboardSeq || !result.global) return;
  const meta = loadGlobalCacheMeta();
  if (result.boardRevision === 0 || result.boardRevision >= meta.boardRevision) {
    lastLeaderboardFetchAt = performance.now();
    globalScoresCache = result.scores;
    leaderboardGlobal = true;
    saveLocalHighScores(result.scores);
    saveGlobalCacheMeta({
      boardRevision: Math.max(meta.boardRevision, result.boardRevision),
      fetchedAt: Date.now(),
      verifier: meta.verifier,
    });
    refreshDisplayedHighScores();
  }
  void triggerPendingSync(false);
}

function beatsEntry(scoreVal: number, depthVal: number, entry: HighScoreEntry | undefined): boolean {
  if (!entry) return true;
  return scoreVal > entry.score || (scoreVal === entry.score && depthVal > (entry.depth || 0));
}

function qualifiesForHighScorePrompt(scoreVal: number, depthVal: number): boolean {
  if (scoreVal <= 0) return false;
  const beatsDisplayed =
    highScores.length < 5 || beatsEntry(scoreVal, depthVal, highScores[highScores.length - 1]);
  const beatsGlobal10 =
    globalScoresCache.length < 10 ||
    beatsEntry(scoreVal, depthVal, globalScoresCache[globalScoresCache.length - 1]);
  const pb = loadPersonalBest();
  const beatsPb =
    !pb || scoreVal > pb.score || (scoreVal === pb.score && depthVal > pb.depth);
  const meta = loadGlobalCacheMeta();
  const cacheStale = meta.fetchedAt === 0 || Date.now() - meta.fetchedAt > 86_400_000;
  return beatsDisplayed || beatsGlobal10 || beatsPb || (cacheStale && scoreVal > 0);
}

function freezeCompletedRunAtTerminalTransition(endKind: ReplayEndKind): void {
  if (activeCompletedRunId !== null) return;
  const scoreVal = Math.floor(sim.score);
  const depthVal = Math.floor(sim.distance);
  const overflowed = recorder.overflowed;
  const snap = recorder.snapshot();
  const runId = recorder.runId;
  const seed = recorder.seed;
  const simV = recorder.simV;
  recorder.abort();

  if (runUsedAutoPlay || autoPlayEnabled || runUsedPreview || scoreVal <= 0) return;

  const savedInitials = readSavedInitials();
  // Always update personal best for custom/unranked seeds locally
  if (!isVerifiedRankedSeed(seed)) {
    updatePersonalBest({
      name: savedInitials,
      score: scoreVal,
      depth: depthVal,
      seed,
      playedAt: Date.now(),
    });
    return;
  }

  if (!snap || !runId) {
    if (overflowed) {
      recordClientDiag('storage', 'recorder_overflowed', `seed=${seed} score=${scoreVal} depth=${depthVal}`);
    }
    return;
  }
  if (!qualifiesForHighScorePrompt(scoreVal, depthVal)) return;

  const persisted = persistCompletedRunSync({
    runId,
    seed,
    simV,
    score: scoreVal,
    depth: depthVal,
    end: endKind,
    snapshot: snap,
    defaultName: savedInitials,
    client: WEB_CLIENT_TAG,
  });
  if (persisted.ok) {
    activeCompletedRunId = runId;
    activeCompletedSnapshot = snap;
    void tryClaimInitialsLock(runId);
  } else {
    recordClientDiag('storage', 'persist_run_failed', `run=${runId.slice(0, 8)} err=${persisted.error ?? 'unknown'} score=${scoreVal}`);
    showBanner('STORAGE FULL', 'LOCAL RUN COULD NOT BE SAVED');
  }
}

// =========================================================================
// SIMULATION INSTANCE + VISUAL-ONLY FX STATE (STRICTLY DECOUPLED FROM RNG)
// =========================================================================
const sim = new TerrapinSim({
  seed: activeSeed,
  initialState: (autoPlayEnabled || previewSummitMode || startDistanceParam !== null) ? STATES.PLAYING : STATES.ATTRACT,
  emitEvents: true,
  ignorePowerups: false,
});

let shakeTimer = 0;
let shakeAmp = 0;
let flashTimer = 0;
let flashColor = '#ffffff';
let bannerText = '';
let bannerSub = '';
let bannerTimer = 0;
let pendingVictoryPromptTimer = 0;
let runUsedPreview = false;
let runUsedAutoPlay = autoPlayEnabled;
let showVictoryPlaque = false;
let hoveredVictoryBtn: VictoryAction | null = null;
let hoveredAttractSfx = false;
let pressedAttractSfx = false;
let trailTimer = 0;
let particles: Particle[] = [];
let floatTexts: FloatText[] = [];
let bgDust: BgDust[] = [];
let skyClouds: SkyCloud[] = [];
let spaceStars: SpaceStar[] = [];
let spaceLandmarks: SpaceLandmark[] = [];

const CLOUD_SHAPES = [
  ['   .--.   ', ' .-(    ).', '(___.__)__)'],
  ['  .-~~-. ', ' (______)'],
  ['  ~~~ --- ~~  '],
  ['   .---.  ', ' ~(     )~', '   -----  '],
];

const SPACE_ART = [
  [' _.. ', '/   `', '\\   ,', ' `\'\' '],
  ['  .-.  ', '--(o)--', '  \'-\'  '],
  ['  . * . ', ': . +  :', ' \' .  . '],
];

function initSkyBackdrop() {
  skyClouds = [];
  for (let i = 0; i < 11; i++) {
    const far = i % 2 === 0;
    skyClouds.push({
      x: 4 + Math.random() * (COLS - 10),
      y: -4 + Math.random() * (PLAY_ROWS + 6),
      speed: far ? (0.26 + Math.random() * 0.14) : (0.48 + Math.random() * 0.20),
      alpha: far ? 0.18 : 0.30,
      art: CLOUD_SHAPES[i % CLOUD_SHAPES.length],
    });
  }

  spaceStars = [];
  const starGlyphs = ['.', '.', ',', "'", '+'];
  for (let i = 0; i < 36; i++) {
    spaceStars.push({
      x: 1 + Math.random() * (COLS - 2),
      y: Math.random() * PLAY_CLIP_ROWS,
      speed: 0.06 + Math.random() * 0.12,
      phase: Math.random() * Math.PI * 2,
      ch: starGlyphs[i % starGlyphs.length],
    });
  }

  spaceLandmarks = [];
  for (let i = 0; i < 3; i++) {
    spaceLandmarks.push({
      x: 8 + i * 18 + (Math.random() * 6 - 3),
      y: -6 - i * 13,
      speed: 0.12 + i * 0.03,
      alpha: 0.22,
      art: SPACE_ART[i % SPACE_ART.length],
    });
  }
}

function initBgDust() {
  bgDust = [];
  const glyphs = ['.', ',', ':', "'", '`', '|'];
  for (let i = 0; i < 48; i++) {
    bgDust.push({
      x: Math.random() * COLS,
      y: Math.random() * PLAY_CLIP_ROWS,
      speed: 0.25 + Math.random() * 0.35,
      ch: glyphs[Math.floor(Math.random() * glyphs.length)],
    });
  }
}

function showBanner(title: string, sub?: string): void {
  bannerText = title;
  bannerSub = sub || '';
  bannerTimer = 2.6;
}

function addFloatText(x: number, y: number, text: string, color: string): void {
  floatTexts.push({ x, y, text, color, life: 1.0, maxLife: 1.0 });
}

const MAX_PARTICLES = 96;
let particleEvictCursor = 0;

function pushParticle(pt: Particle): void {
  if (particles.length >= MAX_PARTICLES) {
    // Rotating eviction cursor so dense bursts don't collapse into slot 0
    particles[particleEvictCursor] = pt;
    particleEvictCursor = (particleEvictCursor + 1) % MAX_PARTICLES;
    return;
  }
  particles.push(pt);
}

function spawnParticles(
  x: number,
  y: number,
  count: number,
  color: string,
  chars: string[] = ['*', '+', '.', ':', '#'],
  speed = 12,
): void {
  for (let i = 0; i < count; i++) {
    const ang = Math.random() * Math.PI * 2;
    const spd = (0.3 + Math.random() * 0.9) * speed;
    pushParticle({
      x, y,
      vx: Math.cos(ang) * spd,
      vy: Math.sin(ang) * spd,
      ch: chars[Math.floor(Math.random() * chars.length)],
      color,
      life: 0.35 + Math.random() * 0.55,
      maxLife: 0.9,
    });
  }
}

function triggerShake(amp: number, dur: number): void {
  shakeAmp = Math.max(shakeAmp, amp);
  shakeTimer = Math.max(shakeTimer, dur);
}

function triggerFlash(color: string, dur: number): void {
  flashColor = color;
  flashTimer = Math.max(flashTimer, dur);
}

let gameOverEnteredAt = 0;

function syncPlayAction(): void {
  const showPlay = crtBootComplete && !glContextLost && !pendingHighScore && !settingsOpen && sim.state === STATES.ATTRACT;
  btnPlayHeader.hidden = !showPlay;
  btnQuickPlay.hidden = !showPlay;
}

function syncPauseChrome(): void {
  const paused = sim.state === STATES.PAUSED;
  syncPlayAction();
  btnPause.classList.toggle('off', paused);
  btnPause.setAttribute('aria-pressed', String(paused));
  btnQuickPause.textContent = paused ? '▶' : '||';
  btnQuickPause.classList.toggle('active-state', paused);
  btnQuickPause.setAttribute('aria-pressed', String(paused));
  touchDeck.classList.toggle('flying', sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY);
  syncSfxChrome();
  markRenderDirty();
}

function readSavedInitials(): string {
  try {
    const clean = (localStorage.getItem('terrapin_last_initials') || 'AAA')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 3);
    return clean || 'AAA';
  } catch {
    return 'AAA';
  }
}

function isTouchInputMode(): boolean {
  return hasSeenTouch || Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
}

function focusInitialsInput(): void {
  try {
    initialsInput.focus({ preventScroll: true });
  } catch {
    initialsInput.focus();
  }
}

function syncInitialsPromptText(): void {
  const saved = readSavedInitials();
  const typed = initialsInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  const isFocused = document.activeElement === initialsInput;
  initialsOverlay.classList.toggle('input-focused', isFocused);
  if (isTouchInputMode()) {
    if (isFocused) {
      initialsSub.textContent = typed.length >= 3
        ? 'TAP SAVE OR DONE'
        : 'TYPE UP TO 3 INITIALS';
    } else if (typed.length > 0) {
      initialsSub.textContent = 'TAP BOX TO EDIT';
    } else {
      initialsSub.textContent = `TAP BOX TO TYPE • DEFAULT ${saved}`;
    }
  } else {
    initialsSub.textContent = typed.length > 0
      ? 'PRESS ENTER TO SAVE'
      : `TYPE 1-3 INITIALS • DEFAULT ${saved}`;
  }
}

function closeInitialsModal(restoreLayout = true): void {
  pendingHighScore = false;
  initialsOverlay.classList.remove('active', 'input-focused', 'compact-kb');
  if (document.activeElement === initialsInput) {
    initialsInput.blur();
  }
  syncInitialsOverlayViewport();
  if (window.scrollY !== 0 || window.scrollX !== 0) {
    window.scrollTo(0, 0);
  }
  if (restoreLayout) {
    scheduleImmediateResize();
  }
  syncSfxChrome();
  markRenderDirty();
}

let initialsOpenedAt = 0;
let initialsOpenedFromGesture = false;

function openHighScorePrompt(options?: { fromUserGesture?: boolean }): void {
  if (pendingHighScore) return;
  clearAllInputs();
  pendingVictoryPromptTimer = 0;
  pendingHighScore = true;
  initialsOpenedAt = performance.now();
  initialsOpenedFromGesture = Boolean(options?.fromUserGesture);
  const saved = readSavedInitials();
  initialsInput.value = '';
  initialsInput.placeholder = saved;
  initialsOverlay.classList.add('active');
  syncInitialsOverlayViewport();

  // iOS Safari / Android Chrome block software keyboards when .focus() runs outside a synchronous
  // user gesture (e.g. from rAF on Game Over), leaving the input in a "zombie focus" state that
  // makes subsequent taps harder to open the keyboard. Only auto-focus synchronously on desktop or
  // when opened directly from a click/key gesture; on touch Game Over, stay cleanly unfocused so a
  // single tap anywhere on the box raises the keyboard reliably.
  if (options?.fromUserGesture || !isTouchInputMode()) {
    focusInitialsInput();
  } else if (document.activeElement === initialsInput) {
    initialsInput.blur();
  }
  syncInitialsPromptText();
  syncSfxChrome();
  markRenderDirty();
}

function resetGame(targetState: GameState, seedOverride = activeSeed): void {
  const prevState = sim.state;
  activeSeed = normalizeSeedLabel(seedOverride);
  sim.reset(targetState, activeSeed);
  solver?.reset();
  mouseGrabbed = false;
  mousePressActive = false;
  mousePressMovedMax = 0;
  if (activePointers.size === 0) {
    pointerActive = false;
    activePointerId = null;
  } else {
    reanchorActivePointerToTurtle();
  }
  hasUnsteppedPointerMove = false;
  pendingReleaseFlush = false;
  grabTurtleX = sim.turtle.x;
  grabTurtleY = sim.turtle.y;
  pointerTargetX = sim.turtle.x;
  pointerTargetY = sim.turtle.y;
  renderer.resetVisualState();
  syncRenderSnapshot();
  accumulator = FIXED_DT;
  clockResidual = 0;
  shakeTimer = 0;
  shakeAmp = 0;
  flashTimer = 0;
  bannerTimer = 0;
  pendingVictoryPromptTimer = 0;
  runUsedPreview = false;
  runUsedAutoPlay = autoPlayEnabled;
  releaseActiveInitialsLock();
  activeCompletedRunId = null;
  activeCompletedSnapshot = null;
  if (
    (targetState === STATES.PLAYING || targetState === STATES.PAUSED) &&
    !autoPlayEnabled &&
    !previewSummitMode &&
    startDistanceParam === null
  ) {
    recorder.start(activeSeed);
  } else {
    recorder.abort();
  }
  gameOverEnteredAt = 0;
  showVictoryPlaque = false;
  hoveredVictoryBtn = null;
  if (pendingHighScore) {
    closeInitialsModal(false);
  } else {
    initialsOverlay.classList.remove('active', 'input-focused', 'compact-kb');
  }
  particles = [];
  particleEvictCursor = 0;
  floatTexts = [];
  trailTimer = 0;
  initBgDust();
  initSkyBackdrop();
  updateSeedChrome();
  syncPauseChrome();
  syncMouseGrabCursor();
  syncWakeLock(targetState === STATES.PLAYING || targetState === STATES.FREE_SKY);

  if (targetState === STATES.PLAYING || targetState === STATES.FREE_SKY) {
    // End the 680 ms CRT beam warmup early if the player starts immediately so its CSS
    // filter/transform animation never competes with active gameplay or locks Chrome's
    // compositor into high-latency mode.
    if (finishCrtPowerOnFn) {
      finishCrtPowerOnFn();
    } else if (crtBootComplete && (prevState === STATES.ATTRACT || pipelineDrainFrames > 0)) {
      // Settled GAMEOVER restarts already ran 15 Hz idle frames (which cleared the latch);
      // only drain when coming directly out of continuous ATTRACT rendering or a pending drain.
      schedulePipelineDrain();
    }
  }

  if (targetState === STATES.PLAYING) {
    showBanner('ZONE 1: MOSS GROTTO', `SEED ${activeSeed}`);
    if (!autoPlayEnabled) {
      AudioEngine.start();
    } else {
      AudioEngine.setMusicMode('playing');
    }
  } else if (targetState === STATES.PAUSED) {
    AudioEngine.setMusicMode('paused');
  } else if (targetState === STATES.FREE_SKY) {
    AudioEngine.setMusicMode('space');
  } else if (targetState === STATES.GAMEOVER) {
    AudioEngine.setMusicMode('gameover');
  } else {
    AudioEngine.setMusicMode('silent');
  }
}

function paletteColorByKind(p: PhosphorPalette, kind?: string): string {
  switch (kind) {
    case 'star': return p.star;
    case 'gem': return p.gem;
    case 'relic': return p.relic;
    case 'shield': return p.shield;
    case 'magnet': return p.magnet;
    case 'turbo': return p.turbo;
    case 'chrono': return p.chrono;
    case 'double': return p.double;
    case 'warning': return p.warning;
    case 'hazard': return p.hazard;
    case 'hazardHot': return p.hazardHot;
    case 'accent': return p.accent;
    case 'hudBright': return p.hudBright;
    case 'hud': return p.hud;
    default: return p.star;
  }
}

function powerupColorByType(p: PhosphorPalette, powerup?: string): string | null {
  switch (powerup) {
    case 'SHIELD': return p.shield;
    case 'MAGNET': return p.magnet;
    case 'TURBO': return p.turbo;
    case 'CHRONO': return p.chrono;
    case 'DOUBLE': return p.double;
    default: return null;
  }
}

function consumeSimEvents(): void {
  if (sim.events.length === 0) return;
  const events = sim.drainEvents();
  const p = pal();
  for (const ev of events) {
    const ex = ev.x ?? sim.turtle.x;
    const ey = ev.y ?? sim.turtle.y;
    if (ev.type === 'FLOAT') {
      const col = paletteColorByKind(p, ev.kind);
      addFloatText(ex, ey, ev.text ?? '', col);
    } else if (ev.type === 'STAR') {
      spawnParticles(ex, ey, 5, p.star, ['*', '+', '.'], 7);
      AudioEngine.star(ev.combo ?? 0);
    } else if (ev.type === 'GEM') {
      spawnParticles(ex, ey, 9, p.gem, ['*', '<', '>', '.'], 10);
      AudioEngine.gem(ev.combo ?? 0);
      haptic(8);
    } else if (ev.type === 'RELIC') {
      spawnParticles(ex, ey, 14, p.relic, ['$', '*', '+', '!'], 13);
      triggerFlash(p.relic, 0.12);
      AudioEngine.relic();
      haptic(14);
    } else if (ev.type === 'POWERUP') {
      AudioEngine.powerup();
      haptic(14);
      triggerFlash(p.accent, 0.14);
      triggerShake(2.5, 0.14);
      spawnParticles(ex, ey, 14, powerupColorByType(p, ev.powerup) || p.accent, ['*', '+', '!'], 12);
    } else if (ev.type === 'POWERUP_END') {
      AudioEngine.powerupEnd(ev.powerup ?? '');
      spawnParticles(ex, ey, 6, powerupColorByType(p, ev.powerup) || p.hudDim, ['.', ':', '-'], 6);
    } else if (ev.type === 'SMASH') {
      spawnParticles(ex, ey, 16, p.turbo, ['#', '%', '*', '+'], 16);
      triggerShake(3.5, 0.14);
      AudioEngine.smash();
      haptic(12);
    } else if (ev.type === 'SHIELD_SAVE') {
      triggerShake(6, 0.28);
      triggerFlash(p.shield, 0.2);
      AudioEngine.shieldBreak();
      haptic([24, 24, 30]);
      spawnParticles(ex, ey, 24, p.shield, ['(', ')', '*', '/', '\\', '+'], 16);
      addFloatText(ex, ey - 1.5, 'SHIELD SAVED!', p.shield);
      reanchorActivePointerToTurtle();
    } else if (ev.type === 'WALL_BOUNCE') {
      spawnParticles(ex, ey, 4, p.turbo, ['*', '.'], 8);
      reanchorActivePointerToTurtle();
    } else if (ev.type === 'NEAR_MISS') {
      AudioEngine.nearMiss();
      haptic(6);
    } else if (ev.type === 'TURRET_FIRE') {
      AudioEngine.turretFire();
      spawnParticles(ex, ey, 4, p.warning, ['*', '+', '.'], 8);
    } else if (ev.type === 'BOLT_IMPACT') {
      spawnParticles(ex, ey, 4, p.warning, ['*', '.'], 7);
    } else if (ev.type === 'MISSILE_LOCK') {
      AudioEngine.missileLock();
      haptic(10);
    } else if (ev.type === 'MISSILE_LAUNCH') {
      AudioEngine.missileLaunch();
      spawnParticles(ex, ey, 8, p.exhaust, ['*', ':', '.'], 9);
    } else if (ev.type === 'MISSILE_BAIT') {
      AudioEngine.missileBait();
      haptic(14);
      triggerShake(3.2, 0.16);
      const burstCol = ev.kind === 'LASER' ? p.gem : p.warning;
      spawnParticles(ex, ey, 18, burstCol, ['#', '*', '+', 'X', '.'], 14);
    } else if (ev.type === 'MISSILE_KILL') {
      AudioEngine.missileKill();
      haptic([16, 18, 24]);
      triggerShake(5.5, 0.24);
      triggerFlash(p.turbo, 0.14);
      spawnParticles(ex, ey, 26, p.turbo, ['#', '%', '*', 'X', '+'], 18);
      spawnParticles(ex, ey, 12, p.star, ['*', '+', '.'], 14);
    } else if (ev.type === 'MISSILE_FIZZLE') {
      AudioEngine.missileFizzle();
      spawnParticles(ex, ey, 6, p.hudDim, ['.', ':', '-'], 5);
    } else if (ev.type === 'ZONE_UP') {
      const zIdx = ev.zoneIdx ?? 0;
      const zObj = p.zones[zIdx] || p.zones[0];
      const isFinale = Boolean(ev.isFinale || zIdx === FINALE_ZONE_IDX);
      showBanner(`ZONE ${zIdx + 1}: ${zObj.name}`, zObj.hint || '420m TO BIG SKY');
      triggerFlash(isFinale ? p.star : zObj.wallEdge, isFinale ? 0.22 : 0.16);
      AudioEngine.zoneUp();
    } else if (ev.type === 'SUMMIT_APPROACH') {
      showBanner('APPROACHING SURFACE', '300m TO OPEN SKY');
      AudioEngine.zoneUp();
      triggerFlash(p.hudBright, 0.18);
    } else if (ev.type === 'SUMMIT_CLEAR') {
      AudioEngine.summitClear();
      haptic([18, 30, 18, 30, 40]);
      triggerFlash(p.white, 0.26);
      spawnParticles(sim.turtle.x, sim.turtle.y, 26, p.star, ['*', '+', '.', '~'], 12);
      showVictoryPlaque = true;
      hoveredVictoryBtn = null;
      if (!runUsedAutoPlay && !autoPlayEnabled && !runUsedPreview) {
        if (activeCompletedRunId !== null) {
          pendingVictoryPromptTimer = 2.8;
        }
      }
      void fetchGlobalScores();
    } else if (ev.type === 'CRASH') {
      clearAllInputs();
      triggerShake(10, 0.55);
      triggerFlash(p.hazard, 0.25);
      AudioEngine.crash();
      haptic([36, 30, 54]);
      spawnParticles(ex, ey, 44, p.hazard, ['#', '@', '%', '*', 'X', '+', '.'], 18);
      spawnParticles(ex, ey, 24, p.turtleShell, ['[', ']', '#', '/', '\\', 'o'], 14);
      spawnParticles(ex, ey, 18, p.star, ['*', '+', '.'], 22);
    } else if (ev.type === 'GAMEOVER') {
      clearAllInputs();
      gameOverEnteredAt = performance.now();
      syncWakeLock(false);
      syncPauseChrome();
      // Never submit AI-assisted or preview-jump runs to the human leaderboard
      if (!runUsedAutoPlay && !autoPlayEnabled && !runUsedPreview) {
        if (activeCompletedRunId !== null) {
          openHighScorePrompt();
        }
      }
      void fetchGlobalScores();
    }
  }
}

// =========================================================================
// INPUT STATE — KEYBOARD + PERSISTENT LOCKED-ANCHOR POINTER/TOUCH STEERING
// =========================================================================
const keys = { left: false, right: false, up: false, down: false };

// Unified full-surface locked-anchor relative touch/pointer steering:
// Grabbing anywhere locks the spatial offset between cursor/thumb and turtle
// (grabTurtle + (currPointer - grabPointer)). The locked target never decays or discards fast
// drag travel (zero regrabs); the turtle pursues it at the pointer slew limits (320 cols/s X,
// 220 rows/s Y) subject to environmental current/drift (which shifts the anchor so gusts always
// require active counter-steering), and playfield-edge clamping slides the anchor so reversing
// away from a wall responds on pixel 1.
// Multi-touch relay: planting a second thumb and lifting the first transfers steering cleanly.
const activePointers = new Map<number, PointerRecord>();
let activePointerId: number | null = null;
let pointerActive = false;
let mouseGrabbed = false;
let mousePressActive = false;
let mousePressStartX = 0;
let mousePressStartY = 0;
let mousePressStartTs = 0;
let lastMouseGrabAt = 0;
let mousePressMovedMax = 0;
const MOUSE_HOLD_MS = 260;
const MOUSE_DRAG_PX = 22;
const MOUSE_DOUBLE_CLICK_GUARD_MS = 350;
let pendingReleaseFlush = false;
let hasUnsteppedPointerMove = false;
let lastPointerType = 'mouse';
let grabPointerX = 0;
let grabPointerY = 0;
let grabTurtleX = COLS / 2;
let grabTurtleY = PLAY_ROWS - 6.5;
let pointerTargetX = COLS / 2;
let pointerTargetY = PLAY_ROWS - 6.5;
let pointerGain = 1.0;

// Visual touch feedback state (purely cosmetic, flushed once per rAF in render())
let touchAnchorClientX = 0;
let touchAnchorClientY = 0;
let touchCurrClientX = 0;
let touchCurrClientY = 0;
let touchVisualAlpha = 0;
let deckPuckShouldShow = false;
let deckPuckLastActive = false;
let deckLineLastActive = false;
let deckPuckLastAx = NaN;
let deckPuckLastAy = NaN;
let deckPuckLastPx = NaN;
let deckPuckLastPy = NaN;
let pointerMoveEventCount = 0;

// Fixed-timestep world interpolation snapshots (zero per-tick GC allocation)
let prevTurtleX = COLS / 2;
let prevTurtleY = PLAY_ROWS - 6.5;
let prevTurtleBank = 0;
let prevTotalScroll = 0;
let lastRenderAlpha = 1;
const prevEntityPos = new WeakMap<object, EntityPrevPos>();

function recordEntityPrev(obj: object, x: number, y: number, phase = 0): void {
  const rec = prevEntityPos.get(obj);
  if (rec) {
    rec.x = x;
    rec.y = y;
    rec.phase = phase;
  } else {
    prevEntityPos.set(obj, { x, y, phase });
  }
}

function syncRenderSnapshot(): void {
  prevTurtleX = sim.turtle.x;
  prevTurtleY = sim.turtle.y;
  prevTurtleBank = sim.turtle.bank;
  prevTotalScroll = sim.generatedRows + sim.scrollRowAccum;
  for (let i = 0; i < sim.collectibles.length; i++) {
    const c = sim.collectibles[i];
    recordEntityPrev(c, c.x, c.y);
  }
  for (let i = 0; i < sim.obstacles.length; i++) {
    const ob = sim.obstacles[i];
    recordEntityPrev(ob, ob.x, ob.y, ob.type === 'SWEEP_LASER' ? ob.phase : 0);
  }
  if (sim.projectiles) {
    for (let i = 0; i < sim.projectiles.length; i++) {
      const pr = sim.projectiles[i];
      recordEntityPrev(pr, pr.x, pr.y);
    }
  }
  if (sim.currents) {
    for (let i = 0; i < sim.currents.length; i++) {
      const cur = sim.currents[i];
      recordEntityPrev(cur, 0, cur.y);
    }
  }
}

function getEffectivePointerGain(pointerType: string): number {
  if (pointerType !== 'touch') return 1.0;
  // Gentle 1.05x comfort boost only on wide tablets so default phone sensitivity is true 1.0x
  return (layoutMode === 'tablet' && canvasCssW >= 700) ? 1.05 : 1.0;
}

function getCanvasBounds(): DOMRect {
  return crtScreen.classList.contains('power-on')
    ? crtScreen.getBoundingClientRect()
    : canvas.getBoundingClientRect();
}

// Zero-reflow deck puck & tether renderer: reads ONLY cached touchDeckRect, called once per rAF inside render()
function flushDeckPuckVisual(): void {
  const dr = touchDeckRect;
  const activePlay = sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY;
  const canShow = deckPuckShouldShow && activePlay && touchDeckVisible && lastPointerType === 'touch' && dr !== null;
  let ax = 0;
  let ay = 0;
  let px = 0;
  let py = 0;
  let visibleInDeck = false;
  if (canShow && dr) {
    ax = Math.round((touchAnchorClientX - dr.left) * 10) / 10;
    ay = Math.round((touchAnchorClientY - dr.top) * 10) / 10;
    px = Math.round((touchCurrClientX - dr.left) * 10) / 10;
    py = Math.round((touchCurrClientY - dr.top) * 10) / 10;
    const pad = 38;
    visibleInDeck =
      Math.max(ax, px) >= -pad && Math.min(ax, px) <= dr.width + pad &&
      Math.max(ay, py) >= -pad && Math.min(ay, py) <= dr.height + pad;
  }
  if (!visibleInDeck) {
    if (deckPuckLastActive) {
      touchDeckPuck.classList.remove('active');
      touchDeckAnchor.classList.remove('active');
      if (deckLineLastActive) {
        touchDeckLine.classList.remove('active');
        deckLineLastActive = false;
      }
      deckPuckLastActive = false;
      deckPuckLastAx = NaN;
    }
    return;
  }
  if (ax !== deckPuckLastAx || ay !== deckPuckLastAy || px !== deckPuckLastPx || py !== deckPuckLastPy) {
    touchDeckAnchor.style.transform = `translate3d(${ax}px, ${ay}px, 0)`;
    touchDeckPuck.style.transform = `translate3d(${px}px, ${py}px, 0)`;
    touchDeckLine.setAttribute('x1', String(ax));
    touchDeckLine.setAttribute('y1', String(ay));
    touchDeckLine.setAttribute('x2', String(px));
    touchDeckLine.setAttribute('y2', String(py));
    deckPuckLastAx = ax;
    deckPuckLastAy = ay;
    deckPuckLastPx = px;
    deckPuckLastPy = py;
  }
  const showLine = Math.hypot(px - ax, py - ay) > 1;
  if (showLine !== deckLineLastActive) {
    touchDeckLine.classList.toggle('active', showLine);
    deckLineLastActive = showLine;
  }
  if (!deckPuckLastActive) {
    touchDeckAnchor.classList.add('active');
    touchDeckPuck.classList.add('active');
    deckPuckLastActive = true;
  }
}

function updateDeckPuckVisual(show: boolean): void {
  deckPuckShouldShow = Boolean(show);
}

function anchorRelativePointer(
  clientX: number,
  clientY: number,
  pointerType: string,
  opts: AnchorPointerOptions = {},
): void {
  // Reuse cached bounds on normal touchdown (zero forced layout/reflow during lift+tap);
  // only re-measure when invalidated by scroll/orientation/resize or uninitialized.
  if (!opts.skipRectRefresh && (rectsDirty || !canvasRect || (touchDeckVisible && !touchDeckRect))) {
    canvasRect = getCanvasBounds();
    touchDeckRect = touchDeckVisible ? touchDeck.getBoundingClientRect() : null;
    rectsDirty = false;
  }
  const baseTurtleX = opts.preservePendingTarget ? pointerTargetX : sim.turtle.x;
  const baseTurtleY = opts.preservePendingTarget ? pointerTargetY : sim.turtle.y;
  lastPointerType = pointerType || 'mouse';
  pointerGain = getEffectivePointerGain(lastPointerType);
  pendingReleaseFlush = false;
  hasUnsteppedPointerMove = Boolean(opts.preservePendingTarget);
  grabPointerX = clientX;
  grabPointerY = clientY;
  grabTurtleX = baseTurtleX;
  grabTurtleY = baseTurtleY;
  touchAnchorClientX = clientX;
  touchAnchorClientY = clientY;
  touchCurrClientX = clientX;
  touchCurrClientY = clientY;
  pointerTargetX = baseTurtleX;
  pointerTargetY = baseTurtleY;

  if (lastPointerType === 'touch') {
    hasSeenTouch = true;
    touchVisualAlpha = 1.0;
  }
  updateDeckPuckVisual(true);
}

function syncLockedRelativeTarget(): void {
  const isSky = sim.state === STATES.FREE_SKY;
  const minX = isSky ? TURTLE_MIN_X + 0.5 : TURTLE_MIN_X;
  const maxX = isSky ? TURTLE_MAX_X - 0.5 : TURTLE_MAX_X;
  const minY = isSky ? SKY_MIN_Y : TURTLE_MIN_Y;
  const maxY = isSky ? SKY_MAX_Y : TURTLE_MAX_Y;
  const safeCellW = Math.max(1, cellW);
  const safeCellH = Math.max(1, cellH);
  const rawX = grabTurtleX + ((touchCurrClientX - grabPointerX) / safeCellW) * pointerGain;
  const rawY = grabTurtleY + ((touchCurrClientY - grabPointerY) / safeCellH) * pointerGain;

  // Preserve the exact locked grab offset everywhere inside the playfield (never decays or
  // drops fast drag distance). Only slide the anchor when pushing past outer playfield walls
  // so reversing direction off an edge responds immediately on pixel 1.
  if (rawX < minX) {
    grabTurtleX += (minX - rawX);
    pointerTargetX = minX;
  } else if (rawX > maxX) {
    grabTurtleX += (maxX - rawX);
    pointerTargetX = maxX;
  } else {
    pointerTargetX = rawX;
  }

  if (rawY < minY) {
    grabTurtleY += (minY - rawY);
    pointerTargetY = minY;
  } else if (rawY > maxY) {
    grabTurtleY += (maxY - rawY);
    pointerTargetY = maxY;
  } else {
    pointerTargetY = rawY;
  }
}

function syncMouseGrabCursor(): void {
  cabinetWrap.classList.toggle('mouse-grabbed', mouseGrabbed);
  if (hoveredVictoryBtn) {
    canvas.style.cursor = 'pointer';
  } else {
    canvas.style.cursor = mouseGrabbed ? 'grabbing' : 'crosshair';
  }
}

function engageMouseGrab(clientX: number, clientY: number, pointerId?: number): void {
  mouseGrabbed = true;
  pointerActive = true;
  activePointerId = null;
  pendingReleaseFlush = false;
  mousePressActive = true;
  mousePressStartX = clientX;
  mousePressStartY = clientY;
  const now = performance.now();
  mousePressStartTs = now;
  lastMouseGrabAt = now;
  mousePressMovedMax = 0;
  anchorRelativePointer(clientX, clientY, 'mouse');
  if (pointerId !== undefined) {
    try { cabinetWrap.setPointerCapture(pointerId); } catch (_) {}
  }
  syncMouseGrabCursor();
}

function releaseMouseGrab(): void {
  mousePressActive = false;
  mousePressMovedMax = 0;
  if (!mouseGrabbed) return;
  mouseGrabbed = false;
  if (activePointers.size === 0) {
    pointerActive = false;
    activePointerId = null;
    pendingReleaseFlush = false;
    hasUnsteppedPointerMove = false;
    updateDeckPuckVisual(false);
  }
  syncMouseGrabCursor();
}

function reanchorActivePointerToTurtle(): void {
  if (!pointerActive) return;
  if (mouseGrabbed) {
    anchorRelativePointer(touchCurrClientX, touchCurrClientY, 'mouse', { skipRectRefresh: true });
    return;
  }
  if (activePointerId === null) return;
  const rec = activePointers.get(activePointerId);
  if (!rec) return;
  anchorRelativePointer(rec.clientX, rec.clientY, rec.pointerType, { skipRectRefresh: true });
}

function updateRelativePointer(clientX: number, clientY: number): void {
  touchCurrClientX = clientX;
  touchCurrClientY = clientY;
  hasUnsteppedPointerMove = true;
  syncLockedRelativeTarget();

  if (lastPointerType === 'touch') {
    touchVisualAlpha = 1.0;
  }
  updateDeckPuckVisual(true);
}

function reconcilePendingPointerAfterStep(): void {
  if (!pointerActive) return;
  hasUnsteppedPointerMove = false;

  if (pendingReleaseFlush) {
    pendingReleaseFlush = false;
    pointerActive = false;
    activePointerId = null;
    updateDeckPuckVisual(false);
  }
}

function clearAllInputs(): void {
  keys.left = false;
  keys.right = false;
  keys.up = false;
  keys.down = false;
  for (const pointerId of activePointers.keys()) {
    try {
      if (cabinetWrap.hasPointerCapture(pointerId)) {
        cabinetWrap.releasePointerCapture(pointerId);
      }
    } catch (_) {}
  }
  activePointers.clear();
  activePointerId = null;
  pointerActive = false;
  mouseGrabbed = false;
  mousePressActive = false;
  mousePressMovedMax = 0;
  pendingReleaseFlush = false;
  hasUnsteppedPointerMove = false;
  updateDeckPuckVisual(false);
  syncMouseGrabCursor();
}

const simInputScratch: SimInput = {
  left: false,
  right: false,
  up: false,
  down: false,
  pointerActive: false,
  pointerTargetX: 0,
  pointerTargetY: 0,
};

function getCurrentInput(): SimInput {
  if (autoPlayEnabled && solver && (sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY)) {
    return solver.decide(sim);
  }
  if (pointerActive) {
    syncLockedRelativeTarget();
  }
  simInputScratch.left = keys.left;
  simInputScratch.right = keys.right;
  simInputScratch.up = keys.up;
  simInputScratch.down = keys.down;
  simInputScratch.pointerActive = pointerActive;
  simInputScratch.pointerTargetX = pointerTargetX;
  simInputScratch.pointerTargetY = pointerTargetY;
  return simInputScratch;
}

// =========================================================================
// FIXED-TIMESTEP UPDATE + COSMETIC FX STEP
// =========================================================================
function updateVisualFx(dt: number): void {
  if (shakeTimer > 0) {
    shakeTimer = Math.max(0, shakeTimer - dt);
    if (shakeTimer === 0) shakeAmp = 0;
  }
  if (flashTimer > 0) flashTimer = Math.max(0, flashTimer - dt);
  if (bannerTimer > 0) bannerTimer = Math.max(0, bannerTimer - dt);
  if (!pointerActive && touchVisualAlpha > 0) {
    touchVisualAlpha = Math.max(0, touchVisualAlpha - dt * 5.2);
  }

  if (sim.state === STATES.PAUSED) return;

  if (particles.length > 0) {
    const dragX = Math.pow(0.25, dt);
    const dragY = Math.pow(0.35, dt);
    for (let i = particles.length - 1; i >= 0; i--) {
      const pt = particles[i];
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.vx *= dragX;
      pt.vy *= dragY;
      pt.life -= dt;
      if (pt.life <= 0) {
        const lastIdx = particles.length - 1;
        if (i !== lastIdx) particles[i] = particles[lastIdx];
        particles.pop();
      }
    }
  }

  for (let i = floatTexts.length - 1; i >= 0; i--) {
    const ft = floatTexts[i];
    ft.y -= 4.2 * dt;
    ft.life -= dt;
    if (ft.life <= 0) {
      const lastIdx = floatTexts.length - 1;
      if (i !== lastIdx) floatTexts[i] = floatTexts[lastIdx];
      floatTexts.pop();
    }
  }

  if (sim.state === STATES.FREE_SKY) {
    if (pendingVictoryPromptTimer > 0) {
      pendingVictoryPromptTimer -= dt;
      if (pendingVictoryPromptTimer <= 0 && !pendingHighScore) {
        openHighScorePrompt();
      }
    }

    const deltaRows = sim.getCurrentScrollSpeed(false) * dt;
    for (const cl of skyClouds) {
      cl.y += deltaRows * cl.speed;
      if (cl.y > PLAY_ROWS + 4) {
        cl.y = -4 - Math.random() * 5;
        cl.x = 4 + Math.random() * (COLS - 10);
      }
    }
    for (const st of spaceStars) {
      st.y += deltaRows * st.speed;
      st.phase += dt * 1.4;
      if (st.y > PLAY_ROWS + 1) {
        st.y = -1;
        st.x = 1 + Math.random() * (COLS - 2);
      }
    }
    for (const lm of spaceLandmarks) {
      lm.y += deltaRows * lm.speed;
      if (lm.y > PLAY_ROWS + 6) {
        lm.y = -8 - Math.random() * 14;
        lm.x = 6 + Math.random() * (COLS - 12);
      }
    }

    AudioEngine.tickSpace(dt);

    // Gentle soft wind/starlight wake behind the soaring turtle
    trailTimer += dt;
    if (trailTimer >= 0.095) {
      trailTimer = 0;
      const p = pal();
      pushParticle({
        x: sim.turtle.x + (Math.random() * 1.0 - 0.5),
        y: sim.turtle.y + 1.8,
        vx: (Math.random() * 2 - 1) * 0.8,
        vy: 3.5,
        ch: ['.', ':', "'"][Math.floor(Math.random() * 3)],
        color: p.hudDim,
        life: 0.35,
        maxLife: 0.55,
      });
    }
    return;
  }

  if (sim.state === STATES.PLAYING || sim.state === STATES.ATTRACT) {
    const speed = sim.getCurrentScrollSpeed(sim.state === STATES.ATTRACT);
    const deltaRows = speed * dt;
    for (const d of bgDust) {
      d.y += deltaRows * d.speed;
      if (d.y >= PLAY_CLIP_ROWS) {
        d.y -= PLAY_CLIP_ROWS;
        d.x = Math.random() * COLS;
      }
    }

    if (sim.state === STATES.PLAYING) {
      const diffScale = sim.getNominalScrollSpeed(sim.distance) / sim.baseSpeed;
      AudioEngine.tickMusic(dt, diffScale, sim.turtle.chronoTimer > 0);
    }

    trailTimer += dt;
    const isTurbo = sim.turtle.turboTimer > 0;
    const trailInterval = isTurbo ? 0.02 : 0.055;
    if (trailTimer >= trailInterval) {
      trailTimer = 0;
      const p = pal();
      pushParticle({
        x: sim.turtle.x + (Math.random() * 1.4 - 0.7),
        y: sim.turtle.y + 1.8,
        vx: (Math.random() * 2 - 1) * 1.8,
        vy: speed * 0.45 + 4,
        ch: isTurbo ? ['^', '*', '!', '#'][Math.floor(Math.random() * 4)] : [':', '.', '^', "'"][Math.floor(Math.random() * 4)],
        color: isTurbo ? (Math.random() < 0.4 ? p.exhaustHot : p.turbo) : (Math.random() < 0.35 ? p.exhaustHot : p.exhaust),
        life: isTurbo ? 0.34 : 0.24,
        maxLife: 0.35,
      });
      // Directional wind-buffet streak particles streaming off the turtle inside currents
      if (sim.activeCurrentKind && sim.state === STATES.PLAYING) {
        const isVertGust = Math.abs(sim.lastDriftY) > Math.abs(sim.lastDriftX);
        const gustCol = sim.activeCurrentKind === 'WATER'
          ? p.zones[1].accent
          : (sim.activeCurrentKind === 'THERMAL'
            ? p.exhaust
            : (sim.activeCurrentKind === 'GRAVITY' ? p.zones[7].accent : p.star));
        pushParticle({
          x: sim.turtle.x + (Math.random() * 4.4 - 2.2),
          y: sim.turtle.y + (Math.random() * 2.4 - 1.2),
          vx: isVertGust ? (Math.random() * 1.6 - 0.8) : (sim.lastDriftX >= 0 ? 8.5 : -8.5),
          vy: isVertGust ? (sim.lastDriftY <= 0 ? -7.5 : 7.5) : (speed * 0.2),
          ch: isVertGust ? (sim.lastDriftY <= 0 ? '^' : 'v') : (sim.lastDriftX >= 0 ? '>' : '<'),
          color: gustCol,
          life: 0.28,
          maxLife: 0.32,
        });
      }
      // Seeker missile smoke & ember trail (heavy sputter smoke in final 1.0s of fuel)
      if (sim.projectiles && sim.projectiles.length > 0) {
        for (let i = 0; i < sim.projectiles.length; i++) {
          const pr = sim.projectiles[i];
          if (pr.type !== 'SEEKER') continue;
          const lowFuel = pr.fuel <= 1.0;
          pushParticle({
            x: pr.x - Math.cos(pr.ang) * 0.9,
            y: pr.y - Math.sin(pr.ang) * 0.65,
            vx: -Math.cos(pr.ang) * (lowFuel ? 1.4 : 2.8) + (Math.random() * 1.6 - 0.8),
            vy: -Math.sin(pr.ang) * (lowFuel ? 1.0 : 2.0) + 2.0,
            ch: lowFuel ? (Math.random() < 0.5 ? 'o' : ':') : (Math.random() < 0.45 ? ':' : '.'),
            color: lowFuel ? p.hudDim : (Math.random() < 0.4 ? p.warning : p.hazard),
            life: lowFuel ? 0.42 : 0.28,
            maxLife: lowFuel ? 0.46 : 0.32,
          });
        }
      }
    }
  }
}

// =========================================================================
// ASCII CRT RENDERER DELEGATION (src/webgl-renderer.ts / src/renderer.ts)
// =========================================================================
const RENDER_MS_RING = new Float64Array(60);
let renderMsRingIdx = 0;
let renderMsRingCount = 0;

function getRenderMsStats(): { avg: number; p95: number; max: number } {
  const n = renderMsRingCount;
  if (n === 0) return { avg: 0, p95: 0, max: 0 };
  const samples = new Array<number>(n);
  let sum = 0;
  let max = 0;
  for (let i = 0; i < n; i++) {
    const v = RENDER_MS_RING[i];
    samples[i] = v;
    sum += v;
    if (v > max) max = v;
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.min(n - 1, Math.floor(n * 0.95))];
  return {
    avg: Number((sum / n).toFixed(3)),
    p95: Number(p95.toFixed(3)),
    max: Number(max.toFixed(3)),
  };
}

const frameStateScratch: RenderFrameState = {
  sim,
  palette: pal(),
  alpha: 1,
  cellW,
  cellH,
  dpr,
  canvasCssW,
  canvasCssH,
  canvasRect,
  glyphFont,
  glowScale,
  shakeAmp,
  shakeTimer,
  flashColor,
  flashTimer,
  bannerText,
  bannerSub,
  bannerTimer,
  activeSeed,
  autoPlayEnabled,
  showVictoryPlaque,
  hoveredVictoryBtn,
  sfxEnabled: AudioEngine.isEnabled(),
  hoveredAttractSfx,
  pendingHighScore,
  highScores,
  leaderboardGlobal,
  hasSeenTouch,
  layoutMode,
  touchVisualAlpha,
  lastPointerType,
  pointerActive,
  pointerTargetX,
  pointerTargetY,
  touchAnchorClientX,
  touchAnchorClientY,
  touchCurrClientX,
  touchCurrClientY,
  prevTurtleX,
  prevTurtleY,
  prevTurtleBank,
  prevTotalScroll,
  prevEntityPos,
  particles,
  floatTexts,
  bgDust,
  skyClouds,
  spaceStars,
  spaceLandmarks,
  onFlushDeckPuck: flushDeckPuckVisual,
};

function render(alpha = 1): void {
  const t0 = performance.now();
  frameStateScratch.palette = pal();
  frameStateScratch.alpha = alpha;
  frameStateScratch.cellW = cellW;
  frameStateScratch.cellH = cellH;
  frameStateScratch.dpr = dpr;
  frameStateScratch.canvasCssW = canvasCssW;
  frameStateScratch.canvasCssH = canvasCssH;
  frameStateScratch.canvasRect = canvasRect;
  frameStateScratch.glyphFont = glyphFont;
  frameStateScratch.glowScale = glowScale;
  frameStateScratch.shakeAmp = shakeAmp;
  frameStateScratch.shakeTimer = shakeTimer;
  frameStateScratch.flashColor = flashColor;
  frameStateScratch.flashTimer = flashTimer;
  frameStateScratch.bannerText = bannerText;
  frameStateScratch.bannerSub = bannerSub;
  frameStateScratch.bannerTimer = bannerTimer;
  frameStateScratch.activeSeed = activeSeed;
  frameStateScratch.autoPlayEnabled = autoPlayEnabled;
  frameStateScratch.showVictoryPlaque = showVictoryPlaque;
  frameStateScratch.hoveredVictoryBtn = hoveredVictoryBtn;
  frameStateScratch.sfxEnabled = AudioEngine.isEnabled();
  frameStateScratch.hoveredAttractSfx = hoveredAttractSfx || pressedAttractSfx;
  frameStateScratch.pendingHighScore = pendingHighScore;
  frameStateScratch.highScores = highScores;
  frameStateScratch.leaderboardGlobal = leaderboardGlobal;
  frameStateScratch.hasSeenTouch = hasSeenTouch;
  frameStateScratch.layoutMode = layoutMode;
  frameStateScratch.touchVisualAlpha = touchVisualAlpha;
  frameStateScratch.lastPointerType = lastPointerType;
  frameStateScratch.pointerActive = pointerActive;
  frameStateScratch.pointerTargetX = pointerTargetX;
  frameStateScratch.pointerTargetY = pointerTargetY;
  frameStateScratch.touchAnchorClientX = touchAnchorClientX;
  frameStateScratch.touchAnchorClientY = touchAnchorClientY;
  frameStateScratch.touchCurrClientX = touchCurrClientX;
  frameStateScratch.touchCurrClientY = touchCurrClientY;
  frameStateScratch.prevTurtleX = prevTurtleX;
  frameStateScratch.prevTurtleY = prevTurtleY;
  frameStateScratch.prevTurtleBank = prevTurtleBank;
  frameStateScratch.prevTotalScroll = prevTotalScroll;
  frameStateScratch.particles = particles;
  frameStateScratch.floatTexts = floatTexts;
  frameStateScratch.bgDust = bgDust;
  frameStateScratch.skyClouds = skyClouds;
  frameStateScratch.spaceStars = spaceStars;
  frameStateScratch.spaceLandmarks = spaceLandmarks;
  const res = renderer.render(frameStateScratch);
  RENDER_MS_RING[renderMsRingIdx] = performance.now() - t0;
  renderMsRingIdx = (renderMsRingIdx + 1) % RENDER_MS_RING.length;
  if (renderMsRingCount < RENDER_MS_RING.length) renderMsRingCount++;
  lastRenderAlpha = res.interpA;
  renderDirty = false;
  lastRenderedState = sim.state;
}

function hitTestVictoryButton(clientX: number, clientY: number): VictoryAction | null {
  if (sim.state !== STATES.FREE_SKY) return null;
  return renderer.hitTestVictoryButton(sim, showVictoryPlaque, hasSeenTouch, clientX, clientY);
}

// =========================================================================
// HIGH SCORE INITIALS SUBMISSION
// =========================================================================
function submitInitials() {
  if (!pendingHighScore) return;
  if (!initialsOpenedFromGesture && performance.now() - initialsOpenedAt < 450) return;
  const saved = readSavedInitials();
  const typed = initialsInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  const clean = typed || saved;
  try { localStorage.setItem('terrapin_last_initials', clean); } catch (_) {}

  const runId = activeCompletedRunId;
  const snap = activeCompletedSnapshot;
  activeCompletedRunId = null;
  activeCompletedSnapshot = null;
  releaseActiveInitialsLock();

  closeInitialsModal();

  if (runId) {
    void finalizePendingRunForUpload(runId, clean, snap).then((res) => {
      if (!res.ok) {
        recordClientDiag('storage', 'finalize_run_failed', `run=${runId.slice(0, 8)} err=${res.error ?? 'unknown'}`);
        if (res.error === 'queue_budget_full' || res.error === 'storage_write_failed') {
          showBanner('STORAGE FULL', 'SCORE COULD NOT BE QUEUED');
        }
        return;
      }
      refreshDisplayedHighScores();
      void triggerPendingSync(true);
    });
  }
}

function cancelInitials(): void {
  if (!pendingHighScore) return;
  if (activeCompletedRunId) {
    const rec = getPendingRun(activeCompletedRunId);
    if (rec && rec.state === 'awaiting_initials') {
      // Respect explicit cancel: keep personal best locally, skip global upload
      updatePersonalBest({
        name: rec.name,
        score: rec.score,
        depth: rec.depth,
        seed: rec.seed,
        playedAt: rec.playedAt,
        runId: rec.runId,
      });
      deletePendingRun(rec.runId);
    }
    activeCompletedRunId = null;
    activeCompletedSnapshot = null;
  }
  releaseActiveInitialsLock();
  closeInitialsModal();
}

initialsForm.addEventListener('submit', (e) => {
  e.preventDefault();
  e.stopPropagation();
  submitInitials();
});

initialsForm.addEventListener('click', (e) => {
  e.stopPropagation();
  const target = e.target as Element | null;
  if (target?.closest('#initialsSave')) return;
  // Tapping anywhere on the modal box outside the save button focuses the input synchronously
  // inside the trusted click gesture so mobile Safari/Chrome slides the keyboard in on tap 1.
  if (!target?.closest('#initialsInput, label[for="initialsInput"]')) {
    focusInitialsInput();
  }
});

initialsInput.addEventListener('input', () => {
  const cleaned = initialsInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  if (initialsInput.value !== cleaned) {
    initialsInput.value = cleaned;
  }
  syncInitialsPromptText();
});

initialsInput.addEventListener('focus', () => {
  syncInitialsPromptText();
  syncInitialsOverlayViewport();
});

initialsInput.addEventListener('blur', () => {
  syncInitialsPromptText();
  if (pendingHighScore) {
    window.setTimeout(() => {
      if (pendingHighScore && document.activeElement !== initialsInput) {
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
        syncInitialsOverlayViewport();
      }
    }, 60);
  }
});

initialsInput.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') {
    e.preventDefault();
    submitInitials();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    cancelInitials();
  }
});

// =========================================================================
// CONTROLS, MOBILE SETTINGS SHEET & FULL-SURFACE MULTI-TOUCH RELAY
// =========================================================================
let settingsOpen = false;
let pausedBySettings = false;

function openSettings() {
  if (settingsOpen) return;
  settingsOpen = true;
  syncPlayAction();
  clearAllInputs();
  if (sim.state === STATES.PLAYING) {
    sim.state = STATES.PAUSED;
    pausedBySettings = true;
    AudioEngine.setMusicMode('paused');
    syncPauseChrome();
    syncWakeLock(false);
  } else {
    pausedBySettings = false;
  }
  btnMobClose.textContent = pausedBySettings ? '[ RESUME FLIGHT ]' : '[ CLOSE MENU ]';
  settingsOverlay.classList.add('active');
  btnSettings.setAttribute('aria-expanded', 'true');
  syncSfxChrome();
  markRenderDirty();
  btnMobClose.focus();
}

function resumePausedFlight(): void {
  if (glContextLost || sim.state !== STATES.PAUSED) return;
  const isFreshStart = sim.tick === 0;
  sim.state = STATES.PLAYING;
  syncPauseChrome();
  syncWakeLock(true);
  if (isFreshStart) {
    showBanner('ZONE 1: MOSS GROTTO', `SEED ${activeSeed}`);
    if (!autoPlayEnabled) {
      AudioEngine.start();
    } else {
      AudioEngine.setMusicMode('playing');
    }
  } else {
    AudioEngine.init();
    AudioEngine.setMusicMode('playing');
  }
}

function closeSettings() {
  if (!settingsOpen) return;
  settingsOpen = false;
  syncPlayAction();
  settingsOverlay.classList.remove('active');
  btnSettings.setAttribute('aria-expanded', 'false');
  if (pausedBySettings && sim.state === STATES.PAUSED) {
    resumePausedFlight();
  }
  pausedBySettings = false;
  syncSfxChrome();
  markRenderDirty();
  if (layoutMode === 'portrait' || layoutMode === 'landscape' || layoutMode === 'tablet') {
    btnSettings.focus();
  }
}

function startOrRestart(options?: { fromUserGesture?: boolean }) {
  if (!crtBootComplete || glContextLost || pendingHighScore || settingsOpen) return;
  if (sim.state === STATES.GAMEOVER && performance.now() - gameOverEnteredAt < 450) return;
  if (sim.state === STATES.FREE_SKY && pendingVictoryPromptTimer > 0) {
    openHighScorePrompt(options);
    return;
  }
  if (AudioEngine.needsUnlock()) AudioEngine.init();
  if (sim.state === STATES.ATTRACT || sim.state === STATES.GAMEOVER || sim.state === STATES.FREE_SKY) {
    resetGame(STATES.PLAYING, activeSeed);
  } else if (sim.state === STATES.PAUSED) {
    resumePausedFlight();
  }
}

function togglePause() {
  if (settingsOpen) {
    closeSettings();
    return;
  }
  if (sim.state === STATES.PLAYING) {
    sim.state = STATES.PAUSED;
    clearAllInputs();
    AudioEngine.setMusicMode('paused');
    syncPauseChrome();
    syncWakeLock(false);
  } else if (sim.state === STATES.PAUSED) {
    resumePausedFlight();
  }
}

function cycleSeed(options?: { fromUserGesture?: boolean }) {
  if (pendingHighScore) return;
  if (sim.state === STATES.FREE_SKY && pendingVictoryPromptTimer > 0) {
    openHighScorePrompt(options);
    return;
  }
  userCycledSeed = true;
  const currIdx = verifiedSeeds.indexOf(activeSeed);
  seedIdx = currIdx >= 0 ? (currIdx + 1) % verifiedSeeds.length : 0;
  activeSeed = verifiedSeeds[seedIdx];
  saveSelectedSeed(activeSeed);
  let nextState: GameState;
  if (sim.state === STATES.ATTRACT) {
    nextState = STATES.ATTRACT;
  } else if (settingsOpen || sim.state === STATES.PAUSED) {
    nextState = STATES.PAUSED;
    if (settingsOpen && sim.state !== STATES.PAUSED) {
      pausedBySettings = true;
    }
  } else {
    nextState = STATES.PLAYING;
  }
  resetGame(nextState, activeSeed);
  if (settingsOpen) {
    btnMobClose.textContent = pausedBySettings ? '[ RESUME FLIGHT ]' : '[ CLOSE MENU ]';
  }
}

let autoPlayToggleGen = 0;

function toggleAutoPlay() {
  const gen = ++autoPlayToggleGen;
  autoPlayEnabled = !autoPlayEnabled;
  if (autoPlayEnabled) {
    AudioEngine.init();
    runUsedAutoPlay = true;
    recorder.abort();
    releaseMouseGrab();
  }
  updateSeedChrome();
  if (autoPlayEnabled) {
    void ensureSolver()
      .then((s) => {
        if (gen === autoPlayToggleGen && autoPlayEnabled) s.reset();
      })
      .catch(() => {
        if (gen !== autoPlayToggleGen || !autoPlayEnabled) return;
        autoPlayEnabled = false;
        updateSeedChrome();
      });
  }
  if (autoPlayEnabled && sim.state !== STATES.PLAYING) {
    if (settingsOpen) {
      pausedBySettings = false;
      settingsOpen = false;
      settingsOverlay.classList.remove('active');
      btnSettings.setAttribute('aria-expanded', 'false');
    }
    resetGame(STATES.PLAYING, activeSeed);
  } else if (autoPlayEnabled) {
    solver?.reset();
  }
}

function cyclePhosphor() {
  phosphorIdx = (phosphorIdx + 1) % PHOSPHOR_MODES.length;
  applyPhosphorChrome();
}

function syncSfxChrome(): void {
  const on = AudioEngine.isEnabled();
  const html = `<span class="dot" aria-hidden="true"></span>SFX: ${on ? 'ON' : 'OFF'}`;
  btnSfx.innerHTML = html;
  btnSfx.classList.toggle('off', !on);
  btnSfx.setAttribute('aria-pressed', String(on));
  btnMobSfx.innerHTML = html;
  btnMobSfx.classList.toggle('off', !on);
  btnMobSfx.setAttribute('aria-pressed', String(on));

  const showAttractSfx = crtBootComplete && sim.state === STATES.ATTRACT && !settingsOpen && !pendingHighScore;
  if (!showAttractSfx) {
    hoveredAttractSfx = false;
    pressedAttractSfx = false;
  }
  btnAttractSfx.classList.toggle('visible', showAttractSfx);
  btnAttractSfx.setAttribute('aria-checked', String(on));
  markRenderDirty();
}

function toggleSfx() {
  AudioEngine.toggle();
  syncSfxChrome();
}

async function toggleFullscreen(): Promise<void> {
  await mobileFullscreen?.toggleFullscreen();
}

window.addEventListener('keydown', (e) => {
  if (pendingHighScore) {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelInitials();
    } else if (document.activeElement !== initialsInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitInitials();
      } else if (/^[a-zA-Z0-9]$/.test(e.key)) {
        focusInitialsInput();
      }
    }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();

  if (sim.state === STATES.PAUSED || sim.state === STATES.GAMEOVER) {
    markRenderDirty();
  }

  if (settingsOpen) {
    if (k === 'escape' || k === 'p') {
      e.preventDefault();
      closeSettings();
    }
    return;
  }

  if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', ' ', 'w', 'a', 's', 'd'].includes(k)) {
    e.preventDefault();
  }

  if (k === 'arrowleft' || k === 'a') { if (AudioEngine.needsUnlock()) AudioEngine.init(); keys.left = true; releaseMouseGrab(); if (autoPlayEnabled) toggleAutoPlay(); }
  if (k === 'arrowright' || k === 'd') { if (AudioEngine.needsUnlock()) AudioEngine.init(); keys.right = true; releaseMouseGrab(); if (autoPlayEnabled) toggleAutoPlay(); }
  if (k === 'arrowup' || k === 'w') { if (AudioEngine.needsUnlock()) AudioEngine.init(); keys.up = true; releaseMouseGrab(); if (autoPlayEnabled) toggleAutoPlay(); }
  if (k === 'arrowdown' || k === 's') { if (AudioEngine.needsUnlock()) AudioEngine.init(); keys.down = true; releaseMouseGrab(); if (autoPlayEnabled) toggleAutoPlay(); }

  if (e.repeat) return;

  if (k === ' ') {
    if (sim.state === STATES.PLAYING || sim.state === STATES.PAUSED) togglePause();
    else startOrRestart({ fromUserGesture: true });
  } else if (k === 'enter') startOrRestart({ fromUserGesture: true });
  else if (k === 'h' && sim.state === STATES.FREE_SKY) showVictoryPlaque = !showVictoryPlaque;
  else if (k === 'p' || k === 'escape') togglePause();
  else if (k === 'n') cycleSeed({ fromUserGesture: true });
  else if (k === 'b') toggleAutoPlay();
  else if (k === 'c') cyclePhosphor();
  else if (k === 'm') toggleSfx();
  else if (k === 'f' && (mobileFullscreen?.isFullscreenSupported() || mobileFullscreen?.isFullscreen())) toggleFullscreen();
});

window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  if (k === 'arrowleft' || k === 'a') keys.left = false;
  if (k === 'arrowright' || k === 'd') keys.right = false;
  if (k === 'arrowup' || k === 'w') keys.up = false;
  if (k === 'arrowdown' || k === 's') keys.down = false;
});

// Prevent browser context menu / iOS Safari pinch-zoom gestures on the play stage
cabinetWrap.addEventListener('contextmenu', (e) => {
  const target = e.target as Element | null;
  if (!target?.closest('input, textarea')) e.preventDefault();
});
document.addEventListener('gesturestart', (e) => { e.preventDefault(); }, { passive: false });
document.addEventListener('gesturechange', (e) => { e.preventDefault(); }, { passive: false });

// Unified full-surface relative off-center touch / pointer steering with multi-touch relay
function isInteractiveTarget(target: EventTarget | null): boolean {
  return Boolean(target instanceof Element && target.closest(
    'button, input, textarea, select, a, .settings-overlay, .initials-overlay'
  ));
}

// Prevent iOS Safari magnifying loupe (double-tap + hold), long-press callout, text selection,
// and double-tap zoom on the playfield / touch deck. Pointer events still fire normally on iOS WebKit.
cabinetWrap.addEventListener('touchstart', (e) => {
  hasSeenTouch = true;
  mobileFullscreen?.noteTouchInput();
  if (
    pendingHighScore ||
    settingsOpen ||
    isInteractiveTarget(e.target)
  ) return;
  if (e.cancelable) e.preventDefault();
}, { passive: false });
cabinetWrap.addEventListener('touchmove', (e) => {
  if (
    pendingHighScore ||
    settingsOpen ||
    isInteractiveTarget(e.target)
  ) return;
  if (e.cancelable) e.preventDefault();
}, { passive: false });
cabinetWrap.addEventListener('selectstart', (e) => {
  if (!isInteractiveTarget(e.target)) e.preventDefault();
});

cabinetWrap.addEventListener('pointerdown', (e) => {
  if (!crtBootComplete || pendingHighScore || settingsOpen) return;
  if (isInteractiveTarget(e.target)) {
    if (e.pointerType === 'mouse' && mouseGrabbed) {
      releaseMouseGrab();
    }
    return;
  }
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();

  if (e.pointerType === 'touch') {
    hasSeenTouch = true;
    mobileFullscreen?.noteTouchInput();
    if (mouseGrabbed) releaseMouseGrab();
  }

  if (AudioEngine.needsUnlock()) AudioEngine.init();

  const hitBtn = hitTestVictoryButton(e.clientX, e.clientY);
  if (hitBtn) {
    if (e.pointerType === 'mouse' && mouseGrabbed) releaseMouseGrab();
    if (hitBtn === 'restart') {
      if (pendingVictoryPromptTimer > 0 && !pendingHighScore) {
        openHighScorePrompt();
      } else {
        resetGame(STATES.PLAYING, activeSeed);
      }
    } else if (hitBtn === 'next') cycleSeed();
    else if (hitBtn === 'hide') { showVictoryPlaque = false; hoveredVictoryBtn = null; }
    else if (hitBtn === 'show') { showVictoryPlaque = true; }
    syncMouseGrabCursor();
    return;
  }

  // Desktop mouse hybrid: quick click toggles grab on/off; click-hold-drag releases on mouseup
  if (e.pointerType === 'mouse') {
    if (sim.state === STATES.GAMEOVER) {
      // Anti-accidental-restart guard: ignore click for 450ms immediately after crash -> Game Over
      if (performance.now() - gameOverEnteredAt < 450) return;
      startOrRestart();
      if (sim.state === STATES.PLAYING) {
        engageMouseGrab(e.clientX, e.clientY, e.pointerId);
      }
      return;
    }

    if (sim.state === STATES.ATTRACT || sim.state === STATES.PAUSED) {
      startOrRestart();
      if (sim.state === STATES.PLAYING) {
        engageMouseGrab(e.clientX, e.clientY, e.pointerId);
      }
      return;
    }

    if (sim.state === STATES.CRASHING) return;

    if (mouseGrabbed) {
      if (performance.now() - lastMouseGrabAt < MOUSE_DOUBLE_CLICK_GUARD_MS) return;
      releaseMouseGrab();
      return;
    }

    if (autoPlayEnabled) toggleAutoPlay();
    if (activePointers.size === 0) {
      engageMouseGrab(e.clientX, e.clientY, e.pointerId);
    }
    return;
  }

  if (sim.state === STATES.CRASHING) return;

  activePointers.set(e.pointerId, {
    clientX: e.clientX,
    clientY: e.clientY,
    pointerType: e.pointerType,
  });

  if (sim.state === STATES.GAMEOVER) {
    // Anti-accidental-restart guard: ignore touch for 450ms immediately after crash -> Game Over
    if (performance.now() - gameOverEnteredAt < 450) {
      activePointers.delete(e.pointerId);
      return;
    }
    startOrRestart();
    if (sim.state !== STATES.PLAYING) {
      activePointers.delete(e.pointerId);
      return;
    }
    activePointerId = e.pointerId;
    pointerActive = true;
    anchorRelativePointer(e.clientX, e.clientY, e.pointerType);
    if (e.pointerType !== 'touch') {
      try { cabinetWrap.setPointerCapture(e.pointerId); } catch (_) {}
    }
    return;
  }

  if (sim.state === STATES.ATTRACT || sim.state === STATES.PAUSED) {
    startOrRestart();
    if (sim.state !== STATES.PLAYING) {
      activePointers.delete(e.pointerId);
      return;
    }
    activePointerId = e.pointerId;
    pointerActive = true;
    anchorRelativePointer(e.clientX, e.clientY, e.pointerType);
    if (e.pointerType !== 'touch') {
      try { cabinetWrap.setPointerCapture(e.pointerId); } catch (_) {}
    }
    return;
  }

  if (autoPlayEnabled) toggleAutoPlay();

  // Only claim primary steering if no active primary pointer is held (protects against palm taps);
  // secondary fingers remain tracked in activePointers for seamless relay on lift!
  // If reclaiming during pendingReleaseFlush (fast lift -> re-tap before the next 60 Hz sim tick),
  // preserve the unstepped outgoing target so the swipe delta is never dropped.
  if (!pointerActive || activePointerId === null || pendingReleaseFlush) {
    const keepPending = pendingReleaseFlush && hasUnsteppedPointerMove;
    activePointerId = e.pointerId;
    pointerActive = true;
    anchorRelativePointer(e.clientX, e.clientY, e.pointerType, { preservePendingTarget: keepPending });
  }
  if (e.pointerType !== 'touch') {
    try { cabinetWrap.setPointerCapture(e.pointerId); } catch (_) {}
  }
});

window.addEventListener('pointermove', (e) => {
  if (pendingHighScore || settingsOpen) return;

  if (e.pointerType === 'mouse') {
    if (e.target === canvas) {
      const over = hitTestVictoryButton(e.clientX, e.clientY);
      if (over !== hoveredVictoryBtn) {
        hoveredVictoryBtn = over;
        syncMouseGrabCursor();
      }
    } else if (hoveredVictoryBtn !== null) {
      hoveredVictoryBtn = null;
      syncMouseGrabCursor();
    }

    if (mouseGrabbed) {
      e.preventDefault();
      const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
      const samples = (coalesced && coalesced.length > 0) ? coalesced : [e];
      pointerMoveEventCount++;
      for (let i = 0; i < samples.length; i++) {
        const sx = samples[i].clientX;
        const sy = samples[i].clientY;
        if (mousePressActive) {
          const dist = Math.hypot(sx - mousePressStartX, sy - mousePressStartY);
          if (dist > mousePressMovedMax) mousePressMovedMax = dist;
        }
        updateRelativePointer(sx, sy);
      }
    }
    return;
  }

  if (!pointerActive || pendingReleaseFlush) return;
  if (!activePointers.has(e.pointerId)) return;
  const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
  const samples = (coalesced && coalesced.length > 0) ? coalesced : [e];
  const latest = samples[samples.length - 1];

  const rec = activePointers.get(e.pointerId);
  if (!rec) return;
  rec.clientX = latest.clientX;
  rec.clientY = latest.clientY;

  if (e.pointerId !== activePointerId) return;
  e.preventDefault();
  pointerMoveEventCount++;
  for (let i = 0; i < samples.length; i++) {
    updateRelativePointer(samples[i].clientX, samples[i].clientY);
  }
});

const endPointer = (e: PointerEvent): void => {
  if (e.pointerType === 'mouse') {
    if (e.type === 'pointercancel') {
      releaseMouseGrab();
      return;
    }
    if (e.type === 'pointerup' && mousePressActive) {
      mousePressActive = false;
      if (!mouseGrabbed) return;
      if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        const dist = Math.hypot(e.clientX - mousePressStartX, e.clientY - mousePressStartY);
        if (dist > mousePressMovedMax) mousePressMovedMax = dist;
      }
      const heldMs = performance.now() - mousePressStartTs;
      const wasHoldOrDrag = heldMs >= MOUSE_HOLD_MS || mousePressMovedMax >= MOUSE_DRAG_PX;
      if (wasHoldOrDrag) {
        if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
          updateRelativePointer(e.clientX, e.clientY);
        }
        if (hasUnsteppedPointerMove) {
          mouseGrabbed = false;
          pendingReleaseFlush = true;
          mousePressMovedMax = 0;
          syncMouseGrabCursor();
        } else {
          releaseMouseGrab();
        }
      }
    }
    return;
  }
  if (!activePointers.has(e.pointerId) && e.pointerId !== activePointerId) return;
  const isCancel = e.type === 'pointercancel';
  const wasPrimary = e.pointerId === activePointerId;
  activePointers.delete(e.pointerId);

  if (!wasPrimary) return;

  // Seamless two-thumb relay: if another finger is still down, first apply the outgoing
  // primary finger's final position on normal release, then transfer control cleanly
  // while preserving any unstepped motion into the new finger's locked anchor.
  if (activePointers.size > 0) {
    if (!isCancel && e.type === 'pointerup' && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      updateRelativePointer(e.clientX, e.clientY);
    }
    let nextId: number | null = null;
    let nextRec: PointerRecord | null = null;
    for (const [id, rec] of activePointers.entries()) {
      nextId = id;
      nextRec = rec;
    }
    if (nextId !== null && nextRec) {
      const keepPending = !isCancel && hasUnsteppedPointerMove;
      activePointerId = nextId;
      pointerActive = true;
      anchorRelativePointer(nextRec.clientX, nextRec.clientY, nextRec.pointerType, {
        skipRectRefresh: true,
        preservePendingTarget: keepPending,
      });
    }
    return;
  }

  if (isCancel) {
    // System interruption / cancel: end pointer steering immediately
    pointerActive = false;
    activePointerId = null;
    pendingReleaseFlush = false;
    hasUnsteppedPointerMove = false;
    updateDeckPuckVisual(false);
    return;
  }

  // Normal pointerup: incorporate final release position; if a move arrived since the last
  // sim tick, flush one tick before releasing so quick sub-tick nudges aren't dropped.
  if (e.type === 'pointerup' && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
    updateRelativePointer(e.clientX, e.clientY);
  }

  if (hasUnsteppedPointerMove) {
    pendingReleaseFlush = true;
    activePointerId = null;
    updateDeckPuckVisual(false);
  } else {
    pointerActive = false;
    activePointerId = null;
    pendingReleaseFlush = false;
    hasUnsteppedPointerMove = false;
    updateDeckPuckVisual(false);
  }
};
window.addEventListener('pointerup', endPointer);
window.addEventListener('pointercancel', endPointer);
cabinetWrap.addEventListener('lostpointercapture', endPointer);

// Unlock Web Audio + theme <audio> on true WHATWG user-activation events.
// Touch pointerdown/touchstart do NOT grant activation in iOS Safari or Android Chrome
// (touchstart preventDefault also suppresses synthetic click), so touchend & non-mouse
// pointerup are essential for first-tap audio start and post-interruption recovery.
function unlockAudioOnGesture(e: Event): void {
  if (!AudioEngine.needsUnlock()) return;
  if (e.target instanceof Element && e.target.closest('#btnSfx, #btnMobSfx, #btnAttractSfx')) return;
  if (e.type === 'pointerup' && (e as PointerEvent).pointerType === 'mouse') return;
  if (e.type === 'keydown') {
    const ke = e as KeyboardEvent;
    if (pendingHighScore || ke.ctrlKey || ke.metaKey || ke.altKey) return;
    const k = ke.key.toLowerCase();
    if (k === 'escape' || k === 'm') return;
  }
  AudioEngine.init();
}
window.addEventListener('touchend', unlockAudioOnGesture, { capture: true, passive: true });
window.addEventListener('pointerup', unlockAudioOnGesture, { capture: true, passive: true });
window.addEventListener('click', unlockAudioOnGesture, { capture: true, passive: true });
window.addEventListener('keydown', unlockAudioOnGesture, { capture: true, passive: true });

// Prevent stuck keys/pointers and auto-pause cleanly on tab switch, desktop window blur, or phone interruption
window.addEventListener('blur', () => {
  clearAllInputs();
  if (!hasSeenTouch && sim.state === STATES.PLAYING && !autoPlayEnabled) {
    sim.state = STATES.PAUSED;
    AudioEngine.setMusicMode('paused');
    syncPauseChrome();
    syncWakeLock(false);
  }
});
document.addEventListener('visibilitychange', () => {
  AudioEngine.setBackgrounded(document.hidden);
  if (document.hidden) {
    clearAllInputs();
    syncWakeLock(false);
    if (sim.state === STATES.PLAYING && !autoPlayEnabled) {
      sim.state = STATES.PAUSED;
      AudioEngine.setMusicMode('paused');
      syncPauseChrome();
    }
  } else {
    markRenderDirty();
    void triggerPendingSync(false);
    if (sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY) {
      syncWakeLock(true);
    }
  }
});
window.addEventListener('online', () => {
  void fetchGlobalScores(true);
  void triggerPendingSync(true);
});
window.addEventListener('pageshow', () => {
  void triggerPendingSync(false);
});
window.addEventListener('storage', (ev) => {
  if (!ev.key || ev.key.startsWith('tt.pending.v1.') || ev.key === 'terrapin_tunnel_highscores_v2') {
    if (pendingHighScore && activeCompletedRunId) {
      const rec = getPendingRun(activeCompletedRunId);
      if (!rec || rec.state !== 'awaiting_initials') {
        activeCompletedRunId = null;
        activeCompletedSnapshot = null;
        releaseActiveInitialsLock();
        closeInitialsModal();
      }
    }
    globalScoresCache = loadLocalHighScores();
    refreshDisplayedHighScores();
  }
});

// Desktop & Tablet hardware buttons
btnSeed.addEventListener('click', () => {
  cycleSeed({ fromUserGesture: true });
  if (document.activeElement === btnSeed) btnSeed.blur();
});
btnAuto.addEventListener('click', () => { toggleAutoPlay(); btnAuto.blur(); });
btnPhosphor.addEventListener('click', () => { cyclePhosphor(); btnPhosphor.blur(); });
btnSfx.addEventListener('click', () => { toggleSfx(); btnSfx.blur(); });
btnAttractSfx.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  if (e.pointerType !== 'mouse') {
    pressedAttractSfx = true;
    markRenderDirty();
  }
});
const clearAttractSfxPress = (): void => {
  if (!pressedAttractSfx) return;
  pressedAttractSfx = false;
  markRenderDirty();
};
btnAttractSfx.addEventListener('pointerup', clearAttractSfxPress);
btnAttractSfx.addEventListener('pointercancel', clearAttractSfxPress);
btnAttractSfx.addEventListener('click', (e) => {
  e.stopPropagation();
  clearAttractSfxPress();
  toggleSfx();
  btnAttractSfx.blur();
});
btnAttractSfx.addEventListener('pointerenter', (e) => {
  if (e.pointerType !== 'mouse') return;
  hoveredAttractSfx = true;
  markRenderDirty();
});
btnAttractSfx.addEventListener('pointerleave', () => {
  if (!hoveredAttractSfx) return;
  hoveredAttractSfx = false;
  markRenderDirty();
});
btnAttractSfx.addEventListener('focus', () => {
  hoveredAttractSfx = true;
  markRenderDirty();
});
btnAttractSfx.addEventListener('blur', () => {
  if (!hoveredAttractSfx) return;
  hoveredAttractSfx = false;
  markRenderDirty();
});
btnPause.addEventListener('click', () => { togglePause(); btnPause.blur(); });
btnFullscreen.addEventListener('click', () => { toggleFullscreen(); btnFullscreen.blur(); });

// The explicit play actions start the already-loaded game; the playfield remains available for steering.
for (const playButton of [btnPlayHeader, btnQuickPlay]) {
  playButton.addEventListener('click', (e) => {
    e.stopPropagation();
    startOrRestart({ fromUserGesture: true });
    playButton.blur();
  });
}

// Mobile quick bar + Settings drawer
btnQuickPause.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!crtBootComplete) return;
  AudioEngine.init();
  if (sim.state === STATES.ATTRACT || sim.state === STATES.GAMEOVER) {
    startOrRestart({ fromUserGesture: true });
  } else {
    togglePause();
  }
  if (document.activeElement === btnQuickPause) btnQuickPause.blur();
});
btnSettings.addEventListener('click', (e) => {
  e.stopPropagation();
  AudioEngine.init();
  openSettings();
  btnSettings.blur();
});
settingsOverlay.addEventListener('click', (e) => {
  if (e.target === settingsOverlay) closeSettings();
});
btnMobSeed.addEventListener('click', () => { cycleSeed({ fromUserGesture: true }); });
btnMobAuto.addEventListener('click', () => { toggleAutoPlay(); });
btnMobPhosphor.addEventListener('click', () => { cyclePhosphor(); });
function syncPerfChrome() {
  btnMobPerf.innerHTML = `<span class="dot" aria-hidden="true"></span>PERF: ${perfHudEnabled ? 'ON' : 'OFF'}`;
  btnMobPerf.classList.toggle('off', !perfHudEnabled);
  btnMobPerf.setAttribute('aria-pressed', String(perfHudEnabled));
}
syncPerfChrome();
btnMobSfx.addEventListener('click', () => { toggleSfx(); });
btnMobPerf.addEventListener('click', () => {
  perfHudEnabled = !perfHudEnabled;
  syncPerfHudElement();
  syncPerfChrome();
});
btnMobInstall.addEventListener('click', () => { void mobileFullscreen?.handleInstallAction(); });
btnMobClose.addEventListener('click', () => { closeSettings(); });

// =========================================================================
// FIXED-TIMESTEP MAIN LOOP (1/60s ACCUMULATOR + DT-SNAPPING + INTERPOLATION)
// =========================================================================
let lastTs = 0;
let accumulator = FIXED_DT;
let clockResidual = 0;

// Display cadence detector: lock to 60 Hz or 120 Hz from the median of the last 15 rAF intervals
// (kept across run resets) instead of classifying individual frames by dt. Prevents dropped frames
// on 120 Hz ProMotion (16.7 ms) from mis-snapping to 60 Hz and keeps 72/75/100/144/165/180/240 Hz
// displays unlocked even under jitter or multi-vsync drops.
const CADENCE_WINDOW = 15;
const CADENCE_RING = new Float64Array(CADENCE_WINDOW);
const CADENCE_SORT = new Float64Array(CADENCE_WINDOW);
let cadenceIdx = 0;
let cadenceCount = 0;
let lockedCadence = 0;
let observedMedianDtMs = 0;

function sampleDisplayCadence(realDtMs: number): number {
  if (realDtMs > 0 && realDtMs < 100) {
    CADENCE_RING[cadenceIdx] = realDtMs;
    cadenceIdx = (cadenceIdx + 1) % CADENCE_WINDOW;
    if (cadenceCount < CADENCE_WINDOW) cadenceCount++;
  }
  if (cadenceCount < 9) return 0;
  for (let i = 0; i < cadenceCount; i++) {
    const v = CADENCE_RING[i];
    let j = i - 1;
    while (j >= 0 && CADENCE_SORT[j] > v) {
      CADENCE_SORT[j + 1] = CADENCE_SORT[j];
      j--;
    }
    CADENCE_SORT[j + 1] = v;
  }
  observedMedianDtMs = CADENCE_SORT[cadenceCount >> 1];
  const medianSec = observedMedianDtMs / 1000;
  const p60 = 1 / 60;
  const p120 = 1 / 120;
  // Tight acquire gates keep 65/72/110/144 Hz unlocked; wider release gates hold lock
  // cleanly across 1 ms Safari/Firefox integer quantization (16/17 ms at 60 Hz, 8/9 ms at 120 Hz).
  if (lockedCadence === p60) {
    if (Math.abs(medianSec - p60) <= 0.001) return p60;
  } else if (lockedCadence === p120) {
    if (Math.abs(medianSec - p120) <= 0.00085) return p120;
  }
  if (Math.abs(medianSec - p60) <= 0.0006) {
    lockedCadence = p60;
  } else if (Math.abs(medianSec - p120) <= 0.00045) {
    lockedCadence = p120;
  } else {
    lockedCadence = 0;
  }
  return lockedCadence;
}

const FRAME_DT_RING = new Float64Array(120);
let frameDtRingIdx = 0;
let frameDtRingCount = 0;

function getFrameDtStats(): { avg: number; p95: number; max: number; slow20: number } {
  const n = frameDtRingCount;
  if (n === 0) return { avg: 0, p95: 0, max: 0, slow20: 0 };
  const samples = new Array<number>(n);
  let sum = 0;
  let max = 0;
  let slow20 = 0;
  for (let i = 0; i < n; i++) {
    const v = FRAME_DT_RING[i];
    samples[i] = v;
    sum += v;
    if (v > max) max = v;
    if (v > 20) slow20++;
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.min(n - 1, Math.floor(n * 0.95))];
  return {
    avg: Number((sum / n).toFixed(2)),
    p95: Number(p95.toFixed(2)),
    max: Number(max.toFixed(2)),
    slow20,
  };
}

function updatePerfHud(now: number, force = false): void {
  if (!perfHudEl) return;
  if (!force && (now - perfHudLastUpdateTs) < PERF_HUD_INTERVAL_MS) return;
  perfHudLastUpdateTs = now;
  const dt = getFrameDtStats();
  const ren = getRenderMsStats();
  const fps = dt.avg > 0 ? 1000 / dt.avg : 0;
  const nextText =
    `${renderBackend} | ${fps.toFixed(1)} FPS | DPR ${dpr.toFixed(2)}\n` +
    `dt p95 ${dt.p95.toFixed(1)}ms s20:${dt.slow20} | ren p95 ${ren.p95.toFixed(2)}ms\n` +
    `particles:${particles.length}`;
  if (nextText !== perfHudLastText) {
    perfHudEl.textContent = nextText;
    perfHudLastText = nextText;
  }
}

function frame(ts: number): void {
  try {
    // Detect monitor DPR changes (e.g. moving window between Retina and standard display)
    const currRawDpr = window.devicePixelRatio || 1;
    if (currRawDpr !== lastRawDpr) {
      resizeCanvas();
    }

    const realDtMs = lastTs > 0 ? Math.max(0, ts - lastTs) : 0;
    if (realDtMs > 0 && realDtMs < 250) {
      FRAME_DT_RING[frameDtRingIdx] = realDtMs;
      frameDtRingIdx = (frameDtRingIdx + 1) % FRAME_DT_RING.length;
      if (frameDtRingCount < FRAME_DT_RING.length) frameDtRingCount++;
    }

    const dtSec = Math.min(0.1, realDtMs / 1000);
    const cadencePeriod = sampleDisplayCadence(realDtMs);
    lastTs = ts;

    if (glContextLost) {
      accumulator = FIXED_DT;
      clockResidual = 0;
      updatePerfHud(ts);
      return;
    }

    // Residual-conserving lattice pin on 60/120 Hz displays with ±0.75*P hysteresis:
    // trusts the observed whole-vsync count until clockResidual is clearly past the half-period
    // boundary, eliminating 0/2-step rounding chatter on 59.94/60.01 Hz and post-hitch 1 ms timers
    // while bounding wall-clock error to <= 0.75*P (0.00% drift).
    const proposed = accumulator + dtSec + clockResidual;
    if (cadencePeriod > 0) {
      const whole = Math.max(1, Math.round(dtSec / cadencePeriod));
      let chosen = (Math.round(accumulator / cadencePeriod) + whole) * cadencePeriod;
      if (Math.abs(proposed - chosen) > 0.75 * cadencePeriod) {
        chosen = Math.round(proposed / cadencePeriod) * cadencePeriod;
      }
      clockResidual = proposed - chosen;
      accumulator = chosen;
    } else {
      clockResidual = 0;
      accumulator = proposed;
    }

    // Cap catch-up substeps per frame so tab backgrounding never freezes
    let steps = 0;
    while (accumulator > FIXED_DT + 1e-6 && steps < 6) {
      syncRenderSnapshot();
      const wasPlaying = sim.state === STATES.PLAYING;
      const rawInput = getCurrentInput();
      const input = wasPlaying ? recorder.captureAndCanonicalize(rawInput) : rawInput;
      sim.step(FIXED_DT, input);
      if (wasPlaying && (sim.state === STATES.CRASHING || sim.state === STATES.FREE_SKY)) {
        freezeCompletedRunAtTerminalTransition(sim.state === STATES.FREE_SKY ? 'SUMMIT' : 'CRASH');
      }
      // Carry environmental wind/current drift into the locked relative pointer anchor so gusts
      // genuinely push the turtle through the player's grip and require active counter-steering.
      if (pointerActive && (sim.lastDriftX !== 0 || sim.lastDriftY !== 0)) {
        grabTurtleX += sim.lastDriftX;
        grabTurtleY += sim.lastDriftY;
        syncLockedRelativeTarget();
      }
      reconcilePendingPointerAfterStep();
      consumeSimEvents();
      updateVisualFx(FIXED_DT);
      accumulator = Math.max(0, accumulator - FIXED_DT);
      steps++;
    }
    if (steps >= 6) {
      accumulator = FIXED_DT;
      clockResidual = 0;
    }

    if (IS_CHROMIUM_ENGINE && sim.state === STATES.ATTRACT && !crtPowerOnActive && pipelineDrainFrames === 0) {
      const hitchThresholdMs = observedMedianDtMs > 0 ? Math.max(12, observedMedianDtMs * 1.45) : 40;
      if (realDtMs > hitchThresholdMs && (ts - lastAttractAutoDrainTs) >= 500) {
        lastAttractAutoDrainTs = ts;
        schedulePipelineDrain();
      }
    }

    let drainingPipeline = false;
    if (pipelineDrainFrames > 0) {
      if (pipelineDrainWaitFrames < PIPELINE_DRAIN_MAX_WAIT_FRAMES && hasRunningFiniteCssAnimation()) {
        // Wait (bounded) until finite CSS transitions/animations (e.g. .power-led / .crt-housing
        // box-shadow) finish before draining; otherwise Blink commits their updates and never emits
        // BeginMainFrameAborted(kFinishedNoUpdates). Reset both delay and skip count so the two
        // drain frames stay consecutive.
        pipelineDrainWaitFrames++;
        pipelineDrainDelay = 1;
        pipelineDrainFrames = PIPELINE_DRAIN_SKIP_FRAMES;
      } else if (pipelineDrainDelay > 0) {
        pipelineDrainDelay--;
      } else {
        pipelineDrainFrames--;
        drainingPipeline = true;
      }
    }

    const isPowerOnAttract = crtPowerOnActive && sim.state === STATES.ATTRACT;
    const isIdleMode = sim.state === STATES.PAUSED || sim.state === STATES.GAMEOVER;
    const hasActiveTransientFx =
      shakeTimer > 0 ||
      flashTimer > 0 ||
      touchVisualAlpha > 0 ||
      (sim.state === STATES.GAMEOVER && (particles.length > 0 || floatTexts.length > 0));
    const shouldRender =
      !drainingPipeline &&
      (isPowerOnAttract
        ? renderDirty
        : (!isIdleMode ||
           hasActiveTransientFx ||
           renderDirty ||
           lastRenderedState !== sim.state ||
           (ts - lastRenderTs) >= IDLE_RENDER_INTERVAL_MS));

    if (shouldRender) {
      const renderAlpha = Math.max(0, Math.min(1, accumulator / FIXED_DT));
      render(renderAlpha);
      lastRenderTs = ts;
    }

    if (!drainingPipeline) {
      updatePerfHud(ts);
    }
  } finally {
    requestAnimationFrame(frame);
  }
}

// Expose debug hook for automated browser verification & A/B inspection
window.__TERRAPIN__ = {
  variant: 'v3',
  getState: () => ({
    variant: 'v3',
    renderer: renderBackend,
    state: sim.state,
    seed: sim.seedLabel,
    autoPlay: autoPlayEnabled,
    tick: sim.tick,
    score: Math.floor(sim.score),
    distance: Math.floor(sim.distance),
    zoneIdx: sim.zoneIdx,
    loopCount: sim.loopCount,
    turtleX: Number(sim.turtle.x.toFixed(2)),
    turtleY: Number(sim.turtle.y.toFixed(2)),
    turtleVx: Number(sim.turtle.vx.toFixed(2)),
    turtleVy: Number(sim.turtle.vy.toFixed(2)),
    turtleBank: Number(sim.turtle.bank.toFixed(3)),
    visualBankDir: renderer.getVisualBankDir(),
    shield: sim.turtle.shield,
    collectibles: sim.collectibles.length,
    obstacles: sim.obstacles.length,
    projectiles: sim.projectiles.length,
    currents: sim.currents.length,
    particles: particles.length,
    turboTimer: Number(sim.turtle.turboTimer.toFixed(2)),
    renderMs: getRenderMsStats(),
    frameDtMs: getFrameDtStats(),
    rendererStats: renderer.getStats ? renderer.getStats() : null,
    gemsCollected: sim.gemsCollected,
    starsCollected: sim.starsCollected,
    crystalsCollected: sim.crystalsCollected,
    relicsCollected: sim.relicsCollected,
    crashCause: sim.crashCause,
    zone1Metrics: {
      ticks: sim.zone1Ticks,
      backTicks: sim.zone1BackTicks,
      backShare: sim.zone1Ticks > 0 ? Number((sim.zone1BackTicks / sim.zone1Ticks).toFixed(4)) : 0,
      starsSpawned: sim.zone1StarsSpawned,
      starsCollected: sim.zone1StarsCollected,
    },
    missilesBaited: sim.missilesBaited,
    missileKills: sim.missileKills,
    pointerActive,
    mouseGrabbed,
    activePointerCount: activePointers.size,
    pointerGain,
    grabOffsetDx: Number((pointerTargetX - sim.turtle.x).toFixed(3)),
    grabOffsetDy: Number((pointerTargetY - sim.turtle.y).toFixed(3)),
    pendingReleaseFlush,
    pointerTargetX: Number(pointerTargetX.toFixed(2)),
    pointerTargetY: Number(pointerTargetY.toFixed(2)),
    pointerMoveEventCount,
    renderAlpha: Number(lastRenderAlpha.toFixed(3)),
    layoutMode,
    touchDeckVisible,
    settingsOpen,
    cellW: Number(cellW.toFixed(2)),
    cellH: Number(cellH.toFixed(2)),
    glyphFontSize: Number(glyphFontSize.toFixed(2)),
    dpr: Number(dpr.toFixed(3)),
    perfHudEnabled,
    phosphor: pal().id,
    crtBootComplete,
    activeCurrentKind: sim.activeCurrentKind,
    lastDriftX: Number(sim.lastDriftX.toFixed(4)),
    lastDriftY: Number(sim.lastDriftY.toFixed(4)),
    showVictoryPlaque,
    attractSfxVisible: btnAttractSfx.classList.contains('visible'),
    leaderboardGlobal,
    topScore: highScores[0] ? highScores[0].score : 0,
    audio: AudioEngine.getTelemetry(),
    fullscreen: mobileFullscreen?.getTelemetry() ?? null,
  }),
  getDiagnostics: () => ({
    client: WEB_CLIENT_TAG,
    renderer: renderBackend,
    online: typeof navigator !== 'undefined' ? navigator.onLine : true,
    lastCrash: readPersistedLastCrash(),
    events: clientDiagRing.slice(),
    pendingRuns: listPendingRuns().map((r) => ({
      runId: r.runId.slice(0, 8),
      state: r.state,
      seed: r.seed,
      score: r.score,
      depth: r.depth,
      ticks: r.ticks,
      end: r.end,
      enc: r.enc,
      attempts: r.attempts,
      offlineAgeMs: Math.max(0, Date.now() - r.playedAt),
      lastError: r.lastError ?? null,
      lastVerifier: r.lastVerifier ?? null,
    })),
  }),
};

chromeReady = true;
applyPhosphorChrome();
updateSeedChrome();
syncPauseChrome();
initBgDust();
initSkyBackdrop();
if (sim.state === STATES.PLAYING) {
  AudioEngine.setMusicMode('playing');
}
if (previewSummitMode) {
  runUsedPreview = true;
  sim.jumpNearSummit();
  showBanner('FINAL ASCENT', 'BREAK THROUGH TO THE SKY');
} else if (startDistanceParam !== null) {
  runUsedPreview = true;
  sim.jumpNearSummit(startDistanceParam);
  const zObj = pal().zones[sim.zoneIdx] || pal().zones[0];
  showBanner(
    `ZONE ${sim.zoneIdx + 1}: ${zObj.name}`,
    zObj.hint || `SEED ${activeSeed}`
  );
} else if (autoPlayEnabled) {
  showBanner('ZONE 1: MOSS GROTTO', `AUTOPILOT // ${activeSeed}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    promise.catch(() => undefined),
    new Promise<undefined>((resolve) => window.setTimeout(() => resolve(undefined), ms)),
  ]);
}

function waitForWindowLoad(): Promise<void> {
  if (document.readyState === 'complete') return Promise.resolve();
  return new Promise<void>((resolve) => {
    window.addEventListener('load', () => resolve(), { once: true });
  });
}

async function waitForBootAssets(): Promise<void> {
  // Refresh manifest & global leaderboard asynchronously in the background so slow/offline
  // networks never stall frame 1 or the CRT power-on sequence.
  void loadVerifiedSeeds();
  void fetchGlobalScores(true);
  void triggerPendingSync(true);

  // Restore any interrupted awaiting_initials run saved before tab close,
  // only if no other live tab currently holds the initials modal lock for it.
  const awaiting = listPendingRuns().find((r) => r.state === 'awaiting_initials');
  if (awaiting && !pendingHighScore && !autoPlayEnabled && !previewSummitMode && startDistanceParam === null) {
    void tryClaimInitialsLock(awaiting.runId).then((claimed) => {
      if (!claimed || pendingHighScore || activeCompletedRunId !== null) return;
      const stillAwaiting = getPendingRun(awaiting.runId);
      if (!stillAwaiting || stillAwaiting.state !== 'awaiting_initials') {
        releaseActiveInitialsLock();
        return;
      }
      activeCompletedRunId = awaiting.runId;
      activeCompletedSnapshot = null;
      window.setTimeout(() => {
        if (activeCompletedRunId === awaiting.runId && !pendingHighScore) {
          openHighScorePrompt();
        }
      }, 800);
    });
  }

  const fontsReady = document.fonts && document.fonts.ready
    ? withTimeout(document.fonts.ready, 400)
    : Promise.resolve();
  const tasks: Promise<unknown>[] = [
    withTimeout(waitForWindowLoad(), 500),
    fontsReady,
  ];
  if (autoPlayEnabled) {
    tasks.push(withTimeout(ensureSolver(), 2500));
  }
  await Promise.all(tasks);
}

function triggerCrtPowerOn(): void {
  if (crtBootComplete) return;
  crtBootComplete = true;
  syncPlayAction();
  // Re-measure with final loaded fonts/styles and paint frame 1 with real seeds & leaderboard
  resizeCanvas();
  syncSfxChrome();
  syncRenderSnapshot();
  render(1);
  lastRenderTs = performance.now();
  updatePerfHud(lastRenderTs, true);
  crtHousing.classList.remove('booting');
  crtScreen.classList.remove('crt-booting');
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reducedMotion) {
    schedulePipelineDrain();
    return;
  }
  // Force style flush so the beam animation starts cleanly from 0% on the first painted frame
  void crtScreen.offsetWidth;
  crtPowerOnActive = true;
  crtScreen.classList.add('power-on');
  let cleanedUp = false;
  let fallbackTimerId = 0;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    crtPowerOnActive = false;
    if (finishCrtPowerOnFn === cleanup) finishCrtPowerOnFn = null;
    if (fallbackTimerId) {
      window.clearTimeout(fallbackTimerId);
      fallbackTimerId = 0;
    }
    canvas.removeEventListener('animationend', cleanup);
    crtScreen.classList.remove('power-on');
    canvasRect = getCanvasBounds();
    rectsDirty = false;
    markRenderDirty();
    schedulePipelineDrain();
  };
  finishCrtPowerOnFn = cleanup;
  canvas.addEventListener('animationend', cleanup, { once: true });
  fallbackTimerId = window.setTimeout(cleanup, 820);
}

void waitForBootAssets().finally(() => {
  try {
    triggerCrtPowerOn();
  } finally {
    lastTs = 0;
    accumulator = FIXED_DT;
    clockResidual = 0;
    requestAnimationFrame(frame);
  }
});
