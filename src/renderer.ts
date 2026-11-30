import {
  COLS,
  ROWS,
  HUD_BOT_ROWS,
  PLAY_TOP,
  PLAY_BOT,
  PLAY_ROWS,
  FINALE_ZONE_IDX,
  SUMMIT_ALTITUDE,
  STATES,
  TerrapinSim,
  isLaserActive,
  isLaserWarning,
  getSweepLaserSegment,
} from './game-core.ts';
import { GlyphAtlas } from './glyph-atlas.ts';
import type { HighScoreEntry, LayoutMode, PhosphorPalette, TouchMode, TunnelRow } from './types.ts';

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
}

export function wallChar(seed: number, depthFromEdge: number, zone: number): string {
  if (depthFromEdge === 0) {
    if (zone === 2) return seed % 2 === 0 ? '[' : ']';
    if (zone === 3) return ['+', '=', '|', 'O'][seed & 3];
    if (zone === 5) return ['/', '\\', '^', '*'][seed & 3];
    if (zone === 6) return ['~', ':', ';', '#'][seed & 3];
    if (zone === 8) return ['*', '%', '#', '='][seed & 3];
    const edges = ['#', '%', ']', '[', '|', 'H', '#'];
    return edges[seed % edges.length];
  }
  if (depthFromEdge === 1) {
    if (zone === 1 || zone === 5) return seed % 3 === 0 ? '/' : '#';
    if (zone === 3) return seed % 3 === 0 ? '+' : '=';
    if (zone === 6) return seed % 3 === 0 ? ':' : '%';
    const mids = ['#', '%', '@', '=', '#'];
    return mids[seed % mids.length];
  }
  if (depthFromEdge === 2) {
    const outer = ['%', '#', ':', '+', '#'];
    return outer[seed % outer.length];
  }
  return (seed & 7) === 0 ? ':' : ((seed & 3) === 0 ? '%' : '#');
}

