/**
 * Zero-dependency WebGL2 GPU-Accelerated Instanced ASCII + Single-Pass CRT Renderer.
 *
 * Architecture:
 *  1. Universal 3-channel (R = crisp core, G = 7px CSS phosphor halo, B = 14px CSS wide bloom)
 *     16x6 ASCII glyph atlas baked ONCE per resize/DPR in pure white with DPR-scaled shadowBlur.
 *     Non-glow glyphs (walls, dust, plain HUD/text) emit tight measured UV sub-quads inside the
 *     padded cell (~8-12x less fragment overdraw), while glowing glyphs use the full bloom cell.
 *  2. Zero-GC Float32Array instance & line streaming with automatic mid-pass overflow flushing
 *     and high-water batch instrumentation (`getStats()`).
 *  3. Shared scene traversal (`src/scene-draw.ts`) guarantees 100% visual, interpolation,
 *     scissor-shake, and painter-order parity with the Canvas2D fallback.
 *  4. Single-pass GPU CRT fragment shader replaces all CSS overlay DOM layers (scanlines,
 *     RGB aperture grille, subtle phosphor glass halation, rolling refresh beam, glass
 *     reflection, and vignette) with zero DOM compositor overhead.
 */

import {
  PLAY_TOP,
  STATES,
  TerrapinSim,
} from './game-core.ts';
import type {
  CrtRenderer,
  RenderFrameState,
  RendererStats,
  VictoryAction,
} from './renderer.ts';
import {
  PLAY_CLIP_BOT,
  createSceneState,
  resetSceneState,
  createCanvasRectCache,
  hitTestVictoryButtons,
  drawTunnelRowGlyphs,
  renderScene,
  type SceneDrawSink,
} from './scene-draw.ts';

type RgbaTuple = [number, number, number, number];

