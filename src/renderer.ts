import {
  PLAY_TOP,
  PLAY_ROWS,
  TerrapinSim,
} from './game-core.ts';
import { GlyphAtlas } from './glyph-atlas.ts';
import {
  wallChar,
  seekerGlyph,
  createSceneState,
  resetSceneState,
  createCanvasRectCache,
  hitTestVictoryButtons,
  drawTunnelRowGlyphs,
  renderScene,
  type SceneDrawSink,
  type TunnelRowGlyphTarget,
} from './scene-draw.ts';
import type { HighScoreEntry, LayoutMode, PhosphorPalette, TouchMode, TunnelRow } from './types.ts';

export { wallChar, seekerGlyph };

export interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  ch: string;
  color: string;
  life: number;
  maxLife: number;
}

export interface FloatText {
  x: number;
  y: number;
  text: string;
  color: string;
  life: number;
  maxLife: number;
}

export interface BgDust {
  x: number;
  y: number;
  speed: number;
  ch: string;
}

export interface SkyCloud {
  x: number;
  y: number;
  speed: number;
  alpha: number;
  art: string[];
}

export interface SpaceStar {
  x: number;
  y: number;
  speed: number;
  phase: number;
  ch: string;
}

export interface SpaceLandmark {
  x: number;
  y: number;
  speed: number;
  alpha: number;
  art: string[];
}

export interface EntityPrevPos {
  x: number;
  y: number;
  phase: number;
}

export interface VictoryButton {
  id: 'restart' | 'next' | 'hide';
  col0: number;
  col1: number;
  row0: number;
  row1: number;
}

export type VictoryAction = 'restart' | 'next' | 'hide' | 'show';

export interface RendererStats {
  backend: 'webgl2' | 'canvas2d';
  maxInstancesUsed: number;
  maxLineVertsUsed: number;
  batchFlushes: number;
  overflowFlushes: number;
  lastFrameInstances: number;
  lastFrameLineVerts: number;
  lastFrameBatchFlushes: number;
  instanceCapacity: number;
  lineVertCapacity: number;
}

export interface RenderFrameState {
  sim: TerrapinSim;
  palette: PhosphorPalette;
  alpha: number;
  cellW: number;
  cellH: number;
  dpr: number;
  canvasCssW: number;
  canvasCssH: number;
  canvasRect: DOMRect | null;
  glyphFont: string;
  glowScale: number;
  crtEffectsOn: boolean;
  shakeAmp: number;
  shakeTimer: number;
  flashColor: string;
  flashTimer: number;
  bannerText: string;
  bannerSub: string;
  bannerTimer: number;
  activeSeed: string;
  autoPlayEnabled: boolean;
  showVictoryPlaque: boolean;
  hoveredVictoryBtn: VictoryAction | null;
  pendingHighScore: boolean;
  highScores: HighScoreEntry[];
  leaderboardGlobal: boolean;
  hasSeenTouch: boolean;
  layoutMode: LayoutMode;
  touchMode: TouchMode;
  touchGuideOn: boolean;
  touchVisualAlpha: number;
  lastPointerType: string;
  activeGestureMode: TouchMode;
  pointerActive: boolean;
  offsetArmed: boolean;
  pointerTargetX: number;
  pointerTargetY: number;
  touchAnchorClientX: number;
  touchAnchorClientY: number;
  touchCurrClientX: number;
  touchCurrClientY: number;
  prevTurtleX: number;
  prevTurtleY: number;
  prevTurtleBank: number;
  prevTotalScroll: number;
  prevEntityPos: WeakMap<object, EntityPrevPos>;
  particles: Particle[];
  floatTexts: FloatText[];
  bgDust: BgDust[];
  skyClouds: SkyCloud[];
  spaceStars: SpaceStar[];
  spaceLandmarks: SpaceLandmark[];
  onFlushDeckPuck: () => void;
}

export interface CrtRenderer {
  render(frame: RenderFrameState): { interpA: number; visualBankDir: number };
  hitTestVictoryButton(
    sim: TerrapinSim,
    showVictoryPlaque: boolean,
    hasSeenTouch: boolean,
    clientX: number,
    clientY: number,
  ): VictoryAction | null;
  resetVisualState(): void;
  getVisualBankDir(): number;
  getStats?(): RendererStats;
  destroy?(): void;
}

