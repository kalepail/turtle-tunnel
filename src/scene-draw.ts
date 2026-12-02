/**
 * Shared zero-dependency ASCII CRT scene-to-draw-list traversal.
 *
 * Drives both the WebGL2 instanced renderer and the Canvas2D fallback through a
 * single zero-GC draw sink so layout, animation, interpolation, hit-testing,
 * and painter order stay 100% identical across backends.
 */

import {
  COLS,
  ROWS,
  PLAY_TOP,
  PLAY_BOT,
  PLAY_ROWS,
  TOP_BUFFER_ROWS,
  SUMMIT_ALTITUDE,
  STATES,
  TerrapinSim,
  isLaserActive,
  isLaserWarning,
  getSweepLaserSegment,
} from './game-core.ts';
import type {
  RenderFrameState,
  VictoryAction,
  VictoryButton,
} from './renderer.ts';
import type { PhosphorPalette, TunnelRow } from './types.ts';

const TOP_RULE = '='.repeat(COLS);
const BOT_RULE = '-'.repeat(COLS);
const BOT_RULE_ROW = PLAY_BOT - 0.04;
// Extend the visual playfield clip flush to the top edge of BOT_RULE (centered at BOT_RULE_ROW + 0.5)
// so scrolling walls, entities, and tints run right up to the footer divider just like TOP_RULE.
export const PLAY_CLIP_BOT = BOT_RULE_ROW + 0.40;
export const PLAY_CLIP_ROWS = PLAY_CLIP_BOT - PLAY_TOP;
// Single source of truth for the attract-screen modal box and [ ] SFX ASCII toggle row
const ATTRACT_BOX_H = 28;
const ATTRACT_BOX_Y = PLAY_TOP + (PLAY_ROWS - ATTRACT_BOX_H) / 2;
export const ATTRACT_SFX_ROW = ATTRACT_BOX_Y + 14.5;
export const ATTRACT_SFX_CENTER_ROW = ATTRACT_SFX_ROW + 0.5;
const TITLE_ART = [
  ' _____ _____ ____  ____   ___  ____  ___ _   _ ',
  '|_   _| ____|  _ \\|  _ \\ / _ \\|  _ \\|_ _| \\ | |',
  '  | | |  _| | |_) | |_) | |_| | |_) || ||  \\| |',
  '  | | | |___|  _ <|  _ <|  _  |  __/ | || |\\  |',
  '  |_| |_____|_| \\_\\_| \\_\\_| |_|_|   |___|_| \\_|',
];

const BG_DARK_PLAQUE = 'rgba(4, 9, 6, 0.55)';
const BG_DARK_ATTRACT = 'rgba(3, 8, 5, 0.84)';
const BG_DARK_PAUSE = 'rgba(3, 8, 5, 0.65)';
const BG_DARK_GAMEOVER = 'rgba(4, 7, 6, 0.92)';
const BG_DARK_BANNER = 'rgba(4, 9, 6, 0.46)';
const CHRONO_TINT = 'rgba(102, 168, 255, 0.06)';

const VICTORY_ITEMS: ReadonlyArray<{ id: VictoryButton['id']; label: string; hoverLabel: string; colOffset: number }> = [
  { id: 'restart', label: '[ NEW RUN ]',   hoverLabel: '> NEW RUN <',   colOffset: 4 },
  { id: 'next',    label: '[ NEXT SEED ]', hoverLabel: '> NEXT SEED <', colOffset: 18 },
  { id: 'hide',    label: '[ HIDE ]',      hoverLabel: '> HIDE <',      colOffset: 34 },
];

export interface TunnelRowGlyphTarget {
  setAlpha(alpha: number): void;
  drawGlyphPx(ch: string, centerX: number, centerY: number, color: string, glow: number): void;
}

export interface SceneDrawSink extends TunnelRowGlyphTarget {
  beginFrame(f: RenderFrameState, sx: number, sy: number): void;
  beginPlayfieldClip(f: RenderFrameState, sx: number, sy: number): void;
  endPlayfieldClip(): void;
  endFrame(f: RenderFrameState, sx: number, sy: number): void;
  fillRect(x: number, y: number, w: number, h: number, color: string, alphaScale?: number): void;
  fillVerticalGradient(
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
    topAlpha: number,
  ): void;
  drawTunnelRow(row: TunnelRow, screenRow: number, p: PhosphorPalette): void;
  drawLine(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: string,
    alpha: number,
    lineWidth: number,
  ): void;
  drawDashedLine(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    dashPx: number,
    gapPx: number,
    color: string,
    alpha: number,
    lineWidth: number,
  ): void;
  drawCircle(
    cx: number,
    cy: number,
    radius: number,
    segments: number,
    color: string,
    alpha: number,
    lineWidth: number,
  ): void;
  flushLines(): void;
  getCanvasRect(f: RenderFrameState): DOMRect;
}

export interface SceneState {
  visualBankDir: number;
  victoryButtons: VictoryButton[];
  victoryButtonCount: number;
  renderResult: { interpA: number; visualBankDir: number };
}

export function createSceneState(): SceneState {
  return {
    visualBankDir: 0,
    victoryButtons: [
      { id: 'restart', col0: 0, col1: 0, row0: 0, row1: 0 },
      { id: 'next',    col0: 0, col1: 0, row0: 0, row1: 0 },
      { id: 'hide',    col0: 0, col1: 0, row0: 0, row1: 0 },
    ],
    victoryButtonCount: 0,
    renderResult: { interpA: 1, visualBankDir: 0 },
  };
}

export function resetSceneState(state: SceneState): void {
  state.visualBankDir = 0;
  state.victoryButtonCount = 0;
}

export interface CanvasRectCache {
  syncFromFrame(frameRect: DOMRect | null, cssW: number, cssH: number, canvas: HTMLCanvasElement): void;
  getRect(canvas: HTMLCanvasElement): DOMRect;
  invalidate(): void;
  destroy(): void;
}

/**
 * Caches `canvas.getBoundingClientRect()` so `pointermove` hit-testing in FREE_SKY
 * causes zero forced layout reflows. Automatically invalidates when canvas dimensions
 * change or on passive window resize/scroll events.
 */
export function createCanvasRectCache(): CanvasRectCache {
  let cachedRect: DOMRect | null = null;
  let lastFrameRect: DOMRect | null = null;
  let lastCssW = 0;
  let lastCssH = 0;
  let lastBufW = 0;
  let lastBufH = 0;
  let dirty = true;

  const markDirty = (): void => {
    dirty = true;
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', markDirty, { passive: true });
    window.addEventListener('scroll', markDirty, { passive: true, capture: true });
  }

  return {
    syncFromFrame(frameRect, cssW, cssH, canvas) {
      if (cssW !== lastCssW || cssH !== lastCssH || canvas.width !== lastBufW || canvas.height !== lastBufH) {
        dirty = true;
        lastCssW = cssW;
        lastCssH = cssH;
        lastBufW = canvas.width;
        lastBufH = canvas.height;
      }
      if (frameRect && frameRect.width > 0 && frameRect !== lastFrameRect) {
        lastFrameRect = frameRect;
        cachedRect = frameRect;
        dirty = false;
      }
    },
    getRect(canvas) {
      if (!dirty && cachedRect && cachedRect.width > 0 && canvas.width === lastBufW && canvas.height === lastBufH) {
        return cachedRect;
      }
      cachedRect = canvas.getBoundingClientRect();
      lastBufW = canvas.width;
      lastBufH = canvas.height;
      dirty = false;
      return cachedRect;
    },
    invalidate() {
      dirty = true;
    },
    destroy() {
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', markDirty);
        window.removeEventListener('scroll', markDirty, true);
      }
      cachedRect = null;
      lastFrameRect = null;
      dirty = true;
    },
  };
}

export function hitTestVictoryButtons(
  sim: TerrapinSim,
  state: SceneState,
  rect: DOMRect,
  showVictoryPlaque: boolean,
  hasSeenTouch: boolean,
  clientX: number,
  clientY: number,
): VictoryAction | null {
  if (sim.state !== STATES.FREE_SKY) return null;
  const col = ((clientX - rect.left) / Math.max(1, rect.width)) * COLS;
  const row = ((clientY - rect.top) / Math.max(1, rect.height)) * ROWS;
  if (!showVictoryPlaque) {
    if (row >= PLAY_BOT - 0.3 && col >= COLS - 16) return 'show';
    return null;
  }
  const padY = hasSeenTouch ? 0.65 : 0;
  for (let i = 0; i < state.victoryButtonCount; i++) {
    const b = state.victoryButtons[i];
    if (col >= b.col0 && col <= b.col1 && row >= b.row0 - padY && row <= b.row1 + padY) {
      return b.id;
    }
  }
  return null;
}

