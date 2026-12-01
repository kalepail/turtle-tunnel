/**
 * Zero-dependency WebGL2 GPU-Accelerated Instanced ASCII + Single-Pass CRT Renderer.
 *
 * Architecture:
 *  1. Universal 3-channel (R = crisp core, G = 7px phosphor halo, B = 14px wide bloom)
 *     16x6 ASCII glyph atlas baked ONCE per resize/DPR in pure white. Any color, alpha,
 *     glow intensity, biome, or phosphor palette (RGB / P31 / P39) is tinted on the GPU
 *     with zero atlas misses or re-rasterization.
 *  2. Zero-GC Float32Array instance streaming: entire playfield + HUD renders in 2 GPU
 *     instanced draw calls (plus 0-1 tiny GL_LINES call for dashed lock-on sightlines /
 *     touch reticles).
 *  3. Single-pass GPU CRT fragment shader replaces all CSS overlay DOM layers (scanlines,
 *     RGB aperture grille, subtle phosphor glass halation, rolling refresh beam, glass
 *     reflection, and vignette) with zero DOM compositor overhead. Bypasses FBO directly
 *     to screen when SCAN: OFF.
 */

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
import {
  wallChar,
  seekerGlyph,
  type CrtRenderer,
  type RenderFrameState,
  type VictoryAction,
  type VictoryButton,
} from './renderer.ts';
import type { PhosphorPalette } from './types.ts';

type RgbaTuple = [number, number, number, number];

const ATLAS_COLS = 16;
const ATLAS_ROWS = 6;
const MAX_INSTANCES = 4096;
const FLOATS_PER_INSTANCE = 10; // x, y, w, h, r, g, b, a, slot, glowNorm
const MAX_LINE_VERTS = 1024;
const FLOATS_PER_LINE_VERT = 6; // x, y, r, g, b, a

const TOP_RULE = '='.repeat(COLS);
const BOT_RULE = '-'.repeat(COLS);
const TITLE_ART = [
  ' _____ _____ ____  ____   ___  ____  ___ _   _ ',
  '|_   _| ____|  _ \\|  _ \\ / _ \\|  _ \\|_ _| \\ | |',
  '  | | |  _| | |_) | |_) | |_| | |_) || ||  \\| |',
  '  | | | |___|  _ <|  _ <|  _  |  __/ | || |\\  |',
  '  |_| |_____|_| \\_\\_| \\_\\_| |_|_|   |___|_| \\_|',
];

const GLYPH_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_color;
layout(location = 3) in vec2 a_meta;

uniform vec2 u_cssSize;
uniform vec2 u_shake;
uniform vec2 u_slotSize;
uniform vec2 u_atlasSize;

out vec2 v_uv;
out vec4 v_color;
out float v_glow;
out float v_isRect;

