import './styles.css';
import {
  COLS,
  ROWS,
  PLAY_TOP,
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
import type { HumanAutopilot } from './solver.ts';
import { PHOSPHOR_MODES } from './palettes.ts';
import { createAudioEngine } from './audio.ts';
import {
  loadLocalHighScores,
  saveLocalHighScores,
  fetchGlobalScores as fetchGlobalScoresApi,
  postGlobalScore as postGlobalScoreApi,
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
import type {
  GameState,
  HighScoreEntry,
  LayoutMode,
  PhosphorPalette,
  SeedManifest,
  SimInput,
  TouchMode,
} from './types.ts';

const AudioEngine = createAudioEngine();

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM element #${id}`);
  return el as T;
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
const perfHudEnabled = initialParams.get('perf') === '1' || initialParams.get('perf') === 'true';
const PERF_HUD_INTERVAL_MS = 250; // ~4 Hz
let perfHudEl: HTMLDivElement | null = null;
let perfHudLastUpdateTs = 0;
let perfHudLastText = '';
if (perfHudEnabled) {
  perfHudEl = document.createElement('div');
  perfHudEl.id = 'perfHud';
  perfHudEl.className = 'perf-hud';
  perfHudEl.setAttribute('aria-hidden', 'true');
  document.body.appendChild(perfHudEl);
}

let ctx2d: CanvasRenderingContext2D | null = null;
let renderBackend: 'webgl2' | 'canvas2d' = 'canvas2d';
let renderer: CrtRenderer;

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
      clearAllInputs();
      if (sim.state === STATES.PLAYING && !autoPlayEnabled) {
        sim.state = STATES.PAUSED;
        syncPauseChrome();
        syncWakeLock(false);
      }
    });
    canvas.addEventListener('webglcontextrestored', () => {
      const rebuilt = createWebGLRenderer(canvas, activeGl);
      if (rebuilt) {
        renderer = rebuilt;
        renderBackend = 'webgl2';
        crtScreen.classList.add('webgl-crt');
        resizeCanvas();
      } else {
        // Cannot acquire 2D context on a GL-bound canvas; swap the DOM node cleanly
        attachCanvas2D(true);
        resizeCanvas();
      }
    });
  } else {
    // If WebGL2 context acquisition succeeded but shader/resource init returned null,
    // HTML Canvas locks context type per element — replace <canvas> before requesting 2D.
    attachCanvas2D(Boolean(gl));
  }
}
const seedLabelEl = byId<HTMLSpanElement>('seedLabel');
const btnSeed = byId<HTMLButtonElement>('btnSeed');
const btnAuto = byId<HTMLButtonElement>('btnAuto');
const btnPhosphor = byId<HTMLButtonElement>('btnPhosphor');
const btnSfx = byId<HTMLButtonElement>('btnSfx');
const btnScan = byId<HTMLButtonElement>('btnScan');
const btnPause = byId<HTMLButtonElement>('btnPause');
const btnTouchMode = byId<HTMLButtonElement>('btnTouchMode');
const btnSens = byId<HTMLButtonElement>('btnSens');
const btnFullscreen = byId<HTMLButtonElement>('btnFullscreen');
const btnQuickPause = byId<HTMLButtonElement>('btnQuickPause');
const btnSettings = byId<HTMLButtonElement>('btnSettings');
const touchDeck = byId<HTMLDivElement>('touchDeck');
const touchDeckHint = byId<HTMLDivElement>('touchDeckHint');
const touchDeckAnchor = byId<HTMLDivElement>('touchDeckAnchor');
const touchDeckPuck = byId<HTMLDivElement>('touchDeckPuck');
const settingsOverlay = byId<HTMLDivElement>('settingsOverlay');
const btnMobSeed = byId<HTMLButtonElement>('btnMobSeed');
const btnMobAuto = byId<HTMLButtonElement>('btnMobAuto');
const btnMobPhosphor = byId<HTMLButtonElement>('btnMobPhosphor');
const btnMobSfx = byId<HTMLButtonElement>('btnMobSfx');
const btnMobScan = byId<HTMLButtonElement>('btnMobScan');
const btnMobTouchMode = byId<HTMLButtonElement>('btnMobTouchMode');
const btnMobSens = byId<HTMLButtonElement>('btnMobSens');
const btnMobGuide = byId<HTMLButtonElement>('btnMobGuide');
const btnMobFullscreen = byId<HTMLButtonElement>('btnMobFullscreen');
const btnMobClose = byId<HTMLButtonElement>('btnMobClose');
const initialsOverlay = byId<HTMLDivElement>('initialsOverlay');
const initialsInput = byId<HTMLInputElement>('initialsInput');
const initialsSave = byId<HTMLButtonElement>('initialsSave');