interface RowCachePage {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

const ROW_CACHE_SLOTS = 44;

export function createRenderer(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
): CrtRenderer {
  const atlas = new GlyphAtlas();
  const sceneState = createSceneState();
  const rectCache = createCanvasRectCache();
  const dashScratch = [0, 0];

  // Per-frame geometry refs bound during render()
  let cellW = 12;
  let cellH = 19;
  let dpr = 1;
  let glowScale = 1.0;
  let crtEffectsOn = true;
  let currentAlpha = 1;

  // Tunnel wall row-strip ring-buffer cache: renders each TunnelRow ONCE into a GPU-backed
  // offscreen strip via GlyphAtlas, then blits each visible row with 1 ctx.drawImage() call.
  const slotRowNums = new Int32Array(ROW_CACHE_SLOTS);
  slotRowNums.fill(-1);
  let rowPages: RowCachePage[] = [];
  let rowCacheConfigKey = '';
  let rowCacheInvalidationKey = '';
  let slotsPerPage = ROW_CACHE_SLOTS;
  let stripPxW = 0;
  let stripPxH = 0;
  let stripDrawW = 0;
  let stripDrawH = 0;
  let stripHalfH = 0;

  let activeRowCtx: CanvasRenderingContext2D | null = null;
  const rowStripTarget: TunnelRowGlyphTarget = {
    setAlpha(alpha: number): void {
      if (activeRowCtx) activeRowCtx.globalAlpha = alpha;
    },
    drawGlyphPx(ch: string, centerX: number, centerY: number, color: string, glow: number): void {
      if (activeRowCtx) {
        atlas.drawGlyph(activeRowCtx, ch, centerX, centerY, color, glow, crtEffectsOn);
      }
    },
  };

  function disposeRowPages(): void {
    // Explicitly zero backing stores so iOS Safari reclaims offscreen memory immediately
    for (let i = 0; i < rowPages.length; i++) {
      rowPages[i].canvas.width = 0;
      rowPages[i].canvas.height = 0;
    }
    rowPages = [];
  }

  function invalidateRowCache(): void {
    slotRowNums.fill(-1);
  }

  function syncRowCache(
    cssW: number,
    paletteId: string,
    seedLabel: string,
    atlasChanged: boolean,
  ): void {
    const rowPadY = Math.max(6, Math.ceil(9 * glowScale));
    const nextPxW = Math.max(4, Math.ceil(cssW * dpr));
    const nextPxH = Math.max(4, Math.ceil((cellH + rowPadY * 2) * dpr));
    const geomKey = `${nextPxW}|${nextPxH}|${dpr.toFixed(2)}`;
    const stateKey = `${paletteId}|${crtEffectsOn ? 1 : 0}|${seedLabel}`;

    if (geomKey !== rowCacheConfigKey || rowPages.length === 0) {
      disposeRowPages();
      rowCacheConfigKey = geomKey;
      rowCacheInvalidationKey = stateKey;
      stripPxW = nextPxW;
      stripPxH = nextPxH;
      stripDrawW = stripPxW / dpr;
      stripDrawH = stripPxH / dpr;
      stripHalfH = stripDrawH * 0.5;
      slotsPerPage = Math.max(1, Math.min(ROW_CACHE_SLOTS, Math.floor(4096 / stripPxH)));
      const pageCount = Math.ceil(ROW_CACHE_SLOTS / slotsPerPage);
      for (let i = 0; i < pageCount; i++) {
        const count = Math.min(slotsPerPage, ROW_CACHE_SLOTS - i * slotsPerPage);
        const c = document.createElement('canvas');
        c.width = stripPxW;
        c.height = count * stripPxH;
        rowPages.push({ canvas: c, ctx: c.getContext('2d')! });
      }
      slotRowNums.fill(-1);
      return;
    }

    if (atlasChanged || stateKey !== rowCacheInvalidationKey) {
      rowCacheInvalidationKey = stateKey;
      slotRowNums.fill(-1);
    }
  }

  function renderTunnelRowToSlot(row: TunnelRow, p: PhosphorPalette): { page: HTMLCanvasElement; syPx: number } {
    const slot = ((row.rowNum % ROW_CACHE_SLOTS) + ROW_CACHE_SLOTS) % ROW_CACHE_SLOTS;
    const pageIdx = Math.floor(slot / slotsPerPage);
    const localSlot = slot - pageIdx * slotsPerPage;
    const syPx = localSlot * stripPxH;
    const page = rowPages[pageIdx];

    if (slotRowNums[slot] === row.rowNum) {
      return { page: page.canvas, syPx };
    }

    const rCtx = page.ctx;
    rCtx.save();
    rCtx.setTransform(1, 0, 0, 1, 0, 0);
    rCtx.clearRect(0, syPx, stripPxW, stripPxH);
    rCtx.beginPath();
    rCtx.rect(0, syPx, stripPxW, stripPxH);
    rCtx.clip();
    rCtx.setTransform(dpr, 0, 0, dpr, 0, syPx);
    rCtx.globalAlpha = 1;

    activeRowCtx = rCtx;
    drawTunnelRowGlyphs(rowStripTarget, row, stripHalfH, cellW, p);
    activeRowCtx = null;

    rCtx.restore();
    slotRowNums[slot] = row.rowNum;
    return { page: page.canvas, syPx };
  }

  const sink: SceneDrawSink = {
    beginFrame(f, sx, sy) {
      currentAlpha = 1;
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;
      ctx.fillStyle = f.palette.bg;
      ctx.fillRect(0, 0, f.canvasCssW, f.canvasCssH);
      ctx.save();
      ctx.translate(sx, sy);
    },
    beginPlayfieldClip(f) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, PLAY_TOP * cellH, f.canvasCssW, PLAY_ROWS * cellH);
      ctx.clip();
    },
    endPlayfieldClip() {
      ctx.restore();
      currentAlpha = 1;
      ctx.globalAlpha = 1;
    },
    endFrame() {
      ctx.restore();
      currentAlpha = 1;
      ctx.globalAlpha = 1;
    },
    setAlpha(alpha) {
      currentAlpha = alpha;
      ctx.globalAlpha = alpha;
    },
    fillRect(x, y, w, h, color, alphaScale = 1) {
      ctx.shadowBlur = 0;
      if (alphaScale !== 1) ctx.globalAlpha = currentAlpha * alphaScale;
      ctx.fillStyle = color;
      ctx.fillRect(x, y, w, h);
      if (alphaScale !== 1) ctx.globalAlpha = currentAlpha;
    },
    fillVerticalGradient(x, y, w, h, r, g, b, topAlpha) {
      ctx.shadowBlur = 0;
      const grad = ctx.createLinearGradient(0, y, 0, y + h);
      grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${topAlpha.toFixed(3)})`);
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, w, h);
    },
    drawGlyphPx(ch, centerX, centerY, color, glow) {
      atlas.drawGlyph(ctx, ch, centerX, centerY, color, glow, crtEffectsOn);
    },
    drawTunnelRow(row, screenRow, p) {
      const py = screenRow * cellH + cellH * 0.5;
      const cached = renderTunnelRowToSlot(row, p);
      ctx.drawImage(
        cached.page,
        0,
        cached.syPx,
        stripPxW,
        stripPxH,
        0,
        py - stripHalfH,
        stripDrawW,
        stripDrawH,
      );
    },
    drawLine(x0, y0, x1, y1, color, alpha, lineWidth) {
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      ctx.restore();
    },
    drawDashedLine(x0, y0, x1, y1, dashPx, gapPx, color, alpha, lineWidth) {
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.globalAlpha = alpha;
      dashScratch[0] = dashPx;
      dashScratch[1] = gapPx;
      ctx.setLineDash(dashScratch);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      ctx.restore();
    },
    drawCircle(cx, cy, radius, _segments, color, alpha, lineWidth) {
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    },
    flushLines() {
      // Canvas2D paints immediately in call order
    },
    getCanvasRect() {
      return rectCache.getRect(canvas);
    },
  };

  function render(f: RenderFrameState): { interpA: number; visualBankDir: number } {
    cellW = f.cellW;
    cellH = f.cellH;
    dpr = f.dpr;
    glowScale = f.glowScale;
    crtEffectsOn = f.crtEffectsOn;

    rectCache.syncFromFrame(f.canvasRect, f.canvasCssW, f.canvasCssH, canvas);

    const atlasChanged = atlas.syncConfig(cellW, cellH, dpr, f.glyphFont, glowScale);
    syncRowCache(f.canvasCssW, f.palette.id, f.sim.seedLabel, atlasChanged);

    return renderScene(f, sink, sceneState);
  }

  function hitTestVictoryButton(
    sim: TerrapinSim,
    showVictoryPlaque: boolean,
    hasSeenTouch: boolean,
    clientX: number,
    clientY: number,
  ): VictoryAction | null {
    const rect = rectCache.getRect(canvas);
    return hitTestVictoryButtons(sim, sceneState, rect, showVictoryPlaque, hasSeenTouch, clientX, clientY);
  }

  function resetVisualState(): void {
    resetSceneState(sceneState);
    invalidateRowCache();
    rectCache.invalidate();
  }

  function getStats(): RendererStats {
    return {
      backend: 'canvas2d',
      maxInstancesUsed: 0,
      maxLineVertsUsed: 0,
      batchFlushes: 0,
      overflowFlushes: 0,
      lastFrameInstances: 0,
      lastFrameLineVerts: 0,
      lastFrameBatchFlushes: 0,
      instanceCapacity: 0,
      lineVertCapacity: 0,
    };
  }

  function destroy(): void {
    disposeRowPages();
    atlas.dispose();
    rectCache.destroy();
    rowCacheConfigKey = '';
  }

  return {
    render,
    hitTestVictoryButton,
    resetVisualState,
    getVisualBankDir: () => sceneState.visualBankDir,
    getStats,
    destroy,
  };
}