const WALL_Z3 = '+=|O';
const WALL_Z5 = '/\\^*';
const WALL_Z6 = '~:;#';
const WALL_Z8 = '*%#=';
const WALL_EDGE = '#%][|H#';
const WALL_MID = '#%@=#';
const WALL_OUTER = '%#:+#';
const SEEKER_ARROWS = '>\\v/<\\^/';

export function wallChar(seed: number, depthFromEdge: number, zone: number): string {
  if (depthFromEdge === 0) {
    if (zone === 2) return seed % 2 === 0 ? '[' : ']';
    if (zone === 3) return WALL_Z3[seed & 3];
    if (zone === 5) return WALL_Z5[seed & 3];
    if (zone === 6) return WALL_Z6[seed & 3];
    if (zone === 8) return WALL_Z8[seed & 3];
    return WALL_EDGE[seed % WALL_EDGE.length];
  }
  if (depthFromEdge === 1) {
    if (zone === 1 || zone === 5) return seed % 3 === 0 ? '/' : '#';
    if (zone === 3) return seed % 3 === 0 ? '+' : '=';
    if (zone === 6) return seed % 3 === 0 ? ':' : '%';
    return WALL_MID[seed % WALL_MID.length];
  }
  if (depthFromEdge === 2) {
    return WALL_OUTER[seed % WALL_OUTER.length];
  }
  return (seed & 7) === 0 ? ':' : ((seed & 3) === 0 ? '%' : '#');
}

export function seekerGlyph(ang: number): string {
  // Quantize direction into 8 crisp ASCII arrowheads
  const a = ((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const oct = Math.round(a / (Math.PI / 4)) & 7;
  return SEEKER_ARROWS[oct];
}

/**
 * Shared 3-pass tunnel wall & fork pillar glyph emitter (used directly by WebGL2
 * and inside Canvas2D's offscreen row-strip cache on cache miss).
 */
export function drawTunnelRowGlyphs(
  target: TunnelRowGlyphTarget,
  row: TunnelRow,
  pyCss: number,
  cellW: number,
  p: PhosphorPalette,
): void {
  const halfW = cellW * 0.5;
  const zPal = p.zones[row.zone] || p.zones[0];
  const s = row.seed;

  // Pass A: deep wall body + subtle interior edge dots (zero glow)
  if (row.zone === 6) target.setAlpha(0.45);
  for (let c = 0; c <= row.left - 3; c++) {
    target.drawGlyphPx(wallChar(s + c * 31, row.left - c, row.zone), c * cellW + halfW, pyCss, zPal.wallDeep, 0);
  }
  if ((s & 3) === 0 && row.left >= 0 && row.left + 1 < row.right) {
    target.drawGlyphPx('.', (row.left + 1) * cellW + halfW, pyCss, zPal.wallDeep, 0);
  }
  for (let c = row.right + 3; c < COLS; c++) {
    target.drawGlyphPx(wallChar(s + c * 47, c - row.right, row.zone), c * cellW + halfW, pyCss, zPal.wallDeep, 0);
  }
  if ((s & 5) === 0 && row.right < COLS && row.right - 1 > row.left) {
    target.drawGlyphPx('.', (row.right - 1) * cellW + halfW, pyCss, zPal.wallDeep, 0);
  }
  if (row.zone === 6) target.setAlpha(1);

  // Pass B: mid wall band & fork pillar interiors (zero glow)
  const lMidStart = Math.max(0, row.left - 2);
  for (let c = lMidStart; c < row.left; c++) {
    target.drawGlyphPx(wallChar(s + c * 31, row.left - c, row.zone), c * cellW + halfW, pyCss, zPal.wall, 0);
  }
  const rMidEnd = Math.min(COLS - 1, row.right + 2);
  for (let c = row.right + 1; c <= rMidEnd; c++) {
    target.drawGlyphPx(wallChar(s + c * 47, c - row.right, row.zone), c * cellW + halfW, pyCss, zPal.wall, 0);
  }
  if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
    for (let c = row.forkLeft + 1; c < row.forkRight; c++) {
      target.drawGlyphPx('#', c * cellW + halfW, pyCss, zPal.wall, 0);
    }
  }

  // Pass C: luminous inner cavern rim & fork edges (phosphor bloom)
  if (row.left >= 0) {
    target.drawGlyphPx(wallChar(s + row.left * 31, 0, row.zone), row.left * cellW + halfW, pyCss, zPal.wallEdge, 6);
  }
  if (row.right < COLS) {
    target.drawGlyphPx(wallChar(s + row.right * 47, 0, row.zone), row.right * cellW + halfW, pyCss, zPal.wallEdge, 6);
  }
  if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
    target.drawGlyphPx('[', row.forkLeft * cellW + halfW, pyCss, zPal.wallEdge, 6);
    if (row.forkRight > row.forkLeft) {
      target.drawGlyphPx(']', row.forkRight * cellW + halfW, pyCss, zPal.wallEdge, 6);
    }
  }
}

function powerupTxt(type: string, blink: boolean): string | null {
  switch (type) {
    case 'SHIELD': return blink ? '[S]' : '<S>';
    case 'MAGNET': return blink ? '[M]' : '<M>';
    case 'TURBO':  return blink ? '[T]' : '<T>';
    case 'CHRONO': return blink ? '[C]' : '<C>';
    case 'DOUBLE': return blink ? '[2]' : '<2>';
    default: return null;
  }
}

function powerupColor(type: string, p: PhosphorPalette): string {
  switch (type) {
    case 'SHIELD': return p.shield;
    case 'MAGNET': return p.magnet;
    case 'TURBO':  return p.turbo;
    case 'CHRONO': return p.chrono;
    case 'DOUBLE': return p.double;
    default: return p.hud;
  }
}

function drawChar(
  sink: SceneDrawSink,
  cellW: number,
  cellH: number,
  ch: string,
  col: number,
  row: number,
  color: string,
  glow = 0,
): void {
  if (col < -1 || col >= COLS + 1 || row < -1 || row >= ROWS + 1) return;
  sink.drawGlyphPx(ch, (col + 0.5) * cellW, (row + 0.5) * cellH, color, glow);
}

function drawStr(
  sink: SceneDrawSink,
  cellW: number,
  cellH: number,
  str: string,
  col: number,
  row: number,
  color: string,
  glow = 0,
  centered = false,
): void {
  const startCol = centered ? Math.floor(col - str.length / 2) : col;
  const py = (row + 0.5) * cellH;
  const halfW = cellW * 0.5;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === ' ') continue;
    const cx = startCol + i;
    if (cx < 0 || cx >= COLS) continue;
    sink.drawGlyphPx(ch, cx * cellW + halfW, py, color, glow);
  }
}

function drawStrFloat(
  sink: SceneDrawSink,
  cellW: number,
  cellH: number,
  str: string,
  colF: number,
  rowF: number,
  color: string,
  glow = 0,
  centered = true,
): void {
  const startX = (centered ? (colF - str.length / 2) : colF) * cellW + cellW * 0.5;
  const py = (rowF + 0.5) * cellH;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === ' ') continue;
    sink.drawGlyphPx(ch, startX + i * cellW, py, color, glow);
  }
}