interface PointerRecord { clientX: number; clientY: number; pointerType: string; }
interface AnchorPointerOptions { skipRectRefresh?: boolean; waitForDrag?: boolean; }
type WebkitDocument = Document & {
  webkitFullscreenEnabled?: boolean;
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void>;
};
type WebkitElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void>;
};
declare global {
  interface Window {
    __TERRAPIN__?: {
      variant: 'v3';
      getState: () => Record<string, unknown>;
      setSeed: (s: string) => void;
      setTouchMode: (m: string) => void;
      setTouchSens: (val: number | string) => void;
      setAutoPlay: (on: boolean) => void;
      jumpToSummit: (dist?: number) => void;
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
let touchDeckVisible = false;
let canvasRect: DOMRect | null = null;
let touchDeckRect: DOMRect | null = null;
let crtEffectsOn = true;
let userToggledScan = false;
let perfWatchdogStage: 0 | 1 | 2 = 0;
let perfWatchdogTripped = false;
let watchdogCrtShed = false;
let watchdogDprStepped = false;
let watchdogDprCap = Infinity;

const IDLE_RENDER_INTERVAL_MS = 1000 / 15; // ~15 Hz render throttle while PAUSED / GAMEOVER
let renderDirty = true;
let lastRenderTs = 0;
let lastRenderedState: GameState | null = null;
function markRenderDirty(): void {
  renderDirty = true;
}

// Touch & UX preferences persisted locally
const TOUCH_SENS_PRESETS = [0.85, 1.0, 1.15, 1.3, 1.5];
let touchSensIdx = 1; // default 1.0x locked-anchor gain on phones (1.05x comfort boost on wide tablets)
let touchMode: TouchMode = 'relative'; // 'relative' (locked-anchor drag) | 'offset' (Sky Force offset-follow)
let touchGuideOn = true;
let hasSeenTouch = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || ('ontouchstart' in window && navigator.maxTouchPoints > 0);
try {
  const rawSens = localStorage.getItem('terrapin_touch_sens_v3');
  if (rawSens !== null) {
    const savedSens = Number(rawSens);
    if (Number.isInteger(savedSens) && savedSens >= 0 && savedSens < TOUCH_SENS_PRESETS.length) {
      touchSensIdx = savedSens;
    }
  }
  const savedMode = localStorage.getItem('terrapin_touch_mode');
  if (savedMode === 'relative' || savedMode === 'offset') {
    touchMode = savedMode;
  }
  const savedGuide = localStorage.getItem('terrapin_touch_guide');
  if (savedGuide === '0') touchGuideOn = false;
} catch {
  // ignore storage errors
}

const webkitDoc = document as WebkitDocument;
const fullscreenSupported = Boolean(
  document.fullscreenEnabled || webkitDoc.webkitFullscreenEnabled,
) && !(/iPhone|iPod/i.test(navigator.userAgent));

if (fullscreenSupported) {
  btnFullscreen.classList.remove('hidden-cap');
  btnMobFullscreen.classList.remove('hidden-cap');
}
if (hasSeenTouch) {
  btnTouchMode.classList.remove('hidden-cap');
  btnSens.classList.remove('hidden-cap');
}

let wakeLockSentinel: WakeLockSentinel | null = null;
async function syncWakeLock(shouldHold: boolean): Promise<void> {
  if (!('wakeLock' in navigator) || !navigator.wakeLock) return;
  try {
    if (shouldHold && !document.hidden) {
      if (!wakeLockSentinel) {
        wakeLockSentinel = await navigator.wakeLock.request('screen');
        wakeLockSentinel.addEventListener('release', () => { wakeLockSentinel = null; });
      }
    } else if (wakeLockSentinel) {
      const s = wakeLockSentinel;
      wakeLockSentinel = null;
      await s.release();
    }
  } catch {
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

function updateTouchPrefsChrome() {
  const isOffset = touchMode === 'offset';
  const modeHtml = `<span class="dot" aria-hidden="true"></span>STEER: ${isOffset ? 'OFFSET' : 'REL'}`;
  btnTouchMode.innerHTML = modeHtml;
  btnMobTouchMode.innerHTML = modeHtml;
  const sensVal = TOUCH_SENS_PRESETS[touchSensIdx];
  const sensText = isOffset ? 'SENS: 1:1' : `SENS: ${sensVal.toFixed(sensVal % 1 === 0 ? 1 : 2)}x`;
  const sensHtml = `<span class="dot" aria-hidden="true"></span>${sensText}`;
  btnSens.innerHTML = sensHtml;
  btnMobSens.innerHTML = sensHtml;
  btnSens.classList.toggle('off', isOffset);
  btnMobSens.classList.toggle('off', isOffset);
  btnMobGuide.innerHTML = `<span class="dot" aria-hidden="true"></span>GUIDE: ${touchGuideOn ? 'ON' : 'OFF'}`;
  btnMobGuide.classList.toggle('off', !touchGuideOn);
  btnMobGuide.setAttribute('aria-pressed', String(touchGuideOn));
  if (touchDeckHint) {
    touchDeckHint.textContent = isOffset ? 'STEER PAD' : 'DRAG TO STEER';
  }
  if (hasSeenTouch) {
    btnTouchMode.classList.remove('hidden-cap');
    btnSens.classList.remove('hidden-cap');
  }
  markRenderDirty();
}

function getViewportSize() {
  const vv = window.visualViewport;
  if (vv && document.activeElement !== initialsInput) {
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
  // Avoid collapsing canvas when mobile virtual keyboard pops up for high-score initials
  if (document.activeElement === initialsInput) return;

  const { vw, vh } = getViewportSize();
  const prevLayoutMode = layoutMode;
  const prevVw = lastViewportW;
  lastViewportW = vw;
  const isCoarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const isShortLandscape = (vh < 635 || (isCoarse && vh <= 670)) && vw > vh * 1.15;
  const isCompactPortrait = vw < 680 && !isShortLandscape;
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

  const chromeX = wrapPadX + housingPadX + wellPadX + 2;
  const chromeY = wrapPadY + housingPadY + wellPadY + 2;

  let availW = Math.max(200, vw - chromeX);
  let availH = Math.max(180, vh - chromeY);
  let targetRatio = 0.605; // authentic CRT monospace cell width / height
  touchDeckVisible = false;

  if (layoutMode === 'portrait') {
    const topH = Math.max(46, crtTopBar.getBoundingClientRect().height || 48);
    availH = Math.max(180, vh - chromeY - topH);
    // Slightly taller VGA-style monospace ratio (9:16 = 0.5625) maximizes glyph size on narrow phones
    targetRatio = vw <= 430 ? 0.565 : 0.585;

    const fullWidthCellW = availW / COLS;
    const fullWidthCanvasH = (fullWidthCellW / targetRatio) * ROWS;
    const remainingH = availH - fullWidthCanvasH;

    if (remainingH >= 54) {
      // Tall modern phone (incl. iPhone Duo outer portrait SVH): natural leftover space below
      // full-width CRT becomes an unobstructed thumb rest without shrinking the CRT canvas.
      touchDeckVisible = true;
      const deckReserve = Math.min(220, Math.max(50, remainingH - 6));
      availH = Math.max(fullWidthCanvasH, availH - deckReserve);
    }
    touchDeck.classList.toggle('visible', touchDeckVisible);
  } else if (layoutMode === 'landscape') {
    touchDeck.classList.remove('visible');
    const railGap = 12;
    const railMin = Math.min(130, Math.max(82, Math.floor(vw * 0.145)));
    availW = Math.max(180, vw - chromeX - railMin * 2 - railGap);
    availH = Math.max(160, vh - chromeY);
    targetRatio = 0.605;
  } else {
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

  // Apply provisional CSS dimensions so desktop/tablet controls wrap can be measured before buffer/DPR sizing
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';

  // Keep bezel width snug around CRT glass on desktop/tablet (eliminates dead black side gutters)
  if (layoutMode === 'desktop' || layoutMode === 'tablet') {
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
  let nextDpr: number;
  if (cssW <= 480) {
    nextDpr = Math.min(rawDpr, 2.5);
  } else if (cssW * cssH > 1_800_000) {
    nextDpr = Math.min(rawDpr, 1.5);
  } else {
    nextDpr = Math.min(rawDpr, 2);
  }
  dpr = Math.min(nextDpr, watchdogDprCap);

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

  // Proportional CRT glow & scanline pitch (computed after any desktop second shrink)
  glowScale = Math.max(0.32, Math.min(2.2, cellH / 19));
  const scanPitch = cellH < 12 ? 2 : (cellH > 32 ? 6 : 4);
  const scanAlpha = cellH < 12 ? 0.16 : 0.26;
  document.documentElement.style.setProperty('--scan-pitch', `${scanPitch}px`);
  document.documentElement.style.setProperty('--scan-alpha', String(scanAlpha));

  canvasRect = getCanvasBounds();
  touchDeckRect = touchDeckVisible ? touchDeck.getBoundingClientRect() : null;
  if (chromeReady) updateSeedChrome();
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

window.addEventListener('resize', scheduleDebouncedResize);
window.addEventListener('orientationchange', () => {
  scheduleImmediateResize();
  window.setTimeout(scheduleImmediateResize, 180);
});
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', scheduleDebouncedResize);
}
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(scheduleDebouncedResize).observe(cabinetWrap);
}
document.addEventListener('fullscreenchange', scheduleImmediateResize);
resizeCanvas();


// =========================================================================
// VERIFIED SEED BANK + URL QUERY SUPPORT (?seed=...&autoplay=1&perf=1)
// =========================================================================
const urlParams = initialParams;
let verifiedSeeds = [
  'TERRAPIN-07', 'TERRAPIN-04', 'TERRAPIN-05', 'TERRAPIN-08',
  'TERRAPIN-09', 'TERRAPIN-12', 'TERRAPIN-14', 'TERRAPIN-15',
  'TERRAPIN-21', 'TERRAPIN-26', 'TERRAPIN-28', 'TERRAPIN-30',
  'TERRAPIN-34', 'TERRAPIN-35',
];
let seedIdx = 0;
let activeSeed = urlParams.get('seed')
  ? normalizeSeedLabel(urlParams.get('seed'))
  : verifiedSeeds[0];
let autoPlayEnabled = urlParams.get('autoplay') === '1' || urlParams.get('autoplay') === 'true';
let previewSummitMode = urlParams.get('preview') === 'summit' || urlParams.get('sky') === '1';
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

async function loadVerifiedSeeds() {
  if (!window.location.protocol.startsWith('http')) return;
  try {
    const res = await fetch('./seeds.json', { cache: 'no-store' });
    if (!res.ok) return;
    const data = (await res.json()) as SeedManifest;
    if (Array.isArray(data.seeds) && data.seeds.length > 0) {
      verifiedSeeds = data.seeds.map((s) => (typeof s === 'string' ? s : s.id));
      if (!urlParams.get('seed')) {
        activeSeed = verifiedSeeds[0];
        seedIdx = 0;
        if (sim.state === STATES.ATTRACT) {
          resetGame(STATES.ATTRACT, activeSeed);
        }
        updateSeedChrome();
      }
    }
  } catch (_) {
    // Keep built-in fallback list
  }
}


let highScores: HighScoreEntry[] = loadLocalHighScores();
let leaderboardGlobal = false;

async function fetchGlobalScores(): Promise<void> {
  const result = await fetchGlobalScoresApi();
  if (result) {
    highScores = result.scores;
    leaderboardGlobal = result.global;
    markRenderDirty();
  }
}

async function postGlobalScore(entry: HighScoreEntry): Promise<void> {
  const result = await postGlobalScoreApi(entry);
  if (result) {
    highScores = result.scores;
    leaderboardGlobal = result.global;
    markRenderDirty();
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
let pendingHighScore = false;
let pendingVictoryPromptTimer = 0;
let runUsedPreview = false;
let runUsedAutoPlay = autoPlayEnabled;
let showVictoryPlaque = false;
let hoveredVictoryBtn: VictoryAction | null = null;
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
      y: Math.random() * PLAY_ROWS,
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
      y: Math.random() * PLAY_ROWS,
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

function syncPauseChrome(): void {
  const paused = sim.state === STATES.PAUSED;
  btnPause.classList.toggle('off', paused);
  btnPause.setAttribute('aria-pressed', String(paused));
  btnQuickPause.textContent = paused ? '▶' : '||';
  btnQuickPause.classList.toggle('active-state', paused);
  btnQuickPause.setAttribute('aria-pressed', String(paused));
  touchDeck.classList.toggle('flying', sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY);
  markRenderDirty();
}

function readSavedInitials(): string {
  try {
    return (localStorage.getItem('terrapin_last_initials') || 'AAA').slice(0, 3);
  } catch {
    return 'AAA';
  }
}

function openHighScorePrompt(): void {
  if (pendingHighScore) return;
  pendingVictoryPromptTimer = 0;
  pendingHighScore = true;
  initialsOverlay.classList.add('active');
  initialsInput.value = readSavedInitials();
  markRenderDirty();
  setTimeout(() => {
    initialsInput.focus();
    initialsInput.select();
  }, 50);
}

function resetGame(targetState: GameState, seedOverride = activeSeed): void {
  activeSeed = normalizeSeedLabel(seedOverride);
  sim.reset(targetState, activeSeed);
  solver?.reset();
  hasUnsteppedPointerMove = false;
  pendingReleaseFlush = false;
  grabTurtleX = sim.turtle.x;
  grabTurtleY = sim.turtle.y;
  pointerTargetX = sim.turtle.x;
  pointerTargetY = sim.turtle.y;
  offsetArmed = false;
  offsetEaseX = 0;
  offsetEaseY = 0;
  renderer.resetVisualState();
  syncRenderSnapshot();
  shakeTimer = 0;
  shakeAmp = 0;
  flashTimer = 0;
  bannerTimer = 0;
  pendingHighScore = false;
  pendingVictoryPromptTimer = 0;
  runUsedPreview = false;
  runUsedAutoPlay = autoPlayEnabled;
  gameOverEnteredAt = 0;
  showVictoryPlaque = false;
  hoveredVictoryBtn = null;
  initialsOverlay.classList.remove('active');
  particles = [];
  particleEvictCursor = 0;
  floatTexts = [];
  trailTimer = 0;
  initBgDust();
  initSkyBackdrop();
  updateSeedChrome();
  syncPauseChrome();
  syncWakeLock(targetState === STATES.PLAYING || targetState === STATES.FREE_SKY);

  if (targetState === STATES.PLAYING) {
    showBanner('ZONE 1: MOSS GROTTO', `SEED ${activeSeed}`);
    if (!autoPlayEnabled) AudioEngine.start();
    fetchGlobalScores();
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

function consumeSimEvents(): void {
  const events = sim.drainEvents();
  const p = pal();
  const powerupColors: Record<string, string> = {
    SHIELD: p.shield,
    MAGNET: p.magnet,
    TURBO: p.turbo,
    CHRONO: p.chrono,
    DOUBLE: p.double,
  };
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
      spawnParticles(ex, ey, 14, (ev.powerup && powerupColors[ev.powerup]) || p.accent, ['*', '+', '!'], 12);
    } else if (ev.type === 'POWERUP_END') {
      AudioEngine.powerupEnd(ev.powerup ?? '');
      spawnParticles(ex, ey, 6, (ev.powerup && powerupColors[ev.powerup]) || p.hudDim, ['.', ':', '-'], 6);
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
      const loopCount = ev.loopCount ?? 1;
      const zObj = p.zones[zIdx] || p.zones[0];
      if (ev.isFinale || zIdx === FINALE_ZONE_IDX) {
        showBanner(`FINAL BREACH: ${zObj.name}`, zObj.hint || '420m TO BIG SKY');
        triggerFlash(p.star, 0.22);
      } else {
        const tag = loopCount > 1 ? `LOOP ${loopCount} // ` : '';
        const sub = loopCount === 1 && zObj.hint ? zObj.hint : 'SPEED INCREASED';
        showBanner(`${tag}ZONE ${zIdx + 1}: ${zObj.name}`, sub);
        triggerFlash(zObj.wallEdge, 0.16);
      }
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
        const scoreVal = ev.score ?? 0;
        const minTop = highScores.length < 5 ? 0 : highScores[highScores.length - 1].score;
        if (scoreVal > minTop && scoreVal > 0) {
          pendingVictoryPromptTimer = 2.8;
        }
      }
    } else if (ev.type === 'CRASH') {
      triggerShake(10, 0.55);
      triggerFlash(p.hazard, 0.25);
      AudioEngine.crash();
      haptic([36, 30, 54]);
      spawnParticles(ex, ey, 44, p.hazard, ['#', '@', '%', '*', 'X', '+', '.'], 18);
      spawnParticles(ex, ey, 24, p.turtleShell, ['[', ']', '#', '/', '\\', 'o'], 14);
      spawnParticles(ex, ey, 18, p.star, ['*', '+', '.'], 22);
    } else if (ev.type === 'GAMEOVER') {
      gameOverEnteredAt = performance.now();
      syncWakeLock(false);
      syncPauseChrome();
      // Never submit AI-assisted or preview-jump runs to the human leaderboard
      if (!runUsedAutoPlay && !autoPlayEnabled && !runUsedPreview) {
        const scoreVal = ev.score ?? 0;
        const minTop = highScores.length < 5 ? 0 : highScores[highScores.length - 1].score;
        if (scoreVal > minTop && scoreVal > 0) {
          openHighScorePrompt();
        }
      }
    }
  }
}

// =========================================================================
// INPUT STATE — KEYBOARD + PERSISTENT LOCKED-ANCHOR POINTER/TOUCH STEERING
// =========================================================================
const keys = { left: false, right: false, up: false, down: false };

// Unified full-surface touch/pointer steering:
// - 'relative' (default): grabbing anywhere locks the spatial offset between cursor/thumb
//   and turtle (grabTurtle + (currPointer - grabPointer)). The locked target never decays or
//   discards fast drag travel (zero regrabs); the turtle pursues it at the pointer slew limits
//   (320 cols/s X, 220 rows/s Y) subject to environmental current/drift, and only playfield-edge
//   clamping slides the anchor so reversing away from a wall responds on pixel 1.
// - 'offset' (optional, Sky Force model): when touching on the canvas, the turtle pursues
//   directly above the fingertip (with bottom-edge lift taper and safe touchdown ease
//   so tapping to start never dashes into a wall); touching the bottom thumb deck or side
//   rails automatically uses locked relative drag so full vertical range always works.
// Multi-touch relay: planting a second thumb and lifting the first transfers steering cleanly.
const activePointers = new Map<number, PointerRecord>();
let activePointerId: number | null = null;
let pointerActive = false;
let pendingReleaseFlush = false;
let hasUnsteppedPointerMove = false;
let lastPointerType = 'mouse';
let activeGestureMode: TouchMode = 'relative'; // effective mode for the current gesture
let lastRawClientX = 0;
let lastRawClientY = 0;
let grabPointerX = 0;
let grabPointerY = 0;
let grabTurtleX = COLS / 2;
let grabTurtleY = PLAY_ROWS - 6.5;
let pointerTargetX = COLS / 2;
let pointerTargetY = PLAY_ROWS - 6.5;
let pointerGain = 1.0;

// Offset-follow safety & smooth arrival state
let offsetArmed = false;
let offsetEaseX = 0;
let offsetEaseY = 0;
let offsetDownClientX = 0;
let offsetDownClientY = 0;

// Visual touch feedback state (purely cosmetic, flushed once per rAF in render())
let touchAnchorClientX = 0;
let touchAnchorClientY = 0;
let touchCurrClientX = 0;
let touchCurrClientY = 0;
let touchVisualAlpha = 0;
let deckPuckShouldShow = false;
let deckPuckLastActive = false;
let deckPuckLastKey = '';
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

function getPlayBounds() {
  const isSky = sim.state === STATES.FREE_SKY;
  return {
    minX: isSky ? TURTLE_MIN_X + 0.5 : TURTLE_MIN_X,
    maxX: isSky ? TURTLE_MAX_X - 0.5 : TURTLE_MAX_X,
    minY: isSky ? SKY_MIN_Y : TURTLE_MIN_Y,
    maxY: isSky ? SKY_MAX_Y : TURTLE_MAX_Y,
  };
}

function getEffectivePointerGain(pointerType: string): number {
  if (pointerType !== 'touch') return 1.0;
  const base = TOUCH_SENS_PRESETS[touchSensIdx] || 1.0;
  // Gentle 1.05x comfort boost only on wide tablets so default phone sensitivity is true 1.0x
  const tabletBoost = (layoutMode === 'tablet' && canvasCssW >= 700) ? 1.05 : 1.0;
  return Number((base * tabletBoost).toFixed(3));
}

function getCanvasBounds(): DOMRect {
  return crtScreen.classList.contains('power-on')
    ? crtScreen.getBoundingClientRect()
    : canvas.getBoundingClientRect();
}

function clientToGrid(clientX: number, clientY: number): { cx: number; cy: number } {
  const rect = canvasRect && canvasRect.width > 0 ? canvasRect : getCanvasBounds();
  return {
    cx: ((clientX - rect.left) / Math.max(1, rect.width)) * COLS,
    cy: ((clientY - rect.top) / Math.max(1, rect.height)) * ROWS - PLAY_TOP,
  };
}

function isPointInsideCanvas(clientX: number, clientY: number): boolean {
  const rect = canvasRect && canvasRect.width > 0 ? canvasRect : getCanvasBounds();
  return clientX >= rect.left && clientX <= rect.right &&
         clientY >= rect.top && clientY <= rect.bottom;
}

function computeOffsetTarget(clientX: number, clientY: number): { tx: number; ty: number } {
  const { cx, cy } = clientToGrid(clientX, clientY);
  const { minX, maxX, minY, maxY } = getPlayBounds();
  // Base vertical lift ~58-74px above fingertip, smoothly tapered in the bottom 25% of canvas
  // so bottom rows remain reachable even in landscape or on compact phones without a deck.
  const baseLiftPx = Math.max(54, Math.min(76, canvasCssH * 0.145));
  const baseLiftRows = Math.max(3.2, Math.min(5.2, baseLiftPx / Math.max(1, cellH)));
  const bottomFrac = Math.max(0, Math.min(1, (cy - PLAY_ROWS * 0.72) / (PLAY_ROWS * 0.28)));
  const liftRows = baseLiftRows * (1 - bottomFrac * 0.58);
  return {
    tx: Math.max(minX, Math.min(maxX, cx)),
    ty: Math.max(minY, Math.min(maxY, cy - liftRows)),
  };
}

// Zero-reflow deck puck renderer: reads ONLY cached touchDeckRect, called once per rAF inside render()
function flushDeckPuckVisual(): void {
  const dr = touchDeckRect;
  const show = deckPuckShouldShow && touchDeckVisible && touchGuideOn && lastPointerType === 'touch' && dr !== null;
  if (!show || !dr) {
    if (deckPuckLastActive) {
      touchDeckPuck.classList.remove('active');
      touchDeckAnchor.classList.remove('active');
      deckPuckLastActive = false;
      deckPuckLastKey = '';
    }
    return;
  }
  const inDeck = touchCurrClientY >= dr.top - 10 && touchCurrClientY <= dr.bottom + 10 &&
                 touchCurrClientX >= dr.left - 10 && touchCurrClientX <= dr.right + 10;
  if (!inDeck) {
    if (deckPuckLastActive) {
      touchDeckPuck.classList.remove('active');
      touchDeckAnchor.classList.remove('active');
      deckPuckLastActive = false;
      deckPuckLastKey = '';
    }
    return;
  }
  const ax = Math.max(8, Math.min(dr.width - 8, touchAnchorClientX - dr.left));
  const ay = Math.max(8, Math.min(dr.height - 8, touchAnchorClientY - dr.top));
  const px = Math.max(12, Math.min(dr.width - 12, touchCurrClientX - dr.left));
  const py = Math.max(12, Math.min(dr.height - 12, touchCurrClientY - dr.top));
  const key = `${ax.toFixed(1)},${ay.toFixed(1)},${px.toFixed(1)},${py.toFixed(1)}`;
  if (key !== deckPuckLastKey) {
    touchDeckAnchor.style.transform = `translate3d(${ax.toFixed(1)}px, ${ay.toFixed(1)}px, 0)`;
    touchDeckPuck.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;
    deckPuckLastKey = key;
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
  // Only measure rects on fresh discrete touchdown, never during mid-flight re-anchors
  if (!opts.skipRectRefresh) {
    canvasRect = getCanvasBounds();
    touchDeckRect = touchDeckVisible ? touchDeck.getBoundingClientRect() : null;
  }
  lastPointerType = pointerType || 'mouse';
  pointerGain = getEffectivePointerGain(lastPointerType);
  pendingReleaseFlush = false;
  hasUnsteppedPointerMove = false;
  lastRawClientX = clientX;
  lastRawClientY = clientY;
  grabPointerX = clientX;
  grabPointerY = clientY;
  grabTurtleX = sim.turtle.x;
  grabTurtleY = sim.turtle.y;
  touchAnchorClientX = clientX;
  touchAnchorClientY = clientY;
  touchCurrClientX = clientX;
  touchCurrClientY = clientY;

  // Offset follow applies ONLY when touching inside the playable canvas; touching the
  // thumb deck or landscape rails always steers relatively for full vertical range.
  const wantsOffset = lastPointerType === 'touch' && touchMode === 'offset' && isPointInsideCanvas(clientX, clientY);
  activeGestureMode = wantsOffset ? 'offset' : 'relative';

  if (wantsOffset) {
    const { tx, ty } = computeOffsetTarget(clientX, clientY);
    offsetEaseX = sim.turtle.x - tx;
    offsetEaseY = sim.turtle.y - ty;
    offsetDownClientX = clientX;
    offsetDownClientY = clientY;
    // On start/resume taps, wait for deliberate drag (>= 4px) before pulling toward finger
    // so edge-tapping to start never dashes the turtle into a cavern wall.
    offsetArmed = !opts.waitForDrag;
    pointerTargetX = sim.turtle.x;
    pointerTargetY = sim.turtle.y;
  } else {
    offsetArmed = false;
    offsetEaseX = 0;
    offsetEaseY = 0;
    pointerTargetX = sim.turtle.x;
    pointerTargetY = sim.turtle.y;
  }

  if (lastPointerType === 'touch') {
    hasSeenTouch = true;
    btnTouchMode.classList.remove('hidden-cap');
    btnSens.classList.remove('hidden-cap');
    touchVisualAlpha = 1.0;
  }
  updateDeckPuckVisual(true);
}

function syncLockedRelativeTarget(): void {
  const { minX, maxX, minY, maxY } = getPlayBounds();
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

function reanchorActivePointerToTurtle(): void {
  if (!pointerActive || activePointerId === null) return;
  const rec = activePointers.get(activePointerId);
  if (!rec) return;
  anchorRelativePointer(rec.clientX, rec.clientY, rec.pointerType, { skipRectRefresh: true });
}

function updateRelativePointer(clientX: number, clientY: number): void {
  const isTouch = lastPointerType === 'touch';
  lastRawClientX = clientX;
  lastRawClientY = clientY;
  touchCurrClientX = clientX;
  touchCurrClientY = clientY;
  hasUnsteppedPointerMove = true;

  const { minX, maxX, minY, maxY } = getPlayBounds();

  if (isTouch && activeGestureMode === 'offset') {
    if (!offsetArmed) {
      if (Math.hypot(clientX - offsetDownClientX, clientY - offsetDownClientY) >= 4) {
        offsetArmed = true;
        const { tx, ty } = computeOffsetTarget(clientX, clientY);
        offsetEaseX = sim.turtle.x - tx;
        offsetEaseY = sim.turtle.y - ty;
      }
    }
    if (offsetArmed) {
      const { tx, ty } = computeOffsetTarget(clientX, clientY);
      pointerTargetX = Math.max(minX, Math.min(maxX, tx + offsetEaseX));
      pointerTargetY = Math.max(minY, Math.min(maxY, ty + offsetEaseY));
    }
  } else {
    syncLockedRelativeTarget();
  }

  if (isTouch) {
    touchVisualAlpha = 1.0;
  }
  updateDeckPuckVisual(true);
}

function advanceOffsetEase(dt: number): void {
  if (!pointerActive || lastPointerType !== 'touch' || activeGestureMode !== 'offset' || !offsetArmed) return;
  // Smooth ~180ms arrival ease from touchdown offset to fingertip+lift
  const decay = Math.exp(-16 * dt);
  offsetEaseX *= decay;
  offsetEaseY *= decay;
  if (Math.abs(offsetEaseX) < 0.02) offsetEaseX = 0;
  if (Math.abs(offsetEaseY) < 0.02) offsetEaseY = 0;
  const { minX, maxX, minY, maxY } = getPlayBounds();
  const { tx, ty } = computeOffsetTarget(lastRawClientX, lastRawClientY);
  pointerTargetX = Math.max(minX, Math.min(maxX, tx + offsetEaseX));
  pointerTargetY = Math.max(minY, Math.min(maxY, ty + offsetEaseY));
}

function reconcilePendingPointerAfterStep(): void {
  if (!pointerActive) return;
  hasUnsteppedPointerMove = false;

  if (pendingReleaseFlush) {
    pendingReleaseFlush = false;
    pointerActive = false;
    activePointerId = null;
    offsetArmed = false;
    updateDeckPuckVisual(false);
  }
}

function clearAllInputs(): void {
  keys.left = false;
  keys.right = false;
  keys.up = false;
  keys.down = false;
  activePointers.clear();
  activePointerId = null;
  pointerActive = false;
  pendingReleaseFlush = false;
  hasUnsteppedPointerMove = false;
  offsetArmed = false;
  offsetEaseX = 0;
  offsetEaseY = 0;
  updateDeckPuckVisual(false);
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
  const isOffsetGesture = pointerActive && lastPointerType === 'touch' && activeGestureMode === 'offset';
  if (pointerActive && !isOffsetGesture) {
    syncLockedRelativeTarget();
  }
  simInputScratch.left = keys.left;
  simInputScratch.right = keys.right;
  simInputScratch.up = keys.up;
  simInputScratch.down = keys.down;
  simInputScratch.pointerActive = isOffsetGesture ? offsetArmed : pointerActive;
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
      if (d.y >= PLAY_ROWS) {
        d.y -= PLAY_ROWS;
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
  crtEffectsOn,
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
  pendingHighScore,
  highScores,
  leaderboardGlobal,
  hasSeenTouch,
  layoutMode,
  touchMode,
  touchGuideOn,
  touchVisualAlpha,
  lastPointerType,
  activeGestureMode,
  pointerActive,
  offsetArmed,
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
  frameStateScratch.crtEffectsOn = crtEffectsOn;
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
  frameStateScratch.pendingHighScore = pendingHighScore;
  frameStateScratch.highScores = highScores;
  frameStateScratch.leaderboardGlobal = leaderboardGlobal;
  frameStateScratch.hasSeenTouch = hasSeenTouch;
  frameStateScratch.layoutMode = layoutMode;
  frameStateScratch.touchMode = touchMode;
  frameStateScratch.touchGuideOn = touchGuideOn;
  frameStateScratch.touchVisualAlpha = touchVisualAlpha;
  frameStateScratch.lastPointerType = lastPointerType;
  frameStateScratch.activeGestureMode = activeGestureMode;
  frameStateScratch.pointerActive = pointerActive;
  frameStateScratch.offsetArmed = offsetArmed;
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
  return renderer.hitTestVictoryButton(sim, showVictoryPlaque, hasSeenTouch, clientX, clientY);
}

// =========================================================================
// HIGH SCORE INITIALS SUBMISSION
// =========================================================================
function submitInitials() {
  if (!pendingHighScore) return;
  const raw = (initialsInput.value || 'AAA').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const clean = (raw + 'AAA').slice(0, 3);
  try { localStorage.setItem('terrapin_last_initials', clean); } catch (_) {}

  const entry = {
    name: clean,
    score: Math.floor(sim.score),
    depth: Math.floor(sim.distance),
    seed: activeSeed,
  };

  highScores.push(entry);
  highScores.sort((a, b) => b.score - a.score);
  highScores = highScores.slice(0, 5);
  saveLocalHighScores(highScores);

  pendingHighScore = false;
  initialsOverlay.classList.remove('active');
  initialsInput.blur();
  markRenderDirty();

  postGlobalScore(entry);
}

function cancelInitials(): void {
  if (!pendingHighScore) return;
  pendingHighScore = false;
  initialsOverlay.classList.remove('active');
  initialsInput.blur();
  markRenderDirty();
}

initialsSave.addEventListener('click', (e) => {
  e.stopPropagation();
  submitInitials();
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
  clearAllInputs();
  if (sim.state === STATES.PLAYING) {
    sim.state = STATES.PAUSED;
    pausedBySettings = true;
    syncPauseChrome();
    syncWakeLock(false);
  } else {
    pausedBySettings = false;
  }
  btnMobClose.textContent = (sim.state === STATES.PAUSED) ? '[ RESUME FLIGHT ]' : '[ CLOSE MENU ]';
  settingsOverlay.classList.add('active');
  btnSettings.setAttribute('aria-expanded', 'true');
  markRenderDirty();
  btnMobClose.focus();
}

function closeSettings() {
  if (!settingsOpen) return;
  settingsOpen = false;
  settingsOverlay.classList.remove('active');
  btnSettings.setAttribute('aria-expanded', 'false');
  if (pausedBySettings && sim.state === STATES.PAUSED) {
    sim.state = STATES.PLAYING;
    syncPauseChrome();
    syncWakeLock(true);
  }
  pausedBySettings = false;
  markRenderDirty();
  if (layoutMode === 'portrait' || layoutMode === 'landscape') {
    btnSettings.focus();
  }
}

function startOrRestart() {
  if (pendingHighScore || settingsOpen) return;
  if (sim.state === STATES.FREE_SKY && pendingVictoryPromptTimer > 0) {
    openHighScorePrompt();
    return;
  }
  AudioEngine.init();
  if (sim.state === STATES.ATTRACT || sim.state === STATES.GAMEOVER || sim.state === STATES.FREE_SKY) {
    resetGame(STATES.PLAYING, activeSeed);
  } else if (sim.state === STATES.PAUSED) {
    sim.state = STATES.PLAYING;
    syncPauseChrome();
    syncWakeLock(true);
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
    syncPauseChrome();
    syncWakeLock(false);
  } else if (sim.state === STATES.PAUSED) {
    sim.state = STATES.PLAYING;
    syncPauseChrome();
    syncWakeLock(true);
  }
}

function cycleSeed() {
  if (sim.state === STATES.FREE_SKY && pendingVictoryPromptTimer > 0 && !pendingHighScore) {
    openHighScorePrompt();
    return;
  }
  seedIdx = (seedIdx + 1) % verifiedSeeds.length;
  activeSeed = verifiedSeeds[seedIdx];
  const nextState = (sim.state === STATES.ATTRACT) ? STATES.ATTRACT : STATES.PLAYING;
  if (settingsOpen) {
    pausedBySettings = false;
    settingsOpen = false;
    settingsOverlay.classList.remove('active');
    btnSettings.setAttribute('aria-expanded', 'false');
  }
  resetGame(nextState, activeSeed);
}

function toggleAutoPlay() {
  autoPlayEnabled = !autoPlayEnabled;
  if (autoPlayEnabled) runUsedAutoPlay = true;
  updateSeedChrome();
  if (autoPlayEnabled) {
    void ensureSolver()
      .then((s) => s.reset())
      .catch(() => {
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

function toggleSfx() {
  const on = AudioEngine.toggle();
  const html = `<span class="dot" aria-hidden="true"></span>SFX: ${on ? 'ON' : 'OFF'}`;
  btnSfx.innerHTML = html;
  btnSfx.classList.toggle('off', !on);
  btnSfx.setAttribute('aria-pressed', String(on));
  btnMobSfx.innerHTML = html;
  btnMobSfx.classList.toggle('off', !on);
  btnMobSfx.setAttribute('aria-pressed', String(on));
}

function setCrtEffects(on: boolean): void {
  crtEffectsOn = on;
  crtScreen.classList.toggle('no-crt', !crtEffectsOn);
  const html = `<span class="dot" aria-hidden="true"></span>SCAN: ${crtEffectsOn ? 'ON' : 'OFF'}`;
  btnScan.innerHTML = html;
  btnScan.classList.toggle('off', !crtEffectsOn);
  btnScan.setAttribute('aria-pressed', String(crtEffectsOn));
  btnMobScan.innerHTML = html;
  btnMobScan.classList.toggle('off', !crtEffectsOn);
  btnMobScan.setAttribute('aria-pressed', String(crtEffectsOn));
  markRenderDirty();
}

function toggleScan() {
  userToggledScan = true;
  setCrtEffects(!crtEffectsOn);
}

function toggleTouchMode() {
  touchMode = touchMode === 'relative' ? 'offset' : 'relative';
  try { localStorage.setItem('terrapin_touch_mode', touchMode); } catch (_) {}
  pendingReleaseFlush = false;
  hasUnsteppedPointerMove = false;
  offsetArmed = false;
  offsetEaseX = 0;
  offsetEaseY = 0;
  updateTouchPrefsChrome();
  if (pointerActive) reanchorActivePointerToTurtle();
}

function cycleTouchSens() {
  if (touchMode === 'offset') return;
  touchSensIdx = (touchSensIdx + 1) % TOUCH_SENS_PRESETS.length;
  try { localStorage.setItem('terrapin_touch_sens_v3', String(touchSensIdx)); } catch (_) {}
  pointerGain = getEffectivePointerGain(lastPointerType);
  updateTouchPrefsChrome();
  if (pointerActive) reanchorActivePointerToTurtle();
}

function toggleTouchGuide() {
  touchGuideOn = !touchGuideOn;
  try { localStorage.setItem('terrapin_touch_guide', touchGuideOn ? '1' : '0'); } catch (_) {}
  updateTouchPrefsChrome();
  if (!touchGuideOn) updateDeckPuckVisual(false);
}

async function toggleFullscreen(): Promise<void> {
  if (!fullscreenSupported) return;
  try {
    const webkitDoc = document as WebkitDocument;
    const webkitRoot = document.documentElement as WebkitElement;
    const fsEl = document.fullscreenElement || webkitDoc.webkitFullscreenElement;
    if (!fsEl) {
      const req = document.documentElement.requestFullscreen || webkitRoot.webkitRequestFullscreen;
      if (req) await req.call(document.documentElement);
    } else {
      const exit = document.exitFullscreen || webkitDoc.webkitExitFullscreen;
      if (exit) await exit.call(document);
    }
  } catch (_) {}
}

window.addEventListener('keydown', (e) => {
  if (pendingHighScore) {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelInitials();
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

  if (k === 'arrowleft' || k === 'a') { keys.left = true; if (autoPlayEnabled) toggleAutoPlay(); }
  if (k === 'arrowright' || k === 'd') { keys.right = true; if (autoPlayEnabled) toggleAutoPlay(); }
  if (k === 'arrowup' || k === 'w') { keys.up = true; if (autoPlayEnabled) toggleAutoPlay(); }
  if (k === 'arrowdown' || k === 's') { keys.down = true; if (autoPlayEnabled) toggleAutoPlay(); }

  if (k === ' ' || k === 'enter') startOrRestart();
  else if (k === 'h' && sim.state === STATES.FREE_SKY) showVictoryPlaque = !showVictoryPlaque;
  else if (k === 'p' || k === 'escape') togglePause();
  else if (k === 'n') cycleSeed();
  else if (k === 'b') toggleAutoPlay();
  else if (k === 'c') cyclePhosphor();
  else if (k === 'm') toggleSfx();
  else if (k === 'v') toggleScan();
  else if (k === 'f' && fullscreenSupported) toggleFullscreen();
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

cabinetWrap.addEventListener('pointerdown', (e) => {
  if (pendingHighScore || settingsOpen || isInteractiveTarget(e.target)) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  AudioEngine.init();

  if (e.pointerType === 'touch') {
    hasSeenTouch = true;
    btnTouchMode.classList.remove('hidden-cap');
    btnSens.classList.remove('hidden-cap');
  }

  const hitBtn = hitTestVictoryButton(e.clientX, e.clientY);
  if (hitBtn) {
    if (hitBtn === 'restart') {
      if (pendingVictoryPromptTimer > 0 && !pendingHighScore) {
        openHighScorePrompt();
      } else {
        resetGame(STATES.PLAYING, activeSeed);
      }
    } else if (hitBtn === 'next') cycleSeed();
    else if (hitBtn === 'hide') { showVictoryPlaque = false; hoveredVictoryBtn = null; }
    else if (hitBtn === 'show') { showVictoryPlaque = true; }
    return;
  }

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
    activePointerId = e.pointerId;
    pointerActive = true;
    anchorRelativePointer(e.clientX, e.clientY, e.pointerType, { waitForDrag: true });
    try { cabinetWrap.setPointerCapture(e.pointerId); } catch (_) {}
    return;
  }

  if (sim.state === STATES.ATTRACT || sim.state === STATES.PAUSED) {
    startOrRestart();
    activePointerId = e.pointerId;
    pointerActive = true;
    anchorRelativePointer(e.clientX, e.clientY, e.pointerType, { waitForDrag: true });
    try { cabinetWrap.setPointerCapture(e.pointerId); } catch (_) {}
    return;
  }

  if (autoPlayEnabled) toggleAutoPlay();

  // Only claim primary steering if no active primary pointer is held (protects against palm taps);
  // secondary fingers remain tracked in activePointers for seamless relay on lift!
  if (!pointerActive || activePointerId === null || pendingReleaseFlush) {
    activePointerId = e.pointerId;
    pointerActive = true;
    anchorRelativePointer(e.clientX, e.clientY, e.pointerType, { waitForDrag: false });
  }
  try { cabinetWrap.setPointerCapture(e.pointerId); } catch (_) {}
});

cabinetWrap.addEventListener('pointermove', (e) => {
  if (!pointerActive || pendingReleaseFlush) {
    if (e.target === canvas) {
      const over = hitTestVictoryButton(e.clientX, e.clientY);
      hoveredVictoryBtn = over;
      canvas.style.cursor = over ? 'pointer' : 'crosshair';
    }
    return;
  }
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
  if (!activePointers.has(e.pointerId) && e.pointerId !== activePointerId) return;
  const isCancel = e.type === 'pointercancel';
  const wasPrimary = e.pointerId === activePointerId;
  activePointers.delete(e.pointerId);

  if (!wasPrimary) return;

  // Seamless two-thumb relay: if another finger is still down, transfer primary control
  // cleanly with a fresh zeroed anchor so the turtle never jumps!
  if (activePointers.size > 0) {
    let nextId: number | null = null;
    let nextRec: PointerRecord | null = null;
    for (const [id, rec] of activePointers.entries()) {
      nextId = id;
      nextRec = rec;
    }
    if (nextId !== null && nextRec) {
      activePointerId = nextId;
      pointerActive = true;
      anchorRelativePointer(nextRec.clientX, nextRec.clientY, nextRec.pointerType, { skipRectRefresh: true, waitForDrag: true });
    }
    return;
  }

  if (isCancel) {
    // System interruption / cancel: end pointer steering immediately
    pointerActive = false;
    activePointerId = null;
    pendingReleaseFlush = false;
    hasUnsteppedPointerMove = false;
    offsetArmed = false;
    updateDeckPuckVisual(false);
    return;
  }

  // Normal pointerup: incorporate final release position; if a move arrived since the last
  // sim tick, flush one tick before releasing so quick sub-tick nudges aren't dropped.
  if (e.type === 'pointerup' && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
    updateRelativePointer(e.clientX, e.clientY);
  }

  if (activeGestureMode !== 'offset' && hasUnsteppedPointerMove) {
    pendingReleaseFlush = true;
    activePointerId = null;
    updateDeckPuckVisual(false);
  } else {
    pointerActive = false;
    activePointerId = null;
    pendingReleaseFlush = false;
    hasUnsteppedPointerMove = false;
    offsetArmed = false;
    updateDeckPuckVisual(false);
  }
};
cabinetWrap.addEventListener('pointerup', endPointer);
cabinetWrap.addEventListener('pointercancel', endPointer);
cabinetWrap.addEventListener('lostpointercapture', endPointer);

// Prevent stuck keys/pointers and auto-pause cleanly on tab switch or phone interruption
window.addEventListener('blur', () => {
  clearAllInputs();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearAllInputs();
    syncWakeLock(false);
    if (sim.state === STATES.PLAYING && !autoPlayEnabled) {
      sim.state = STATES.PAUSED;
      syncPauseChrome();
    }
  } else {
    markRenderDirty();
    if (sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY) {
      syncWakeLock(true);
    }
  }
});

// Desktop & Tablet hardware buttons
btnSeed.addEventListener('click', () => { cycleSeed(); btnSeed.blur(); });
btnAuto.addEventListener('click', () => { toggleAutoPlay(); btnAuto.blur(); });
btnPhosphor.addEventListener('click', () => { cyclePhosphor(); btnPhosphor.blur(); });
btnSfx.addEventListener('click', () => { toggleSfx(); btnSfx.blur(); });
btnScan.addEventListener('click', () => { toggleScan(); btnScan.blur(); });
btnPause.addEventListener('click', () => { togglePause(); btnPause.blur(); });
btnTouchMode.addEventListener('click', () => { toggleTouchMode(); btnTouchMode.blur(); });
btnSens.addEventListener('click', () => { cycleTouchSens(); btnSens.blur(); });
btnFullscreen.addEventListener('click', () => { toggleFullscreen(); btnFullscreen.blur(); });

// Mobile quick bar + Settings drawer
btnQuickPause.addEventListener('click', (e) => {
  e.stopPropagation();
  AudioEngine.init();
  if (sim.state === STATES.ATTRACT || sim.state === STATES.GAMEOVER) {
    startOrRestart();
  } else {
    togglePause();
  }
  btnQuickPause.blur();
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
btnMobSeed.addEventListener('click', () => { cycleSeed(); });
btnMobAuto.addEventListener('click', () => { toggleAutoPlay(); });
btnMobPhosphor.addEventListener('click', () => { cyclePhosphor(); });
btnMobSfx.addEventListener('click', () => { toggleSfx(); });
btnMobScan.addEventListener('click', () => { toggleScan(); });
btnMobTouchMode.addEventListener('click', () => { toggleTouchMode(); });
btnMobSens.addEventListener('click', () => { cycleTouchSens(); });
btnMobGuide.addEventListener('click', () => { toggleTouchGuide(); });
btnMobFullscreen.addEventListener('click', () => { toggleFullscreen(); });
btnMobClose.addEventListener('click', () => { closeSettings(); });

// =========================================================================
// FIXED-TIMESTEP MAIN LOOP (1/60s ACCUMULATOR + DT-SNAPPING + INTERPOLATION)
// =========================================================================
let lastTs = performance.now();
let accumulator = 0;

// Snap 1ms-quantized rAF deltas (e.g., iOS Safari 16/17ms or 8/9ms) to the nearest canonical
// display refresh interval using neighbor-bounded windows so 100/144/160/165/180 Hz never
// cross-snap to a slower period and run the simulation fast.
const REFRESH_PERIODS = [
  1 / 60,
  1 / 75,
  1 / 85,
  1 / 90,
  1 / 100,
  1 / 120,
  1 / 144,
  1 / 160,
  1 / 165,
  1 / 180,
  1 / 240,
];
function snapFrameDt(dt: number): number {
  let bestIdx = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < REFRESH_PERIODS.length; i++) {
    const d = Math.abs(dt - REFRESH_PERIODS[i]);
    if (d < bestDiff) {
      bestDiff = d;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return dt;
  const p = REFRESH_PERIODS[bestIdx];
  // Bound snap radius to <= 0.72ms and < 42% of the gap toward the adjacent period on that side
  let sideGap = 0.004;
  if (dt > p && bestIdx > 0) {
    sideGap = REFRESH_PERIODS[bestIdx - 1] - p;
  } else if (dt < p && bestIdx + 1 < REFRESH_PERIODS.length) {
    sideGap = p - REFRESH_PERIODS[bestIdx + 1];
  }
  const maxTol = Math.min(0.00072, sideGap * 0.42);
  return bestDiff <= maxTol ? p : dt;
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

// Runtime frame-pacing watchdog (monitors active PLAYING frames only; ignores > 100ms pauses)
const WATCHDOG_S1_WINDOW = 90;
const WATCHDOG_S2_WINDOW = 120;
const WATCHDOG_S1_WARMUP = 90;
const WATCHDOG_S1_MS = 22;
const WATCHDOG_S1_SLOW_RATIO = 0.35;
const WATCHDOG_S1_P95_MIN_SLOW = WATCHDOG_S1_WINDOW - Math.floor(WATCHDOG_S1_WINDOW * 0.95); // exact p95 > 22ms threshold (5 of 90)
const WATCHDOG_S1_P95_SUSTAIN_FRAMES = WATCHDOG_S1_WINDOW + 5; // > full window rotation so a single 5-frame hitch cannot trip
const WATCHDOG_S2_MS = 24;
const WATCHDOG_S2_SLOW_RATIO = 0.45;
const WATCHDOG_MAX_SAMPLE_MS = 100;

const watchdogRing = new Float64Array(WATCHDOG_S2_WINDOW);
let watchdogRingIdx = 0;
let watchdogRingCount = 0;
let watchdogPlayingFrames = 0;
let watchdogPostS1Frames = 0;
let watchdogP95HighStreak = 0;

function recordPerfWatchdogSample(realDtMs: number, now: number): void {
  if (realDtMs <= 0 || realDtMs > WATCHDOG_MAX_SAMPLE_MS) return;

  watchdogRing[watchdogRingIdx] = realDtMs;
  watchdogRingIdx = (watchdogRingIdx + 1) % WATCHDOG_S2_WINDOW;
  if (watchdogRingCount < WATCHDOG_S2_WINDOW) watchdogRingCount++;
  watchdogPlayingFrames++;

  // Stage 1: shed GPU/CSS CRT post-pass once if > 35% of last 90 active frames > 22ms (or sustained p95 > 22ms)
  if (!watchdogCrtShed && crtEffectsOn && !userToggledScan && watchdogPlayingFrames > WATCHDOG_S1_WARMUP && watchdogRingCount >= WATCHDOG_S1_WINDOW) {
    let slow22 = 0;
    for (let i = 0; i < WATCHDOG_S1_WINDOW; i++) {
      const idx = (watchdogRingIdx - 1 - i + WATCHDOG_S2_WINDOW) % WATCHDOG_S2_WINDOW;
      if (watchdogRing[idx] > WATCHDOG_S1_MS) slow22++;
    }
    if (slow22 >= WATCHDOG_S1_P95_MIN_SLOW) {
      watchdogP95HighStreak++;
    } else {
      watchdogP95HighStreak = 0;
    }
    if (
      (slow22 / WATCHDOG_S1_WINDOW) > WATCHDOG_S1_SLOW_RATIO ||
      watchdogP95HighStreak >= WATCHDOG_S1_P95_SUSTAIN_FRAMES
    ) {
      watchdogCrtShed = true;
      perfWatchdogTripped = true;
      perfWatchdogStage = 1;
      watchdogPostS1Frames = 0;
      watchdogRingCount = 0;
      watchdogRingIdx = 0;
      watchdogP95HighStreak = 0;
      setCrtEffects(false);
      updatePerfHud(now, true);
      return;
    }
  }

  // Stage 2: if SCAN is off for 120 active frames and > 45% still exceed 24ms with DPR > 1.25, step DPR cap to 1.0 once
  if (!watchdogDprStepped) {
    if (!crtEffectsOn && (watchdogCrtShed || watchdogPlayingFrames > WATCHDOG_S1_WARMUP)) {
      watchdogPostS1Frames++;
      if (watchdogPostS1Frames >= WATCHDOG_S2_WINDOW && watchdogRingCount >= WATCHDOG_S2_WINDOW && dpr > 1.25) {
        let slow24 = 0;
        for (let i = 0; i < WATCHDOG_S2_WINDOW; i++) {
          if (watchdogRing[i] > WATCHDOG_S2_MS) slow24++;
        }
        if ((slow24 / WATCHDOG_S2_WINDOW) > WATCHDOG_S2_SLOW_RATIO) {
          watchdogDprStepped = true;
          watchdogDprCap = 1.0;
          perfWatchdogTripped = true;
          perfWatchdogStage = 2;
          resizeCanvas();
          updatePerfHud(now, true);
        }
      }
    } else {
      watchdogPostS1Frames = 0;
    }
  }
}

function updatePerfHud(now: number, force = false): void {
  if (!perfHudEl) return;
  if (!force && (now - perfHudLastUpdateTs) < PERF_HUD_INTERVAL_MS) return;
  perfHudLastUpdateTs = now;
  const dt = getFrameDtStats();
  const ren = getRenderMsStats();
  const fps = dt.avg > 0 ? 1000 / dt.avg : 0;
  const scanText = crtEffectsOn ? 'ON' : 'OFF';
  const wdText = perfWatchdogTripped ? ` [WD${perfWatchdogStage}]` : '';
  const nextText =
    `${renderBackend} | ${fps.toFixed(1)} FPS | DPR ${dpr.toFixed(2)}\n` +
    `dt p95 ${dt.p95.toFixed(1)}ms s20:${dt.slow20} | ren p95 ${ren.p95.toFixed(2)}ms\n` +
    `particles:${particles.length} | SCAN:${scanText}${wdText}`;
  if (nextText !== perfHudLastText) {
    perfHudEl.textContent = nextText;
    perfHudLastText = nextText;
  }
}

function frame(ts: number): void {
  // Detect monitor DPR changes (e.g. moving window between Retina and standard display)
  const currRawDpr = window.devicePixelRatio || 1;
  if (currRawDpr !== lastRawDpr) {
    resizeCanvas();
  }

  const realDtMs = Math.max(0, ts - lastTs);
  if (realDtMs > 0 && realDtMs < 250) {
    FRAME_DT_RING[frameDtRingIdx] = realDtMs;
    frameDtRingIdx = (frameDtRingIdx + 1) % FRAME_DT_RING.length;
    if (frameDtRingCount < FRAME_DT_RING.length) frameDtRingCount++;
  }

  const rawDt = snapFrameDt(Math.min(0.1, realDtMs / 1000));
  lastTs = ts;
  accumulator += rawDt;

  const wasPlaying = sim.state === STATES.PLAYING;

  // Cap catch-up substeps per frame so tab backgrounding never freezes
  let steps = 0;
  while (accumulator >= FIXED_DT - 1e-6 && steps < 6) {
    syncRenderSnapshot();
    advanceOffsetEase(FIXED_DT);
    const input = getCurrentInput();
    sim.step(FIXED_DT, input);
    // Carry environmental wind/current drift into the locked relative pointer anchor so gusts
    // genuinely push the turtle through the player's grip and require active counter-steering.
    if (pointerActive && activeGestureMode !== 'offset' && (sim.lastDriftX !== 0 || sim.lastDriftY !== 0)) {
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
  if (steps >= 6) accumulator = 0;

  const isIdleMode = sim.state === STATES.PAUSED || sim.state === STATES.GAMEOVER;
  const hasActiveTransientFx =
    shakeTimer > 0 ||
    flashTimer > 0 ||
    touchVisualAlpha > 0 ||
    (sim.state === STATES.GAMEOVER && (particles.length > 0 || floatTexts.length > 0));
  const shouldRender =
    !isIdleMode ||
    hasActiveTransientFx ||
    renderDirty ||
    lastRenderedState !== sim.state ||
    (ts - lastRenderTs) >= IDLE_RENDER_INTERVAL_MS;

  if (shouldRender) {
    const renderAlpha = Math.max(0, Math.min(1, accumulator / FIXED_DT));
    render(renderAlpha);
    lastRenderTs = ts;
    if (wasPlaying && sim.state === STATES.PLAYING && !document.hidden) {
      recordPerfWatchdogSample(realDtMs, ts);
    }
  }

  updatePerfHud(ts);
  requestAnimationFrame(frame);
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
    activePointerCount: activePointers.size,
    touchMode,
    activeGestureMode,
    touchSens: TOUCH_SENS_PRESETS[touchSensIdx],
    pointerGain,
    grabOffsetDx: Number((pointerTargetX - sim.turtle.x).toFixed(3)),
    grabOffsetDy: Number((pointerTargetY - sim.turtle.y).toFixed(3)),
    pendingReleaseFlush,
    offsetArmed,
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
    crtEffectsOn,
    perfHudEnabled,
    perfWatchdogStage,
    perfWatchdogTripped,
    phosphor: pal().id,
    crtBootComplete,
    activeCurrentKind: sim.activeCurrentKind,
    lastDriftX: Number(sim.lastDriftX.toFixed(4)),
    lastDriftY: Number(sim.lastDriftY.toFixed(4)),
    showVictoryPlaque,
    leaderboardGlobal,
    topScore: highScores[0] ? highScores[0].score : 0,
  }),
  setSeed: (s: string) => resetGame(STATES.PLAYING, s),
  setTouchMode: (m: string) => {
    if (m === 'relative' || m === 'offset') {
      touchMode = m;
      try { localStorage.setItem('terrapin_touch_mode', touchMode); } catch (_) {}
      pendingReleaseFlush = false;
      hasUnsteppedPointerMove = false;
      offsetArmed = false;
      updateTouchPrefsChrome();
      if (pointerActive) reanchorActivePointerToTurtle();
    }
  },
  setTouchSens: (val: number | string) => {
    const idx = TOUCH_SENS_PRESETS.indexOf(Number(val));
    if (idx >= 0) {
      touchSensIdx = idx;
      try { localStorage.setItem('terrapin_touch_sens_v3', String(touchSensIdx)); } catch (_) {}
      pointerGain = getEffectivePointerGain(lastPointerType);
      updateTouchPrefsChrome();
    }
  },
  setAutoPlay: (on: boolean) => {
    autoPlayEnabled = Boolean(on);
    if (autoPlayEnabled) runUsedAutoPlay = true;
    updateSeedChrome();
    if (autoPlayEnabled) {
      void ensureSolver()
        .then((s) => s.reset())
        .catch(() => {
          autoPlayEnabled = false;
          updateSeedChrome();
        });
    }
    if (autoPlayEnabled && sim.state !== STATES.PLAYING && sim.state !== STATES.FREE_SKY) {
      resetGame(STATES.PLAYING, activeSeed);
    }
  },
  jumpToSummit: (dist?: number) => {
    resetGame(STATES.PLAYING, activeSeed);
    runUsedPreview = true;
    sim.jumpNearSummit(dist);
    syncRenderSnapshot();
  },
};

chromeReady = true;
applyPhosphorChrome();
updateSeedChrome();
updateTouchPrefsChrome();
syncPauseChrome();
initBgDust();
initSkyBackdrop();
if (previewSummitMode) {
  runUsedPreview = true;
  sim.jumpNearSummit();
  showBanner('FINAL ASCENT', 'BREAK THROUGH TO THE SKY');
} else if (startDistanceParam !== null) {
  runUsedPreview = true;
  sim.jumpNearSummit(startDistanceParam);
  const zObj = pal().zones[sim.zoneIdx] || pal().zones[0];
  showBanner(
    sim.zoneIdx === FINALE_ZONE_IDX ? `FINAL BREACH: ${zObj.name}` : `ZONE ${sim.zoneIdx + 1}: ${zObj.name}`,
    zObj.hint || `SEED ${activeSeed}`
  );
} else if (autoPlayEnabled) {
  showBanner('ZONE 1: MOSS GROTTO', `AUTOPILOT // ${activeSeed}`);
}
let crtBootComplete = false;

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
  const fontsReady = document.fonts && document.fonts.ready
    ? withTimeout(document.fonts.ready, 1000)
    : Promise.resolve();
  const tasks: Promise<unknown>[] = [
    withTimeout(waitForWindowLoad(), 1500),
    fontsReady,
    withTimeout(loadVerifiedSeeds(), 1200),
    withTimeout(fetchGlobalScores(), 1200),
  ];
  if (autoPlayEnabled) {
    tasks.push(withTimeout(ensureSolver(), 2500));
  }
  await Promise.all(tasks);
}

function triggerCrtPowerOn(): void {
  if (crtBootComplete) return;
  crtBootComplete = true;
  // Re-measure with final loaded fonts/styles and paint frame 1 with real seeds & leaderboard
  resizeCanvas();
  syncRenderSnapshot();
  render(1);
  lastRenderTs = performance.now();
  updatePerfHud(lastRenderTs, true);
  crtHousing.classList.remove('booting');
  crtScreen.classList.remove('crt-booting');
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reducedMotion) return;
  // Force style flush so the beam animation starts cleanly from 0% on the first painted frame
  void crtScreen.offsetWidth;
  crtScreen.classList.add('power-on');
  const cleanup = () => {
    crtScreen.classList.remove('power-on');
    canvasRect = getCanvasBounds();
  };
  canvas.addEventListener('animationend', cleanup, { once: true });
  window.setTimeout(cleanup, 820);
}

void waitForBootAssets().then(() => {
  triggerCrtPowerOn();
  lastTs = performance.now();
  requestAnimationFrame(frame);
});
