/**
 * Pre-baked Canvas2D Phosphor Glyph Atlas (zero shadowBlur & zero fillText in the frame loop).
 *
 * Lazily rasterizes each (char, color, glowTier) ONCE onto an offscreen GPU-backed sprite sheet
 * at exact backing-store DPR with full phosphor bloom padding, then blits via ctx.drawImage().
 * Eliminates ~300+ per-frame Gaussian shadowBlur passes and ~1,300 per-frame fillText calls.
 */

interface AtlasSlot {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dw: number;
  dh: number;
  halfDw: number;
  halfDh: number;
  sheet: HTMLCanvasElement;
}

class AtlasSheet {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  slotW: number;
  slotH: number;
  dw: number;
  dh: number;
  halfDw: number;
  halfDh: number;
  cols: number;
  rows: number;
  capacity: number;
  nextIdx: number;
  padCss: number;
  dpr: number;

  constructor(
    cellW: number,
    cellH: number,
    padCss: number,
    dpr: number,
    maxTexSize: number,
  ) {
    this.dpr = dpr;
    this.padCss = padCss;
    const rawDw = cellW + padCss * 2;
    const rawDh = cellH + padCss * 2;
    this.slotW = Math.max(4, Math.ceil(rawDw * dpr));
    this.slotH = Math.max(4, Math.ceil(rawDh * dpr));
    // Exact 1:1 backing-store texel ratio prevents bilinear resampling blur on Retina displays
    this.dw = this.slotW / dpr;
    this.dh = this.slotH / dpr;
    this.halfDw = this.dw * 0.5;
    this.halfDh = this.dh * 0.5;
    this.cols = Math.max(1, Math.floor(maxTexSize / this.slotW));
    this.rows = Math.max(1, Math.floor(maxTexSize / this.slotH));
    this.capacity = this.cols * this.rows;
    this.nextIdx = 0;

    this.canvas = document.createElement('canvas');
    this.canvas.width = this.cols * this.slotW;
    this.canvas.height = this.rows * this.slotH;
    this.ctx = this.canvas.getContext('2d')!;
  }

  allocate(
    ch: string,
    color: string,
    glowBlurPx: number,
    glyphFont: string,
  ): AtlasSlot | null {
    if (this.nextIdx >= this.capacity) return null;
    const idx = this.nextIdx++;
    const col = idx % this.cols;
    const row = Math.floor(idx / this.cols);
    const sx = col * this.slotW;
    const sy = row * this.slotH;

    const c = this.ctx;
    c.save();
    c.clearRect(sx, sy, this.slotW, this.slotH);
    // Clip to this slot so wide phosphor bloom never bleeds into neighboring cells
    c.beginPath();
    c.rect(sx, sy, this.slotW, this.slotH);
    c.clip();
    c.setTransform(this.dpr, 0, 0, this.dpr, sx, sy);
    c.font = glyphFont;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = color;
    if (glowBlurPx > 0) {
      c.shadowColor = color;
      c.shadowBlur = glowBlurPx;
    } else {
      c.shadowBlur = 0;
    }
    c.fillText(ch, this.halfDw, this.halfDh);
    c.restore();

    return {
      sx,
      sy,
      sw: this.slotW,
      sh: this.slotH,
      dw: this.dw,
      dh: this.dh,
      halfDw: this.halfDw,
      halfDh: this.halfDh,
      sheet: this.canvas,
    };
  }

  clear(): void {
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.nextIdx = 0;
  }

  dispose(): void {
    // Explicitly release GPU/backing-store memory immediately (critical on iOS Safari)
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.nextIdx = 0;
  }
}

export class GlyphAtlas {
  private plainSheet: AtlasSheet | null = null;
  private glowSheet: AtlasSheet | null = null;
  private cache = new Map<string, AtlasSlot>();
  private configKey = '';
  private glyphFont = '';
  private glowScale = 1.0;
  private dpr = 1.0;
  private maxBlurPx = 24;