function renderFreeSkyVictoryPlaque(
  sink: SceneDrawSink,
  state: SceneState,
  f: RenderFrameState,
  p: PhosphorPalette,
): void {
  const { cellW, cellH } = f;
  const bw = 46;
  const bh = 6;
  const bx = Math.floor((COLS - bw) / 2);
  const by = PLAY_TOP + 1;

  sink.fillRect(bx * cellW, by * cellH, bw * cellW, bh * cellH, BG_DARK_PLAQUE);

  const border = '+' + '='.repeat(bw - 2) + '+';
  drawStr(sink, cellW, cellH, border, bx, by, p.hud, 8);
  drawStr(sink, cellW, cellH, border, bx, by + bh - 1, p.hud, 8);
  for (let r = 1; r < bh - 1; r++) {
    drawChar(sink, cellW, cellH, '|', bx, by + r, p.hud, 4);
    drawChar(sink, cellW, cellH, '|', bx + bw - 1, by + r, p.hud, 4);
  }

  drawStr(sink, cellW, cellH, '***  YOU BEAT TERRAPIN TUNNEL  ***', COLS / 2, by + 1.05, p.hudBright, 12, true);
  const scStr = String(Math.floor(f.sim.score)).padStart(7, '0');
  drawStr(sink, cellW, cellH, `SCORE ${scStr}  ${SUMMIT_ALTITUDE}m  ${f.activeSeed}`, COLS / 2, by + 2.15, p.star, 7, true);
  drawStr(sink, cellW, cellH, '-'.repeat(bw - 4), bx + 2, by + 3.05, p.hudDim, 0);

  // Interactive ASCII bracket controls rendered directly on the CRT character grid
  const btnRow = by + 4.05;
  state.victoryButtonCount = VICTORY_ITEMS.length;
  for (let i = 0; i < VICTORY_ITEMS.length; i++) {
    const item = VICTORY_ITEMS[i];
    const col = bx + item.colOffset;
    const hovered = f.hoveredVictoryBtn === item.id;
    const text = hovered ? item.hoverLabel : item.label;
    const color = hovered ? p.white : (item.id === 'restart' ? p.hudBright : p.hud);
    const glow = hovered ? 12 : (item.id === 'restart' ? 9 : 5);
    drawStr(sink, cellW, cellH, text, col, btnRow, color, glow, false);

    const slot = state.victoryButtons[i];
    slot.id = item.id;
    slot.col0 = col - 0.5;
    slot.col1 = col + item.label.length + 0.5;
    slot.row0 = btnRow - 0.4;
    slot.row1 = btnRow + 1.35;
  }
}

function renderHud(sink: SceneDrawSink, f: RenderFrameState, p: PhosphorPalette): void {
  const { sim, cellW, cellH } = f;
  const cssW = f.canvasCssW;
  sink.fillRect(0, 0, cssW, PLAY_TOP * cellH, p.bg);
  sink.fillRect(0, PLAY_CLIP_BOT * cellH, cssW, (ROWS - PLAY_CLIP_BOT) * cellH, p.bg);

  const bestScore = Math.max(Math.floor(sim.score), f.highScores[0] ? f.highScores[0].score : 0);
  const scoreStr = String(Math.floor(sim.score)).padStart(7, '0');
  const bestStr = String(Math.floor(bestScore)).padStart(7, '0');
  const depthStr = String(Math.floor(sim.distance)).padStart(4, '0') + 'm';
  const mult = sim.getMultiplier();

  drawStr(sink, cellW, cellH, 'SCORE', 1, 0.34, p.hudDim, 0);
  drawStr(sink, cellW, cellH, scoreStr, 7, 0.34, p.hudBright, 9);
  drawStr(sink, cellW, cellH, 'ALT', 16, 0.34, p.hudDim, 0);
  if (sim.state === STATES.FREE_SKY) {
    drawStr(sink, cellW, cellH, 'SUMMIT', 20, 0.34, p.hudBright, 10);
  } else {
    drawStr(sink, cellW, cellH, depthStr, 20, 0.34, p.star, 8);
    drawStr(sink, cellW, cellH, `x${mult}`, 28, 0.34, mult > 1 ? p.double : p.hudDim, mult > 1 ? 10 : 0);
  }
  const highCol = COLS - 1 - 5 - bestStr.length;
  drawStr(sink, cellW, cellH, 'HIGH', highCol, 0.34, p.hudDim, 0);
  drawStr(sink, cellW, cellH, bestStr, highCol + 5, 0.34, p.hud, 7);

  if (sim.state === STATES.FREE_SKY) {
    const phaseLabel = sim.skyTime < 18
      ? 'OPEN SKY // ABOVE THE CLOUDS'
      : (sim.skyTime < 42 ? 'STRATOSPHERE // FADING INTO SPACE' : 'DEEP SPACE // FREE FLIGHT');
    drawStr(sink, cellW, cellH, phaseLabel, 1, 1.32, p.hudBright, 6);
  } else {
    const zPal = p.zones[sim.zoneIdx] || p.zones[0];
    const zTag = `Z${sim.zoneIdx + 1}/9:${zPal.name}`;
    drawStr(sink, cellW, cellH, zTag, 1, 1.32, zPal.wallEdge, 6);
    if (sim.combo > 0) {
      const barFill = Math.ceil((sim.comboTimer / 3.2) * 8);
      const bar = '#'.repeat(barFill) + '.'.repeat(8 - barFill);
      const comboTxt = `COMBO ${String(sim.combo).padStart(2, '0')} [${bar}]`;
      drawStr(sink, cellW, cellH, comboTxt, COLS - 1 - comboTxt.length, 1.32, p.star, 7);
    } else {
      const spdKts = Math.round(sim.getNominalScrollSpeed(sim.distance) * 10);
      const velTxt = `VEL:${spdKts}KT`;
      drawStr(sink, cellW, cellH, velTxt, COLS - 1 - velTxt.length, 1.32, p.hudDim, 0);
    }
  }

  drawStr(sink, cellW, cellH, TOP_RULE, 0, 2.25, p.hudDim, 0);
  drawStr(sink, cellW, cellH, BOT_RULE, 0, BOT_RULE_ROW, p.hudDim, 0);

  const botRow = PLAY_BOT + 0.65;
  if (sim.state === STATES.FREE_SKY) {
    drawStr(sink, cellW, cellH, 'SUMMIT CLEARED', 1, botRow, p.star, 8);
    const isTouchUi = f.hasSeenTouch || f.layoutMode === 'portrait' || f.layoutMode === 'landscape';
    const hint = f.showVictoryPlaque
      ? (isTouchUi ? 'FREE FLIGHT' : 'SPACE: NEW RUN')
      : (isTouchUi ? '[ SHOW BANNER ]' : '[ SHOW BANNER ]  SPACE: NEW RUN');
    drawStr(sink, cellW, cellH, hint, COLS - hint.length - 1, botRow, f.showVictoryPlaque ? p.hudDim : p.hud, f.showVictoryPlaque ? 0 : 6);
    return;
  }

  let cursor = 1;
  const t = sim.turtle;
  const drawChip = (tag: string, active: boolean, timer: number, maxT: number, col: string) => {
    if (!active) {
      drawStr(sink, cellW, cellH, tag, cursor, botRow, p.hudDim, 0);
      cursor += tag.length + 2;
    } else {
      let label = tag;
      if (maxT > 0) {
        const pips = Math.max(1, Math.ceil((timer / maxT) * 4));
        label = `${tag}:${'|'.repeat(pips)}`;
      } else {
        label = `${tag}:ON`;
      }
      drawStr(sink, cellW, cellH, label, cursor, botRow, col, 9);
      cursor += label.length + 2;
    }
  };

  drawChip('[S]', t.shield, 0, 0, p.shield);
  drawChip('[M]', t.magnetTimer > 0, t.magnetTimer, 8.5, p.magnet);
  drawChip('[T]', t.turboTimer > 0, t.turboTimer, 5.2, p.turbo);
  drawChip('[C]', t.chronoTimer > 0, t.chronoTimer, 7.0, p.chrono);
  drawChip('[2]', t.doubleTimer > 0, t.doubleTimer, 10.0, p.double);

  let seekerCount = 0;
  if (sim.projectiles) {
    for (let i = 0; i < sim.projectiles.length; i++) {
      if (sim.projectiles[i].type === 'SEEKER') seekerCount++;
    }
  }
  if (seekerCount > 0 && sim.state === STATES.PLAYING) {
    const lockBlink = Math.floor(sim.globalTime * 10) % 2 === 0;
    const alertTxt = seekerCount > 1 ? `! ${seekerCount}x SEEKER !` : '! SEEKER !';
    drawStr(sink, cellW, cellH, alertTxt, COLS - alertTxt.length - 1, botRow, lockBlink ? p.hazardHot : p.warning, lockBlink ? 12 : 6);
  } else if (sim.activeCurrentKind && sim.state === STATES.PLAYING) {
    const gustBlink = Math.floor(sim.globalTime * 12) % 2 === 0;
    const isVertGust = Math.abs(sim.lastDriftY) > Math.abs(sim.lastDriftX);
    let gustTxt: string;
    let gustCol: string;
    if (isVertGust) {
      const up = sim.lastDriftY <= 0;
      gustTxt = sim.activeCurrentKind === 'SOLAR'
        ? (up ? '^^ SOLAR ^^' : 'vv SOLAR vv')
        : (up ? '^^ UPDRAFT' : 'vv DOWNDRAFT');
      gustCol = sim.activeCurrentKind === 'SOLAR' ? p.star : p.exhaust;
    } else {
      const dirTag = sim.lastDriftX >= 0 ? '>>>' : '<<<';
      gustTxt = sim.activeCurrentKind === 'GRAVITY' ? `${dirTag} SHEAR` : `${dirTag} CURRENT`;
      gustCol = sim.activeCurrentKind === 'GRAVITY' ? p.zones[7].accent : p.zones[1].accent;
    }
    drawStr(sink, cellW, cellH, gustTxt, COLS - gustTxt.length - 1, botRow, gustCol, gustBlink ? 11 : 6);
  } else {
    const stateTag = f.autoPlayEnabled && sim.state === STATES.PLAYING
      ? 'AI PILOT'
      : (sim.state === STATES.ATTRACT ? 'ATTRACT' : (sim.state === STATES.PAUSED ? 'PAUSED' : 'ASCENDING'));
    drawStr(sink, cellW, cellH, stateTag, COLS - stateTag.length - 1, botRow, f.autoPlayEnabled ? p.star : p.hudDim, f.autoPlayEnabled ? 8 : 0);
  }
}

