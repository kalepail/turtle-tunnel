#!/usr/bin/env node
/**
 * Generates Terrapin Tunnel's complete ASCII CRT favicon & mobile icon suite
 * from pixel-locked monospace ASCII vector masters (zero external font dependencies).
 *
 * Outputs (in public/):
 *   - favicon.svg              (scalable optical tab favicon w/ light/dark adaptive rim)
 *   - favicon.ico              (multi-frame ICO: hand-tuned 16x16 + optical 32x32 + optical 48x48)
 *   - favicon-16x16.png        (dedicated 16x16 micro-optical CRT ASCII mark)
 *   - favicon-32x32.png        (32x32 pixel-locked 3x5 ASCII turtle)
 *   - favicon-48x48.png        (48x48 pixel-locked 5x7 ASCII turtle for Google Search / Windows)
 *   - apple-touch-icon.png     (180x180 opaque full-bleed ASCII CRT scene for iOS/iPadOS)
 *   - icon-192.png             (192x192 PWA "any" CRT tile)
 *   - icon-512.png             (512x512 PWA "any" CRT tile)
 *   - icon-192-maskable.png    (192x192 opaque full-bleed adaptive icon, 80% safe circle)
 *   - icon-512-maskable.png    (512x512 opaque full-bleed adaptive icon, 80% safe circle)
 *
 * Uses headless Chromium via `agent-browser` to rasterize SVGs with browser-native
 * phosphor glow filters, packs multi-resolution PNG-in-ICO in pure Node, and losslessly
 * compresses PNG outputs when ImageMagick (`magick`) is available.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

// Exact RGB phosphor palette from src/palettes.ts (Zone 1: Moss Grotto)
const PALETTE = {
  bg: '#040706',
  bgDeep: '#020403',
  cabinetBezel: '#15231b',
  rimDark: '#267847',
  rimLight: '#0f2419',
  hudDim: '#174f2d',
  wallDeep: '#0e361f',
  wallMid: '#185c34',
  wallEdge: '#279e57',
  wallEdgeBright: '#5eff9e',
  turtleHead: '#a8ffd0',
  turtleShell: '#4dff88',
  turtleFlipper: '#25d46b',
  turtleCore: '#dcffec',
  exhaust: '#ffae38',
  exhaustHot: '#fff1a8',
  star: '#ffd447',
};

/**
 * Hand-crafted 5x7 CRT terminal bitmap font (classic arcade / DOS VGA proportions).
 * Rendered into crisp vector <path> geometry — 100% self-contained, zero system font drift.
 */