export function seekerGlyph(ang: number): string {
  // Quantize direction into 8 crisp ASCII arrowheads
  const a = ((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const oct = Math.round(a / (Math.PI / 4)) & 7;
  return ['>', '\\', 'v', '/', '<', '\\', '^', '/'][oct];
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
  let visualBankDir = 0;
  let victoryButtons: VictoryButton[] = [];

  // Per-frame geometry refs bound during render()
  let cellW = 12;
  let cellH = 19;
  let dpr = 1;
  let glowScale = 1.0;
  let crtEffectsOn = true;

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

  function invalidateRowCache(): void {
    slotRowNums.fill(-1);
  }

  function syncRowCache(
    cssW: number,
    paletteId: string,
    seedLabel: string,
    atlasChanged: boolean,
  ): void {
    const rowPadY = Math.max(4, Math.ceil(9 * glowScale));
    const nextPxW = Math.max(4, Math.ceil(cssW * dpr));
    const nextPxH = Math.max(4, Math.ceil((cellH + rowPadY * 2) * dpr));
    const geomKey = `${nextPxW}|${nextPxH}|${dpr.toFixed(2)}`;
    const stateKey = `${paletteId}|${crtEffectsOn ? 1 : 0}|${seedLabel}`;

    if (geomKey !== rowCacheConfigKey || rowPages.length === 0) {
      rowCacheConfigKey = geomKey;
      rowCacheInvalidationKey = stateKey;
      stripPxW = nextPxW;
      stripPxH = nextPxH;
      stripDrawW = stripPxW / dpr;
      stripDrawH = stripPxH / dpr;
      stripHalfH = stripDrawH * 0.5;
      slotsPerPage = Math.max(1, Math.min(ROW_CACHE_SLOTS, Math.floor(4096 / stripPxH)));
      const pageCount = Math.ceil(ROW_CACHE_SLOTS / slotsPerPage);
      rowPages = [];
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
    const halfW = cellW * 0.5;
    const zPal = p.zones[row.zone] || p.zones[0];
    const s = row.seed;

    rCtx.save();
    rCtx.setTransform(1, 0, 0, 1, 0, 0);
    rCtx.clearRect(0, syPx, stripPxW, stripPxH);
    rCtx.beginPath();
    rCtx.rect(0, syPx, stripPxW, stripPxH);
    rCtx.clip();
    rCtx.setTransform(dpr, 0, 0, dpr, 0, syPx);

    // Pass A: deep wall body + subtle interior edge dots (zero glow)
    if (row.zone === 6) rCtx.globalAlpha = 0.45;
    for (let c = 0; c <= row.left - 3; c++) {
      atlas.drawGlyph(rCtx, wallChar(s + c * 31, row.left - c, row.zone), c * cellW + halfW, stripHalfH, zPal.wallDeep, 0, crtEffectsOn);
    }
    if ((s & 3) === 0 && row.left >= 0 && row.left + 1 < row.right) {
      atlas.drawGlyph(rCtx, '.', (row.left + 1) * cellW + halfW, stripHalfH, zPal.wallDeep, 0, crtEffectsOn);
    }
    for (let c = row.right + 3; c < COLS; c++) {
      atlas.drawGlyph(rCtx, wallChar(s + c * 47, c - row.right, row.zone), c * cellW + halfW, stripHalfH, zPal.wallDeep, 0, crtEffectsOn);
    }
    if ((s & 5) === 0 && row.right < COLS && row.right - 1 > row.left) {
      atlas.drawGlyph(rCtx, '.', (row.right - 1) * cellW + halfW, stripHalfH, zPal.wallDeep, 0, crtEffectsOn);
    }
    if (row.zone === 6) rCtx.globalAlpha = 1;

    // Pass B: mid wall band & fork pillar interiors (zero glow)
    const lMidStart = Math.max(0, row.left - 2);
    for (let c = lMidStart; c < row.left; c++) {
      atlas.drawGlyph(rCtx, wallChar(s + c * 31, row.left - c, row.zone), c * cellW + halfW, stripHalfH, zPal.wall, 0, crtEffectsOn);
    }
    const rMidEnd = Math.min(COLS - 1, row.right + 2);
    for (let c = row.right + 1; c <= rMidEnd; c++) {
      atlas.drawGlyph(rCtx, wallChar(s + c * 47, c - row.right, row.zone), c * cellW + halfW, stripHalfH, zPal.wall, 0, crtEffectsOn);
    }
    if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
      for (let c = row.forkLeft + 1; c < row.forkRight; c++) {
        atlas.drawGlyph(rCtx, '#', c * cellW + halfW, stripHalfH, zPal.wall, 0, crtEffectsOn);
      }
    }

    // Pass C: luminous inner cavern rim & fork edges (pre-baked phosphor bloom)
    if (row.left >= 0) {
      atlas.drawGlyph(rCtx, wallChar(s + row.left * 31, 0, row.zone), row.left * cellW + halfW, stripHalfH, zPal.wallEdge, 6, crtEffectsOn);
    }
    if (row.right < COLS) {
      atlas.drawGlyph(rCtx, wallChar(s + row.right * 47, 0, row.zone), row.right * cellW + halfW, stripHalfH, zPal.wallEdge, 6, crtEffectsOn);
    }
    if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
      atlas.drawGlyph(rCtx, '[', row.forkLeft * cellW + halfW, stripHalfH, zPal.wallEdge, 6, crtEffectsOn);
      if (row.forkRight > row.forkLeft) {
        atlas.drawGlyph(rCtx, ']', row.forkRight * cellW + halfW, stripHalfH, zPal.wallEdge, 6, crtEffectsOn);
      }
    }

    rCtx.restore();
    slotRowNums[slot] = row.rowNum;
    return { page: page.canvas, syPx };
  }

  function drawChar(ch: string, col: number, row: number, color: string, glow = 0): void {
    if (col < -1 || col >= COLS + 1 || row < -1 || row >= ROWS + 1) return;
    atlas.drawGlyph(ctx, ch, (col + 0.5) * cellW, (row + 0.5) * cellH, color, glow, crtEffectsOn);
  }

  function drawStr(str: string, col: number, row: number, color: string, glow = 0, centered = false): void {
    const startCol = centered ? Math.floor(col - str.length / 2) : col;
    const py = (row + 0.5) * cellH;
    const halfW = cellW * 0.5;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === ' ') continue;
      const cx = startCol + i;
      if (cx < 0 || cx >= COLS) continue;
      atlas.drawGlyph(ctx, ch, cx * cellW + halfW, py, color, glow, crtEffectsOn);
    }
  }

  function drawStrFloat(str: string, colF: number, rowF: number, color: string, glow = 0, centered = true): void {
    const startX = (centered ? (colF - str.length / 2) : colF) * cellW + cellW * 0.5;
    const py = (rowF + 0.5) * cellH;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === ' ') continue;
      atlas.drawGlyph(ctx, ch, startX + i * cellW, py, color, glow, crtEffectsOn);
    }
  }

  function renderFreeSkyVictoryPlaque(f: RenderFrameState, p: PhosphorPalette): void {
    const bw = 46;
    const bh = 6;
    const bx = Math.floor((COLS - bw) / 2);
    const by = PLAY_TOP + 1;

    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(4, 9, 6, 0.78)';
    ctx.fillRect(bx * cellW, by * cellH, bw * cellW, bh * cellH);

    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by, p.hud, 8);
    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by + bh - 1, p.hud, 8);
    for (let r = 1; r < bh - 1; r++) {
      drawChar('|', bx, by + r, p.hud, 4);
      drawChar('|', bx + bw - 1, by + r, p.hud, 4);
    }

    drawStr('***  YOU BEAT TERRAPIN TUNNEL  ***', COLS / 2, by + 1.05, p.hudBright, 12, true);
    const scStr = String(Math.floor(f.sim.score)).padStart(7, '0');
    drawStr(`SCORE ${scStr}  ${SUMMIT_ALTITUDE}m  ${f.activeSeed}`, COLS / 2, by + 2.15, p.star, 7, true);
    drawStr('-'.repeat(bw - 4), bx + 2, by + 3.05, p.hudDim, 0);

    // Interactive ASCII bracket controls rendered directly on the CRT character grid
    const btnRow = by + 4.05;
    const items: Array<{ id: VictoryButton['id']; label: string; col: number }> = [
      { id: 'restart', label: '[ NEW RUN ]', col: bx + 4 },
      { id: 'next',    label: '[ NEXT SEED ]', col: bx + 18 },
      { id: 'hide',    label: '[ HIDE ]', col: bx + 34 },
    ];
    victoryButtons = [];
    for (const item of items) {
      const hovered = f.hoveredVictoryBtn === item.id;
      const text = hovered ? item.label.replace('[', '>').replace(']', '<') : item.label;
      const color = hovered ? p.white : (item.id === 'restart' ? p.hudBright : p.hud);
      const glow = hovered ? 12 : (item.id === 'restart' ? 9 : 5);
      drawStr(text, item.col, btnRow, color, glow, false);
      victoryButtons.push({
        id: item.id,
        col0: item.col - 0.5,
        col1: item.col + item.label.length + 0.5,
        row0: btnRow - 0.4,
        row1: btnRow + 1.35,
      });
    }
  }

  function renderHud(f: RenderFrameState, p: PhosphorPalette): void {
    const { sim } = f;
    const cssW = f.canvasCssW;
    ctx.shadowBlur = 0;
    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, cssW, PLAY_TOP * cellH);
    ctx.fillRect(0, PLAY_BOT * cellH, cssW, HUD_BOT_ROWS * cellH);

    const bestScore = Math.max(Math.floor(sim.score), f.highScores[0] ? f.highScores[0].score : 0);
    const scoreStr = String(Math.floor(sim.score)).padStart(7, '0');
    const bestStr = String(Math.floor(bestScore)).padStart(7, '0');
    const depthStr = String(Math.floor(sim.distance)).padStart(4, '0') + 'm';
    const mult = sim.getMultiplier();

    drawStr('SCORE', 1, 0.25, p.hudDim, 0);
    drawStr(scoreStr, 7, 0.25, p.hudBright, 9);
    drawStr('ALT', 16, 0.25, p.hudDim, 0);
    if (sim.state === STATES.FREE_SKY) {
      drawStr('SUMMIT', 20, 0.25, p.hudBright, 10);
    } else {
      drawStr(depthStr, 20, 0.25, p.star, 8);
      drawStr(`x${mult}`, 28, 0.25, mult > 1 ? p.double : p.hudDim, mult > 1 ? 10 : 0);
    }
    drawStr('HIGH', 39, 0.25, p.hudDim, 0);
    drawStr(bestStr, 44, 0.25, p.hud, 7);

    if (sim.state === STATES.FREE_SKY) {
      const phaseLabel = sim.skyTime < 18
        ? 'OPEN SKY // ABOVE THE CLOUDS'
        : (sim.skyTime < 42 ? 'STRATOSPHERE // FADING INTO SPACE' : 'DEEP SPACE // FREE FLIGHT');
      drawStr(phaseLabel, 1, 1.25, p.hudBright, 6);
    } else {
      const zPal = p.zones[sim.zoneIdx] || p.zones[0];
      const zTag = sim.zoneIdx === FINALE_ZONE_IDX
        ? `BREACH:${zPal.name}`
        : `L${sim.loopCount} Z${sim.zoneIdx + 1}:${zPal.name}`;
      drawStr(zTag, 1, 1.25, zPal.wallEdge, 6);
      if (sim.combo > 0) {
        const barFill = Math.ceil((sim.comboTimer / 3.2) * 8);
        const bar = '#'.repeat(barFill) + '.'.repeat(8 - barFill);
        drawStr(`COMBO ${String(sim.combo).padStart(2, '0')} [${bar}]`, 31, 1.25, p.star, 7);
      } else {
        const spdKts = Math.round(sim.getNominalScrollSpeed(sim.distance) * 10);
        drawStr(`VEL:${spdKts}KT`, 43, 1.25, p.hudDim, 0);
      }
    }

    drawStr('='.repeat(COLS), 0, 2.2, p.hudDim, 0);
    drawStr('-'.repeat(COLS), 0, PLAY_BOT, p.hudDim, 0);

    const botRow = PLAY_BOT + 0.85;
    if (sim.state === STATES.FREE_SKY) {
      drawStr('SUMMIT CLEARED', 1, botRow, p.star, 8);
      const isTouchUi = f.hasSeenTouch || f.layoutMode === 'portrait' || f.layoutMode === 'landscape';
      const hint = f.showVictoryPlaque
        ? (isTouchUi ? 'FREE FLIGHT' : 'SPACE: NEW RUN')
        : (isTouchUi ? '[ SHOW BANNER ]' : '[ SHOW BANNER ]  SPACE: NEW RUN');
      drawStr(hint, COLS - hint.length - 1, botRow, f.showVictoryPlaque ? p.hudDim : p.hud, f.showVictoryPlaque ? 0 : 6);
      return;
    }

    let cursor = 1;
    const t = sim.turtle;
    const drawChip = (tag: string, active: boolean, timer: number, maxT: number, col: string) => {
      if (!active) {
        drawStr(tag, cursor, botRow, p.hudDim, 0);
        cursor += tag.length + 2;
      } else {
        let label = tag;
        if (maxT > 0) {
          const pips = Math.max(1, Math.ceil((timer / maxT) * 4));
          label = `${tag}:${'|'.repeat(pips)}`;
        } else {
          label = `${tag}:ON`;
        }
        drawStr(label, cursor, botRow, col, 9);
        cursor += label.length + 2;
      }
    };

    drawChip('[S]', t.shield, 0, 0, p.shield);
    drawChip('[M]', t.magnetTimer > 0, t.magnetTimer, 8.5, p.magnet);
    drawChip('[T]', t.turboTimer > 0, t.turboTimer, 5.2, p.turbo);
    drawChip('[C]', t.chronoTimer > 0, t.chronoTimer, 7.0, p.chrono);
    drawChip('[2]', t.doubleTimer > 0, t.doubleTimer, 10.0, p.double);

    const seekerCount = sim.projectiles ? sim.projectiles.reduce((n, pr) => n + (pr.type === 'SEEKER' ? 1 : 0), 0) : 0;
    if (seekerCount > 0 && sim.state === STATES.PLAYING) {
      const lockBlink = Math.floor(sim.globalTime * 10) % 2 === 0;
      const alertTxt = seekerCount > 1 ? `! ${seekerCount}x SEEKER !` : '! SEEKER !';
      drawStr(alertTxt, COLS - alertTxt.length - 1, botRow, lockBlink ? p.hazardHot : p.warning, lockBlink ? 12 : 6);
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
      drawStr(gustTxt, COLS - gustTxt.length - 1, botRow, gustCol, gustBlink ? 11 : 6);
    } else {
      const stateTag = f.autoPlayEnabled && sim.state === STATES.PLAYING
        ? 'AI PILOT'
        : (sim.state === STATES.ATTRACT ? 'ATTRACT' : (sim.state === STATES.PAUSED ? 'PAUSED' : 'ASCENDING'));
      drawStr(stateTag, COLS - stateTag.length - 1, botRow, f.autoPlayEnabled ? p.star : p.hudDim, f.autoPlayEnabled ? 8 : 0);
    }
  }

  function renderAttractOverlay(f: RenderFrameState, p: PhosphorPalette): void {
    const bx = 2;
    const bw = COLS - 4;
    const by = PLAY_TOP + 2.5;
    const bh = PLAY_ROWS - 5;

    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(3, 8, 5, 0.84)';
    ctx.fillRect(bx * cellW, by * cellH, bw * cellW, bh * cellH);

    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by, p.hud, 8);
    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by + bh - 1, p.hud, 8);
    for (let r = 1; r < bh - 1; r++) {
      drawChar('|', bx, by + r, p.hudDim, 0);
      drawChar('|', bx + bw - 1, by + r, p.hudDim, 0);
    }

    const titleArt = [
      ' _____ _____ ____  ____   ___  ____  ___ _   _ ',
      '|_   _| ____|  _ \\|  _ \\ / _ \\|  _ \\|_ _| \\ | |',
      '  | | |  _| | |_) | |_) | |_| | |_) || ||  \\| |',
      '  | | | |___|  _ <|  _ <|  _  |  __/ | || |\\  |',
      '  |_| |_____|_| \\_\\_| \\_\\_| |_|_|   |___|_| \\_|',
    ];
    titleArt.forEach((line, idx) => {
      drawStr(line, COLS / 2, by + 1.5 + idx, idx < 2 ? p.hudBright : p.hud, 10, true);
    });

    drawStr('== 9 CAVERNS // BREACH THE SKY ==', COLS / 2, by + 7.2, p.star, 10, true);

    const bob = Math.sin(f.sim.globalTime * 4) * 0.2;
    drawStr('  (o)  ', COLS / 2, by + 9.2 + bob, p.turtleHead, 10, true);
    drawStr('_/###\\_', COLS / 2, by + 10.2 + bob, p.turtleShell, 11, true);
    drawStr('\\[#@#]/', COLS / 2, by + 11.2 + bob, p.turtleFlipper, 9, true);

    const isTouchUi = f.hasSeenTouch || f.layoutMode === 'portrait' || f.layoutMode === 'landscape';
    if (Math.floor(f.sim.globalTime * 2.4) % 2 === 0) {
      drawStr(
        isTouchUi ? '>>> TAP ANYWHERE TO FLY_ <<<' : '>>> PRESS SPACE OR CLICK TO FLY_ <<<',
        COLS / 2,
        by + 13.5,
        p.hudBright,
        13,
        true,
      );
    }

    drawStr('* +25   <*> +100   [$] +300 RELIC', COLS / 2, by + 15.8, p.star, 6, true);
    drawStr('[S] SHIELD   [M] MAGNET   [T] TURBO', COLS / 2, by + 17.1, p.shield, 6, true);
    drawStr('[C] CHRONO SLOW      [2] 2X SCORE', COLS / 2, by + 18.4, p.double, 6, true);

    const lbTitle = f.leaderboardGlobal ? '-- GLOBAL HIGH SCORES --' : '-- HIGH SCORES --';
    drawStr(lbTitle, COLS / 2, by + 20.6, p.hud, 6, true);
    f.highScores.slice(0, 5).forEach((entry, idx) => {
      const rank = `${idx + 1}.`;
      const nm = (entry.name || 'AAA').padEnd(3, ' ');
      const sc = String(entry.score).padStart(7, '0');
      const dp = String(entry.depth || 0).padStart(4, '0') + 'm';
      drawStr(`${rank} ${nm}  ${sc}  ${dp}`, COLS / 2, by + 21.9 + idx, idx === 0 ? p.star : p.hud, idx === 0 ? 7 : 0, true);
    });
  }

  function renderPauseOverlay(f: RenderFrameState, p: PhosphorPalette): void {
    const bw = 34;
    const bh = 7;
    const bx = Math.floor((COLS - bw) / 2);
    const by = Math.floor(PLAY_TOP + (PLAY_ROWS - bh) / 2);

    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(3, 8, 5, 0.92)';
    ctx.fillRect(bx * cellW, by * cellH, bw * cellW, bh * cellH);

    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by, p.hud, 9);
    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by + bh - 1, p.hud, 9);
    for (let r = 1; r < bh - 1; r++) {
      drawChar('|', bx, by + r, p.hud, 4);
      drawChar('|', bx + bw - 1, by + r, p.hud, 4);
    }
    const isTouchUi = f.hasSeenTouch || f.layoutMode === 'portrait' || f.layoutMode === 'landscape';
    drawStr('FLIGHT PAUSED', COLS / 2, by + 2, p.hudBright, 11, true);
    drawStr(isTouchUi ? 'TAP ANYWHERE TO RESUME' : 'SPACE / P / CLICK TO RESUME', COLS / 2, by + 4, p.star, 6, true);
  }

  function renderGameOverOverlay(f: RenderFrameState, p: PhosphorPalette): void {
    const { sim } = f;
    const bw = 42;
    const bh = 21;
    const bx = Math.floor((COLS - bw) / 2);
    const by = Math.floor(PLAY_TOP + (PLAY_ROWS - bh) / 2);

    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(4, 7, 6, 0.92)';
    ctx.fillRect(bx * cellW, by * cellH, bw * cellW, bh * cellH);

    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by, p.hazard, 10);
    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by + bh - 1, p.hazard, 10);
    for (let r = 1; r < bh - 1; r++) {
      drawChar('|', bx, by + r, p.hazard, 0);
      drawChar('|', bx + bw - 1, by + r, p.hazard, 0);
    }

    drawStr('***  S H E L L   C R A S H  ***', COLS / 2, by + 1.5, p.hazard, 13, true);
    drawStr(sim.crashCause, COLS / 2, by + 3.0, p.warning, 8, true);
    drawStr('-'.repeat(bw - 4), bx + 2, by + 4.3, p.hudDim, 0);

    const rows: Array<[string, string, string]> = [
      ['FINAL SCORE', String(Math.floor(sim.score)).padStart(7, '0'), p.hudBright],
      ['ALTITUDE   ', `${Math.floor(sim.distance)}m`, p.star],
      ['SEED       ', f.activeSeed, p.hud],
      ['GEMS / MAX COMBO', `${sim.gemsCollected} / x${sim.maxCombo}`, p.gem],
      ['NEAR MISS / BAITED', `${sim.nearMissCount} / ${sim.missilesBaited}`, p.shield],
    ];

    rows.forEach(([k, v, col], idx) => {
      drawStr(k, bx + 4, by + 5.6 + idx * 1.25, p.hudDim, 0);
      drawStr(v, bx + bw - 4 - v.length, by + 5.6 + idx * 1.25, col, 8);
    });

    const goLbTitle = f.leaderboardGlobal ? '-- GLOBAL LEADERBOARD --' : '-- LEADERBOARD --';
    drawStr(goLbTitle, COLS / 2, by + 12.4, p.hud, 6, true);
    f.highScores.slice(0, 5).forEach((entry, idx) => {
      const sc = String(entry.score).padStart(7, '0');
      const dp = String(entry.depth || 0).padStart(4, '0') + 'm';
      drawStr(`${idx + 1}. ${(entry.name || 'AAA').padEnd(3, ' ')}  ${sc}  ${dp}`, COLS / 2, by + 13.6 + idx, idx === 0 ? p.star : p.hud, 0, true);
    });

    const isTouchUi = f.hasSeenTouch || f.layoutMode === 'portrait' || f.layoutMode === 'landscape';
    if (!f.pendingHighScore && Math.floor(sim.globalTime * 2.5) % 2 === 0) {
      drawStr(
        isTouchUi ? 'TAP ANYWHERE TO FLY AGAIN' : 'PRESS SPACE OR CLICK TO FLY AGAIN',
        COLS / 2,
        by + 19.3,
        p.hudBright,
        12,
        true,
      );
    }
  }

  function render(f: RenderFrameState): { interpA: number; visualBankDir: number } {
    const p = f.palette;
    const { sim } = f;
    cellW = f.cellW;
    cellH = f.cellH;
    dpr = f.dpr;
    glowScale = f.glowScale;
    crtEffectsOn = f.crtEffectsOn;

    const cssW = f.canvasCssW;
    const cssH = f.canvasCssH;
    const t = sim.turtle;
    const halfW = cellW * 0.5;
    const halfH = cellH * 0.5;
    const interpA = (sim.state === STATES.PAUSED || sim.state === STATES.GAMEOVER)
      ? 1
      : Math.max(0, Math.min(1, f.alpha));

    const atlasChanged = atlas.syncConfig(cellW, cellH, dpr, f.glyphFont, glowScale);
    syncRowCache(cssW, p.id, sim.seedLabel, atlasChanged);

    // Flush zero-reflow touch-deck puck visual at rAF cadence (never during pointermove)
    f.onFlushDeckPuck();

    ctx.shadowBlur = 0;
    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, cssW, cssH);

    let sx = 0, sy = 0;
    if (f.shakeTimer > 0) {
      const shakeScale = Math.max(0.5, Math.min(1.6, cellH / 16));
      const mag = f.shakeAmp * shakeScale * (f.shakeTimer / 0.45);
      const lim = f.shakeAmp * shakeScale;
      sx = (Math.random() * 2 - 1) * Math.min(lim, mag);
      sy = (Math.random() * 2 - 1) * Math.min(lim, mag);
    }

    ctx.save();
    ctx.translate(sx, sy);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, PLAY_TOP * cellH, cssW, PLAY_ROWS * cellH);
    ctx.clip();

    // 1. Background atmosphere: cavern depth dust OR Free Sky clouds fading into Deep Space
    if (sim.state === STATES.FREE_SKY) {
      const skyT = sim.skyTime;
      const cloudIn = Math.min(1, skyT / 3.0);
      const cloudOut = skyT <= 18 ? 1 : Math.max(0, 1 - (skyT - 18) / 20);
      const cloudVis = cloudIn * cloudOut;
      const spaceVis = skyT <= 20 ? 0 : Math.min(1, (skyT - 20) / 24);

      if (cloudVis > 0.01) {
        const skyTint = p.id === 'P39'
          ? `rgba(110, 62, 18, ${(0.14 * cloudVis).toFixed(3)})`
          : (p.id === 'P31'
            ? `rgba(24, 92, 52, ${(0.12 * cloudVis).toFixed(3)})`
            : `rgba(34, 82, 126, ${(0.20 * cloudVis).toFixed(3)})`);
        const grad = ctx.createLinearGradient(0, PLAY_TOP * cellH, 0, PLAY_BOT * cellH);
        grad.addColorStop(0, skyTint);
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, PLAY_TOP * cellH, cssW, PLAY_ROWS * cellH);
      }

      if (cloudVis > 0.02) {
        const cloudColor = p.id === 'P39' ? '#d9a45b' : (p.id === 'P31' ? '#5ed188' : '#8cb8d6');
        for (const cl of f.skyClouds) {
          ctx.globalAlpha = cl.alpha * cloudVis;
          for (let li = 0; li < cl.art.length; li++) {
            drawStrFloat(cl.art[li], cl.x, PLAY_TOP + cl.y + li, cloudColor, 0, true);
          }
        }
        ctx.globalAlpha = 1;
      }

      if (spaceVis > 0.01) {
        const starColor = p.id === 'P39' ? '#e8c488' : (p.id === 'P31' ? '#7ce8a3' : '#b7d4e8');
        for (const st of f.spaceStars) {
          const twinkle = 0.65 + 0.35 * Math.sin(st.phase);
          ctx.globalAlpha = (0.14 + 0.24 * twinkle) * spaceVis;
          atlas.drawGlyph(ctx, st.ch, st.x * cellW + halfW, (PLAY_TOP + st.y) * cellH + halfH, starColor, 0, crtEffectsOn);
        }
        for (const lm of f.spaceLandmarks) {
          ctx.globalAlpha = lm.alpha * spaceVis;
          for (let li = 0; li < lm.art.length; li++) {
            drawStrFloat(lm.art[li], lm.x, PLAY_TOP + lm.y + li, starColor, 0, true);
          }
        }
        ctx.globalAlpha = 1;
      }
    } else {
      for (const d of f.bgDust) {
        atlas.drawGlyph(ctx, d.ch, d.x * cellW + halfW, (PLAY_TOP + d.y) * cellH + halfH, p.bgGlyph, 0, crtEffectsOn);
      }
    }

    if (t.chronoTimer > 0) {
      ctx.fillStyle = 'rgba(102, 168, 255, 0.06)';
      ctx.fillRect(0, PLAY_TOP * cellH, cssW, PLAY_ROWS * cellH);
    }

    // 1b. Non-lethal environmental currents (Cross-Currents, Thermal Updrafts, Gravity & Solar Winds)
    if (sim.currents && sim.currents.length > 0 && sim.state !== STATES.FREE_SKY) {
      for (const cur of sim.currents) {
        const prev = f.prevEntityPos.get(cur);
        const curY = prev ? (prev.y + (cur.y - prev.y) * interpA) : cur.y;
        const halfBand = cur.h * 0.5;
        const yTop = curY - halfBand;
        const yBot = curY + halfBand;
        if (yBot < -1 || yTop > PLAY_ROWS + 1) continue;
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

        // Calm, clearly readable ASCII flow speed (~5 cols/s lateral, ~3 rows/s vertical)
        const stepRows = 1.65;
        const driftX = (cur.phase * (cur.fx >= 0 ? 1.1 : -1.1)) % 5;
        const driftY = isVert ? ((cur.phase * 0.65) % stepRows) * (cur.fy <= 0 ? -1 : 1) : 0;
        for (let rOff = -halfBand + 0.6; rOff <= halfBand - 0.5; rOff += stepRows) {
          const rowY = curY + rOff + driftY;
          if (rowY < 0 || rowY >= PLAY_ROWS) continue;
          const edgeFade = Math.min(1, (halfBand - Math.abs(rowY - curY)) / 1.4);
          if (edgeFade <= 0.05) continue;
          const tRow = sim.getRowAtY(rowY);
          const minC = tRow && tRow.left >= 0 ? tRow.left + 2 : 3;
          const maxC = tRow && tRow.right < COLS ? tRow.right - 2 : COLS - 3;
          const py = (PLAY_TOP + rowY) * cellH + halfH;
          const rowPhase = Math.round(rOff * 2);
          ctx.globalAlpha = (activeOnTurtle ? 0.62 : 0.46) * edgeFade;
          for (let c = minC + (((driftX + (rowPhase & 3) * 1.3) % 5) + 5) % 5; c <= maxC; c += 5) {
            atlas.drawGlyph(ctx, primaryGlyph, c * cellW + halfW, py, col, curGlow, crtEffectsOn);
            const trailC = isVert ? c : (cur.fx > 0 ? c - 1 : c + 1);
            if (!isVert && trailC >= minC && trailC <= maxC) {
              atlas.drawGlyph(ctx, streakGlyph, trailC * cellW + halfW, py, col, curGlow, crtEffectsOn);
            }
          }
        }
        ctx.globalAlpha = 1;
      }
    }

    // 1c. Bioluminescent Abyss (Zone 7, idx 6) expanding ASCII sonar ring
    if (sim.zoneIdx === 6 && sim.state === STATES.PLAYING) {
      const sonarPhase = (sim.globalTime % 2.1) / 2.1;
      const sonarR = 2.5 + sonarPhase * 22;
      const sonarAlpha = (1 - sonarPhase) * 0.36;
      if (sonarAlpha > 0.02) {
        const sonarCol = p.zones[6].wallEdge;
        ctx.globalAlpha = sonarAlpha;
        const steps = 28;
        for (let k = 0; k < steps; k++) {
          const a = (k / steps) * Math.PI * 2;
          const rx = t.x + Math.cos(a) * sonarR;
          const ry = t.y + Math.sin(a) * sonarR * 0.62;
          if (rx < 1 || rx >= COLS - 1 || ry < 0 || ry >= PLAY_ROWS) continue;
          const ch = Math.abs(Math.cos(a)) > 0.7 ? (Math.cos(a) > 0 ? ')' : '(') : '.';
          atlas.drawGlyph(ctx, ch, rx * cellW + halfW, (PLAY_TOP + ry) * cellH + halfH, sonarCol, 4, crtEffectsOn);
        }
        ctx.globalAlpha = 1;
      }
    }

    // 2. Tunnel walls & fork pillars (1 GPU row-strip drawImage blit per visible row)
    const currTotalScroll = sim.generatedRows + sim.scrollRowAccum;
    const scrollDelta = currTotalScroll - f.prevTotalScroll;
    const renderScrollAccum = (scrollDelta >= -0.001 && scrollDelta <= 3.0)
      ? (f.prevTotalScroll + scrollDelta * interpA) - sim.generatedRows
      : sim.scrollRowAccum;

    for (let i = 0; i < sim.tunnelRows.length; i++) {
      const row = sim.tunnelRows[i];
      if (row.openSky) continue;
      const screenRow = PLAY_TOP + (i - 2) + renderScrollAccum;
      if (screenRow < PLAY_TOP - 1.2 || screenRow > PLAY_BOT + 0.5) continue;

      const py = screenRow * cellH + halfH;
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
    }

    // 3. Collectibles (interpolated for 90Hz/120Hz smoothness)
    const badgeMap: Record<string, { txt: string; col: string }> = {
      SHIELD: { txt: '[S]', col: p.shield },
      MAGNET: { txt: '[M]', col: p.magnet },
      TURBO:  { txt: '[T]', col: p.turbo  },
      CHRONO: { txt: '[C]', col: p.chrono },
      DOUBLE: { txt: '[2]', col: p.double },
    };
    for (const c of sim.collectibles) {
      const prev = f.prevEntityPos.get(c);
      const rx = prev ? (prev.x + (c.x - prev.x) * interpA) : c.x;
      const ry = prev ? (prev.y + (c.y - prev.y) * interpA) : c.y;
      const sy = PLAY_TOP + ry;
      if (sy < PLAY_TOP - 1 || sy > PLAY_BOT + 1) continue;
      const blink = Math.sin(c.pulse) > 0;

      if (c.type === 'STAR') {
        drawStrFloat(blink ? '*' : '+', rx, sy, p.star, 9, true);
      } else if (c.type === 'GEM') {
        drawStrFloat(blink ? '<*>' : '<+>', rx, sy, p.gem, 11, true);
      } else if (c.type === 'RELIC') {
        drawStrFloat(blink ? '[$]' : '{$}', rx, sy, p.relic, 13, true);
      } else {
        const b = badgeMap[c.type];
        if (b) {
          const txt = blink ? b.txt : b.txt.replace('[', '<').replace(']', '>');
          drawStrFloat(txt, rx, sy, b.col, 14, true);
        }
      }
    }

    // 4. Obstacles (interpolated for 90Hz/120Hz smoothness)
    for (const ob of sim.obstacles) {
      const prev = f.prevEntityPos.get(ob);
      const rx = prev ? (prev.x + (ob.x - prev.x) * interpA) : ob.x;
      const ry = prev ? (prev.y + (ob.y - prev.y) * interpA) : ob.y;
      const sy = PLAY_TOP + ry;
      if (sy < PLAY_TOP - 6 || sy > PLAY_BOT + 6) continue;

      if (ob.type === 'SPIKE') {
        const bodyLen = Math.max(2, Math.round(ob.w) - 1);
        const txt = ob.side < 0 ? '='.repeat(bodyLen) + '>' : '<' + '='.repeat(bodyLen);
        drawStrFloat(txt, rx, sy, p.hazard, 10, true);
      } else if (ob.type === 'ROCK') {
        drawStrFloat('.-.', rx, sy - 0.85, p.hazardHot, 6, true);
        drawStrFloat('(###)', rx, sy, p.hazard, 9, true);
        drawStrFloat("'-'", rx, sy + 0.85, p.hazardHot, 6, true);
      } else if (ob.type === 'DRONE') {
        const core = Math.floor(sim.globalTime * 10) % 2 === 0 ? 'O' : 'X';
        drawStrFloat(`<-${core}->`, rx, sy, p.hazardHot, 12, true);
      } else if (ob.type === 'TURRET') {
        const charging = ob.shotsLeft > 0 && ob.y >= 0.4 && (ob.charge / ob.fireInterval) >= 0.4;
        const flash = charging && Math.floor(sim.globalTime * 18) % 2 === 0;
        const core = ob.shotsLeft <= 0 ? 'x' : (flash ? '!' : 'o');
        const txt = ob.side < 0 ? `[=${core}>` : `<${core}=]`;
        drawStrFloat(txt, rx, sy, flash ? p.warning : (ob.shotsLeft <= 0 ? p.hudDim : p.hazard), flash ? 14 : 9, true);
      } else if (ob.type === 'MISSILE_POD') {
        const locking = ob.armed && !ob.launched;
        const flash = locking && Math.floor(sim.globalTime * 22) % 2 === 0;
        if (locking && sim.state === STATES.PLAYING) {
          // Clear radar lock-on laser sightline from missile turret to the turtle
          ctx.save();
          ctx.shadowBlur = 0;
          ctx.strokeStyle = flash ? p.warning : p.hazard;
          ctx.lineWidth = Math.max(1, cellH * 0.08);
          ctx.globalAlpha = flash ? 0.55 : 0.25;
          ctx.setLineDash([4, 5]);
          ctx.beginPath();
          ctx.moveTo(rx * cellW + halfW, sy * cellH + halfH);
          ctx.lineTo(t.x * cellW + halfW, (PLAY_TOP + t.y) * cellH + halfH);
          ctx.stroke();
          ctx.restore();
              }
        const txt = ob.launched
          ? '[--]'
          : (ob.side < 0 ? (flash ? '[!M>' : '[=M>') : (flash ? '<M!]' : '<M=]'));
        const col = ob.launched ? p.hudDim : (flash ? p.warning : p.hazardHot);
        drawStrFloat(txt, rx, sy, col, flash ? 15 : 10, true);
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
        drawStrFloat('[+]', seg.ax, PLAY_TOP + seg.ay, p.warning, 10, true);
        for (let k = 1; k < steps; k++) {
          const gx = seg.ax + dxStep * k;
          const gy = PLAY_TOP + seg.ay + dyStep * k;
          if (gy < PLAY_TOP - 1 || gy > PLAY_BOT + 1) continue;
          atlas.drawGlyph(ctx, beamCh, gx * cellW + halfW, gy * cellH + halfH, p.hazard, 14, crtEffectsOn);
        }
        drawStrFloat(flicker ? '*' : '+', seg.bx, PLAY_TOP + seg.by, p.hazardHot, 15, true);
      } else if (ob.type === 'LASER') {
        drawStrFloat('[=', ob.left + 0.5, sy, p.warning, 8, false);
        drawStrFloat('=]', ob.right - 1.5, sy, p.warning, 8, false);
        const span = Math.max(0, Math.floor(ob.right - ob.left - 3));
        if (isLaserActive(ob)) {
          const beam = (Math.floor(sim.globalTime * 24) % 2 === 0 ? '=' : '#').repeat(span);
          drawStrFloat(beam, ob.left + 2.5, sy, p.hazard, 16, false);
        } else if (isLaserWarning(ob)) {
          if (Math.floor(sim.globalTime * 16) % 2 === 0) {
            const warn = '.'.repeat(span);
            drawStrFloat(warn, ob.left + 2.5, sy, p.warning, 6, false);
            drawStrFloat('!', (ob.left + ob.right) / 2, sy, p.warning, 10, true);
          }
        }
      }
    }

    // 4b. Active Projectiles (Turret Bolts & Heat-Seeking Missiles, interpolated)
    if (sim.projectiles && sim.projectiles.length > 0) {
      for (const pr of sim.projectiles) {
        const prev = f.prevEntityPos.get(pr);
        const rx = prev ? (prev.x + (pr.x - prev.x) * interpA) : pr.x;
        const ry = prev ? (prev.y + (pr.y - prev.y) * interpA) : pr.y;
        const py = PLAY_TOP + ry;
        if (py < PLAY_TOP - 2 || py > PLAY_BOT + 2) continue;
        if (pr.type === 'BOLT') {
          const txt = pr.vx >= 0 ? '==>' : '<==';
          drawStrFloat(txt, rx, py, p.warning, 13, true);
        } else if (pr.type === 'SEEKER') {
          const lowFuel = pr.fuel <= 1.0;
          const ejecting = pr.boostTimer > 0;
          const nose = seekerGlyph(pr.ang);
          const blink = Math.floor(sim.globalTime * (lowFuel ? 12 : 20)) % 2 === 0;
          // Faint lock-on tether when actively hunting within close range (fades when fuel sputters)
          if (!lowFuel && !ejecting && sim.state === STATES.PLAYING) {
            const distToShip = Math.hypot(t.x - rx, t.y - ry);
            if (distToShip < 13) {
              ctx.save();
              ctx.shadowBlur = 0;
              ctx.strokeStyle = p.warning;
              ctx.lineWidth = Math.max(1, cellH * 0.06);
              ctx.globalAlpha = Math.max(0.08, (1 - distToShip / 13) * 0.28);
              ctx.setLineDash([2, 6]);
              ctx.beginPath();
              ctx.moveTo(rx * cellW + halfW, py * cellH + halfH);
              ctx.lineTo(t.x * cellW + halfW, (PLAY_TOP + t.y) * cellH + halfH);
              ctx.stroke();
              ctx.restore();
                      }
          }
          const col = lowFuel
            ? (blink ? p.warning : p.hudDim)
            : (ejecting ? p.warning : (blink ? p.hazardHot : p.warning));
          drawStrFloat(nose, rx, py, col, lowFuel ? 7 : 16, true);
          const tailX = rx - Math.cos(pr.ang) * 1.1;
          const tailY = py - Math.sin(pr.ang) * 0.72;
          const tailCh = lowFuel ? (blink ? ':' : '.') : (ejecting ? '.' : (blink ? '*' : 'o'));
          const tailCol = lowFuel ? p.hudDim : p.hazard;
          drawStrFloat(tailCh, tailX, tailY, tailCol, lowFuel ? 3 : 12, true);
        }
      }
    }

    // 5. Flying ASCII Turtle (zero-lag 1:1 presentation on pointer, smooth interpolation on keyboard)
    if (sim.state !== STATES.CRASHING && sim.state !== STATES.GAMEOVER) {
      const turtleAlpha = (f.pointerActive || t.pointerDriven) ? 1 : interpA;
      const tx = f.prevTurtleX + (t.x - f.prevTurtleX) * turtleAlpha;
      const ty = PLAY_TOP + f.prevTurtleY + (t.y - f.prevTurtleY) * turtleAlpha;
      const renderBank = f.prevTurtleBank + (t.bank - f.prevTurtleBank) * turtleAlpha;
      if (visualBankDir === 0) {
        if (renderBank < -0.38) visualBankDir = -1;
        else if (renderBank > 0.38) visualBankDir = 1;
      } else if (visualBankDir < 0) {
        if (renderBank > 0.38) visualBankDir = 1;
        else if (renderBank > -0.22) visualBankDir = 0;
      } else {
        if (renderBank < -0.38) visualBankDir = -1;
        else if (renderBank < 0.22) visualBankDir = 0;
      }
      const blinkHide = t.invulnTimer > 0 && Math.floor(sim.globalTime * 18) % 2 === 0;

      if (!blinkHide) {
        if (t.magnetTimer > 0) {
          const r = 2.8 + Math.sin(sim.globalTime * 12) * 0.5;
          drawStrFloat('~', tx - r, ty, p.magnet, 8, true);
          drawStrFloat('~', tx + r, ty, p.magnet, 8, true);
          drawStrFloat('~', tx, ty - 2.3, p.magnet, 8, true);
        }

        if (t.turboTimer > 0) {
          const spin = Math.floor(sim.globalTime * 20) % 2 === 0;
          drawStrFloat('/^\\', tx, ty - 1.2, p.exhaustHot, 14, true);
          drawStrFloat(spin ? '(@@@)' : '(@#@)', tx, ty - 0.1, p.turbo, 16, true);
          drawStrFloat(spin ? '|||' : '!!!', tx, ty + 1.0, p.exhaust, 12, true);
        } else {
          const flap = Math.floor(sim.globalTime * 11) % 2 === 0;
          let head = '(o)';
          let row1: string;
          let row2: string;
          if (visualBankDir < 0) {
            head = '(o) ';
            row1 = '_/###\\';
            row2 = '\\[#@#]>';
          } else if (visualBankDir > 0) {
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
          drawStrFloat(head, tx, ty - 1.15, p.turtleHead, 10, true);
          drawStrFloat(row1, tx, ty - 0.15, p.turtleShell, 11, true);
          drawStrFloat(row2, tx, ty + 0.85, p.turtleFlipper, 9, true);
        }

        if (t.shield) {
          const pulse = Math.floor(sim.globalTime * 8) % 2 === 0;
          drawStrFloat(pulse ? '.---.' : ',---,', tx, ty - 2.05, p.shield, 12, true);
          drawStrFloat('(', tx - 4.2, ty - 0.2, p.shield, 12, true);
          drawStrFloat(')', tx + 4.2, ty - 0.2, p.shield, 12, true);
          drawStrFloat(pulse ? "'---'" : '`---`', tx, ty + 1.75, p.shield, 12, true);
        }
      }
    }

    // 6. Particles & floating texts
    for (const pt of f.particles) {
      ctx.globalAlpha = Math.max(0, Math.min(1, pt.life / pt.maxLife));
      drawStrFloat(pt.ch, pt.x, PLAY_TOP + pt.y, pt.color, 8, true);
    }
    ctx.globalAlpha = 1;

    for (const ft of f.floatTexts) {
      ctx.globalAlpha = Math.max(0, Math.min(1, ft.life / ft.maxLife));
      drawStrFloat(ft.text, ft.x, PLAY_TOP + ft.y, ft.color, 10, true);
    }
    ctx.globalAlpha = 1;

    // 7. Zone banner / Free-Sky ASCII victory plaque
    if (sim.state === STATES.FREE_SKY && f.showVictoryPlaque) {
      renderFreeSkyVictoryPlaque(f, p);
    } else if (f.bannerTimer > 0 && sim.state === STATES.PLAYING) {
      ctx.globalAlpha = Math.min(1, f.bannerTimer * 1.5);
      const by = PLAY_TOP + 5.5;
      const boxW = Math.max(f.bannerText.length, f.bannerSub.length) + 6;
      const bx = Math.floor((COLS - boxW) / 2);
      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(4, 9, 6, 0.90)';
        ctx.fillRect(bx * cellW, by * cellH, boxW * cellW, 4 * cellH);
      drawStr('+' + '-'.repeat(boxW - 2) + '+', bx, by, p.hud, 8);
      drawChar('|', bx, by + 1, p.hud, 6);
      drawChar('|', bx + boxW - 1, by + 1, p.hud, 6);
      drawChar('|', bx, by + 2, p.hud, 6);
      drawChar('|', bx + boxW - 1, by + 2, p.hud, 6);
      drawStr(f.bannerText, COLS / 2, by + 1, p.hudBright, 12, true);
      if (f.bannerSub) drawStr(f.bannerSub, COLS / 2, by + 2, p.star, 8, true);
      drawStr('+' + '-'.repeat(boxW - 2) + '+', bx, by + 3, p.hud, 8);
      ctx.globalAlpha = 1;
    }

    // Subtle locked-target crosshair + tether when the pointer target leads ahead of the turtle's cap
    const isOffsetActive = f.lastPointerType === 'touch' && f.activeGestureMode === 'offset';
    if (f.pointerActive && (!isOffsetActive || f.offsetArmed) &&
        (sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY)) {
      const lagDist = Math.hypot(f.pointerTargetX - t.x, f.pointerTargetY - t.y);
      if (lagDist > 1.25) {
        const leadAlpha = Math.min(0.42, (lagDist - 1.25) * 0.14);
        const shipPxX = (f.prevTurtleX + (t.x - f.prevTurtleX) * interpA) * cellW + halfW;
        const shipPxY = (PLAY_TOP + f.prevTurtleY + (t.y - f.prevTurtleY) * interpA) * cellH + halfH;
        const tgtPxX = f.pointerTargetX * cellW + halfW;
        const tgtPxY = (PLAY_TOP + f.pointerTargetY) * cellH + halfH;
        const arm = Math.max(4, Math.min(9, cellH * 0.45));
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = p.accent;
        ctx.lineWidth = Math.max(1, cellH * 0.08);
        ctx.globalAlpha = leadAlpha * 0.6;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(shipPxX, shipPxY);
        ctx.lineTo(tgtPxX, tgtPxY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = leadAlpha;
        ctx.beginPath();
        ctx.moveTo(tgtPxX - arm, tgtPxY);
        ctx.lineTo(tgtPxX + arm, tgtPxY);
        ctx.moveTo(tgtPxX, tgtPxY - arm);
        ctx.lineTo(tgtPxX, tgtPxY + arm);
        ctx.stroke();
        ctx.restore();
          }
    }

    // Subtle phosphor touch-guide reticle when steering directly on canvas (zero clutter)
    if (f.touchGuideOn && f.touchVisualAlpha > 0.02 && f.lastPointerType === 'touch' &&
        (sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY)) {
      const rect = f.canvasRect && f.canvasRect.width > 0 ? f.canvasRect : canvas.getBoundingClientRect();
      const fx = f.touchCurrClientX - rect.left;
      const fy = f.touchCurrClientY - rect.top;
      if (fx >= -20 && fx <= cssW + 20 && fy >= PLAY_TOP * cellH - 20 && fy <= PLAY_BOT * cellH + 20) {
        const rThumb = Math.max(12, Math.min(24, cellH * 1.35));
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = p.accent;
        ctx.fillStyle = p.accent;
        ctx.lineWidth = Math.max(1, cellH * 0.09);

        if (f.activeGestureMode === 'offset') {
          const targetPxX = t.x * cellW + halfW;
          const targetPxY = (PLAY_TOP + t.y) * cellH + halfH;
          ctx.globalAlpha = 0.20 * f.touchVisualAlpha;
          ctx.setLineDash([2, 4]);
          ctx.beginPath();
          ctx.moveTo(fx, fy - rThumb);
          ctx.lineTo(targetPxX, targetPxY + cellH * 1.1);
          ctx.stroke();
          ctx.setLineDash([]);
        } else {
          const ax = f.touchAnchorClientX - rect.left;
          const ay = f.touchAnchorClientY - rect.top;
          ctx.globalAlpha = 0.18 * f.touchVisualAlpha;
          ctx.beginPath();
          ctx.arc(ax, ay, rThumb * 0.35, 0, Math.PI * 2);
          ctx.stroke();

          ctx.globalAlpha = 0.22 * f.touchVisualAlpha;
          ctx.setLineDash([3, 4]);
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(fx, fy);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        ctx.globalAlpha = 0.34 * f.touchVisualAlpha;
        ctx.beginPath();
        ctx.arc(fx, fy, rThumb, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
          }
    }

    if (sim.state === STATES.ATTRACT) renderAttractOverlay(f, p);
    if (sim.state === STATES.PAUSED) renderPauseOverlay(f, p);
    if (sim.state === STATES.GAMEOVER) renderGameOverOverlay(f, p);

    if (f.flashTimer > 0) {
      ctx.globalAlpha = Math.min(0.28, f.flashTimer * 1.4);
      ctx.fillStyle = f.flashColor;
      ctx.fillRect(0, PLAY_TOP * cellH, cssW, PLAY_ROWS * cellH);
      ctx.globalAlpha = 1;
    }

    ctx.restore();
    renderHud(f, p);
    ctx.restore();

    return { interpA, visualBankDir };
  }

  function hitTestVictoryButton(
    sim: TerrapinSim,
    showVictoryPlaque: boolean,
    hasSeenTouch: boolean,
    clientX: number,
    clientY: number,
  ): VictoryAction | null {
    if (sim.state !== STATES.FREE_SKY) return null;
    const rect = canvas.getBoundingClientRect();
    const col = ((clientX - rect.left) / Math.max(1, rect.width)) * COLS;
    const row = ((clientY - rect.top) / Math.max(1, rect.height)) * ROWS;
    if (!showVictoryPlaque) {
      if (row >= PLAY_BOT - 0.3 && col >= COLS - 16) return 'show';
      return null;
    }
    const padY = hasSeenTouch ? 0.65 : 0;
    for (const b of victoryButtons) {
      if (col >= b.col0 && col <= b.col1 && row >= b.row0 - padY && row <= b.row1 + padY) {
        return b.id;
      }
    }
    return null;
  }

  function resetVisualState(): void {
    visualBankDir = 0;
    victoryButtons = [];
    invalidateRowCache();
  }

  return {
    render,
    hitTestVictoryButton,
    resetVisualState,
    getVisualBankDir: () => visualBankDir,
  };
}