function renderAttractOverlay(sink: SceneDrawSink, f: RenderFrameState, p: PhosphorPalette): void {
  const { cellW, cellH } = f;
  const bx = 2;
  const bw = COLS - 4;
  const by = ATTRACT_BOX_Y;
  const bh = ATTRACT_BOX_H;

  sink.fillRect(bx * cellW, by * cellH, bw * cellW, bh * cellH, BG_DARK_ATTRACT);

  const border = '+' + '='.repeat(bw - 2) + '+';
  drawStr(sink, cellW, cellH, border, bx, by, p.hud, 8);
  drawStr(sink, cellW, cellH, border, bx, by + bh - 1, p.hud, 8);
  for (let r = 1; r < bh - 1; r++) {
    drawChar(sink, cellW, cellH, '|', bx, by + r, p.hudDim, 0);
    drawChar(sink, cellW, cellH, '|', bx + bw - 1, by + r, p.hudDim, 0);
  }

  for (let idx = 0; idx < TITLE_ART.length; idx++) {
    drawStr(sink, cellW, cellH, TITLE_ART[idx], COLS / 2, by + 1.4 + idx, idx < 2 ? p.hudBright : p.hud, 10, true);
  }

  drawStr(sink, cellW, cellH, '== 9 CAVERNS // BREACH THE SKY ==', COLS / 2, by + 6.9, p.star, 10, true);

  const bob = Math.sin(f.sim.globalTime * 4) * 0.2;
  drawStr(sink, cellW, cellH, '  (o)  ', COLS / 2, by + 8.6 + bob, p.turtleHead, 10, true);
  drawStr(sink, cellW, cellH, '_/###\\_', COLS / 2, by + 9.6 + bob, p.turtleShell, 11, true);
  drawStr(sink, cellW, cellH, '\\[#@#]/', COLS / 2, by + 10.6 + bob, p.turtleFlipper, 9, true);

  const isTouchUi = f.hasSeenTouch || f.layoutMode === 'portrait' || f.layoutMode === 'landscape';
  if (Math.floor(f.sim.globalTime * 2.4) % 2 === 0) {
    drawStr(
      sink,
      cellW,
      cellH,
      isTouchUi ? '>>> TAP ANYWHERE TO FLY <<<' : '>>> PRESS SPACE OR CLICK TO FLY <<<',
      COLS / 2,
      by + 12.6,
      p.hudBright,
      13,
      true,
    );
  }

  // Pure ASCII checkbox rendered directly on the CRT character grid (a transparent,
  // borderless <button id="btnAttractSfx"> hit-target overlays this row for native iOS click unlock)
  const sfxLabel = f.sfxEnabled
    ? (f.hoveredAttractSfx ? '> [X] SFX: ON <' : '[X] SFX: ON')
    : (f.hoveredAttractSfx ? '> [ ] SFX: OFF <' : '[ ] SFX: OFF');
  const sfxColor = f.hoveredAttractSfx ? p.white : (f.sfxEnabled ? p.hudBright : p.hud);
  const sfxGlow = f.hoveredAttractSfx ? 12 : (f.sfxEnabled ? 10 : 5);
  drawStr(sink, cellW, cellH, sfxLabel, COLS / 2, ATTRACT_SFX_ROW, sfxColor, sfxGlow, true);

  drawStr(sink, cellW, cellH, '* +25   <*> +100   [$] +300 RELIC', COLS / 2, by + 16.5, p.star, 6, true);
  drawStr(sink, cellW, cellH, '[S] SHIELD   [M] MAGNET   [T] TURBO', COLS / 2, by + 17.7, p.shield, 6, true);
  drawStr(sink, cellW, cellH, '[C] CHRONO SLOW      [2] 2X SCORE', COLS / 2, by + 18.9, p.double, 6, true);

  const lbTitle = f.leaderboardGlobal ? '-- GLOBAL HIGH SCORES --' : '-- HIGH SCORES (OFFLINE) --';
  drawStr(sink, cellW, cellH, lbTitle, COLS / 2, by + 20.8, p.hud, 6, true);
  const lbLen = Math.min(5, f.highScores.length);
  let hasPendingAttract = false;
  for (let idx = 0; idx < lbLen; idx++) {
    const entry = f.highScores[idx];
    const rank = `${idx + 1}.`;
    const nm = (entry.name || 'AAA').padEnd(3, ' ');
    const sc = String(entry.score).padStart(7, '0');
    const dp = String(entry.depth || 0).padStart(4, '0') + 'm';
    const mark = entry.pending ? ' *' : '';
    if (entry.pending) hasPendingAttract = true;
    const rowColor = entry.pending ? p.hudDim : (idx === 0 ? p.star : p.hud);
    drawStr(sink, cellW, cellH, `${rank} ${nm}  ${sc}  ${dp}${mark}`, COLS / 2, by + 22.0 + idx, rowColor, idx === 0 && !entry.pending ? 7 : 0, true);
  }
  if (hasPendingAttract) {
    drawStr(sink, cellW, cellH, '* PENDING SYNC', COLS / 2, by + 27.1, p.hudDim, 0, true);
  }
}

function renderPauseOverlay(sink: SceneDrawSink, f: RenderFrameState, p: PhosphorPalette): void {
  const { cellW, cellH } = f;
  const bw = 34;
  const bh = 7;
  const bx = Math.floor((COLS - bw) / 2);
  const by = Math.floor(PLAY_TOP + (PLAY_ROWS - bh) / 2);

  sink.fillRect(bx * cellW, by * cellH, bw * cellW, bh * cellH, BG_DARK_PAUSE);

  const border = '+' + '='.repeat(bw - 2) + '+';
  drawStr(sink, cellW, cellH, border, bx, by, p.hud, 9);
  drawStr(sink, cellW, cellH, border, bx, by + bh - 1, p.hud, 9);
  for (let r = 1; r < bh - 1; r++) {
    drawChar(sink, cellW, cellH, '|', bx, by + r, p.hud, 4);
    drawChar(sink, cellW, cellH, '|', bx + bw - 1, by + r, p.hud, 4);
  }
  const isTouchUi = f.hasSeenTouch || f.layoutMode === 'portrait' || f.layoutMode === 'landscape';
  drawStr(sink, cellW, cellH, 'FLIGHT PAUSED', COLS / 2, by + 2, p.hudBright, 11, true);
  drawStr(sink, cellW, cellH, isTouchUi ? 'TAP ANYWHERE TO RESUME' : 'SPACE / P / CLICK TO RESUME', COLS / 2, by + 4, p.star, 6, true);
}