const FONT_5X7 = {
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
  '(': ['..##.', '.#...', '#....', '#....', '#....', '.#...', '..##.'],
  ')': ['.##..', '...#.', '....#', '....#', '....#', '...#.', '.##..'],
  'o': ['.....', '.###.', '#...#', '#...#', '#...#', '.###.', '.....'],
  '_': ['.....', '.....', '.....', '.....', '.....', '.....', '#####'],
  '/': ['....#', '...#.', '...#.', '..#..', '.#...', '.#...', '#....'],
  '\\': ['#....', '.#...', '.#...', '..#..', '...#.', '...#.', '....#'],
  '#': ['.#.#.', '.#.#.', '#####', '.#.#.', '#####', '.#.#.', '.#.#.'],
  '[': ['.###.', '.#...', '.#...', '.#...', '.#...', '.#...', '.###.'],
  ']': ['.###.', '...#.', '...#.', '...#.', '...#.', '...#.', '.###.'],
  '@': ['.###.', '#...#', '#.###', '#.#.#', '#.###', '#....', '.####'],
  '^': ['..#..', '.#.#.', '#...#', '.....', '.....', '.....', '.....'],
  ':': ['.....', '..#..', '..#..', '.....', '..#..', '..#..', '.....'],
  '*': ['.....', '..#..', '#.#.#', '.###.', '#.#.#', '..#..', '.....'],
  '%': ['##..#', '##.#.', '..#..', '..#..', '.#.##', '#..##', '.....'],
  '=': ['.....', '.....', '#####', '.....', '#####', '.....', '.....'],
  '+': ['.....', '..#..', '..#..', '#####', '..#..', '..#..', '.....'],
  '|': ['..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  '.': ['.....', '.....', '.....', '.....', '.....', '..#..', '..#..'],
  '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
};

/**
 * Hand-crafted 3x5 micro-ASCII bitmap font for pixel-locked 32x32 favicons.
 * Every stroke is 1.0 unit wide on a 32x32 viewBox -> zero subpixel blur on Retina tabs!
 */
const FONT_3X5 = {
  ' ': ['...', '...', '...', '...', '...'],
  '(': ['..#', '.#.', '.#.', '.#.', '..#'],
  ')': ['#..', '.#.', '.#.', '.#.', '#..'],
  'o': ['...', '###', '#.#', '###', '...'],
  '_': ['...', '...', '...', '...', '###'],
  '/': ['..#', '..#', '.#.', '#..', '#..'],
  '\\': ['#..', '#..', '.#.', '..#', '..#'],
  '#': ['#.#', '###', '#.#', '###', '#.#'],
  '[': ['##.', '#..', '#..', '#..', '##.'],
  ']': ['.##', '..#', '..#', '..#', '.##'],
  '@': ['###', '#.#', '###', '#..', '###'],
  '^': ['.#.', '#.#', '...', '...', '...'],
  ':': ['...', '.#.', '...', '.#.', '...'],
  '|': ['.#.', '.#.', '.#.', '.#.', '.#.'],
};

/**
 * Merge horizontal runs of '#' in a bitmap into compact SVG <path> commands.
 */
function glyphRunsToPath(bitmap, originX, originY, pxW, pxH) {
  let d = '';
  for (let r = 0; r < bitmap.length; r++) {
    const row = bitmap[r];
    let c = 0;
    while (c < row.length) {
      if (row[c] === '#') {
        const start = c;
        while (c < row.length && row[c] === '#') c++;
        const x = +(originX + start * pxW).toFixed(3);
        const y = +(originY + r * pxH).toFixed(3);
        const w = +((c - start) * pxW).toFixed(3);
        const h = +pxH.toFixed(3);
        d += `M${x} ${y}h${w}v${h}h-${w}Z`;
      } else {
        c++;
      }
    }
  }
  return d;
}

function buildGlyphPaths(cells, font, { originX, originY, colPitch, rowPitch, pxW, pxH }) {
  const byColor = new Map();
  for (const cell of cells) {
    const bm = font[cell.ch];
    if (!bm) continue;
    const gx = originX + cell.col * colPitch;
    const gy = originY + (cell.row + (cell.rowOffset || 0)) * rowPitch;
    const d = glyphRunsToPath(bm, gx, gy, pxW, pxH);
    if (!d) continue;
    byColor.set(cell.color, (byColor.get(cell.color) || '') + d);
  }
  return [...byColor.entries()].map(([color, d]) => ({ color, d }));
}

/**
 * Master A: Full ASCII CRT App Icon (512x512 master viewBox).
 *
 * Variants:
 *  - 'tile':      rounded dark-cabinet CRT tile (for PWA purpose:"any" 192 & 512)
 *  - 'fullbleed': opaque edge-to-edge CRT glass (for iOS apple-touch-icon 180)
 *  - 'maskable':  opaque edge-to-edge CRT glass with tighter safe-circle composition (80% dia)
 */
function buildAppIconSvg(variant = 'tile') {
  const isMaskable = variant === 'maskable';
  const isTile = variant === 'tile';

  const cavernRows = [
    '##%:=   =:%##',
    '#%:+     +:%#',
    '#:|       |:#',
    '#:         :#',
    '#%         %#',
    '#:|       |:#',
    '#%:+     +:%#',
    '##%:=   =:%##',
  ];

  const gridCols = 13;
  const gridRows = 8;

  // Maskable keeps hero turtle comfortably inside the 80% safe circle (r = 204.8px on 512x512).
  // Tile & fullbleed push the turtle larger for maximum home-screen punch.
  const pxW = isMaskable ? 5.6 : 6.1;
  const pxH = isMaskable ? 6.0 : 6.5;
  const glyphW = 5 * pxW;
  const glyphH = 7 * pxH;
  const colPitch = glyphW + (isMaskable ? 8.8 : 9.4);
  const rowPitch = glyphH + (isMaskable ? 12.2 : 13.2);

  const totalW = (gridCols - 1) * colPitch + glyphW;
  const totalH = (gridRows - 1) * rowPitch + glyphH;
  const originX = (512 - totalW) / 2;
  const originY = (512 - totalH) / 2;

  const cavernCells = [];
  for (let r = 0; r < cavernRows.length; r++) {
    const line = cavernRows[r];
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === ' ') continue;
      const distFromEdge = Math.min(c, gridCols - 1 - c);
      const isInnerEdge =
        (c < 6 && line[c + 1] === ' ') ||
        (c > 6 && line[c - 1] === ' ');
      let color = PALETTE.wallDeep;
      if (isInnerEdge) {
        color = ch === '|' || ch === '+' || ch === '=' ? PALETTE.wallEdge : PALETTE.wallMid;
      } else if (distFromEdge >= 2) {
        color = PALETTE.wallMid;
      }
      cavernCells.push({ ch, col: c, row: r, color });
    }
  }

  // Hero ASCII Terrapin centered at cols 3..9, rows 2..5.7
  const heroCells = [];
  const putStr = (str, startCol, row, colorFn) => {
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === ' ') continue;
      heroCells.push({
        ch,
        col: startCol + i,
        row,
        color: typeof colorFn === 'function' ? colorFn(ch, i) : colorFn,
      });
    }
  };

  putStr('(o)', 5, 2, PALETTE.turtleHead);
  putStr('_/###\\_', 3, 3, (ch) => (ch === '_' ? PALETTE.turtleFlipper : PALETTE.turtleShell));
  putStr('\\[#@#]/', 3, 4, (ch) => {
    if (ch === '@') return PALETTE.turtleCore;
    if (ch === '#') return PALETTE.turtleShell;
    return PALETTE.turtleFlipper;
  });

  // Cohesive thruster plume directly below '@': bright '^' + warm ':' ember tucked closely underneath
  const thrusterCells = [
    { ch: '^', col: 6, row: 5, rowOffset: 0.05, color: PALETTE.exhaustHot },
    { ch: ':', col: 6, row: 5, rowOffset: 0.62, color: PALETTE.exhaust },
  ];

  // Crisp classic ASCII '*' collectible star glinting in the upper tunnel corridor
  const starCells = [
    { ch: '*', col: 6, row: 1, rowOffset: -0.05, color: PALETTE.star },
  ];

  const gridMetrics = { originX, originY, colPitch, rowPitch, pxW, pxH };
  const cavernPaths = buildGlyphPaths(cavernCells, FONT_5X7, gridMetrics);
  const heroPaths = buildGlyphPaths(heroCells, FONT_5X7, gridMetrics);
  const thrusterPaths = buildGlyphPaths(thrusterCells, FONT_5X7, gridMetrics);
  const starPaths = buildGlyphPaths(starCells, FONT_5X7, gridMetrics);

  // Subtle CRT scanlines every 6px
  const scanlines = [];
  for (let y = 3; y < 512; y += 6) {
    scanlines.push(`M0 ${y}h512v2H0Z`);
  }

  const clipStart = isTile ? '<g clip-path="url(#tileClip)">' : '<g>';
  const clipEnd = '</g>';

  const tileDefs = isTile
    ? `<clipPath id="tileClip"><rect x="18" y="18" width="476" height="476" rx="106"/></clipPath>`
    : '';

  const tileFrame = isTile
    ? `
    <!-- Recessed dark slate arcade cabinet housing + delicate inner CRT glass rim -->
    <rect x="12" y="12" width="488" height="488" rx="112" fill="none" stroke="${PALETTE.cabinetBezel}" stroke-width="12"/>
    <rect x="12" y="12" width="488" height="488" rx="112" fill="none" stroke="#304a3b" stroke-opacity="0.55" stroke-width="2"/>
    <rect x="19" y="19" width="474" height="474" rx="105" fill="none" stroke="${PALETTE.wallEdge}" stroke-opacity="0.28" stroke-width="2"/>`
    : `
    <!-- Subtle edge vignette for full-bleed iOS & Android adaptive icons -->
    <rect x="0" y="0" width="512" height="512" fill="none" stroke="#000000" stroke-opacity="0.35" stroke-width="16"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="Terrapin Tunnel">
  <defs>
    ${tileDefs}
    <radialGradient id="crtGlow" cx="50%" cy="47%" r="58%">
      <stop offset="0%" stop-color="#0d2c19"/>
      <stop offset="52%" stop-color="#05110a"/>
      <stop offset="100%" stop-color="#020504"/>
    </radialGradient>
    <radialGradient id="glassSheen" cx="50%" cy="4%" r="60%">
      <stop offset="0%" stop-color="#a8ffd0" stop-opacity="0.08"/>
      <stop offset="48%" stop-color="#4dff88" stop-opacity="0.015"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="thrusterHalo" cx="50%" cy="66%" r="19%">
      <stop offset="0%" stop-color="#ffae38" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#ffae38" stop-opacity="0"/>
    </radialGradient>
    <filter id="phosphorBloom" x="-25%" y="-25%" width="150%" height="150%">
      <feGaussianBlur in="SourceGraphic" stdDeviation="7.5" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <filter id="hotBloom" x="-40%" y="-40%" width="180%" height="180%">
      <feGaussianBlur in="SourceGraphic" stdDeviation="6.5" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <filter id="softCavern" x="-10%" y="-10%" width="120%" height="120%">
      <feGaussianBlur in="SourceGraphic" stdDeviation="2" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
  </defs>
  ${clipStart}
    <!-- Deep obsidian phosphor CRT glass -->
    <rect width="512" height="512" fill="url(#crtGlow)"/>
    <rect width="512" height="512" fill="url(#thrusterHalo)"/>

    <!-- Quiet ASCII Cavern Walls (Moss Grotto — recessed behind hero for clean figure-ground pop) -->
    <g filter="url(#softCavern)" opacity="0.68">
      ${cavernPaths.map(({ color, d }) => `<path fill="${color}" d="${d}"/>`).join('\n      ')}
    </g>

    <!-- Distant corridor star glint -->
    <g opacity="0.78" filter="url(#hotBloom)">
      ${starPaths.map(({ color, d }) => `<path fill="${color}" d="${d}"/>`).join('\n      ')}
    </g>

    <!-- Hero ASCII Flying Terrapin: (o) / _/###\_ / \[#@#]/ -->
    <g filter="url(#phosphorBloom)">
      ${heroPaths.map(({ color, d }) => `<path fill="${color}" d="${d}"/>`).join('\n      ')}
    </g>

    <!-- Arcade Thruster Plume: ^ / : -->
    <g filter="url(#hotBloom)">
      ${thrusterPaths.map(({ color, d }) => `<path fill="${color}" d="${d}"/>`).join('\n      ')}
    </g>

    <!-- Fine CRT Scanlines & subtle top glass reflection -->
    <path fill="#000000" fill-opacity="0.22" d="${scanlines.join('')}"/>
    <rect width="512" height="512" fill="url(#glassSheen)"/>
  ${clipEnd}
  ${tileFrame}
</svg>
`;
}