void main() {
  vec2 pos = a_rect.xy + a_quad * a_rect.zw + u_shake;
  vec2 ndc = vec2(
    (pos.x / u_cssSize.x) * 2.0 - 1.0,
    1.0 - (pos.y / u_cssSize.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);

  float slot = a_meta.x;
  v_isRect = slot < 0.5 ? 1.0 : 0.0;
  float col = mod(slot, 16.0);
  float row = floor(slot / 16.0);
  vec2 uv0 = (vec2(col, row) * u_slotSize + 0.5) / u_atlasSize;
  vec2 uv1 = ((vec2(col, row) + 1.0) * u_slotSize - 0.5) / u_atlasSize;
  v_uv = mix(uv0, uv1, a_quad);
  v_color = a_color;
  v_glow = a_meta.y;
}
`;

const GLYPH_FS = `#version 300 es
precision highp float;

uniform sampler2D u_atlas;

in vec2 v_uv;
in vec4 v_color;
in float v_glow;
in float v_isRect;

out vec4 fragColor;

void main() {
  if (v_isRect > 0.5) {
    float a = v_color.a;
    fragColor = vec4(v_color.rgb * a, a);
    return;
  }

  vec3 s = texture(u_atlas, v_uv).rgb;
  float core = s.r;
  float g = v_glow;
  if (g <= 0.001) {
    float a = core * v_color.a;
    if (a < 0.003) discard;
    fragColor = vec4(v_color.rgb * a, a);
    return;
  }

  float wideMix = clamp((g - 0.42) * 1.72, 0.0, 1.0);
  float halo = mix(s.g, s.b, wideMix) * min(1.0, g * 1.12);
  float a = (core + halo * (1.0 - core) * 0.92) * v_color.a;
  if (a < 0.003) discard;
  vec3 rgb = min(vec3(1.0), v_color.rgb * (1.0 + core * g * 0.14));
  fragColor = vec4(rgb * a, a);
}
`;

const LINE_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_color;

uniform vec2 u_cssSize;
uniform vec2 u_shake;

out vec4 v_color;

void main() {
  vec2 pos = a_pos + u_shake;
  vec2 ndc = vec2(
    (pos.x / u_cssSize.x) * 2.0 - 1.0,
    1.0 - (pos.y / u_cssSize.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_color = a_color;
}
`;

const LINE_FS = `#version 300 es
precision mediump float;

in vec4 v_color;
out vec4 fragColor;

void main() {
  float a = v_color.a;
  fragColor = vec4(v_color.rgb * a, a);
}
`;

const CRT_VS = `#version 300 es
precision highp float;

out vec2 v_uv;

void main() {
  // Fullscreen triangle (no VBO needed)
  float x = float((gl_VertexID & 1) << 2) - 1.0;
  float y = float((gl_VertexID & 2) << 1) - 1.0;
  v_uv = vec2(x * 0.5 + 0.5, y * 0.5 + 0.5);
  gl_Position = vec4(x, y, 0.0, 1.0);
}
`;

const CRT_FS = `#version 300 es
precision highp float;

uniform sampler2D u_scene;
uniform vec2 u_texSize;
uniform float u_dpr;
uniform float u_scanPitch;
uniform float u_scanAlpha;
uniform float u_isMono;
uniform float u_time;
uniform float u_rollAmp;
uniform vec3 u_accent;

in vec2 v_uv;
out vec4 fragColor;

void main() {
  vec3 base = texture(u_scene, v_uv).rgb;

  // Subtle 4-tap phosphor glass halation (light scattering inside CRT glass face)
  vec2 halOff = vec2(1.65 * u_dpr) / u_texSize;
  vec3 hal = (
    texture(u_scene, v_uv + vec2( halOff.x,  halOff.y)).rgb +
    texture(u_scene, v_uv + vec2(-halOff.x,  halOff.y)).rgb +
    texture(u_scene, v_uv + vec2( halOff.x, -halOff.y)).rgb +
    texture(u_scene, v_uv + vec2(-halOff.x, -halOff.y)).rgb
  ) * 0.25;
  vec3 col = base + hal * 0.13;

  // Resolution-aware anti-aliased coprime scanlines (zero moire at any DPR)
  float cssY = (u_texSize.y - gl_FragCoord.y) / u_dpr;
  float scanPhase = fract(cssY / u_scanPitch);
  float scanDark = smoothstep(0.36, 0.72, scanPhase) * u_scanAlpha;
  col *= (1.0 - scanDark);

  // Authentic 3px RGB aperture-grille triad (disabled on monochrome P31/P39 phosphors)
  if (u_isMono < 0.5) {
    float cssX = gl_FragCoord.x / u_dpr;
    float triad = mod(floor(cssX), 3.0);
    vec3 mask = triad < 0.5
      ? vec3(1.032, 0.978, 0.978)
      : (triad < 1.5
        ? vec3(0.978, 1.022, 0.978)
        : vec3(0.978, 0.978, 1.032));
    col *= mask;
  }

  // Smooth GPU-driven 7.5s vertical refresh scan bar (disabled under prefers-reduced-motion)
  float uvYTop = 1.0 - v_uv.y;
  if (u_rollAmp > 0.0001) {
    float rollCenter = fract(u_time / 7.5) * 1.32 - 0.16;
    float rollDist = abs(uvYTop - rollCenter) / 0.095;
    float rollBand = max(0.0, 1.0 - rollDist);
    col += vec3(u_rollAmp * rollBand * rollBand);
  }

  // Subtle top-left diagonal CRT glass reflection
  float diag = clamp(1.0 - ((v_uv.x * 0.72 + uvYTop * 0.72) / 0.42), 0.0, 1.0);
  col += vec3(0.044 * diag * diag);

  // Curved-tube radial vignette + soft bezel edge darkening + faint phosphor edge bounce
  vec2 d = (v_uv - 0.5) * 2.0;
  float r2 = dot(d, d);
  float vig = 1.0 - smoothstep(0.68, 2.05, r2) * 0.66;
  col *= vig;

  vec2 edgeDist = min(v_uv, 1.0 - v_uv) * u_texSize / u_dpr;
  float edgeMin = min(edgeDist.x, edgeDist.y);
  col *= mix(0.58, 1.0, smoothstep(0.0, 18.0, edgeMin));
  col += u_accent * (1.0 - smoothstep(0.0, 2.5, edgeMin)) * 0.06;

  fragColor = vec4(col, 1.0);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

const colorCache = new Map<string, RgbaTuple>();
function parseColor(css: string): RgbaTuple {
  const cached = colorCache.get(css);
  if (cached) return cached;
  let res: RgbaTuple = [1, 1, 1, 1];
  if (css.startsWith('#')) {
    if (css.length === 7) {
      res = [
        parseInt(css.slice(1, 3), 16) / 255,
        parseInt(css.slice(3, 5), 16) / 255,
        parseInt(css.slice(5, 7), 16) / 255,
        1,
      ];
    } else if (css.length === 4) {
      res = [
        parseInt(css[1] + css[1], 16) / 255,
        parseInt(css[2] + css[2], 16) / 255,
        parseInt(css[3] + css[3], 16) / 255,
        1,
      ];
    }
  } else if (css.startsWith('rgba(') || css.startsWith('rgb(')) {
    const inner = css.slice(css.indexOf('(') + 1, css.lastIndexOf(')'));
    const parts = inner.split(',');
    if (parts.length >= 3) {
      res = [
        Number(parts[0]) / 255,
        Number(parts[1]) / 255,
        Number(parts[2]) / 255,
        parts.length >= 4 ? Number(parts[3]) : 1,
      ];
    }
  }
  colorCache.set(css, res);
  return res;
}

const BG_DARK_PLAQUE: RgbaTuple = [4 / 255, 9 / 255, 6 / 255, 0.78];
const BG_DARK_ATTRACT: RgbaTuple = [3 / 255, 8 / 255, 5 / 255, 0.84];
const BG_DARK_PAUSE: RgbaTuple = [3 / 255, 8 / 255, 5 / 255, 0.92];
const BG_DARK_GAMEOVER: RgbaTuple = [4 / 255, 7 / 255, 6 / 255, 0.92];
const BG_DARK_BANNER: RgbaTuple = [4 / 255, 9 / 255, 6 / 255, 0.90];
const CHRONO_TINT: RgbaTuple = [102 / 255, 168 / 255, 255 / 255, 0.06];

function powerupInfo(type: string, p: PhosphorPalette): { txt: string; col: string } | null {
  switch (type) {
    case 'SHIELD': return { txt: '[S]', col: p.shield };
    case 'MAGNET': return { txt: '[M]', col: p.magnet };
    case 'TURBO':  return { txt: '[T]', col: p.turbo  };
    case 'CHRONO': return { txt: '[C]', col: p.chrono };
    case 'DOUBLE': return { txt: '[2]', col: p.double };
    default: return null;
  }
}

export function createWebGLRenderer(
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext,
): CrtRenderer | null {
  const glyphProg = linkProgram(gl, GLYPH_VS, GLYPH_FS);
  const lineProg = linkProgram(gl, LINE_VS, LINE_FS);
  const crtProg = linkProgram(gl, CRT_VS, CRT_FS);
  if (!glyphProg || !lineProg || !crtProg) {
    if (glyphProg) gl.deleteProgram(glyphProg);
    if (lineProg) gl.deleteProgram(lineProg);
    if (crtProg) gl.deleteProgram(crtProg);
    return null;
  }

  // Uniform locations
  const uGlyphCssSize = gl.getUniformLocation(glyphProg, 'u_cssSize');
  const uGlyphShake = gl.getUniformLocation(glyphProg, 'u_shake');
  const uGlyphSlotSize = gl.getUniformLocation(glyphProg, 'u_slotSize');
  const uGlyphAtlasSize = gl.getUniformLocation(glyphProg, 'u_atlasSize');
  const uGlyphAtlas = gl.getUniformLocation(glyphProg, 'u_atlas');

  const uLineCssSize = gl.getUniformLocation(lineProg, 'u_cssSize');
  const uLineShake = gl.getUniformLocation(lineProg, 'u_shake');

  const uCrtScene = gl.getUniformLocation(crtProg, 'u_scene');
  const uCrtTexSize = gl.getUniformLocation(crtProg, 'u_texSize');
  const uCrtDpr = gl.getUniformLocation(crtProg, 'u_dpr');
  const uCrtScanPitch = gl.getUniformLocation(crtProg, 'u_scanPitch');
  const uCrtScanAlpha = gl.getUniformLocation(crtProg, 'u_scanAlpha');
  const uCrtIsMono = gl.getUniformLocation(crtProg, 'u_isMono');
  const uCrtTime = gl.getUniformLocation(crtProg, 'u_time');
  const uCrtRollAmp = gl.getUniformLocation(crtProg, 'u_rollAmp');
  const uCrtAccent = gl.getUniformLocation(crtProg, 'u_accent');

  // Shared unit quad VBO + instanced glyph VAO
  const glyphVao = gl.createVertexArray();
  const quadVbo = gl.createBuffer();
  const instanceVbo = gl.createBuffer();
  const lineVao = gl.createVertexArray();
  const lineVbo = gl.createBuffer();
  const crtVao = gl.createVertexArray();
  const atlasTex = gl.createTexture();
  const sceneFbo = gl.createFramebuffer();
  const sceneTex = gl.createTexture();

  if (!glyphVao || !quadVbo || !instanceVbo || !lineVao || !lineVbo || !crtVao || !atlasTex || !sceneFbo || !sceneTex) {
    if (glyphVao) gl.deleteVertexArray(glyphVao);
    if (quadVbo) gl.deleteBuffer(quadVbo);
    if (instanceVbo) gl.deleteBuffer(instanceVbo);
    if (lineVao) gl.deleteVertexArray(lineVao);
    if (lineVbo) gl.deleteBuffer(lineVbo);
    if (crtVao) gl.deleteVertexArray(crtVao);
    if (atlasTex) gl.deleteTexture(atlasTex);
    if (sceneFbo) gl.deleteFramebuffer(sceneFbo);
    if (sceneTex) gl.deleteTexture(sceneTex);
    gl.deleteProgram(glyphProg);
    gl.deleteProgram(lineProg);
    gl.deleteProgram(crtProg);
    return null;
  }

  const instanceData = new Float32Array(MAX_INSTANCES * FLOATS_PER_INSTANCE);
  let instanceCount = 0;

  const lineData = new Float32Array(MAX_LINE_VERTS * FLOATS_PER_LINE_VERT);
  let lineVertCount = 0;

  gl.bindVertexArray(glyphVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
  gl.bufferData(gl.ARRAY_BUFFER, instanceData.byteLength, gl.DYNAMIC_DRAW);
  const stride = FLOATS_PER_INSTANCE * 4;
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 0);
  gl.vertexAttribDivisor(1, 1);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 16);
  gl.vertexAttribDivisor(2, 1);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 2, gl.FLOAT, false, stride, 32);
  gl.vertexAttribDivisor(3, 1);

  gl.bindVertexArray(lineVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
  gl.bufferData(gl.ARRAY_BUFFER, lineData.byteLength, gl.DYNAMIC_DRAW);
  const lineStride = FLOATS_PER_LINE_VERT * 4;
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, lineStride, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, lineStride, 8);
  gl.bindVertexArray(null);

  // Configure atlas & scene textures
  gl.bindTexture(gl.TEXTURE_2D, atlasTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  gl.bindTexture(gl.TEXTURE_2D, sceneTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);

  // Pre-bind constant sampler units
  gl.useProgram(glyphProg);
  gl.uniform1i(uGlyphAtlas, 0);
  gl.useProgram(crtProg);
  gl.uniform1i(uCrtScene, 0);

  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);

  // Reusable scratch bake canvas (used only on init/resize)
  const bakeCanvas = document.createElement('canvas');
  const bakeCtx = bakeCanvas.getContext('2d', { willReadFrequently: true })!;

  let atlasConfigKey = '';
  let atlasW = 0;
  let atlasH = 0;
  let slotPxW = 0;
  let slotPxH = 0;
  let glyphDrawW = 0;
  let glyphDrawH = 0;
  let glyphHalfW = 0;
  let glyphHalfH = 0;

  let fboW = 0;
  let fboH = 0;
  let fboReady = false;
  const reducedMotionQuery = typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

  let visualBankDir = 0;
  let victoryButtons: VictoryButton[] = [];

  // Per-frame state refs
  let cellW = 12;
  let cellH = 19;
  let crtEffectsOn = true;
  let currentAlpha = 1;

  function syncFbo(bufW: number, bufH: number): void {
    if (bufW === fboW && bufH === fboH && fboReady) return;
    if (bufW <= 0 || bufH <= 0) {
      fboReady = false;
      return;
    }
    gl.bindTexture(gl.TEXTURE_2D, sceneTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bufW, bufH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTex, 0);
    fboReady = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    if (fboReady) {
      fboW = bufW;
      fboH = bufH;
    } else {
      fboW = 0;
      fboH = 0;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  function syncAtlas(cW: number, cH: number, dprVal: number, glyphFont: string, glowScale: number): void {
    const qScale = Math.round(glowScale * 20) / 20;
    const key = `${cW.toFixed(2)}|${cH.toFixed(2)}|${dprVal.toFixed(2)}|${glyphFont}|${qScale}`;
    if (key === atlasConfigKey) return;
    atlasConfigKey = key;

    const padCss = Math.max(6, Math.min(20, Math.ceil(15 * glowScale)));
    slotPxW = Math.min(192, Math.max(8, Math.ceil((cW + padCss * 2) * dprVal)));
    slotPxH = Math.min(192, Math.max(8, Math.ceil((cH + padCss * 2) * dprVal)));
    glyphDrawW = slotPxW / dprVal;
    glyphDrawH = slotPxH / dprVal;
    glyphHalfW = glyphDrawW * 0.5;
    glyphHalfH = glyphDrawH * 0.5;

    atlasW = ATLAS_COLS * slotPxW;
    atlasH = ATLAS_ROWS * slotPxH;
    bakeCanvas.width = atlasW;
    bakeCanvas.height = atlasH;

    const totalPixels = atlasW * atlasH;
    const packed = new Uint8Array(totalPixels * 4);

    const drawPass = (blurPx: number, channelOffset: number): void => {
      bakeCtx.setTransform(1, 0, 0, 1, 0, 0);
      bakeCtx.clearRect(0, 0, atlasW, atlasH);
      for (let code = 33; code <= 126; code++) {
        const slot = code - 32; // slots 1..94
        const col = slot % ATLAS_COLS;
        const row = (slot / ATLAS_COLS) | 0;
        const sx = col * slotPxW;
        const sy = row * slotPxH;

        bakeCtx.save();
        bakeCtx.beginPath();
        bakeCtx.rect(sx, sy, slotPxW, slotPxH);
        bakeCtx.clip();
        bakeCtx.setTransform(dprVal, 0, 0, dprVal, sx, sy);
        bakeCtx.font = glyphFont;
        bakeCtx.textAlign = 'center';
        bakeCtx.textBaseline = 'middle';
        bakeCtx.fillStyle = '#ffffff';
        if (blurPx > 0) {
          bakeCtx.shadowColor = '#ffffff';
          bakeCtx.shadowBlur = blurPx;
        } else {
          bakeCtx.shadowBlur = 0;
        }
        bakeCtx.fillText(String.fromCharCode(code), glyphHalfW, glyphHalfH);
        bakeCtx.restore();
      }
      const img = bakeCtx.getImageData(0, 0, atlasW, atlasH).data;
      for (let i = 0; i < totalPixels; i++) {
        packed[i * 4 + channelOffset] = img[i * 4 + 3];
      }
    };

    drawPass(0, 0);
    drawPass(Math.round(7 * glowScale * 10) / 10, 1);
    drawPass(Math.round(14 * glowScale * 10) / 10, 2);
    for (let i = 0; i < totalPixels; i++) {
      packed[i * 4 + 3] = 255;
    }

    // Slot 0: solid white tile (R=255, G=0, B=0, A=255)
    for (let y = 0; y < slotPxH; y++) {
      const rowStart = y * atlasW * 4;
      for (let x = 0; x < slotPxW; x++) {
        const idx = rowStart + x * 4;
        packed[idx] = 255;
        packed[idx + 1] = 0;
        packed[idx + 2] = 0;
        packed[idx + 3] = 255;
      }
    }

    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, atlasW, atlasH, 0, gl.RGBA, gl.UNSIGNED_BYTE, packed);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  function pushRect(x: number, y: number, w: number, h: number, rgba: RgbaTuple, alphaScale = 1): void {
    if (instanceCount >= MAX_INSTANCES) return;
    const o = instanceCount * FLOATS_PER_INSTANCE;
    instanceData[o] = x;
    instanceData[o + 1] = y;
    instanceData[o + 2] = w;
    instanceData[o + 3] = h;
    instanceData[o + 4] = rgba[0];
    instanceData[o + 5] = rgba[1];
    instanceData[o + 6] = rgba[2];
    instanceData[o + 7] = rgba[3] * alphaScale * currentAlpha;
    instanceData[o + 8] = 0;
    instanceData[o + 9] = 0;
    instanceCount++;
  }

  function pushGlyph(ch: string, centerX: number, centerY: number, rgba: RgbaTuple, glow: number): void {
    const code = ch.charCodeAt(0);
    if (code <= 32 || code > 126 || instanceCount >= MAX_INSTANCES) return;
    const o = instanceCount * FLOATS_PER_INSTANCE;
    instanceData[o] = centerX - glyphHalfW;
    instanceData[o + 1] = centerY - glyphHalfH;
    instanceData[o + 2] = glyphDrawW;
    instanceData[o + 3] = glyphDrawH;
    instanceData[o + 4] = rgba[0];
    instanceData[o + 5] = rgba[1];
    instanceData[o + 6] = rgba[2];
    instanceData[o + 7] = rgba[3] * currentAlpha;
    instanceData[o + 8] = code - 32;
    instanceData[o + 9] = (crtEffectsOn && glow > 0) ? Math.min(1, glow / 15) : 0;
    instanceCount++;
  }

  function pushLineSeg(x0: number, y0: number, x1: number, y1: number, rgba: RgbaTuple, alpha: number): void {
    if (lineVertCount + 2 > MAX_LINE_VERTS) return;
    const a = rgba[3] * alpha;
    let o = lineVertCount * FLOATS_PER_LINE_VERT;
    lineData[o] = x0;
    lineData[o + 1] = y0;
    lineData[o + 2] = rgba[0];
    lineData[o + 3] = rgba[1];
    lineData[o + 4] = rgba[2];
    lineData[o + 5] = a;
    o += FLOATS_PER_LINE_VERT;
    lineData[o] = x1;
    lineData[o + 1] = y1;
    lineData[o + 2] = rgba[0];
    lineData[o + 3] = rgba[1];
    lineData[o + 4] = rgba[2];
    lineData[o + 5] = a;
    lineVertCount += 2;
  }

  function pushDashedLine(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    dashPx: number,
    gapPx: number,
    rgba: RgbaTuple,
    alpha: number,
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1e-3) return;
    const ux = dx / len;
    const uy = dy / len;
    const period = dashPx + gapPx;
    for (let dist = 0; dist < len; dist += period) {
      const end = Math.min(len, dist + dashPx);
      pushLineSeg(x0 + ux * dist, y0 + uy * dist, x0 + ux * end, y0 + uy * end, rgba, alpha);
    }
  }

  function pushCircle(cx: number, cy: number, radius: number, segments: number, rgba: RgbaTuple, alpha: number): void {
    const step = (Math.PI * 2) / segments;
    let px = cx + radius;
    let py = cy;
    for (let i = 1; i <= segments; i++) {
      const a = i * step;
      const nx = cx + Math.cos(a) * radius;
      const ny = cy + Math.sin(a) * radius;
      pushLineSeg(px, py, nx, ny, rgba, alpha);
      px = nx;
      py = ny;
    }
  }

  function drawChar(ch: string, col: number, row: number, color: string, glow = 0): void {
    if (col < -1 || col >= COLS + 1 || row < -1 || row >= ROWS + 1) return;
    pushGlyph(ch, (col + 0.5) * cellW, (row + 0.5) * cellH, parseColor(color), glow);
  }

  function drawStr(str: string, col: number, row: number, color: string, glow = 0, centered = false): void {
    const startCol = centered ? Math.floor(col - str.length / 2) : col;
    const py = (row + 0.5) * cellH;
    const halfW = cellW * 0.5;
    const rgba = parseColor(color);
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === ' ') continue;
      const cx = startCol + i;
      if (cx < 0 || cx >= COLS) continue;
      pushGlyph(ch, cx * cellW + halfW, py, rgba, glow);
    }
  }

  function drawStrFloat(str: string, colF: number, rowF: number, color: string, glow = 0, centered = true): void {
    const startX = (centered ? (colF - str.length / 2) : colF) * cellW + cellW * 0.5;
    const py = (rowF + 0.5) * cellH;
    const rgba = parseColor(color);
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === ' ') continue;
      pushGlyph(ch, startX + i * cellW, py, rgba, glow);
    }
  }

  function flushBatches(cssW: number, cssH: number, sx: number, sy: number): void {
    if (instanceCount > 0) {
      gl.useProgram(glyphProg);
      gl.uniform2f(uGlyphCssSize, cssW, cssH);
      gl.uniform2f(uGlyphShake, sx, sy);
      gl.uniform2f(uGlyphSlotSize, slotPxW, slotPxH);
      gl.uniform2f(uGlyphAtlasSize, atlasW, atlasH);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, atlasTex);
      gl.bindVertexArray(glyphVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, instanceData, 0, instanceCount * FLOATS_PER_INSTANCE);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instanceCount);
      instanceCount = 0;
    }

    if (lineVertCount > 0) {
      gl.useProgram(lineProg);
      gl.uniform2f(uLineCssSize, cssW, cssH);
      gl.uniform2f(uLineShake, sx, sy);
      gl.bindVertexArray(lineVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, lineData, 0, lineVertCount * FLOATS_PER_LINE_VERT);
      gl.drawArrays(gl.LINES, 0, lineVertCount);
      lineVertCount = 0;
    }
  }

  function renderFreeSkyVictoryPlaque(f: RenderFrameState, p: PhosphorPalette): void {
    const bw = 46;
    const bh = 6;
    const bx = Math.floor((COLS - bw) / 2);
    const by = PLAY_TOP + 1;

    pushRect(bx * cellW, by * cellH, bw * cellW, bh * cellH, BG_DARK_PLAQUE);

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

    const btnRow = by + 4.05;
    const items: Array<{ id: VictoryButton['id']; label: string; col: number }> = [
      { id: 'restart', label: '[ NEW RUN ]', col: bx + 4 },
      { id: 'next',    label: '[ NEXT SEED ]', col: bx + 18 },
      { id: 'hide',    label: '[ HIDE ]', col: bx + 34 },
    ];
    victoryButtons = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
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
    const bgRgba = parseColor(p.bg);
    pushRect(0, 0, cssW, PLAY_TOP * cellH, bgRgba);
    pushRect(0, PLAY_BOT * cellH, cssW, HUD_BOT_ROWS * cellH, bgRgba);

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

    drawStr(TOP_RULE, 0, 2.2, p.hudDim, 0);
    drawStr(BOT_RULE, 0, PLAY_BOT, p.hudDim, 0);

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

    let seekerCount = 0;
    if (sim.projectiles) {
      for (let i = 0; i < sim.projectiles.length; i++) {
        if (sim.projectiles[i].type === 'SEEKER') seekerCount++;
      }
    }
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

    pushRect(bx * cellW, by * cellH, bw * cellW, bh * cellH, BG_DARK_ATTRACT);

    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by, p.hud, 8);
    drawStr('+' + '='.repeat(bw - 2) + '+', bx, by + bh - 1, p.hud, 8);
    for (let r = 1; r < bh - 1; r++) {
      drawChar('|', bx, by + r, p.hudDim, 0);
      drawChar('|', bx + bw - 1, by + r, p.hudDim, 0);
    }

    for (let idx = 0; idx < TITLE_ART.length; idx++) {
      drawStr(TITLE_ART[idx], COLS / 2, by + 1.5 + idx, idx < 2 ? p.hudBright : p.hud, 10, true);
    }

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
    const lbLen = Math.min(5, f.highScores.length);
    for (let idx = 0; idx < lbLen; idx++) {
      const entry = f.highScores[idx];
      const rank = `${idx + 1}.`;
      const nm = (entry.name || 'AAA').padEnd(3, ' ');
      const sc = String(entry.score).padStart(7, '0');
      const dp = String(entry.depth || 0).padStart(4, '0') + 'm';
      drawStr(`${rank} ${nm}  ${sc}  ${dp}`, COLS / 2, by + 21.9 + idx, idx === 0 ? p.star : p.hud, idx === 0 ? 7 : 0, true);
    }
  }

  function renderPauseOverlay(f: RenderFrameState, p: PhosphorPalette): void {
    const bw = 34;
    const bh = 7;
    const bx = Math.floor((COLS - bw) / 2);
    const by = Math.floor(PLAY_TOP + (PLAY_ROWS - bh) / 2);

    pushRect(bx * cellW, by * cellH, bw * cellW, bh * cellH, BG_DARK_PAUSE);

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

    pushRect(bx * cellW, by * cellH, bw * cellW, bh * cellH, BG_DARK_GAMEOVER);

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

    for (let idx = 0; idx < rows.length; idx++) {
      const [k, v, col] = rows[idx];
      drawStr(k, bx + 4, by + 5.6 + idx * 1.25, p.hudDim, 0);
      drawStr(v, bx + bw - 4 - v.length, by + 5.6 + idx * 1.25, col, 8);
    }

    const goLbTitle = f.leaderboardGlobal ? '-- GLOBAL LEADERBOARD --' : '-- LEADERBOARD --';
    drawStr(goLbTitle, COLS / 2, by + 12.4, p.hud, 6, true);
    const lbLen = Math.min(5, f.highScores.length);
    for (let idx = 0; idx < lbLen; idx++) {
      const entry = f.highScores[idx];
      const sc = String(entry.score).padStart(7, '0');
      const dp = String(entry.depth || 0).padStart(4, '0') + 'm';
      drawStr(`${idx + 1}. ${(entry.name || 'AAA').padEnd(3, ' ')}  ${sc}  ${dp}`, COLS / 2, by + 13.6 + idx, idx === 0 ? p.star : p.hud, 0, true);
    }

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

  const renderResult = { interpA: 1, visualBankDir: 0 };

  function render(f: RenderFrameState): { interpA: number; visualBankDir: number } {
    if (gl.isContextLost()) {
      renderResult.interpA = f.alpha;
      renderResult.visualBankDir = visualBankDir;
      return renderResult;
    }

    const p = f.palette;
    const { sim } = f;
    cellW = f.cellW;
    cellH = f.cellH;
    crtEffectsOn = f.crtEffectsOn;
    currentAlpha = 1;

    const cssW = f.canvasCssW;
    const cssH = f.canvasCssH;
    const bufW = gl.drawingBufferWidth || canvas.width;
    const bufH = gl.drawingBufferHeight || canvas.height;
    const dprVal = f.dpr;
    const t = sim.turtle;
    const halfW = cellW * 0.5;
    const halfH = cellH * 0.5;
    const interpA = (sim.state === STATES.PAUSED || sim.state === STATES.GAMEOVER)
      ? 1
      : Math.max(0, Math.min(1, f.alpha));

    syncAtlas(cellW, cellH, dprVal, f.glyphFont, f.glowScale);
    if (crtEffectsOn) syncFbo(bufW, bufH);
    const useCrtPass = crtEffectsOn && fboReady;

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

    // Bind FBO when CRT post-pass is active and complete; otherwise render straight to default framebuffer
    gl.bindFramebuffer(gl.FRAMEBUFFER, useCrtPass ? sceneFbo : null);
    gl.viewport(0, 0, bufW, bufH);
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const bgRgba = parseColor(p.bg);
    gl.clearColor(bgRgba[0], bgRgba[1], bgRgba[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // Clip playfield cleanly on both top and bottom bounds (prevents bottom-overflow shift)
    const topPx = Math.round((PLAY_TOP * cellH + sy) * dprVal);
    const botPx = Math.round((PLAY_BOT * cellH + sy) * dprVal);
    const clampedTop = Math.max(0, Math.min(bufH, topPx));
    const clampedBot = Math.max(0, Math.min(bufH, botPx));
    const scisY = bufH - clampedBot;
    const scisH = Math.max(0, clampedBot - clampedTop);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, scisY, bufW, scisH);

    instanceCount = 0;
    lineVertCount = 0;

    // 1. Background atmosphere: cavern dust OR Free Sky clouds + Deep Space
    if (sim.state === STATES.FREE_SKY) {
      const skyT = sim.skyTime;
      const cloudIn = Math.min(1, skyT / 3.0);
      const cloudOut = skyT <= 18 ? 1 : Math.max(0, 1 - (skyT - 18) / 20);
      const cloudVis = cloudIn * cloudOut;
      const spaceVis = skyT <= 20 ? 0 : Math.min(1, (skyT - 20) / 24);

      if (cloudVis > 0.01) {
        const skyRgba: RgbaTuple = p.id === 'P39'
          ? [110 / 255, 62 / 255, 18 / 255, 0.14 * cloudVis]
          : (p.id === 'P31'
            ? [24 / 255, 92 / 255, 52 / 255, 0.12 * cloudVis]
            : [34 / 255, 82 / 255, 126 / 255, 0.20 * cloudVis]);
        const bands = 16;
        const bandH = (PLAY_ROWS * cellH) / bands;
        const baseY = PLAY_TOP * cellH;
        for (let b = 0; b < bands; b++) {
          const frac = 1 - (b + 0.5) / bands;
          pushRect(0, baseY + b * bandH, cssW, bandH + 0.5, skyRgba, frac);
        }
      }

      if (cloudVis > 0.02) {
        const cloudColor = p.id === 'P39' ? '#d9a45b' : (p.id === 'P31' ? '#5ed188' : '#8cb8d6');
        for (let i = 0; i < f.skyClouds.length; i++) {
          const cl = f.skyClouds[i];
          currentAlpha = cl.alpha * cloudVis;
          for (let li = 0; li < cl.art.length; li++) {
            drawStrFloat(cl.art[li], cl.x, PLAY_TOP + cl.y + li, cloudColor, 0, true);
          }
        }
        currentAlpha = 1;
      }

      if (spaceVis > 0.01) {
        const starColor = p.id === 'P39' ? '#e8c488' : (p.id === 'P31' ? '#7ce8a3' : '#b7d4e8');
        const starRgba = parseColor(starColor);
        for (let i = 0; i < f.spaceStars.length; i++) {
          const st = f.spaceStars[i];
          const twinkle = 0.65 + 0.35 * Math.sin(st.phase);
          currentAlpha = (0.14 + 0.24 * twinkle) * spaceVis;
          pushGlyph(st.ch, st.x * cellW + halfW, (PLAY_TOP + st.y) * cellH + halfH, starRgba, 0);
        }
        for (let i = 0; i < f.spaceLandmarks.length; i++) {
          const lm = f.spaceLandmarks[i];
          currentAlpha = lm.alpha * spaceVis;
          for (let li = 0; li < lm.art.length; li++) {
            drawStrFloat(lm.art[li], lm.x, PLAY_TOP + lm.y + li, starColor, 0, true);
          }
        }
        currentAlpha = 1;
      }
    } else {
      const dustRgba = parseColor(p.bgGlyph);
      for (let i = 0; i < f.bgDust.length; i++) {
        const d = f.bgDust[i];
        pushGlyph(d.ch, d.x * cellW + halfW, (PLAY_TOP + d.y) * cellH + halfH, dustRgba, 0);
      }
    }

    if (t.chronoTimer > 0) {
      pushRect(0, PLAY_TOP * cellH, cssW, PLAY_ROWS * cellH, CHRONO_TINT);
    }

    // 1b. Non-lethal environmental currents
    if (sim.currents && sim.currents.length > 0 && sim.state !== STATES.FREE_SKY) {
      for (let ci = 0; ci < sim.currents.length; ci++) {
        const cur = sim.currents[ci];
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
        const curRgba = parseColor(col);
        const activeOnTurtle = Math.abs(t.y - curY) < halfBand;
        const curGlow = activeOnTurtle ? 6 : 3;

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
          currentAlpha = (activeOnTurtle ? 0.62 : 0.46) * edgeFade;
          for (let c = minC + (((driftX + (rowPhase & 3) * 1.3) % 5) + 5) % 5; c <= maxC; c += 5) {
            pushGlyph(primaryGlyph, c * cellW + halfW, py, curRgba, curGlow);
            const trailC = isVert ? c : (cur.fx > 0 ? c - 1 : c + 1);
            if (!isVert && trailC >= minC && trailC <= maxC) {
              pushGlyph(streakGlyph, trailC * cellW + halfW, py, curRgba, curGlow);
            }
          }
        }
        currentAlpha = 1;
      }
    }

    // 1c. Bioluminescent Abyss (Zone 7) expanding ASCII sonar ring
    if (sim.zoneIdx === 6 && sim.state === STATES.PLAYING) {
      const sonarPhase = (sim.globalTime % 2.1) / 2.1;
      const sonarR = 2.5 + sonarPhase * 22;
      const sonarAlpha = (1 - sonarPhase) * 0.36;
      if (sonarAlpha > 0.02) {
        const sonarRgba = parseColor(p.zones[6].wallEdge);
        currentAlpha = sonarAlpha;
        const steps = 28;
        for (let k = 0; k < steps; k++) {
          const a = (k / steps) * Math.PI * 2;
          const rx = t.x + Math.cos(a) * sonarR;
          const ry = t.y + Math.sin(a) * sonarR * 0.62;
          if (rx < 1 || rx >= COLS - 1 || ry < 0 || ry >= PLAY_ROWS) continue;
          const ch = Math.abs(Math.cos(a)) > 0.7 ? (Math.cos(a) > 0 ? ')' : '(') : '.';
          pushGlyph(ch, rx * cellW + halfW, (PLAY_TOP + ry) * cellH + halfH, sonarRgba, 4);
        }
        currentAlpha = 1;
      }
    }

    // 2. Tunnel walls & fork pillars (all batched into the single GPU instanced draw call)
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

      const zPal = p.zones[row.zone] || p.zones[0];
      const py = screenRow * cellH + halfH;
      const s = row.seed;
      const deepRgba = parseColor(zPal.wallDeep);
      const midRgba = parseColor(zPal.wall);
      const edgeRgba = parseColor(zPal.wallEdge);

      if (row.zone === 6) currentAlpha = 0.45;
      for (let c = 0; c <= row.left - 3; c++) {
        pushGlyph(wallChar(s + c * 31, row.left - c, row.zone), c * cellW + halfW, py, deepRgba, 0);
      }
      if ((s & 3) === 0 && row.left >= 0 && row.left + 1 < row.right) {
        pushGlyph('.', (row.left + 1) * cellW + halfW, py, deepRgba, 0);
      }
      for (let c = row.right + 3; c < COLS; c++) {
        pushGlyph(wallChar(s + c * 47, c - row.right, row.zone), c * cellW + halfW, py, deepRgba, 0);
      }
      if ((s & 5) === 0 && row.right < COLS && row.right - 1 > row.left) {
        pushGlyph('.', (row.right - 1) * cellW + halfW, py, deepRgba, 0);
      }
      if (row.zone === 6) currentAlpha = 1;

      const lMidStart = Math.max(0, row.left - 2);
      for (let c = lMidStart; c < row.left; c++) {
        pushGlyph(wallChar(s + c * 31, row.left - c, row.zone), c * cellW + halfW, py, midRgba, 0);
      }
      const rMidEnd = Math.min(COLS - 1, row.right + 2);
      for (let c = row.right + 1; c <= rMidEnd; c++) {
        pushGlyph(wallChar(s + c * 47, c - row.right, row.zone), c * cellW + halfW, py, midRgba, 0);
      }
      if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
        for (let c = row.forkLeft + 1; c < row.forkRight; c++) {
          pushGlyph('#', c * cellW + halfW, py, midRgba, 0);
        }
      }

      if (row.left >= 0) {
        pushGlyph(wallChar(s + row.left * 31, 0, row.zone), row.left * cellW + halfW, py, edgeRgba, 6);
      }
      if (row.right < COLS) {
        pushGlyph(wallChar(s + row.right * 47, 0, row.zone), row.right * cellW + halfW, py, edgeRgba, 6);
      }
      if (row.forkLeft > 0 && row.forkRight >= row.forkLeft) {
        pushGlyph('[', row.forkLeft * cellW + halfW, py, edgeRgba, 6);
        if (row.forkRight > row.forkLeft) {
          pushGlyph(']', row.forkRight * cellW + halfW, py, edgeRgba, 6);
        }
      }
    }

    // 3. Collectibles
    for (let i = 0; i < sim.collectibles.length; i++) {
      const c = sim.collectibles[i];
      const prev = f.prevEntityPos.get(c);
      const rx = prev ? (prev.x + (c.x - prev.x) * interpA) : c.x;
      const ry = prev ? (prev.y + (c.y - prev.y) * interpA) : c.y;
      const syRow = PLAY_TOP + ry;
      if (syRow < PLAY_TOP - 1 || syRow > PLAY_BOT + 1) continue;
      const blink = Math.sin(c.pulse) > 0;

      if (c.type === 'STAR') {
        drawStrFloat(blink ? '*' : '+', rx, syRow, p.star, 9, true);
      } else if (c.type === 'GEM') {
        drawStrFloat(blink ? '<*>' : '<+>', rx, syRow, p.gem, 11, true);
      } else if (c.type === 'RELIC') {
        drawStrFloat(blink ? '[$]' : '{$}', rx, syRow, p.relic, 13, true);
      } else {
        const b = powerupInfo(c.type, p);
        if (b) {
          const txt = blink ? b.txt : b.txt.replace('[', '<').replace(']', '>');
          drawStrFloat(txt, rx, syRow, b.col, 14, true);
        }
      }
    }

    // 4. Obstacles
    for (let i = 0; i < sim.obstacles.length; i++) {
      const ob = sim.obstacles[i];
      const prev = f.prevEntityPos.get(ob);
      const rx = prev ? (prev.x + (ob.x - prev.x) * interpA) : ob.x;
      const ry = prev ? (prev.y + (ob.y - prev.y) * interpA) : ob.y;
      const syRow = PLAY_TOP + ry;
      if (syRow < PLAY_TOP - 6 || syRow > PLAY_BOT + 6) continue;

      if (ob.type === 'SPIKE') {
        const bodyLen = Math.max(2, Math.round(ob.w) - 1);
        const txt = ob.side < 0 ? '='.repeat(bodyLen) + '>' : '<' + '='.repeat(bodyLen);
        drawStrFloat(txt, rx, syRow, p.hazard, 10, true);
      } else if (ob.type === 'ROCK') {
        drawStrFloat('.-.', rx, syRow - 0.85, p.hazardHot, 6, true);
        drawStrFloat('(###)', rx, syRow, p.hazard, 9, true);
        drawStrFloat("'-'", rx, syRow + 0.85, p.hazardHot, 6, true);
      } else if (ob.type === 'DRONE') {
        const core = Math.floor(sim.globalTime * 10) % 2 === 0 ? 'O' : 'X';
        drawStrFloat(`<-${core}->`, rx, syRow, p.hazardHot, 12, true);
      } else if (ob.type === 'TURRET') {
        const charging = ob.shotsLeft > 0 && ob.y >= 0.4 && (ob.charge / ob.fireInterval) >= 0.4;
        const flash = charging && Math.floor(sim.globalTime * 18) % 2 === 0;
        const core = ob.shotsLeft <= 0 ? 'x' : (flash ? '!' : 'o');
        const txt = ob.side < 0 ? `[=${core}>` : `<${core}=]`;
        drawStrFloat(txt, rx, syRow, flash ? p.warning : (ob.shotsLeft <= 0 ? p.hudDim : p.hazard), flash ? 14 : 9, true);
      } else if (ob.type === 'MISSILE_POD') {
        const locking = ob.armed && !ob.launched;
        const flash = locking && Math.floor(sim.globalTime * 22) % 2 === 0;
        if (locking && sim.state === STATES.PLAYING) {
          pushDashedLine(
            rx * cellW + halfW,
            syRow * cellH + halfH,
            t.x * cellW + halfW,
            (PLAY_TOP + t.y) * cellH + halfH,
            4,
            5,
            parseColor(flash ? p.warning : p.hazard),
            flash ? 0.55 : 0.25,
          );
        }
        const txt = ob.launched
          ? '[--]'
          : (ob.side < 0 ? (flash ? '[!M>' : '[=M>') : (flash ? '<M!]' : '<M=]'));
        const col = ob.launched ? p.hudDim : (flash ? p.warning : p.hazardHot);
        drawStrFloat(txt, rx, syRow, col, flash ? 15 : 10, true);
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
        const hazRgba = parseColor(p.hazard);
        for (let k = 1; k < steps; k++) {
          const gx = seg.ax + dxStep * k;
          const gy = PLAY_TOP + seg.ay + dyStep * k;
          if (gy < PLAY_TOP - 1 || gy > PLAY_BOT + 1) continue;
          pushGlyph(beamCh, gx * cellW + halfW, gy * cellH + halfH, hazRgba, 14);
        }
        drawStrFloat(flicker ? '*' : '+', seg.bx, PLAY_TOP + seg.by, p.hazardHot, 15, true);
      } else if (ob.type === 'LASER') {
        drawStrFloat('[=', ob.left + 0.5, syRow, p.warning, 8, false);
        drawStrFloat('=]', ob.right - 1.5, syRow, p.warning, 8, false);
        const span = Math.max(0, Math.floor(ob.right - ob.left - 3));
        if (isLaserActive(ob)) {
          const beam = (Math.floor(sim.globalTime * 24) % 2 === 0 ? '=' : '#').repeat(span);
          drawStrFloat(beam, ob.left + 2.5, syRow, p.hazard, 16, false);
        } else if (isLaserWarning(ob)) {
          if (Math.floor(sim.globalTime * 16) % 2 === 0) {
            const warn = '.'.repeat(span);
            drawStrFloat(warn, ob.left + 2.5, syRow, p.warning, 6, false);
            drawStrFloat('!', (ob.left + ob.right) / 2, syRow, p.warning, 10, true);
          }
        }
      }
    }

    // 4b. Projectiles
    if (sim.projectiles && sim.projectiles.length > 0) {
      for (let i = 0; i < sim.projectiles.length; i++) {
        const pr = sim.projectiles[i];
        const prev = f.prevEntityPos.get(pr);
        const rx = prev ? (prev.x + (pr.x - prev.x) * interpA) : pr.x;
        const ry = prev ? (prev.y + (pr.y - prev.y) * interpA) : pr.y;
        const pyRow = PLAY_TOP + ry;
        if (pyRow < PLAY_TOP - 2 || pyRow > PLAY_BOT + 2) continue;
        if (pr.type === 'BOLT') {
          const txt = pr.vx >= 0 ? '==>' : '<==';
          drawStrFloat(txt, rx, pyRow, p.warning, 13, true);
        } else if (pr.type === 'SEEKER') {
          const lowFuel = pr.fuel <= 1.0;
          const ejecting = pr.boostTimer > 0;
          const nose = seekerGlyph(pr.ang);
          const blink = Math.floor(sim.globalTime * (lowFuel ? 12 : 20)) % 2 === 0;
          if (!lowFuel && !ejecting && sim.state === STATES.PLAYING) {
            const distToShip = Math.hypot(t.x - rx, t.y - ry);
            if (distToShip < 13) {
              pushDashedLine(
                rx * cellW + halfW,
                pyRow * cellH + halfH,
                t.x * cellW + halfW,
                (PLAY_TOP + t.y) * cellH + halfH,
                2,
                6,
                parseColor(p.warning),
                Math.max(0.08, (1 - distToShip / 13) * 0.28),
              );
            }
          }
          const col = lowFuel
            ? (blink ? p.warning : p.hudDim)
            : (ejecting ? p.warning : (blink ? p.hazardHot : p.warning));
          drawStrFloat(nose, rx, pyRow, col, lowFuel ? 7 : 16, true);
          const tailX = rx - Math.cos(pr.ang) * 1.1;
          const tailY = pyRow - Math.sin(pr.ang) * 0.72;
          const tailCh = lowFuel ? (blink ? ':' : '.') : (ejecting ? '.' : (blink ? '*' : 'o'));
          const tailCol = lowFuel ? p.hudDim : p.hazard;
          drawStrFloat(tailCh, tailX, tailY, tailCol, lowFuel ? 3 : 12, true);
        }
      }
    }

    // 5. Flying ASCII Turtle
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
    for (let i = 0; i < f.particles.length; i++) {
      const pt = f.particles[i];
      currentAlpha = Math.max(0, Math.min(1, pt.life / pt.maxLife));
      drawStrFloat(pt.ch, pt.x, PLAY_TOP + pt.y, pt.color, 8, true);
    }
    currentAlpha = 1;

    for (let i = 0; i < f.floatTexts.length; i++) {
      const ft = f.floatTexts[i];
      currentAlpha = Math.max(0, Math.min(1, ft.life / ft.maxLife));
      drawStrFloat(ft.text, ft.x, PLAY_TOP + ft.y, ft.color, 10, true);
    }
    currentAlpha = 1;

    // 7. Zone banner / Free-Sky victory plaque
    if (sim.state === STATES.FREE_SKY && f.showVictoryPlaque) {
      renderFreeSkyVictoryPlaque(f, p);
    } else if (f.bannerTimer > 0 && sim.state === STATES.PLAYING) {
      currentAlpha = Math.min(1, f.bannerTimer * 1.5);
      const by = PLAY_TOP + 5.5;
      const boxW = Math.max(f.bannerText.length, f.bannerSub.length) + 6;
      const bx = Math.floor((COLS - boxW) / 2);
      pushRect(bx * cellW, by * cellH, boxW * cellW, 4 * cellH, BG_DARK_BANNER);
      drawStr('+' + '-'.repeat(boxW - 2) + '+', bx, by, p.hud, 8);
      drawChar('|', bx, by + 1, p.hud, 6);
      drawChar('|', bx + boxW - 1, by + 1, p.hud, 6);
      drawChar('|', bx, by + 2, p.hud, 6);
      drawChar('|', bx + boxW - 1, by + 2, p.hud, 6);
      drawStr(f.bannerText, COLS / 2, by + 1, p.hudBright, 12, true);
      if (f.bannerSub) drawStr(f.bannerSub, COLS / 2, by + 2, p.star, 8, true);
      drawStr('+' + '-'.repeat(boxW - 2) + '+', bx, by + 3, p.hud, 8);
      currentAlpha = 1;
    }

    // Pointer target crosshair + tether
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
        const accRgba = parseColor(p.accent);
        pushDashedLine(shipPxX, shipPxY, tgtPxX, tgtPxY, 3, 4, accRgba, leadAlpha * 0.6);
        pushLineSeg(tgtPxX - arm, tgtPxY, tgtPxX + arm, tgtPxY, accRgba, leadAlpha);
        pushLineSeg(tgtPxX, tgtPxY - arm, tgtPxX, tgtPxY + arm, accRgba, leadAlpha);
      }
    }

    // Touch guide reticle
    if (f.touchGuideOn && f.touchVisualAlpha > 0.02 && f.lastPointerType === 'touch' &&
        (sim.state === STATES.PLAYING || sim.state === STATES.FREE_SKY)) {
      const rect = f.canvasRect && f.canvasRect.width > 0 ? f.canvasRect : canvas.getBoundingClientRect();
      const fx = f.touchCurrClientX - rect.left;
      const fy = f.touchCurrClientY - rect.top;
      if (fx >= -20 && fx <= cssW + 20 && fy >= PLAY_TOP * cellH - 20 && fy <= PLAY_BOT * cellH + 20) {
        const rThumb = Math.max(12, Math.min(24, cellH * 1.35));
        const accRgba = parseColor(p.accent);
        if (f.activeGestureMode === 'offset') {
          const targetPxX = t.x * cellW + halfW;
          const targetPxY = (PLAY_TOP + t.y) * cellH + halfH;
          pushDashedLine(fx, fy - rThumb, targetPxX, targetPxY + cellH * 1.1, 2, 4, accRgba, 0.20 * f.touchVisualAlpha);
        } else {
          const ax = f.touchAnchorClientX - rect.left;
          const ay = f.touchAnchorClientY - rect.top;
          pushCircle(ax, ay, rThumb * 0.35, 16, accRgba, 0.18 * f.touchVisualAlpha);
          pushDashedLine(ax, ay, fx, fy, 3, 4, accRgba, 0.22 * f.touchVisualAlpha);
        }
        pushCircle(fx, fy, rThumb, 24, accRgba, 0.34 * f.touchVisualAlpha);
      }
    }

    if (sim.state === STATES.ATTRACT) renderAttractOverlay(f, p);
    if (sim.state === STATES.PAUSED) renderPauseOverlay(f, p);
    if (sim.state === STATES.GAMEOVER) renderGameOverOverlay(f, p);

    if (f.flashTimer > 0) {
      pushRect(0, PLAY_TOP * cellH, cssW, PLAY_ROWS * cellH, parseColor(f.flashColor), Math.min(0.28, f.flashTimer * 1.4));
    }

    // Flush Pass 1: entire scissored playfield in ONE GPU instanced draw call (+ optional line draw)
    flushBatches(cssW, cssH, sx, sy);

    // Flush Pass 2: un-scissored top & bottom HUD bars in ONE GPU instanced draw call
    gl.disable(gl.SCISSOR_TEST);
    renderHud(f, p);
    flushBatches(cssW, cssH, sx, sy);

    // Pass 3: Single-pass GPU CRT post-processing (scanlines, aperture grille, halation, roll, vignette)
    if (useCrtPass) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, bufW, bufH);
      gl.disable(gl.BLEND);
      gl.useProgram(crtProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sceneTex);
      gl.uniform2f(uCrtTexSize, bufW, bufH);
      gl.uniform1f(uCrtDpr, dprVal);
      const scanPitch = cellH < 12 ? 2 : (cellH > 32 ? 6 : 4);
      const scanAlpha = cellH < 12 ? 0.16 : 0.26;
      gl.uniform1f(uCrtScanPitch, scanPitch);
      gl.uniform1f(uCrtScanAlpha, scanAlpha);
      gl.uniform1f(uCrtIsMono, p.id === 'P31' || p.id === 'P39' ? 1.0 : 0.0);
      gl.uniform1f(uCrtTime, (performance.now() * 0.001) % 7.5);
      gl.uniform1f(uCrtRollAmp, reducedMotionQuery && reducedMotionQuery.matches ? 0.0 : 0.024);
      const acc = parseColor(p.accent);
      gl.uniform3f(uCrtAccent, acc[0], acc[1], acc[2]);
      gl.bindVertexArray(crtVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.bindVertexArray(null);
    renderResult.interpA = interpA;
    renderResult.visualBankDir = visualBankDir;
    return renderResult;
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
    for (let i = 0; i < victoryButtons.length; i++) {
      const b = victoryButtons[i];
      if (col >= b.col0 && col <= b.col1 && row >= b.row0 - padY && row <= b.row1 + padY) {
        return b.id;
      }
    }
    return null;
  }

  function resetVisualState(): void {
    visualBankDir = 0;
    victoryButtons = [];
  }

  return {
    render,
    hitTestVictoryButton,
    resetVisualState,
    getVisualBankDir: () => visualBankDir,
  };
}