function renderGameOverOverlay(sink: SceneDrawSink, f: RenderFrameState, p: PhosphorPalette): void {
  const { sim, cellW, cellH } = f;
  const bw = 42;
  const bh = 21;
  const bx = Math.floor((COLS - bw) / 2);
  const by = Math.floor(PLAY_TOP + (PLAY_ROWS - bh) / 2);

  sink.fillRect(bx * cellW, by * cellH, bw * cellW, bh * cellH, BG_DARK_GAMEOVER);

  const border = '+' + '='.repeat(bw - 2) + '+';
  drawStr(sink, cellW, cellH, border, bx, by, p.hazard, 10);
  drawStr(sink, cellW, cellH, border, bx, by + bh - 1, p.hazard, 10);
  for (let r = 1; r < bh - 1; r++) {
    drawChar(sink, cellW, cellH, '|', bx, by + r, p.hazard, 0);
    drawChar(sink, cellW, cellH, '|', bx + bw - 1, by + r, p.hazard, 0);
  }

  drawStr(sink, cellW, cellH, '***  S H E L L   C R A S H  ***', COLS / 2, by + 1.5, p.hazard, 13, true);
  drawStr(sink, cellW, cellH, sim.crashCause, COLS / 2, by + 3.0, p.warning, 8, true);
  drawStr(sink, cellW, cellH, '-'.repeat(bw - 4), bx + 2, by + 4.3, p.hudDim, 0);

  const drawStatRow = (idx: number, k: string, v: string, col: string) => {
    const rowY = by + 5.6 + idx * 1.25;
    drawStr(sink, cellW, cellH, k, bx + 4, rowY, p.hudDim, 0);
    drawStr(sink, cellW, cellH, v, bx + bw - 4 - v.length, rowY, col, 8);
  };
  drawStatRow(0, 'FINAL SCORE', String(Math.floor(sim.score)).padStart(7, '0'), p.hudBright);
  drawStatRow(1, 'ALTITUDE   ', `${Math.floor(sim.distance)}m`, p.star);
  drawStatRow(2, 'SEED       ', f.activeSeed, p.hud);
  drawStatRow(3, 'GEMS / MAX COMBO', `${sim.gemsCollected} / x${sim.maxCombo}`, p.gem);
  drawStatRow(4, 'NEAR MISS / BAITED', `${sim.nearMissCount} / ${sim.missilesBaited}`, p.shield);

  const goLbTitle = f.leaderboardGlobal ? '-- GLOBAL LEADERBOARD --' : '-- LEADERBOARD (OFFLINE) --';
  drawStr(sink, cellW, cellH, goLbTitle, COLS / 2, by + 12.4, p.hud, 6, true);
  const lbLen = Math.min(5, f.highScores.length);
  let hasPendingGo = false;
  for (let idx = 0; idx < lbLen; idx++) {
    const entry = f.highScores[idx];
    const sc = String(entry.score).padStart(7, '0');
    const dp = String(entry.depth || 0).padStart(4, '0') + 'm';
    const mark = entry.pending ? ' *' : '';
    if (entry.pending) hasPendingGo = true;
    const rowColor = entry.pending ? p.hudDim : (idx === 0 ? p.star : p.hud);
    drawStr(sink, cellW, cellH, `${idx + 1}. ${(entry.name || 'AAA').padEnd(3, ' ')}  ${sc}  ${dp}${mark}`, COLS / 2, by + 13.6 + idx, rowColor, 0, true);
  }
  if (hasPendingGo) {
    drawStr(sink, cellW, cellH, '* PENDING SYNC', COLS / 2, by + 18.4, p.hudDim, 0, true);
  }

  const isTouchUi = f.hasSeenTouch || f.layoutMode === 'portrait' || f.layoutMode === 'landscape';
  if (!f.pendingHighScore && Math.floor(sim.globalTime * 2.5) % 2 === 0) {
    drawStr(
      sink,
      cellW,
      cellH,
      isTouchUi ? 'TAP ANYWHERE TO FLY AGAIN' : 'PRESS SPACE OR CLICK TO FLY AGAIN',
      COLS / 2,
      by + 19.3,
      p.hudBright,
      12,
      true,
    );
  }
}