/**
 * Master B1: Optical 32x32 Tab Favicon (`favicon.svg` & `favicon-32x32.png`).
 *
 * Strictly integer-aligned on a 32x32 grid using our custom 3x5 micro-ASCII font
 * (with symmetrical 4x5 center column for o, #, @, ^):
 *   col 0: [2..5)   col 6: [27..30)
 *   col 1: [6..9)   col 5: [23..26)
 *   col 2: [10..13) col 4: [19..22)
 *   col 3: [14..18)
 */
function buildFavicon32Svg({ forRaster = false } = {}) {
  const colX = [2, 6, 10, 14, 19, 23, 27];
  const CENTER_4X5 = {
    'o': ['....', '.##.', '#..#', '.##.', '....'],
    '#': ['#..#', '####', '#..#', '####', '#..#'],
    '@': ['.###', '#..#', '#.##', '#...', '.###'],
    '^': ['.##.', '#..#', '....', '....', '....'],
  };

  const cells = [
    // Row 0: (o) — clean curved parentheses distinct from square brackets
    { ch: '(', col: 2, y: 4, color: PALETTE.turtleHead },
    { ch: 'o', col: 3, y: 4, color: PALETTE.turtleHead, wide: true },
    { ch: ')', col: 4, y: 4, color: PALETTE.turtleHead },
    // Row 1: _/###\_
    { ch: '_', col: 0, y: 10, color: PALETTE.turtleFlipper },
    { ch: '/', col: 1, y: 10, color: PALETTE.turtleShell },
    { ch: '#', col: 2, y: 10, color: PALETTE.turtleShell },
    { ch: '#', col: 3, y: 10, color: PALETTE.turtleShell, wide: true },
    { ch: '#', col: 4, y: 10, color: PALETTE.turtleShell },
    { ch: '\\', col: 5, y: 10, color: PALETTE.turtleShell },
    { ch: '_', col: 6, y: 10, color: PALETTE.turtleFlipper },
    // Row 2: \[#@#]/
    { ch: '\\', col: 0, y: 16, color: PALETTE.turtleFlipper },
    { ch: '[', col: 1, y: 16, color: PALETTE.turtleFlipper },
    { ch: '#', col: 2, y: 16, color: PALETTE.turtleShell },
    { ch: '@', col: 3, y: 16, color: PALETTE.turtleCore, wide: true },
    { ch: '#', col: 4, y: 16, color: PALETTE.turtleShell },
    { ch: ']', col: 5, y: 16, color: PALETTE.turtleFlipper },
    { ch: '/', col: 6, y: 16, color: PALETTE.turtleFlipper },
    // Row 3: thruster ^
    { ch: '^', col: 3, y: 22, color: PALETTE.exhaustHot, wide: true },
  ];

  const byColor = new Map();
  for (const item of cells) {
    const bm = item.wide ? CENTER_4X5[item.ch] : FONT_3X5[item.ch];
    if (!bm) continue;
    const d = glyphRunsToPath(bm, colX[item.col], item.y, 1, 1);
    byColor.set(item.color, (byColor.get(item.color) || '') + d);
  }
  // Crisp symmetrical amber exhaust sparks directly below '^'
  byColor.set(PALETTE.exhaust, 'M14 25h4v1h-4ZM15 27h2v1h-2Z');

  const styleBlock = forRaster
    ? ''
    : `
  <style>
    .rim { stroke: #257a48; stroke-opacity: 0.72; }
    @media (prefers-color-scheme: light) {
      .rim { stroke: #0c2115; stroke-opacity: 0.92; }
    }
  </style>`;

  const rimAttr = forRaster
    ? 'stroke="#257a48" stroke-opacity="0.72"'
    : 'class="rim"';

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" shape-rendering="crispEdges" role="img" aria-label="Terrapin Tunnel">${styleBlock}
  <defs>
    <radialGradient id="g" cx="50%" cy="46%" r="58%">
      <stop offset="0%" stop-color="#0b2415"/>
      <stop offset="100%" stop-color="#030705"/>
    </radialGradient>
  </defs>
  <rect x="0.5" y="0.5" width="31" height="31" rx="6" fill="url(#g)" ${rimAttr} stroke-width="1" shape-rendering="geometricPrecision"/>
  ${[...byColor.entries()].map(([color, d]) => `<path fill="${color}" d="${d}"/>`).join('\n  ')}
</svg>
`;
}

/**
 * Master B2: Dedicated Optical 48x48 Favicon (`favicon-48x48.png` + 48px ICO frame).
 *
 * Uses our full 5x7 VGA bitmap font on exact integer 48x48 coordinates (zero 1.5x resampling blur!).
 * Exact horizontal symmetry around x = 24:
 *   col 0: [3..8)    col 6: [40..45)
 *   col 1: [9..14)   col 5: [34..39)
 *   col 2: [15..20)  col 4: [28..33)
 *   col 3: [21..27)  (6px centered glyph for o, #, @, ^, :)
 */
function buildFavicon48Svg() {
  const colX = [3, 9, 15, 21, 28, 34, 40];
  const CENTER_6X7 = {
    'o': ['......', '.####.', '#....#', '#....#', '#....#', '.####.', '......'],
    '#': ['.#..#.', '.#..#.', '######', '.#..#.', '######', '.#..#.', '.#..#.'],
    '@': ['.####.', '#....#', '#.####', '#.#..#', '#.####', '#.....', '.#####'],
    '^': ['..##..', '.#..#.', '#....#', '......', '......', '......', '......'],
    ':': ['..##..', '..##..', '......', '..##..', '......', '......', '......'],
  };

  const cells = [
    // Subtle cavern wall glyphs at outer top/bottom edges
    { ch: ':', col: 0, y: 6, color: PALETTE.hudDim },
    { ch: ':', col: 6, y: 6, color: PALETTE.hudDim },
    { ch: ':', col: 0, y: 33, color: PALETTE.hudDim },
    { ch: ':', col: 6, y: 33, color: PALETTE.hudDim },
    // Row 0: (o)
    { ch: '(', col: 2, y: 6, color: PALETTE.turtleHead },
    { ch: 'o', col: 3, y: 6, color: PALETTE.turtleHead, wide: true },
    { ch: ')', col: 4, y: 6, color: PALETTE.turtleHead },
    // Row 1: _/###\_
    { ch: '_', col: 0, y: 15, color: PALETTE.turtleFlipper },
    { ch: '/', col: 1, y: 15, color: PALETTE.turtleShell },
    { ch: '#', col: 2, y: 15, color: PALETTE.turtleShell },
    { ch: '#', col: 3, y: 15, color: PALETTE.turtleShell, wide: true },
    { ch: '#', col: 4, y: 15, color: PALETTE.turtleShell },
    { ch: '\\', col: 5, y: 15, color: PALETTE.turtleShell },
    { ch: '_', col: 6, y: 15, color: PALETTE.turtleFlipper },
    // Row 2: \[#@#]/
    { ch: '\\', col: 0, y: 24, color: PALETTE.turtleFlipper },
    { ch: '[', col: 1, y: 24, color: PALETTE.turtleFlipper },
    { ch: '#', col: 2, y: 24, color: PALETTE.turtleShell },
    { ch: '@', col: 3, y: 24, color: PALETTE.turtleCore, wide: true },
    { ch: '#', col: 4, y: 24, color: PALETTE.turtleShell },
    { ch: ']', col: 5, y: 24, color: PALETTE.turtleFlipper },
    { ch: '/', col: 6, y: 24, color: PALETTE.turtleFlipper },
    // Row 3: thruster ^ + amber exhaust :
    { ch: '^', col: 3, y: 33, color: PALETTE.exhaustHot, wide: true },
    { ch: ':', col: 3, y: 38, color: PALETTE.exhaust, wide: true },
  ];

  const byColor = new Map();
  for (const item of cells) {
    const bm = item.wide ? CENTER_6X7[item.ch] : FONT_5X7[item.ch];
    if (!bm) continue;
    const d = glyphRunsToPath(bm, colX[item.col], item.y, 1, 1);
    byColor.set(item.color, (byColor.get(item.color) || '') + d);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48" shape-rendering="crispEdges" role="img" aria-label="Terrapin Tunnel">
  <defs>
    <radialGradient id="g48" cx="50%" cy="46%" r="58%">
      <stop offset="0%" stop-color="#0c2617"/>
      <stop offset="100%" stop-color="#030705"/>
    </radialGradient>
  </defs>
  <rect x="0.75" y="0.75" width="46.5" height="46.5" rx="9" fill="url(#g48)" stroke="#257a48" stroke-opacity="0.72" stroke-width="1.5" shape-rendering="geometricPrecision"/>
  ${[...byColor.entries()].map(([color, d]) => `<path fill="${color}" d="${d}"/>`).join('\n  ')}
</svg>
`;
}