  syncConfig(
    cellW: number,
    cellH: number,
    dpr: number,
    glyphFont: string,
    glowScale: number,
  ): boolean {
    const qScale = Math.round(glowScale * 20) / 20;
    const key = `${cellW.toFixed(2)}|${cellH.toFixed(2)}|${dpr.toFixed(2)}|${glyphFont}|${qScale}`;
    if (key === this.configKey && this.plainSheet && this.glowSheet) {
      return false;
    }
    this.configKey = key;
    this.glyphFont = glyphFont;
    this.glowScale = glowScale;
    this.dpr = dpr;
    this.cache.clear();

    // Release prior backing stores before allocating replacements
    if (this.plainSheet) this.plainSheet.dispose();
    if (this.glowSheet) this.glowSheet.dispose();

    // Tight 2px pad for non-glow glyphs (fits ~800+ cells in a compact 1024px texture)
    this.plainSheet = new AtlasSheet(cellW, cellH, 2, dpr, 1024);
    // Generous glow pad for phosphor bloom glyphs (fits ~400-750 cells in a single 2048px texture)
    const glowPadCss = Math.max(6, Math.min(28, Math.ceil(15 * glowScale * 1.15)));
    this.glowSheet = new AtlasSheet(cellW, cellH, glowPadCss, dpr, 2048);
    // Canvas2D shadowBlur is in physical backing-store pixels (unscaled by setTransform);
    // cap strictly inside the physical slot padding so wide bloom never clips at slot edges.
    this.maxBlurPx = Math.min(48, Math.max(4, Math.floor(glowPadCss * dpr * 0.95)));
    return true;
  }

  dispose(): void {
    this.cache.clear();
    if (this.plainSheet) {
      this.plainSheet.dispose();
      this.plainSheet = null;
    }
    if (this.glowSheet) {
      this.glowSheet.dispose();
      this.glowSheet = null;
    }
    this.configKey = '';
  }

  /**
   * Quantize continuous glow inputs into 3 crisp phosphor tiers (0 = none, 1 = soft 6px,
   * 2 = medium 10px, 3 = bright 15px in CSS px) so cache hit rate stays near 100%.
   */
  private quantizeGlowTier(glow: number, crtEffectsOn: boolean): number {
    if (!crtEffectsOn || glow <= 0) return 0;
    if (glow <= 7) return 1;
    if (glow <= 12) return 2;
    return 3;
  }

  private tierToBlur(tier: number): number {
    if (tier === 0) return 0;
    const baseCss = tier === 1 ? 6 : (tier === 2 ? 10 : 15);
    const blurPx = Math.min(this.maxBlurPx, baseCss * this.glowScale * this.dpr);
    return Math.round(blurPx * 10) / 10;
  }

  private getSlot(ch: string, color: string, tier: number): AtlasSlot | null {
    const key = `${tier}|${color}|${ch}`;
    const existing = this.cache.get(key);
    if (existing) return existing;

    const sheet = tier === 0 ? this.plainSheet : this.glowSheet;
    if (!sheet) return null;

    let slot = sheet.allocate(ch, color, this.tierToBlur(tier), this.glyphFont);
    if (!slot) {
      // Sheet full (e.g. cycled all palettes repeatedly): flush only this sheet's keys and re-allocate
      sheet.clear();
      for (const [k, v] of this.cache.entries()) {
        if (v.sheet === sheet.canvas) this.cache.delete(k);
      }
      slot = sheet.allocate(ch, color, this.tierToBlur(tier), this.glyphFont);
    }
    if (slot) this.cache.set(key, slot);
    return slot;
  }

  drawGlyph(
    ctx: CanvasRenderingContext2D,
    ch: string,
    centerX: number,
    centerY: number,
    color: string,
    glow: number,
    crtEffectsOn: boolean,
  ): void {
    if (ch === ' ') return;
    const tier = this.quantizeGlowTier(glow, crtEffectsOn);
    const slot = this.getSlot(ch, color, tier);
    if (!slot) return;
    ctx.drawImage(
      slot.sheet,
      slot.sx,
      slot.sy,
      slot.sw,
      slot.sh,
      centerX - slot.halfDw,
      centerY - slot.halfDh,
      slot.dw,
      slot.dh,
    );
  }
}