const ATLAS_COLS = 16;
const ATLAS_ROWS = 6;
const MAX_INSTANCES = 4096;
const FLOATS_PER_INSTANCE = 10; // x, y, w, h, r, g, b, a, slot, glowNorm
const MAX_LINE_VERTS = 3072;
const FLOATS_PER_LINE_VERT = 6; // x, y, r, g, b, a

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
uniform vec2 u_tightInset;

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
  vec2 inset = (slot >= 0.5 && a_meta.y <= 0.001) ? u_tightInset : vec2(0.5);
  vec2 uv0 = (vec2(col, row) * u_slotSize + inset) / u_atlasSize;
  vec2 uv1 = ((vec2(col, row) + 1.0) * u_slotSize - inset) / u_atlasSize;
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
  const uGlyphTightInset = gl.getUniformLocation(glyphProg, 'u_tightInset');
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
  gl.bufferData(gl.ARRAY_BUFFER, instanceData.byteLength, gl.STREAM_DRAW);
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
  gl.bufferData(gl.ARRAY_BUFFER, lineData.byteLength, gl.STREAM_DRAW);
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

  // Reusable scratch bake canvas (sized only during syncAtlas, zeroed right after upload)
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
  let tightDrawW = 0;
  let tightDrawH = 0;
  let tightHalfW = 0;
  let tightHalfH = 0;
  let tightInsetUniformX = 0.5;
  let tightInsetUniformY = 0.5;

  let fboAttemptW = 0;
  let fboAttemptH = 0;
  let fboReady = false;
  let lastAppliedCrtClass: boolean | null = null;
  const reducedMotionQuery = typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

  const sceneState = createSceneState();
  const rectCache = createCanvasRectCache();
  const gradRgba: RgbaTuple = [0, 0, 0, 1];

  // 1-entry hot color lookup cache avoids Map hashing across strings & wall runs
  let lastColorCss = '';
  let lastColorRgba: RgbaTuple = [1, 1, 1, 1];
  function resolveColor(css: string): RgbaTuple {
    if (css === lastColorCss) return lastColorRgba;
    lastColorCss = css;
    lastColorRgba = parseColor(css);
    return lastColorRgba;
  }

  // Active frame state
  let cellW = 12;
  let cellH = 19;
  let currentAlpha = 1;
  let activeCssW = 0;
  let activeCssH = 0;
  let activeBufW = 0;
  let activeBufH = 0;
  let activeDpr = 1;
  let activeShakeX = 0;
  let activeShakeY = 0;
  let activeUseCrtPass = false;

  // High-water & batch flush counters
  let maxInstancesUsed = 0;
  let maxLineVertsUsed = 0;
  let totalBatchFlushes = 0;
  let overflowFlushes = 0;
  let lastFrameInstances = 0;
  let lastFrameLineVerts = 0;
  let lastFrameBatchFlushes = 0;
  let frameInstances = 0;
  let frameLineVerts = 0;
  let frameBatchFlushes = 0;

  function syncFbo(bufW: number, bufH: number): void {
    if (bufW <= 0 || bufH <= 0) {
      fboReady = false;
      fboAttemptW = 0;
      fboAttemptH = 0;
      return;
    }
    // Cache both success and failure for the current backing size so an incomplete FBO
    // never spams texImage2D / checkFramebufferStatus every frame.
    if (bufW === fboAttemptW && bufH === fboAttemptH) return;
    fboAttemptW = bufW;
    fboAttemptH = bufH;
    gl.bindTexture(gl.TEXTURE_2D, sceneTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bufW, bufH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTex, 0);
    fboReady = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  function syncAtlas(cW: number, cH: number, dprVal: number, glyphFont: string, glowScale: number): void {
    const qScale = Math.round(glowScale * 20) / 20;
    const key = `${cW.toFixed(2)}|${cH.toFixed(2)}|${dprVal.toFixed(2)}|${glyphFont}|${qScale}`;
    if (key === atlasConfigKey) return;
    atlasConfigKey = key;

    const padCss = Math.max(6, Math.min(22, Math.ceil(15 * glowScale * 1.1)));
    slotPxW = Math.min(192, Math.max(8, Math.ceil((cW + padCss * 2) * dprVal)));
    slotPxH = Math.min(192, Math.max(8, Math.ceil((cH + padCss * 2) * dprVal)));
    glyphDrawW = slotPxW / dprVal;
    glyphDrawH = slotPxH / dprVal;
    glyphHalfW = glyphDrawW * 0.5;
    glyphHalfH = glyphDrawH * 0.5;

    // Canvas2D shadowBlur operates in physical backing-store pixels (not scaled by setTransform).
    // Scale CSS bloom radii by DPR and cap strictly inside the slot's physical padding.
    const availPadPx = Math.max(2, Math.min((slotPxW - cW * dprVal) * 0.5, (slotPxH - cH * dprVal) * 0.5));
    const maxBlurPx = Math.min(48, availPadPx * 0.95);
    const haloBlurPx = Math.round(Math.min(maxBlurPx, 7 * glowScale * dprVal) * 10) / 10;
    const wideBlurPx = Math.round(Math.min(maxBlurPx, 14 * glowScale * dprVal) * 10) / 10;

    atlasW = ATLAS_COLS * slotPxW;
    atlasH = ATLAS_ROWS * slotPxH;
    bakeCanvas.width = atlasW;
    bakeCanvas.height = atlasH;

    const totalPixels = atlasW * atlasH;
    const packed = new Uint8Array(totalPixels * 4);

    let maxHalfPxX = 0;
    let maxHalfPxY = 0;
    let foundInk = false;

    const drawPass = (blurPx: number, channelOffset: number, measureTight: boolean): void => {
      bakeCtx.setTransform(1, 0, 0, 1, 0, 0);
      bakeCtx.clearRect(0, 0, atlasW, atlasH);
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
        bakeCtx.fillText(String.fromCharCode(code), glyphHalfW, glyphHalfH);
        bakeCtx.restore();
      }
      const img = bakeCtx.getImageData(0, 0, atlasW, atlasH).data;
      for (let i = 0; i < totalPixels; i++) {
        packed[i * 4 + channelOffset] = img[i * 4 + 3];
      }

      if (measureTight) {
        const slotCenterPxX = slotPxW * 0.5;
        const slotCenterPxY = slotPxH * 0.5;
        for (let slot = 1; slot <= 94; slot++) {
          const sCol = slot % ATLAS_COLS;
          const sRow = (slot / ATLAS_COLS) | 0;
          const sx = sCol * slotPxW;
          const sy = sRow * slotPxH;
          for (let ly = 0; ly < slotPxH; ly++) {
            const rowBase = (sy + ly) * atlasW + sx;
            let rowHasInk = false;
            for (let lx = 0; lx < slotPxW; lx++) {
              if (img[(rowBase + lx) * 4 + 3] > 0) {
                rowHasInk = true;
                const dx = Math.max(slotCenterPxX - lx, (lx + 1) - slotCenterPxX);
                if (dx > maxHalfPxX) maxHalfPxX = dx;
              }
            }
            if (rowHasInk) {
              foundInk = true;
              const dy = Math.max(slotCenterPxY - ly, (ly + 1) - slotCenterPxY);
              if (dy > maxHalfPxY) maxHalfPxY = dy;
            }
          }
        }
      }
    };

    drawPass(0, 0, true);
    drawPass(haloBlurPx, 1, false);
    drawPass(wideBlurPx, 2, false);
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

    // Compute exact symmetric integer pixel inset for glow-0 tight quads (1:1 texel ratio + 1px AA guard)
    const slotCenterPxX = slotPxW * 0.5;
    const slotCenterPxY = slotPxH * 0.5;
    if (!foundInk) {
      maxHalfPxX = Math.min(slotCenterPxX, cW * dprVal * 0.5 + 1);
      maxHalfPxY = Math.min(slotCenterPxY, cH * dprVal * 0.5 + 1);
    }
    const rawInsetX = Math.max(0, Math.floor(slotCenterPxX - maxHalfPxX) - 1);
    const rawInsetY = Math.max(0, Math.floor(slotCenterPxY - maxHalfPxY) - 1);
    const tightInsetPxX = Math.min(rawInsetX, Math.max(0, (slotPxW - 2) >> 1));
    const tightInsetPxY = Math.min(rawInsetY, Math.max(0, (slotPxH - 2) >> 1));
    const tightPxW = slotPxW - 2 * tightInsetPxX;
    const tightPxH = slotPxH - 2 * tightInsetPxY;
    tightDrawW = tightPxW / dprVal;
    tightDrawH = tightPxH / dprVal;
    tightHalfW = tightDrawW * 0.5;
    tightHalfH = tightDrawH * 0.5;
    tightInsetUniformX = tightInsetPxX > 0 ? tightInsetPxX : 0.5;
    tightInsetUniformY = tightInsetPxY > 0 ? tightInsetPxY : 0.5;

    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, atlasW, atlasH, 0, gl.RGBA, gl.UNSIGNED_BYTE, packed);
    gl.bindTexture(gl.TEXTURE_2D, null);

    // Immediately release offscreen bake backing store after GPU upload
    bakeCanvas.width = 0;
    bakeCanvas.height = 0;
  }

  function flushGlyphBatch(): void {
    if (instanceCount <= 0) return;
    frameInstances += instanceCount;
    frameBatchFlushes++;
    totalBatchFlushes++;

    gl.useProgram(glyphProg);
    gl.uniform2f(uGlyphCssSize, activeCssW, activeCssH);
    gl.uniform2f(uGlyphShake, activeShakeX, activeShakeY);
    gl.uniform2f(uGlyphSlotSize, slotPxW, slotPxH);
    gl.uniform2f(uGlyphAtlasSize, atlasW, atlasH);
    gl.uniform2f(uGlyphTightInset, tightInsetUniformX, tightInsetUniformY);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.bindVertexArray(glyphVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
    gl.bufferData(gl.ARRAY_BUFFER, instanceData.byteLength, gl.STREAM_DRAW);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, instanceData, 0, instanceCount * FLOATS_PER_INSTANCE);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instanceCount);
    instanceCount = 0;
  }

  function flushLineBatch(): void {
    if (lineVertCount <= 0) return;
    frameLineVerts += lineVertCount;
    frameBatchFlushes++;
    totalBatchFlushes++;

    gl.useProgram(lineProg);
    gl.uniform2f(uLineCssSize, activeCssW, activeCssH);
    gl.uniform2f(uLineShake, activeShakeX, activeShakeY);
    gl.bindVertexArray(lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
    gl.bufferData(gl.ARRAY_BUFFER, lineData.byteLength, gl.STREAM_DRAW);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, lineData, 0, lineVertCount * FLOATS_PER_LINE_VERT);
    gl.drawArrays(gl.TRIANGLES, 0, lineVertCount);
    lineVertCount = 0;
  }

  function pushRect(x: number, y: number, w: number, h: number, rgba: RgbaTuple, alphaScale = 1): void {
    if (instanceCount >= MAX_INSTANCES) {
      overflowFlushes++;
      flushGlyphBatch();
    }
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
    if (code <= 32 || code > 126) return;
    if (instanceCount >= MAX_INSTANCES) {
      overflowFlushes++;
      flushGlyphBatch();
    }
    const glowNorm = glow > 0 ? Math.min(1, glow / 15) : 0;
    const o = instanceCount * FLOATS_PER_INSTANCE;
    if (glowNorm > 0.001) {
      instanceData[o] = centerX - glyphHalfW;
      instanceData[o + 1] = centerY - glyphHalfH;
      instanceData[o + 2] = glyphDrawW;
      instanceData[o + 3] = glyphDrawH;
    } else {
      instanceData[o] = centerX - tightHalfW;
      instanceData[o + 1] = centerY - tightHalfH;
      instanceData[o + 2] = tightDrawW;
      instanceData[o + 3] = tightDrawH;
    }
    instanceData[o + 4] = rgba[0];
    instanceData[o + 5] = rgba[1];
    instanceData[o + 6] = rgba[2];
    instanceData[o + 7] = rgba[3] * currentAlpha;
    instanceData[o + 8] = code - 32;
    instanceData[o + 9] = glowNorm;
    instanceCount++;
  }

  function pushLineSeg(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rgba: RgbaTuple,
    alpha: number,
    lineWidth: number,
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) return;
    if (lineVertCount + 6 > MAX_LINE_VERTS) {
      overflowFlushes++;
      // Preserve painter order: draw queued glyphs beneath lines before flushing overflow lines
      if (instanceCount > 0) flushGlyphBatch();
      flushLineBatch();
    }
    const halfLw = Math.max(0.5, lineWidth * 0.5);
    const nx = (-dy / len) * halfLw;
    const ny = (dx / len) * halfLw;
    const ax = x0 + nx;
    const ay = y0 + ny;
    const bx = x0 - nx;
    const by = y0 - ny;
    const cx = x1 + nx;
    const cy = y1 + ny;
    const ex = x1 - nx;
    const ey = y1 - ny;
    const r = rgba[0];
    const g = rgba[1];
    const b = rgba[2];
    const a = rgba[3] * alpha;
    let o = lineVertCount * FLOATS_PER_LINE_VERT;
    // Tri 1: a, b, c
    lineData[o] = ax; lineData[o + 1] = ay; lineData[o + 2] = r; lineData[o + 3] = g; lineData[o + 4] = b; lineData[o + 5] = a; o += FLOATS_PER_LINE_VERT;
    lineData[o] = bx; lineData[o + 1] = by; lineData[o + 2] = r; lineData[o + 3] = g; lineData[o + 4] = b; lineData[o + 5] = a; o += FLOATS_PER_LINE_VERT;
    lineData[o] = cx; lineData[o + 1] = cy; lineData[o + 2] = r; lineData[o + 3] = g; lineData[o + 4] = b; lineData[o + 5] = a; o += FLOATS_PER_LINE_VERT;
    // Tri 2: c, b, e
    lineData[o] = cx; lineData[o + 1] = cy; lineData[o + 2] = r; lineData[o + 3] = g; lineData[o + 4] = b; lineData[o + 5] = a; o += FLOATS_PER_LINE_VERT;
    lineData[o] = bx; lineData[o + 1] = by; lineData[o + 2] = r; lineData[o + 3] = g; lineData[o + 4] = b; lineData[o + 5] = a; o += FLOATS_PER_LINE_VERT;
    lineData[o] = ex; lineData[o + 1] = ey; lineData[o + 2] = r; lineData[o + 3] = g; lineData[o + 4] = b; lineData[o + 5] = a;
    lineVertCount += 6;
  }

  const sink: SceneDrawSink = {
    beginFrame(f, sx, sy) {
      activeCssW = f.canvasCssW;
      activeCssH = f.canvasCssH;
      activeShakeX = sx;
      activeShakeY = sy;
      currentAlpha = 1;
      instanceCount = 0;
      lineVertCount = 0;
      frameInstances = 0;
      frameLineVerts = 0;
      frameBatchFlushes = 0;

      // Bind FBO when CRT post-pass is active and complete; otherwise render straight to default framebuffer
      gl.bindFramebuffer(gl.FRAMEBUFFER, activeUseCrtPass ? sceneFbo : null);
      gl.viewport(0, 0, activeBufW, activeBufH);
      gl.disable(gl.SCISSOR_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      const bgRgba = resolveColor(f.palette.bg);
      gl.clearColor(bgRgba[0], bgRgba[1], bgRgba[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    beginPlayfieldClip(_f, sx, sy) {
      // Clip playfield on both X and Y axes with screen-shake parity, safely clamped to drawingBuffer
      const shakePxX = Math.round(sx * activeDpr);
      const clampedLeft = Math.max(0, Math.min(activeBufW, shakePxX));
      const clampedRight = Math.max(clampedLeft, Math.min(activeBufW, activeBufW + shakePxX));
      const scisX = clampedLeft;
      const scisW = clampedRight - clampedLeft;

      const topPx = Math.round((PLAY_TOP * cellH + sy) * activeDpr);
      const botPx = Math.round((PLAY_CLIP_BOT * cellH + sy) * activeDpr);
      const clampedTop = Math.max(0, Math.min(activeBufH, topPx));
      const clampedBot = Math.max(clampedTop, Math.min(activeBufH, botPx));
      const scisY = activeBufH - clampedBot;
      const scisH = clampedBot - clampedTop;

      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(scisX, scisY, scisW, scisH);
    },
    endPlayfieldClip() {
      // Flush remaining playfield draws (banners/overlays/flash) before disabling playfield scissor
      if (instanceCount > 0) flushGlyphBatch();
      if (lineVertCount > 0) flushLineBatch();
      gl.disable(gl.SCISSOR_TEST);
      currentAlpha = 1;
    },
    endFrame(f) {
      // Flush un-scissored top & bottom HUD bars
      if (instanceCount > 0) flushGlyphBatch();
      if (lineVertCount > 0) flushLineBatch();

      // Single-pass GPU CRT post-processing (scanlines, aperture grille, halation, roll, vignette)
      if (activeUseCrtPass) {
        const p = f.palette;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, activeBufW, activeBufH);
        gl.disable(gl.BLEND);
        gl.useProgram(crtProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, sceneTex);
        gl.uniform2f(uCrtTexSize, activeBufW, activeBufH);
        gl.uniform1f(uCrtDpr, activeDpr);
        const scanPitch = cellH < 12 ? 2 : (cellH > 32 ? 6 : 4);
        const scanAlpha = cellH < 12 ? 0.16 : 0.26;
        gl.uniform1f(uCrtScanPitch, scanPitch);
        gl.uniform1f(uCrtScanAlpha, scanAlpha);
        gl.uniform1f(uCrtIsMono, p.id === 'P31' || p.id === 'P39' ? 1.0 : 0.0);
        gl.uniform1f(uCrtTime, (performance.now() * 0.001) % 7.5);
        gl.uniform1f(uCrtRollAmp, reducedMotionQuery && reducedMotionQuery.matches ? 0.0 : 0.024);
        const acc = resolveColor(p.accent);
        gl.uniform3f(uCrtAccent, acc[0], acc[1], acc[2]);
        gl.bindVertexArray(crtVao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      gl.bindVertexArray(null);

      if (frameInstances > maxInstancesUsed) maxInstancesUsed = frameInstances;
      if (frameLineVerts > maxLineVertsUsed) maxLineVertsUsed = frameLineVerts;
      lastFrameInstances = frameInstances;
      lastFrameLineVerts = frameLineVerts;
      lastFrameBatchFlushes = frameBatchFlushes;
    },
    setAlpha(alpha) {
      currentAlpha = alpha;
    },
    fillRect(x, y, w, h, color, alphaScale = 1) {
      pushRect(x, y, w, h, resolveColor(color), alphaScale);
    },
    fillVerticalGradient(x, y, w, h, r, g, b, topAlpha) {
      gradRgba[0] = r / 255;
      gradRgba[1] = g / 255;
      gradRgba[2] = b / 255;
      gradRgba[3] = topAlpha;
      const bands = 16;
      const bandH = h / bands;
      for (let bIdx = 0; bIdx < bands; bIdx++) {
        const frac = 1 - (bIdx + 0.5) / bands;
        pushRect(x, y + bIdx * bandH, w, bandH + 0.5, gradRgba, frac);
      }
    },
    drawGlyphPx(ch, centerX, centerY, color, glow) {
      pushGlyph(ch, centerX, centerY, resolveColor(color), glow);
    },
    drawTunnelRow(row, screenRow, p) {
      drawTunnelRowGlyphs(sink, row, screenRow * cellH + cellH * 0.5, cellW, p);
    },
    drawLine(x0, y0, x1, y1, color, alpha, lineWidth) {
      pushLineSeg(x0, y0, x1, y1, resolveColor(color), alpha, lineWidth);
    },
    drawDashedLine(x0, y0, x1, y1, dashPx, gapPx, color, alpha, lineWidth) {
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.hypot(dx, dy);
      if (len < 1e-3) return;
      const ux = dx / len;
      const uy = dy / len;
      const period = dashPx + gapPx;
      const rgba = resolveColor(color);
      for (let dist = 0; dist < len; dist += period) {
        const end = Math.min(len, dist + dashPx);
        pushLineSeg(x0 + ux * dist, y0 + uy * dist, x0 + ux * end, y0 + uy * end, rgba, alpha, lineWidth);
      }
    },
    drawCircle(cx, cy, radius, segments, color, alpha, lineWidth) {
      const rgba = resolveColor(color);
      const step = (Math.PI * 2) / segments;
      let px = cx + radius;
      let py = cy;
      for (let i = 1; i <= segments; i++) {
        const a = i * step;
        const nx = cx + Math.cos(a) * radius;
        const ny = cy + Math.sin(a) * radius;
        pushLineSeg(px, py, nx, ny, rgba, alpha, lineWidth);
        px = nx;
        py = ny;
      }
    },
    flushLines() {
      // Only split the playfield batch when lines are actually queued; preserves
      // single-draw-call fast path when no lock-on/seeker/pointer lines are active.
      if (lineVertCount > 0) {
        if (instanceCount > 0) flushGlyphBatch();
        flushLineBatch();
      }
    },
    getCanvasRect() {
      return rectCache.getRect(canvas);
    },
  };

  function render(f: RenderFrameState): { interpA: number; visualBankDir: number } {
    if (gl.isContextLost()) {
      sceneState.renderResult.interpA = f.alpha;
      sceneState.renderResult.visualBankDir = sceneState.visualBankDir;
      return sceneState.renderResult;
    }

    cellW = f.cellW;
    cellH = f.cellH;
    activeDpr = f.dpr;
    activeBufW = gl.drawingBufferWidth || canvas.width;
    activeBufH = gl.drawingBufferHeight || canvas.height;

    rectCache.syncFromFrame(f.canvasRect, f.canvasCssW, f.canvasCssH, canvas);

    syncAtlas(cellW, cellH, activeDpr, f.glyphFont, f.glowScale);
    syncFbo(activeBufW, activeBufH);
    activeUseCrtPass = fboReady;
    if (lastAppliedCrtClass !== activeUseCrtPass) {
      lastAppliedCrtClass = activeUseCrtPass;
      canvas.parentElement?.classList.toggle('webgl-crt', activeUseCrtPass);
    }

    return renderScene(f, sink, sceneState);
  }

  function hitTestVictoryButton(
    sim: TerrapinSim,
    showVictoryPlaque: boolean,
    hasSeenTouch: boolean,
    clientX: number,
    clientY: number,
  ): VictoryAction | null {
    if (sim.state !== STATES.FREE_SKY) return null;
    const rect = rectCache.getRect(canvas);
    return hitTestVictoryButtons(sim, sceneState, rect, showVictoryPlaque, hasSeenTouch, clientX, clientY);
  }

  function resetVisualState(): void {
    resetSceneState(sceneState);
    rectCache.invalidate();
    maxInstancesUsed = 0;
    maxLineVertsUsed = 0;
    totalBatchFlushes = 0;
    overflowFlushes = 0;
    lastFrameInstances = 0;
    lastFrameLineVerts = 0;
    lastFrameBatchFlushes = 0;
  }

  function getStats(): RendererStats {
    return {
      backend: 'webgl2',
      maxInstancesUsed,
      maxLineVertsUsed,
      batchFlushes: totalBatchFlushes,
      overflowFlushes,
      lastFrameInstances,
      lastFrameLineVerts,
      lastFrameBatchFlushes,
      instanceCapacity: MAX_INSTANCES,
      lineVertCapacity: MAX_LINE_VERTS,
    };
  }

  function destroy(): void {
    rectCache.destroy();
    bakeCanvas.width = 0;
    bakeCanvas.height = 0;
    if (!gl.isContextLost()) {
      gl.deleteVertexArray(glyphVao);
      gl.deleteBuffer(quadVbo);
      gl.deleteBuffer(instanceVbo);
      gl.deleteVertexArray(lineVao);
      gl.deleteBuffer(lineVbo);
      gl.deleteVertexArray(crtVao);
      gl.deleteTexture(atlasTex);
      gl.deleteFramebuffer(sceneFbo);
      gl.deleteTexture(sceneTex);
      gl.deleteProgram(glyphProg);
      gl.deleteProgram(lineProg);
      gl.deleteProgram(crtProg);
    }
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