export function renderScene(
  f: RenderFrameState,
  sink: SceneDrawSink,
  state: SceneState,
): { interpA: number; visualBankDir: number } {
  const p = f.palette;
  const { sim, cellW, cellH } = f;
  const cssW = f.canvasCssW;
  const t = sim.turtle;
  const halfW = cellW * 0.5;
  const halfH = cellH * 0.5;
  const interpA = (sim.state === STATES.PAUSED || sim.state === STATES.GAMEOVER)
    ? 1
    : Math.max(0, Math.min(1, f.alpha));

  // Unified interpolation clock for turtle, walls, hazards, sonar, and lock-on/tether lines:
  // keeps visual collision boundaries in exact phase on 60 Hz (alpha=1.000) and eliminates
  // 60 Hz avatar stair-stepping on 80-240 Hz displays.
  const turtleAlpha = interpA;
  const turtleX = f.prevTurtleX + (t.x - f.prevTurtleX) * turtleAlpha;
  const turtleY = f.prevTurtleY + (t.y - f.prevTurtleY) * turtleAlpha;

  // Flush zero-reflow touch-deck puck visual at rAF cadence (never during pointermove)
  f.onFlushDeckPuck();

  let sx = 0;
  let sy = 0;
  if (f.shakeTimer > 0) {
    const shakeScale = Math.max(0.5, Math.min(1.6, cellH / 16));
    const mag = f.shakeAmp * shakeScale * (f.shakeTimer / 0.45);
    const lim = f.shakeAmp * shakeScale;
    sx = (Math.random() * 2 - 1) * Math.min(lim, mag);
    sy = (Math.random() * 2 - 1) * Math.min(lim, mag);
  }

  sink.beginFrame(f, sx, sy);
  sink.beginPlayfieldClip(f, sx, sy);
  sink.setAlpha(1);

  // 1. Background atmosphere: cavern depth dust OR Free Sky clouds fading into Deep Space
  if (sim.state === STATES.FREE_SKY) {
    const skyT = sim.skyTime;
    const cloudIn = Math.min(1, skyT / 3.0);
    const cloudOut = skyT <= 18 ? 1 : Math.max(0, 1 - (skyT - 18) / 20);
    const cloudVis = cloudIn * cloudOut;
    const spaceVis = skyT <= 20 ? 0 : Math.min(1, (skyT - 20) / 24);

    if (cloudVis > 0.01) {
      if (p.id === 'P39') {
        sink.fillVerticalGradient(0, PLAY_TOP * cellH, cssW, PLAY_CLIP_ROWS * cellH, 110, 62, 18, 0.14 * cloudVis);
      } else if (p.id === 'P31') {
        sink.fillVerticalGradient(0, PLAY_TOP * cellH, cssW, PLAY_CLIP_ROWS * cellH, 24, 92, 52, 0.12 * cloudVis);
      } else {
        sink.fillVerticalGradient(0, PLAY_TOP * cellH, cssW, PLAY_CLIP_ROWS * cellH, 34, 82, 126, 0.20 * cloudVis);
      }
    }

    if (cloudVis > 0.02) {
      const cloudColor = p.id === 'P39' ? '#d9a45b' : (p.id === 'P31' ? '#5ed188' : '#8cb8d6');
      for (let i = 0; i < f.skyClouds.length; i++) {
        const cl = f.skyClouds[i];
        sink.setAlpha(cl.alpha * cloudVis);
        for (let li = 0; li < cl.art.length; li++) {
          drawStrFloat(sink, cellW, cellH, cl.art[li], cl.x, PLAY_TOP + cl.y + li, cloudColor, 0, true);
        }
      }
      sink.setAlpha(1);
    }

    if (spaceVis > 0.01) {
      const starColor = p.id === 'P39' ? '#e8c488' : (p.id === 'P31' ? '#7ce8a3' : '#b7d4e8');
      for (let i = 0; i < f.spaceStars.length; i++) {
        const st = f.spaceStars[i];
        const twinkle = 0.65 + 0.35 * Math.sin(st.phase);
        sink.setAlpha((0.14 + 0.24 * twinkle) * spaceVis);
        sink.drawGlyphPx(st.ch, st.x * cellW + halfW, (PLAY_TOP + st.y) * cellH + halfH, starColor, 0);
      }
      for (let i = 0; i < f.spaceLandmarks.length; i++) {
        const lm = f.spaceLandmarks[i];
        sink.setAlpha(lm.alpha * spaceVis);
        for (let li = 0; li < lm.art.length; li++) {
          drawStrFloat(sink, cellW, cellH, lm.art[li], lm.x, PLAY_TOP + lm.y + li, starColor, 0, true);
        }
      }
      sink.setAlpha(1);
    }
  } else {
    for (let i = 0; i < f.bgDust.length; i++) {
      const d = f.bgDust[i];
      sink.drawGlyphPx(d.ch, d.x * cellW + halfW, (PLAY_TOP + d.y) * cellH + halfH, p.bgGlyph, 0);
    }
  }

  if (t.chronoTimer > 0) {
    sink.fillRect(0, PLAY_TOP * cellH, cssW, PLAY_CLIP_ROWS * cellH, CHRONO_TINT);
  }

  // 1b. Non-lethal environmental currents (Cross-Currents, Thermal Updrafts, Gravity & Solar Winds)
  if (sim.currents && sim.currents.length > 0 && sim.state !== STATES.FREE_SKY) {
    for (let ci = 0; ci < sim.currents.length; ci++) {
      const cur = sim.currents[ci];
      const prev = f.prevEntityPos.get(cur);
      const curY = prev ? (prev.y + (cur.y - prev.y) * interpA) : cur.y;
      const halfBand = cur.h * 0.5;
      const yTop = curY - halfBand;
      const yBot = curY + halfBand;
      if (yBot < -1 || yTop > PLAY_CLIP_ROWS + 1) continue;
      const isVert = Math.abs(cur.fy) > Math.abs(cur.fx);
      const primaryGlyph = isVert ? (cur.fy <= 0 ? '^' : 'v') : (cur.fx > 0 ? '>' : '<');
      const streakGlyph = isVert ? '|' : (cur.kind === 'WATER' ? '~' : '-');
      const col = cur.kind === 'WATER'
        ? p.zones[1].accent
        : (cur.kind === 'THERMAL'
          ? p.exhaust
          : (cur.kind === 'GRAVITY' ? p.zones[7].accent : p.star));
      const activeOnTurtle = Math.abs(t.y - curY) < halfBand;
      const curGlow = activeOnTurtle ? 6 : 3;

      const stepRows = 1.65;
      const driftX = (cur.phase * (cur.fx >= 0 ? 1.1 : -1.1)) % 5;
      const driftY = isVert ? ((cur.phase * 0.65) % stepRows) * (cur.fy <= 0 ? -1 : 1) : 0;
      for (let rOff = -halfBand + 0.6; rOff <= halfBand - 0.5; rOff += stepRows) {
        const rowY = curY + rOff + driftY;
        if (rowY < 0 || rowY >= PLAY_CLIP_ROWS) continue;
        const edgeFade = Math.min(1, (halfBand - Math.abs(rowY - curY)) / 1.4);
        if (edgeFade <= 0.05) continue;
        const tRow = sim.getRowAtY(rowY);
        const minC = tRow && tRow.left >= 0 ? tRow.left + 2 : 3;
        const maxC = tRow && tRow.right < COLS ? tRow.right - 2 : COLS - 3;
        const py = (PLAY_TOP + rowY) * cellH + halfH;
        const rowPhase = Math.round(rOff * 2);
        sink.setAlpha((activeOnTurtle ? 0.62 : 0.46) * edgeFade);
        for (let c = minC + (((driftX + (rowPhase & 3) * 1.3) % 5) + 5) % 5; c <= maxC; c += 5) {
          sink.drawGlyphPx(primaryGlyph, c * cellW + halfW, py, col, curGlow);
          const trailC = isVert ? c : (cur.fx > 0 ? c - 1 : c + 1);
          if (!isVert && trailC >= minC && trailC <= maxC) {
            sink.drawGlyphPx(streakGlyph, trailC * cellW + halfW, py, col, curGlow);
          }
        }
      }
      sink.setAlpha(1);
    }
  }

  // 1c. Bioluminescent Abyss (Zone 7, idx 6) expanding ASCII sonar ring
  if (sim.zoneIdx === 6 && sim.state === STATES.PLAYING) {
    const sonarPhase = (sim.globalTime % 2.1) / 2.1;
    const sonarR = 2.5 + sonarPhase * 22;
    const sonarAlpha = (1 - sonarPhase) * 0.36;
    if (sonarAlpha > 0.02) {
      const sonarCol = p.zones[6].wallEdge;
      sink.setAlpha(sonarAlpha);
      const steps = 28;
      for (let k = 0; k < steps; k++) {
        const a = (k / steps) * Math.PI * 2;
        const rx = turtleX + Math.cos(a) * sonarR;
        const ry = turtleY + Math.sin(a) * sonarR * 0.62;
        if (rx < 1 || rx >= COLS - 1 || ry < 0 || ry >= PLAY_CLIP_ROWS) continue;
        const ch = Math.abs(Math.cos(a)) > 0.7 ? (Math.cos(a) > 0 ? ')' : '(') : '.';
        sink.drawGlyphPx(ch, rx * cellW + halfW, (PLAY_TOP + ry) * cellH + halfH, sonarCol, 4);
      }
      sink.setAlpha(1);
    }
  }

  // 2. Tunnel walls & fork pillars
  const currTotalScroll = sim.generatedRows + sim.scrollRowAccum;
  const scrollDelta = currTotalScroll - f.prevTotalScroll;
  const renderScrollAccum = (scrollDelta >= -0.001 && scrollDelta <= 3.0)
    ? (f.prevTotalScroll + scrollDelta * interpA) - sim.generatedRows
    : sim.scrollRowAccum;

  for (let i = 0; i < sim.tunnelRows.length; i++) {
    const row = sim.tunnelRows[i];
    if (row.openSky) continue;
    const screenRow = PLAY_TOP + (i - TOP_BUFFER_ROWS) + renderScrollAccum;
    if (screenRow < PLAY_TOP - 1.2 || screenRow > PLAY_CLIP_BOT + 1.0) continue;
    sink.drawTunnelRow(row, screenRow, p);
  }

  // 3. Collectibles (interpolated for 90Hz/120Hz smoothness)
  for (let i = 0; i < sim.collectibles.length; i++) {
    const c = sim.collectibles[i];
    const prev = f.prevEntityPos.get(c);
    const rx = prev ? (prev.x + (c.x - prev.x) * interpA) : c.x;
    const ry = prev ? (prev.y + (c.y - prev.y) * interpA) : c.y;
    const syRow = PLAY_TOP + ry;
    if (syRow < PLAY_TOP - 1 || syRow > PLAY_CLIP_BOT + 1) continue;
    const blink = Math.sin(c.pulse) > 0;

    if (c.type === 'STAR') {
      drawStrFloat(sink, cellW, cellH, blink ? '*' : '+', rx, syRow, p.star, 9, true);
    } else if (c.type === 'GEM') {
      drawStrFloat(sink, cellW, cellH, blink ? '<*>' : '<+>', rx, syRow, p.gem, 11, true);
    } else if (c.type === 'RELIC') {
      drawStrFloat(sink, cellW, cellH, blink ? '[$]' : '{$}', rx, syRow, p.relic, 13, true);
    } else {
      const txt = powerupTxt(c.type, blink);
      if (txt) {
        drawStrFloat(sink, cellW, cellH, txt, rx, syRow, powerupColor(c.type, p), 14, true);
      }
    }
  }

  // 4. Obstacles (interpolated for 90Hz/120Hz smoothness)
  const shipPxX = turtleX * cellW + halfW;
  const shipPxY = (PLAY_TOP + turtleY) * cellH + halfH;

  for (let i = 0; i < sim.obstacles.length; i++) {
    const ob = sim.obstacles[i];
    const prev = f.prevEntityPos.get(ob);
    const rx = prev ? (prev.x + (ob.x - prev.x) * interpA) : ob.x;
    const ry = prev ? (prev.y + (ob.y - prev.y) * interpA) : ob.y;
    const syRow = PLAY_TOP + ry;
    if (syRow < PLAY_TOP - 6 || syRow > PLAY_CLIP_BOT + 6) continue;

    if (ob.type === 'SPIKE') {
      const bodyLen = Math.max(2, Math.round(ob.w) - 1);
      const txt = ob.side < 0 ? '='.repeat(bodyLen) + '>' : '<' + '='.repeat(bodyLen);
      drawStrFloat(sink, cellW, cellH, txt, rx, syRow, p.hazard, 10, true);
    } else if (ob.type === 'ROCK') {
      drawStrFloat(sink, cellW, cellH, '.-.', rx, syRow - 0.85, p.hazardHot, 6, true);
      drawStrFloat(sink, cellW, cellH, '(###)', rx, syRow, p.hazard, 9, true);
      drawStrFloat(sink, cellW, cellH, "'-'", rx, syRow + 0.85, p.hazardHot, 6, true);
    } else if (ob.type === 'DRONE') {
      const core = Math.floor(sim.globalTime * 10) % 2 === 0 ? 'O' : 'X';
      drawStrFloat(sink, cellW, cellH, `<-${core}->`, rx, syRow, p.hazardHot, 12, true);
    } else if (ob.type === 'TURRET') {
      const charging = ob.shotsLeft > 0 && ob.y >= 0.4 && (ob.charge / ob.fireInterval) >= 0.4;
      const flash = charging && Math.floor(sim.globalTime * 18) % 2 === 0;
      const core = ob.shotsLeft <= 0 ? 'x' : (flash ? '!' : 'o');
      const txt = ob.side < 0 ? `[=${core}>` : `<${core}=]`;
      drawStrFloat(sink, cellW, cellH, txt, rx, syRow, flash ? p.warning : (ob.shotsLeft <= 0 ? p.hudDim : p.hazard), flash ? 14 : 9, true);
    } else if (ob.type === 'MISSILE_POD') {
      const locking = ob.armed && !ob.launched;
      const flash = locking && Math.floor(sim.globalTime * 22) % 2 === 0;
      if (locking && sim.state === STATES.PLAYING) {
        // Radar lock-on laser sightline anchored to interpolated turtle position
        sink.drawDashedLine(
          rx * cellW + halfW,
          syRow * cellH + halfH,
          shipPxX,
          shipPxY,
          4,
          5,
          flash ? p.warning : p.hazard,
          flash ? 0.55 : 0.25,
          Math.max(1, cellH * 0.08),
        );
      }
      const txt = ob.launched
        ? '[--]'
        : (ob.side < 0 ? (flash ? '[!M>' : '[=M>') : (flash ? '<M!]' : '<M=]'));
      const col = ob.launched ? p.hudDim : (flash ? p.warning : p.hazardHot);
      drawStrFloat(sink, cellW, cellH, txt, rx, syRow, col, flash ? 15 : 10, true);
    } else if (ob.type === 'SWEEP_LASER') {
      const rPhase = prev ? (prev.phase + (ob.phase - prev.phase) * interpA) : ob.phase;
      const seg = getSweepLaserSegment(ob, ry, rPhase);
      const steps = Math.max(4, Math.ceil(ob.len));
      const dxStep = (seg.bx - seg.ax) / steps;
      const dyStep = (seg.by - seg.ay) / steps;
      const slope = dyStep / (Math.abs(dxStep) > 1e-3 ? dxStep : 1e-3);
      const flicker = Math.floor(sim.globalTime * 22) % 2 === 0;
      let beamCh = flicker ? '=' : '-';
      if (slope > 0.22) beamCh = '\\';
      else if (slope < -0.22) beamCh = '/';
      drawStrFloat(sink, cellW, cellH, '[+]', seg.ax, PLAY_TOP + seg.ay, p.warning, 10, true);
      for (let k = 1; k < steps; k++) {
        const gx = seg.ax + dxStep * k;
        const gy = PLAY_TOP + seg.ay + dyStep * k;
        if (gy < PLAY_TOP - 1 || gy > PLAY_CLIP_BOT + 1) continue;
        sink.drawGlyphPx(beamCh, gx * cellW + halfW, gy * cellH + halfH, p.hazard, 14);
      }
      drawStrFloat(sink, cellW, cellH, flicker ? '*' : '+', seg.bx, PLAY_TOP + seg.by, p.hazardHot, 15, true);
    } else if (ob.type === 'LASER') {
      drawStrFloat(sink, cellW, cellH, '[=', ob.left + 0.5, syRow, p.warning, 8, false);
      drawStrFloat(sink, cellW, cellH, '=]', ob.right - 1.5, syRow, p.warning, 8, false);
      const span = Math.max(0, Math.floor(ob.right - ob.left - 3));
      if (isLaserActive(ob)) {
        const beam = (Math.floor(sim.globalTime * 24) % 2 === 0 ? '=' : '#').repeat(span);
        drawStrFloat(sink, cellW, cellH, beam, ob.left + 2.5, syRow, p.hazard, 16, false);
      } else if (isLaserWarning(ob)) {
        if (Math.floor(sim.globalTime * 16) % 2 === 0) {
          const warn = '.'.repeat(span);
          drawStrFloat(sink, cellW, cellH, warn, ob.left + 2.5, syRow, p.warning, 6, false);
          drawStrFloat(sink, cellW, cellH, '!', (ob.left + ob.right) / 2, syRow, p.warning, 10, true);
        }
      }
    }
  }

  // 4b. Active Projectiles (Turret Bolts & Heat-Seeking Missiles, interpolated)
  if (sim.projectiles && sim.projectiles.length > 0) {
    for (let i = 0; i < sim.projectiles.length; i++) {
      const pr = sim.projectiles[i];
      const prev = f.prevEntityPos.get(pr);
      const rx = prev ? (prev.x + (pr.x - prev.x) * interpA) : pr.x;
      const ry = prev ? (prev.y + (pr.y - prev.y) * interpA) : pr.y;
      const pyRow = PLAY_TOP + ry;
      if (pyRow < PLAY_TOP - 2 || pyRow > PLAY_CLIP_BOT + 2) continue;
      if (pr.type === 'BOLT') {
        const txt = pr.vx >= 0 ? '==>' : '<==';
        drawStrFloat(sink, cellW, cellH, txt, rx, pyRow, p.warning, 13, true);
      } else if (pr.type === 'SEEKER') {
        const lowFuel = pr.fuel <= 1.0;
        const ejecting = pr.boostTimer > 0;
        const nose = seekerGlyph(pr.ang);
        const blink = Math.floor(sim.globalTime * (lowFuel ? 12 : 20)) % 2 === 0;
        // Faint lock-on tether anchored to interpolated turtle position
        if (!lowFuel && !ejecting && sim.state === STATES.PLAYING) {
          const distToShip = Math.hypot(turtleX - rx, turtleY - ry);
          if (distToShip < 13) {
            sink.drawDashedLine(
              rx * cellW + halfW,
              pyRow * cellH + halfH,
              shipPxX,
              shipPxY,
              2,
              6,
              p.warning,
              Math.max(0.08, (1 - distToShip / 13) * 0.28),
              Math.max(1, cellH * 0.06),
            );
          }
        }
        const col = lowFuel
          ? (blink ? p.warning : p.hudDim)
          : (ejecting ? p.warning : (blink ? p.hazardHot : p.warning));
        drawStrFloat(sink, cellW, cellH, nose, rx, pyRow, col, lowFuel ? 7 : 16, true);
        const tailX = rx - Math.cos(pr.ang) * 1.1;
        const tailY = pyRow - Math.sin(pr.ang) * 0.72;
        const tailCh = lowFuel ? (blink ? ':' : '.') : (ejecting ? '.' : (blink ? '*' : 'o'));
        const tailCol = lowFuel ? p.hudDim : p.hazard;
        drawStrFloat(sink, cellW, cellH, tailCh, tailX, tailY, tailCol, lowFuel ? 3 : 12, true);
      }
    }
  }

  // 5. Flying ASCII Turtle (zero-lag 1:1 presentation on pointer, smooth interpolation on keyboard)
  if (sim.state !== STATES.CRASHING && sim.state !== STATES.GAMEOVER) {
    const tx = turtleX;
    const ty = PLAY_TOP + turtleY;
    const renderBank = f.prevTurtleBank + (t.bank - f.prevTurtleBank) * turtleAlpha;
    if (state.visualBankDir === 0) {
      if (renderBank < -0.38) state.visualBankDir = -1;
      else if (renderBank > 0.38) state.visualBankDir = 1;
    } else if (state.visualBankDir < 0) {
      if (renderBank > 0.38) state.visualBankDir = 1;
      else if (renderBank > -0.22) state.visualBankDir = 0;
    } else {
      if (renderBank < -0.38) state.visualBankDir = -1;
      else if (renderBank < 0.22) state.visualBankDir = 0;
    }
    const blinkHide = t.invulnTimer > 0 && Math.floor(sim.globalTime * 18) % 2 === 0;

    if (!blinkHide) {
      if (t.magnetTimer > 0) {
        const r = 2.8 + Math.sin(sim.globalTime * 12) * 0.5;
        drawStrFloat(sink, cellW, cellH, '~', tx - r, ty, p.magnet, 8, true);
        drawStrFloat(sink, cellW, cellH, '~', tx + r, ty, p.magnet, 8, true);
        drawStrFloat(sink, cellW, cellH, '~', tx, ty - 2.3, p.magnet, 8, true);
      }

      if (t.turboTimer > 0) {
        const spin = Math.floor(sim.globalTime * 20) % 2 === 0;
        drawStrFloat(sink, cellW, cellH, '/^\\', tx, ty - 1.2, p.exhaustHot, 14, true);
        drawStrFloat(sink, cellW, cellH, spin ? '(@@@)' : '(@#@)', tx, ty - 0.1, p.turbo, 16, true);
        drawStrFloat(sink, cellW, cellH, spin ? '|||' : '!!!', tx, ty + 1.0, p.exhaust, 12, true);
      } else {
        const flap = Math.floor(sim.globalTime * 11) % 2 === 0;
        let head = '(o)';
        let row1: string;
        let row2: string;
        if (state.visualBankDir < 0) {
          head = '(o) ';
          row1 = '_/###\\';
          row2 = '\\[#@#]>';
        } else if (state.visualBankDir > 0) {
          head = ' (o)';
          row1 = '/###\\_';
          row2 = '<[#@#]/';
        } else if (flap) {
          row1 = '_/###\\_';
          row2 = '\\[#@#]/';
        } else {
          row1 = ' /###\\ ';
          row2 = '<[#@#]>';
        }
        drawStrFloat(sink, cellW, cellH, head, tx, ty - 1.15, p.turtleHead, 10, true);
        drawStrFloat(sink, cellW, cellH, row1, tx, ty - 0.15, p.turtleShell, 11, true);
        drawStrFloat(sink, cellW, cellH, row2, tx, ty + 0.85, p.turtleFlipper, 9, true);
      }

      if (t.shield) {
        const pulse = Math.floor(sim.globalTime * 8) % 2 === 0;
        drawStrFloat(sink, cellW, cellH, pulse ? '.---.' : ',---,', tx, ty - 2.05, p.shield, 12, true);
        drawStrFloat(sink, cellW, cellH, '(', tx - 4.2, ty - 0.2, p.shield, 12, true);
        drawStrFloat(sink, cellW, cellH, ')', tx + 4.2, ty - 0.2, p.shield, 12, true);
        drawStrFloat(sink, cellW, cellH, pulse ? "'---'" : '`---`', tx, ty + 1.75, p.shield, 12, true);
      }
    }
  }

  // 6. Particles & floating texts
  for (let i = 0; i < f.particles.length; i++) {
    const pt = f.particles[i];
    sink.setAlpha(Math.max(0, Math.min(1, pt.life / pt.maxLife)));
    drawStrFloat(sink, cellW, cellH, pt.ch, pt.x, PLAY_TOP + pt.y, pt.color, 8, true);
  }
  sink.setAlpha(1);

  for (let i = 0; i < f.floatTexts.length; i++) {
    const ft = f.floatTexts[i];
    sink.setAlpha(Math.max(0, Math.min(1, ft.life / ft.maxLife)));
    drawStrFloat(sink, cellW, cellH, ft.text, ft.x, PLAY_TOP + ft.y, ft.color, 10, true);
  }
  sink.setAlpha(1);

  // 6b. Pointer target crosshair + tether & touch guide reticle (flushed BEFORE banners/overlays/flash)
  if (f.pointerActive &&
      (sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY)) {
    const lagDist = Math.hypot(f.pointerTargetX - turtleX, f.pointerTargetY - turtleY);
    if (lagDist > 1.25) {
      const leadAlpha = Math.min(0.42, (lagDist - 1.25) * 0.14);
      const tgtPxX = f.pointerTargetX * cellW + halfW;
      const tgtPxY = (PLAY_TOP + f.pointerTargetY) * cellH + halfH;
      const arm = Math.max(4, Math.min(9, cellH * 0.45));
      const lw = Math.max(1, cellH * 0.08);
      sink.drawDashedLine(shipPxX, shipPxY, tgtPxX, tgtPxY, 3, 4, p.accent, leadAlpha * 0.6, lw);
      sink.drawLine(tgtPxX - arm, tgtPxY, tgtPxX + arm, tgtPxY, p.accent, leadAlpha, lw);
      sink.drawLine(tgtPxX, tgtPxY - arm, tgtPxX, tgtPxY + arm, p.accent, leadAlpha, lw);
    }
  }

  if (f.touchVisualAlpha > 0.02 && f.lastPointerType === 'touch' &&
      (sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY)) {
    const rect = sink.getCanvasRect(f);
    const fx = f.touchCurrClientX - rect.left;
    const fy = f.touchCurrClientY - rect.top;
    const ax = f.touchAnchorClientX - rect.left;
    const ay = f.touchAnchorClientY - rect.top;
    const rThumb = Math.max(12, Math.min(24, cellH * 1.35));
    const minY = PLAY_TOP * cellH - rThumb;
    const maxY = PLAY_CLIP_BOT * cellH + rThumb;
    if (Math.max(ax, fx) >= -rThumb && Math.min(ax, fx) <= cssW + rThumb &&
        Math.max(ay, fy) >= minY && Math.min(ay, fy) <= maxY) {
      const lw = Math.max(1, cellH * 0.09);
      const dax = ax - sx;
      const day = ay - sy;
      const dfx = fx - sx;
      const dfy = fy - sy;
      sink.drawCircle(dax, day, rThumb * 0.35, 16, p.accent, 0.18 * f.touchVisualAlpha, lw);
      sink.drawDashedLine(dax, day, dfx, dfy, 3, 4, p.accent, 0.22 * f.touchVisualAlpha, lw);
      sink.drawCircle(dfx, dfy, rThumb, 24, p.accent, 0.34 * f.touchVisualAlpha, lw);
    }
  }

  // Painter-order boundary: flush lock-on, seeker, pointer, and touch lines BEFORE
  // banners, victory plaque, modal overlays, and screen flash.
  sink.flushLines();

  // 7. Zone banner / Free-Sky ASCII victory plaque
  if (sim.state === STATES.FREE_SKY && f.showVictoryPlaque) {
    renderFreeSkyVictoryPlaque(sink, state, f, p);
  } else if (f.bannerTimer > 0 && sim.state === STATES.PLAYING) {
    sink.setAlpha(Math.min(1, f.bannerTimer * 1.5));
    const hasSub = f.bannerSub.length > 0;
    const by = PLAY_TOP + 0.65;
    const boxH = hasSub ? 2.15 : 1.15;
    const contentW = Math.max(f.bannerText.length, f.bannerSub.length);
    const boxW = Math.min(COLS - 2, contentW + 4);
    const bx = Math.floor((COLS - boxW) / 2);
    sink.fillRect(bx * cellW, by * cellH, boxW * cellW, boxH * cellH, BG_DARK_BANNER);
    drawChar(sink, cellW, cellH, '|', bx, by + 0.08, p.hud, 4);
    drawChar(sink, cellW, cellH, '|', bx + boxW - 1, by + 0.08, p.hud, 4);
    drawStr(sink, cellW, cellH, f.bannerText, COLS / 2, by + 0.08, p.hudBright, 10, true);
    if (hasSub) {
      drawChar(sink, cellW, cellH, '|', bx, by + 1.08, p.hud, 4);
      drawChar(sink, cellW, cellH, '|', bx + boxW - 1, by + 1.08, p.hud, 4);
      drawStr(sink, cellW, cellH, f.bannerSub, COLS / 2, by + 1.08, p.star, 6, true);
    }
    sink.setAlpha(1);
  }

  // 8. State overlays
  if (sim.state === STATES.ATTRACT) renderAttractOverlay(sink, f, p);
  if (sim.state === STATES.PAUSED) renderPauseOverlay(sink, f, p);
  if (sim.state === STATES.GAMEOVER) renderGameOverOverlay(sink, f, p);

  // 9. Screen flash (always above playfield entities, lines, and overlays)
  if (f.flashTimer > 0) {
    sink.fillRect(0, PLAY_TOP * cellH, cssW, PLAY_CLIP_ROWS * cellH, f.flashColor, Math.min(0.28, f.flashTimer * 1.4));
  }

  sink.endPlayfieldClip();

  // 10. Top & bottom HUD bars
  renderHud(sink, f, p);

  sink.endFrame(f, sx, sy);

  state.renderResult.interpA = interpA;
  state.renderResult.visualBankDir = state.visualBankDir;
  return state.renderResult;
}