/**
 * Master C: Dedicated 16x16 Micro-Optical Pixel-ASCII Favicon.
 * Hand-placed pixel-by-pixel on a strictly symmetric 16x16 integer grid — zero downsampling blur!
 */
function buildFavicon16Svg() {
  const rows16 = [
    '..rrrrrrrrrrrr..', // 0
    '.rbbbbbbbbbbbbr.', // 1
    'rbbbbbhhhhbbbbbr', // 2: (o) top dome
    'rbbbbhhbbhhbbbbr', // 3: (o) hollow center ring
    'rbbbbbhhhhbbbbbr', // 4: (o) bottom dome
    'rbbffssssssffbbr', // 5: _/###\_ top shell + front flippers
    'rbffssbssbssffbr', // 6: ASCII '#' notched shell row 1
    'rbbbssssssssbbbr', // 7: ASCII '#' cross bar
    'rbffssbccbssffbr', // 8: [#@#] bright '@' core + rear flippers
    'rbbffssssssffbbr', // 9: \[#@#]/ lower shell
    'rbbffbbbbbbffbbr', // 10: rear flipper tips
    'rbbbbbbwwbbbbbbr', // 11: ^ hot thruster apex
    'rbbbbbawwabbbbbr', // 12: ^ amber-hot flame
    'rbbbbbbaabbbbbbr', // 13: : exhaust ember
    '.rbbbbbbbbbbbbr.', // 14
    '..rrrrrrrrrrrr..', // 15
  ];

  if (rows16.length !== 16 || rows16.some((r) => r.length !== 16)) {
    throw new Error('rows16 must be strictly 16x16');
  }

  const colorMap = {
    b: PALETTE.bg,
    r: '#1e6339',
    h: PALETTE.turtleHead,
    s: PALETTE.turtleShell,
    f: PALETTE.turtleFlipper,
    c: PALETTE.turtleCore,
    w: PALETTE.exhaustHot,
    a: PALETTE.exhaust,
  };

  const byColor = new Map();
  for (let y = 0; y < 16; y++) {
    let x = 0;
    while (x < 16) {
      const k = rows16[y][x];
      if (k === '.') {
        x++;
        continue;
      }
      const start = x;
      while (x < 16 && rows16[y][x] === k) x++;
      const color = colorMap[k];
      byColor.set(color, (byColor.get(color) || '') + `M${start} ${y}h${x - start}v1h-${x - start}Z`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" shape-rendering="crispEdges">
  ${[...byColor.entries()].map(([color, d]) => `<path fill="${color}" d="${d}"/>`).join('\n  ')}
</svg>
`;
}

/**
 * Pack PNG buffers into a standard multi-frame ICO binary (PNG-in-ICO).
 */
function packIco(frames) {
  const count = frames.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);

  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  const chunks = [header];

  for (let i = 0; i < count; i++) {
    const { size, png } = frames[i];
    const entryOff = 6 + i * 16;
    header.writeUInt8(size >= 256 ? 0 : size, entryOff + 0);
    header.writeUInt8(size >= 256 ? 0 : size, entryOff + 1);
    header.writeUInt8(0, entryOff + 2);
    header.writeUInt8(0, entryOff + 3);
    header.writeUInt16LE(1, entryOff + 4);
    header.writeUInt16LE(32, entryOff + 6);
    header.writeUInt32LE(png.length, entryOff + 8);
    header.writeUInt32LE(offset, entryOff + 12);
    chunks.push(png);
    offset += png.length;
  }

  return Buffer.concat(chunks);
}

/**
 * Rasterize SVG jobs to PNG Buffers using real Chromium via `agent-browser`.
 */
async function rasterizeWithChromium(jobs) {
  const payload = JSON.stringify(jobs);

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Icon Rasterizer</title></head>
<body>
<script>
window.__RUN__ = async () => {
  const jobs = ${payload};
  const out = {};
  for (const job of jobs) {
    const blob = new Blob([job.svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.width = job.size;
    img.height = job.size;
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = job.size;
    canvas.height = job.size;
    const ctx = canvas.getContext('2d');
    if (job.opaqueBg) {
      ctx.fillStyle = job.opaqueBg;
      ctx.fillRect(0, 0, job.size, job.size);
    } else {
      ctx.clearRect(0, 0, job.size, job.size);
    }
    ctx.imageSmoothingEnabled = !job.pixelated;
    ctx.drawImage(img, 0, 0, job.size, job.size);
    URL.revokeObjectURL(url);
    out[job.name] = canvas.toDataURL('image/png').split(',')[1];
  }
  window.__RESULTS__ = out;
  return Object.keys(out);
};
</script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const session = `tt-icons-${process.pid}`;

  const ab = async (args) => {
    const { stdout } = await execFileAsync('agent-browser', ['--session', session, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.trim();
  };

  try {
    await ab(['open', `http://127.0.0.1:${port}/`]);
    await ab(['eval', 'window.__RUN__()']);
    const results = {};
    for (const job of jobs) {
      const raw = await ab(['eval', `window.__RESULTS__[${JSON.stringify(job.name)}]`]);
      const b64 = JSON.parse(raw);
      results[job.name] = Buffer.from(b64, 'base64');
    }
    return results;
  } finally {
    try {
      await ab(['close']);
    } catch {
      // ignore
    }
    server.close();
  }
}

async function optimizePngIfAvailable(filePath, opaque) {
  try {
    const args = [
      filePath,
      '-strip',
      '-define', 'png:compression-level=9',
      '-define', 'png:compression-strategy=1',
      ...(opaque ? ['-alpha', 'off'] : []),
      filePath,
    ];
    await execFileAsync('magick', args);
  } catch {
    // magick optional — skip silently if absent
  }
}

async function main() {
  const faviconSvg = buildFavicon32Svg({ forRaster: false });
  const favicon32Raster = buildFavicon32Svg({ forRaster: true });
  const favicon48Svg = buildFavicon48Svg();
  const favicon16Svg = buildFavicon16Svg();
  const tileSvg = buildAppIconSvg('tile');
  const fullBleedSvg = buildAppIconSvg('fullbleed');
  const maskableSvg = buildAppIconSvg('maskable');

  fs.writeFileSync(path.join(PUBLIC_DIR, 'favicon.svg'), faviconSvg, 'utf8');

  const jobs = [
    { name: 'favicon-16x16.png', size: 16, svg: favicon16Svg, pixelated: true },
    { name: 'favicon-32x32.png', size: 32, svg: favicon32Raster, pixelated: true },
    { name: 'favicon-48x48.png', size: 48, svg: favicon48Svg, pixelated: true },
    { name: 'apple-touch-icon.png', size: 180, svg: fullBleedSvg, opaqueBg: PALETTE.bgDeep },
    { name: 'icon-192.png', size: 192, svg: tileSvg },
    { name: 'icon-512.png', size: 512, svg: tileSvg },
    { name: 'icon-192-maskable.png', size: 192, svg: maskableSvg, opaqueBg: PALETTE.bgDeep },
    { name: 'icon-512-maskable.png', size: 512, svg: maskableSvg, opaqueBg: PALETTE.bgDeep },
  ];

  const iosAppIconDir = path.join(ROOT, 'ios', 'Resources', 'Assets.xcassets', 'AppIcon.appiconset');
  if (fs.existsSync(iosAppIconDir)) {
    jobs.push({
      name: 'AppIcon-1024.png',
      outPath: path.join(iosAppIconDir, 'AppIcon-1024.png'),
      size: 1024,
      svg: fullBleedSvg,
      opaqueBg: PALETTE.bgDeep,
    });
  }

  const pngs = await rasterizeWithChromium(jobs);

  for (const job of jobs) {
    const outPath = job.outPath ?? path.join(PUBLIC_DIR, job.name);
    fs.writeFileSync(outPath, pngs[job.name]);
    await optimizePngIfAvailable(outPath, Boolean(job.opaqueBg));
    const finalBytes = fs.readFileSync(outPath);
    pngs[job.name] = finalBytes;
    console.log(`wrote ${path.relative(ROOT, outPath)} (${job.size}x${job.size}, ${finalBytes.length} bytes)`);
  }

  const icoBuf = packIco([
    { size: 16, png: pngs['favicon-16x16.png'] },
    { size: 32, png: pngs['favicon-32x32.png'] },
    { size: 48, png: pngs['favicon-48x48.png'] },
  ]);
  const icoPath = path.join(PUBLIC_DIR, 'favicon.ico');
  fs.writeFileSync(icoPath, icoBuf);
  console.log(`wrote ${path.relative(ROOT, icoPath)} (16/32/48 multi-frame ICO, ${icoBuf.length} bytes)`);
  console.log(`wrote public/favicon.svg (${Buffer.byteLength(faviconSvg)} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
