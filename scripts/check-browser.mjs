#!/usr/bin/env node
/**
 * Cross-viewport performance, layout, and renderer regression check.
 *
 * Uses `agent-browser` against either a provided `--url` (live or local preview)
 * or spawns `vite preview` automatically when `--url` is omitted.
 *
 * Verifies:
 *  - Zero console / uncaught page errors across all viewports
 *  - Child bounding boxes fit inside the viewport (since html/body overflow: hidden)
 *  - WebGL2 boot, batch high-water telemetry, and Zone 3 Turbo (?seed=TERRAPIN-04&start=840&autoplay=1)
 *  - Opt-in ?perf=1 HUD mounts and populates live text
 *  - Canvas2D (?renderer=2d) fallback boot & render path
 *  - Delivered rAF frameDtMs telemetry (optional --strict-fps gate for hardware GPUs)
 */

import { execFileSync, spawn } from 'node:child_process';
import process from 'node:process';

const args = process.argv.slice(2);
function getArg(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}
const hasFlag = (name) => args.includes(name);

const targetUrlArg = getArg('--url');
const strictFps = hasFlag('--strict-fps');
const screenshotDir = getArg('--screenshots');
const session = `tt-check-${process.pid}`;

function ab(cmdArgs) {
  const out = execFileSync('agent-browser', ['--session', session, ...cmdArgs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.trim();
}

function evalJson(expr) {
  const raw = ab(['eval', expr]);
  let parsed = JSON.parse(raw);
  if (typeof parsed === 'string') parsed = JSON.parse(parsed);
  return parsed;
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const VIEWPORTS = [
  { name: 'desktop-webgl2-perf', width: 1440, height: 900, query: '?perf=1&seed=TERRAPIN-04&start=840&autoplay=1', waitMs: 3600, expectBackend: 'webgl2', expectPerfHud: true },
  { name: 'phone-portrait', width: 393, height: 852, query: '?seed=TERRAPIN-01', waitMs: 1400, expectBackend: 'webgl2', expectPerfHud: false },
  { name: 'phone-landscape', width: 852, height: 393, query: '?seed=TERRAPIN-01', waitMs: 1400, expectBackend: 'webgl2', expectPerfHud: false },
  { name: 'tablet-portrait', width: 820, height: 1180, query: '?seed=TERRAPIN-01', waitMs: 1400, expectBackend: 'webgl2', expectPerfHud: false },
  { name: 'desktop-canvas2d', width: 1280, height: 800, query: '?renderer=2d&seed=TERRAPIN-04&start=840&autoplay=1', waitMs: 2600, expectBackend: 'canvas2d', expectPerfHud: false },
];

let previewProc = null;
let baseUrl = targetUrlArg ? targetUrlArg.replace(/\/+$/, '') : '';
let failed = false;

try {
  if (!baseUrl) {
    const port = 4170 + (process.pid % 200);
    baseUrl = `http://localhost:${port}`;
    previewProc = spawn('npx', ['vite', 'preview', '--port', String(port), '--strictPort'], {
      stdio: 'ignore',
      detached: false,
    });
    await waitForServer(`${baseUrl}/`);
  }

  for (const vp of VIEWPORTS) {
    ab(['set', 'viewport', String(vp.width), String(vp.height)]);
    ab(['open', `${baseUrl}/${vp.query}`]);
    ab(['wait', String(vp.waitMs)]);

    const report = evalJson(`JSON.stringify((() => {
      const st = window.__TERRAPIN__ ? window.__TERRAPIN__.getState() : null;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const overflows = [];
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.left < -2 || r.top < -2 || r.right > vw + 2 || r.bottom > vh + 2) {
          overflows.push({
            tag: el.tagName,
            id: el.id || '',
            cls: typeof el.className === 'string' ? el.className.slice(0, 40) : '',
            rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
            vp: [vw, vh],
          });
        }
      }
      const hud = document.getElementById('perfHud');
      return {
        state: st,
        overflowCount: overflows.length,
        overflows: overflows.slice(0, 5),
        perfHudPresent: Boolean(hud && getComputedStyle(hud).display !== 'none' && hud.textContent && hud.textContent.trim().length > 0),
        perfHudText: hud ? hud.textContent.trim() : '',
      };
    })())`);

    const errorsRaw = ab(['errors']);
    const hasErrors = errorsRaw.length > 0 && !/^no errors/i.test(errorsRaw);
    const st = report.state;
    const issues = [];

    if (!st) issues.push('window.__TERRAPIN__ missing');
    if (hasErrors) issues.push(`console/page errors: ${errorsRaw}`);
    if (report.overflowCount > 0) issues.push(`viewport overflow (${report.overflowCount}): ${JSON.stringify(report.overflows)}`);
    if (st && st.renderer !== vp.expectBackend) issues.push(`expected backend ${vp.expectBackend}, got ${st.renderer}`);
    if (vp.expectPerfHud && !report.perfHudPresent) issues.push('expected ?perf=1 HUD to be visible and populated');
    if (!vp.expectPerfHud && report.perfHudPresent) issues.push('?perf=1 HUD should not appear when flag is absent');
    if (strictFps && st?.frameDtMs?.p95 > 18.5) issues.push(`frameDtMs.p95 ${st.frameDtMs.p95}ms > 18.5ms`);

    if (screenshotDir) {
      ab(['screenshot', `${screenshotDir}/${vp.name}.png`]);
    }

    const summary = st
      ? `backend=${st.renderer} state=${st.state} dist=${st.distance}m frameDt.p95=${st.frameDtMs?.p95}ms slow20=${st.frameDtMs?.slow20} render.p95=${st.renderMs?.p95}ms instMax=${st.rendererStats?.maxInstancesUsed ?? '-'} flushes=${st.rendererStats?.batchFlushes ?? '-'} watchdog=${st.perfWatchdogStage}`
      : 'no state';

    if (issues.length > 0) {
      failed = true;
      console.error(`[FAIL] ${vp.name} (${vp.width}x${vp.height}): ${issues.join(' | ')} | ${summary}`);
    } else {
      console.log(`[PASS] ${vp.name} (${vp.width}x${vp.height}): ${summary}${report.perfHudText ? ` | hud="${report.perfHudText}"` : ''}`);
    }
  }
} finally {
  try {
    ab(['close']);
  } catch {
    // ignore cleanup error
  }
  if (previewProc) {
    previewProc.kill('SIGTERM');
  }
}

if (failed) {
  process.exit(1);
}
