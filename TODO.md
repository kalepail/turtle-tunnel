# Terrapin Tunnel — Audited TODO Board & Open Decisions

Persistent backlog of unresolved design decisions, verified engineering work, and real-world measurements. Audited independently by Fable (`claude-fable-5-2`) and Astra (`gpt-6.2-astra`) on `agentpc`, then adversarially challenged by Gemini 4 Neon (`gemini-4-neon`).

---

## Status Legend

- `[ ]` Open / not started
- `[?]` Open product/design decision (needs playtest evidence or explicit call)
- `[~]` Implemented in source & deployed — awaiting real-world field validation
- `[x]` Fixed & verified during this audit cycle

---

## 0. Audit Fixes Completed (P1 Runtime & Correctness)

Bugs surfaced by the Fable + Astra audits and confirmed by Neon, fixed immediately:

- [x] **High-refresh clock drift (`snapFrameDt` in `src/main.ts`):** Fixed first-match `±1.5 ms` window that ran 100/144/160/165/180 Hz monitors 11%–25% fast; replaced with nearest-period, neighbor-bounded snapping that keeps 60/75/85/90/100/120/144/160/165/180/240 Hz at `1.000×` while absorbing 1 ms iOS Safari quantization (`16/17 ms` & `8/9 ms`).
- [x] **Canvas2D fallback after GL acquisition failure (`src/main.ts`):** Cloning/replacing `<canvas id="gameCanvas">` before calling `getContext('2d')` if `getContext('webgl2')` succeeded but `createWebGLRenderer()` returned `null`, plus cleaning up partially allocated GL objects on init failure.
- [x] **WebGL context loss & restoration (`src/main.ts`, `src/webgl-renderer.ts`):** Pause and clear inputs on `webglcontextlost`; rebuild the WebGL2 renderer on `webglcontextrestored` (or swap `<canvas>` cleanly to Canvas2D if rebuild fails). Added `gl.checkFramebufferStatus()` guard in `syncFbo()` and switched to `gl.drawingBufferWidth/Height` + clamped scissor height.
- [x] **Delivered frame-interval telemetry (`frameDtMs` in `src/main.ts`):** Added a 120-frame raw rAF delta ring (`avg`, `p95`, `max`, `slow20`) to `window.__TERRAPIN__.getState()` alongside CPU `renderMs`, since `renderMs` measures JS/GL submit time only and cannot detect GPU-bound frame drops.
- [x] **Particle eviction & permanent `shakeAmp` carryover (`src/main.ts`):** Replaced `particles[0] = pt` overwrite with a rotating eviction cursor across `MAX_PARTICLES = 96`, and reset `shakeAmp = 0` when `shakeTimer` expires or on `resetGame()`.
- [x] **Shader precision & reduced-motion parity (`src/webgl-renderer.ts`):** Upgraded `GLYPH_FS` to `highp` (prevents fp16 atlas UV drift on mobile GPUs when `atlasW > 1024 px`) and disabled the GPU CRT rolling scan bar under `prefers-reduced-motion: reduce`.
- [x] **Pause determinism, audio allocations, score integrity & UX guards (`src/game-core.ts`, `src/audio.ts`, `src/leaderboard.ts`, `src/main.ts`):**
  - Stopped `sim.tick` and `sim.globalTime` from incrementing while `PAUSED` (preserves wall-skim determinism).
  - Pre-baked a reusable 1 s white-noise `AudioBuffer` in `AudioEngine` (eliminating per-smash/explosion buffer allocations) and reset `beatTimer`/`beatStep` on `start()`.
  - Latched `runUsedAutoPlay` so toggling AI off mid-run cannot submit to human leaderboards; guarded `saveLocalHighScores()` on `data.global === true` and sanitized loaded score entries.
  - Guarded the 2.8 s post-summit victory high-score window so pressing Space or clicking `[ NEW RUN ]` opens the initials prompt instead of discarding the winning score.
  - Fixed `offset`-mode current-drift target clobber, unguarded `localStorage.getItem('terrapin_last_initials')`, modifier-key shortcuts (`Cmd/Ctrl/Alt`), `aria-expanded` reset when closing mobile settings, and boot/mid-run `ensureSolver()` rejection recovery.

---

## 1. Field Validation (Playtester Note 1 — Performance)

Origin: Playtester reported Zone 3+ dropping to 30–40 FPS and heavy chugging during `[T]` Turbo blast-offs.

- [~] **Re-test Zone 3+ & `[T]` Turbo on the playtester's actual hardware/browser**
  - **Implemented:** WebGL2 instanced renderer (`2` instanced draw calls + optional `GL_LINES` + `1` GPU CRT pass when `SCAN: ON`, `.crt-overlay`/`.crt-roll` hidden via `display: none`), Canvas2D glyph-atlas + 44-row strip cache fallback, `MAX_PARTICLES = 96`, low-GC hot loop (not zero-GC: per-tick event/HUD/collision allocations still remain).
  - **Repeatable lab Turbo route:** `?seed=TERRAPIN-04&start=840&autoplay=1` collects a real Zone 3 `[T]` Turbo at tick 176 (~885 m). Because `?start=` clears initial entities and grants 3.5 s invulnerability, also capture an uninterrupted manual Zone 1 → Zone 3+ run.
  - **Acceptance criteria (real device, NOT CPU `renderMs` alone):**
    - Record `window.__TERRAPIN__.getState().renderer` (`webgl2` vs `canvas2d`), `frameDtMs` (`avg`, `p95`, `max`, `slow20`), and `renderMs`.
    - Target: `frameDtMs.p95 <= 17.5 ms` (60 Hz) / `<= 9.0 ms` (120 Hz) and `slow20 === 0` during Zone 3+ and `[T]` Turbo.
- [ ] **Measure sustained 5-minute mobile thermal behavior (iOS Safari & Android Chrome)**
  - Current DPR caps (`src/main.ts`): `2.5x` (`cssW <= 480`), `1.5x` (`> 1.8M` CSS px), `2.0x` otherwise.
  - Verify the 5-tap GPU CRT fragment shader + 60/120 Hz loop avoids thermal throttling over 5 minutes.
  - **Caution:** Do not auto-step DPR mid-run without care—changing DPR triggers a synchronous 3-pass GL atlas rebake (`282` `fillText` + `3` `getImageData` readbacks) and FBO reallocation. Shedding the CRT post-pass first is much cheaper and hitch-free.
- [ ] **Interactive Firefox (Gecko) & Android WebView WebGL2 verification**
  - Note: `failIfMajorPerformanceCaveat: true` did **not** reject SwiftShader in headless Chrome 158 (software GL still ran on `webgl2` while 30%+ of frames missed 20 ms). Confirm real Firefox & Android WebView behavior and add a runtime frame-pacing watchdog (see §4).

---

## 2. Open Design Decisions (Unresolved)

### Decision A — Backward Movement / Airbrake Feel (Playtester Note 2)

> **Feedback:** Left/right and forward controls feel snappy and great in V3, which highlights that moving backward feels slightly too easy—especially in Zone 1 where the slow scroll lets players loop around obstacles and sweep back to grab almost every dot. Playtester explicitly noted leaving it as-is is fine, or optionally trying a *Star Fox*-style airbrake where reversing takes time and doesn't follow the finger 1:1.

- [?] **Decide whether to keep current V3 vertical responsiveness or add pointer airbrake resistance**
  - **Actual current kinematics (corrected):** Controls are **not** symmetric 1:1 across modes:
    - Pointer: `320 cols/s` lateral X, `220 rows/s` vertical Y (`src/game-core.ts:50-51, 1476-1479`), plus `1.05×` tablet gain and `offset`-mode arrival easing.
    - Keyboard: `46 cols/s` X, `30 rows/s` up, `Math.max(30, speed * 1.1)` down (symmetric `30/30` through Zones 1–7; faster downward only past ~3,254 m / Zone 8 or during Turbo).
    - Note: Zone 2 adds `WATER` currents, Zone 3 unlocks static lasers/turrets/seekers, and first-loop `SWEEP_LASER` unlocks in **Zone 4** (not Zone 3).
  - **Option 1 — Keep V3 controls as baseline (recommended default):** Fast lateral sweeps (`320 cols/s` crosses the screen in ~0.15 s) account for much of Zone 1 collection anyway; Zone 1 generosity naturally fades once Zone 2–4 speeds and hazards kick in.
  - **Option 2 — Pointer-only asymmetric downward airbrake (`?airbrake=1` prototype):** Cap/ease pointer `+Y` (downward) speed in `game-core.ts` (keep keyboard untouched since it's already 30 rows/s, and bleed locked-anchor debt in `syncLockedRelativeTarget` so the turtle doesn't keep sinking after the finger stops).
    - *Must also update:* `HumanAutopilot` / `rolloutSmoothCurve` (`src/solver.ts`), keep flagged runs off the leaderboard, and note that `npm run verify` only exercises keyboard `SkilledSolver` (so pointer airbrake needs dedicated pointer verification).
  - **Option 3 — Level/pacing tweak instead of control throttling:** Caution — changing Zone 1 scroll speed or star placement perturbs the shared `rng`, tunnel curvature, and laser phase math, requiring a full 14-seed re-verification and `public/seeds.json` refresh.
- [ ] **Measure before deciding:**
  - Separate star / gem / relic counters (today `gemsCollected` aggregates all three!) and track Zone 1 star collection `%` and how much of it uses `+Y` backward travel vs. lateral sweeps.
  - Measure late-game (Zones 3–9) fast downward dodge usage before adding any downward cap.

---

### Decision B — Boss Battles Every 3 Zones (Playtester Note 3)

> **Feedback:** Toy with a boss encounter every 3 zones: hit a clear straight stretch, play a boss entrance animation, dodge incoming fire while hitting power-ups that fire rockets back at the boss (3–4 hits to clear), then advance to the next 3 zones and a trickier boss. Playtester noted this changes the feel from standard survival/high-score chasing into a different arcade structure.

- [?] **Decide product direction & boss cadence against the actual 25-stage ascent**
  - **Actual game structure (corrected):** Terrapin Tunnel is **not** endless — it is a **10,500 m** summit ascent spanning **25 stages** (`3 loops × 8 biomes × 420 m = 10,080 m` + `420 m` `SOLAR CORONA` finale → `FREE_SKY`). Every 3 absolute stages would be **8 bosses** (adding several minutes to the 7.5 min clear time); "3 bosses total" aligns to **1 boss per loop** (e.g., end of Loop 1 / Loop 2 / Loop 3 before Solar Corona) or a shorter dedicated campaign.
  - **Option 1 — Separate Mode (`CLASSIC` vs. `BOSS RUSH` / `CAMPAIGN`):** Preserves classic 10,500 m summit runs and existing `top_scores_v2` leaderboard fairness.
  - **Option 2 — Integrated into main run:** Requires a leaderboard key/mode split (`top_scores_v3` or mode field) and full 14-seed re-verification.
- [?] **Architecture constraints to settle before prototyping:**
  - **Arena generation & scroll:** `openCorridor` does not exist yet (only `openSky`). Freeze distance & row-scroll score inside the arena (with a boss timeout) so stalling can't farm infinite score or advance zones mid-fight; isolate boss RNG onto its own stream derived from `seedUint32` so corridor suppression doesn't scramble post-boss terrain.
  - **Verification & solver contract:** `scripts/verify-seeds.ts` runs strict zero-power-up (`ignorePowerups: true`) clears. Mandatory rocket pickups break strict verification unless either (a) the boss retreats on timeout (kills are bonus) or (b) boss rockets are treated as non-powerup arena triggers, AND both `SkilledSolver` and live `HumanAutopilot` (`AI: ON`) model boss shots & rocket collection.
  - **Renderer deduplication first:** Both `renderer.ts` and `webgl-renderer.ts` currently duplicate ~600 lines of scene drawing. Extract a shared draw-list layer before building boss visuals/animations once.
- [ ] **Throwaway prototype path (if greenlit):** Single Zone 3 boss behind `?boss=1` (excluded from leaderboard submission), tested with a full manual run (not `?start=` safe-intro rows).

---

## 3. Measurement & Telemetry Backlog

- [ ] **Real-device performance matrix (delivered `frameDtMs` + `renderMs` + backend)**
  - Test `?seed=TERRAPIN-04&start=840&autoplay=1` (Zone 3 Turbo at ~885 m) AND uninterrupted manual runs across:
    - Playtester's device/browser
    - Mid-range Android phone (Chrome + WebView)
    - Older iPhone / iPad (iOS Safari)
    - Windows laptop (Chrome, Edge, Firefox)
    - 120 Hz ProMotion MacBook / iPhone
- [ ] **Opt-in live perf HUD (`?perf=1`)**
  - Display `backend`, `FPS` (from `frameDtMs`), `frameDtMs p95/slow20`, `renderMs p95`, and `particles` on screen so playtesters can screenshot real numbers without DevTools.
- [ ] **Local playtest gameplay metrics**
  - Track separate `starsCollected` / `gemsCollected` / `relicsCollected`, Zone 1 `+Y` travel share, death altitude, and `crashCause` distribution.

---

## 4. Engineering & Optimization Backlog (Prioritized)

### P2 — Next Engineering Pass

- [ ] **HiDPI `shadowBlur` scaling & tight glow-0 quads (`src/webgl-renderer.ts`, `src/glyph-atlas.ts`)**
  - Canvas2D `shadowBlur` is in backing-store pixels (unscaled by `setTransform(dpr, ...)`), making phosphor bloom 2–2.5× tighter in CSS px on HiDPI phones while over-allocating empty padding (`padCss = ceil(15 * glowScale)`). Scale `shadowBlur` by `dpr` (capped appropriately) and emit tight cell quads for `glow === 0` glyphs to cut WebGL fragment overdraw ~9× on walls/dust/HUD.
- [ ] **Runtime frame-pacing watchdog**
  - Because `failIfMajorPerformanceCaveat: true` does not always reject software WebGL (reproduced on headless Chrome 158 / SwiftShader), monitor `frameDtMs` over a rolling window and automatically shed `CRT` post-pass first, then step down DPR if frames persistently miss budget.
- [ ] **Shared scene-to-draw-list layer (`src/renderer.ts` + `src/webgl-renderer.ts`)**
  - Deduplicate the two ~600-line `render()` bodies so new features (like bosses) and visual parity fixes (line widths, painter order of lock-on lines vs. banners/flash, interpolated tether endpoints, X-axis scissor shake parity) live in one place.
- [ ] **GL batch high-water counters & safe overflow handling**
  - Instrument `MAX_INSTANCES = 4096` and `MAX_LINE_VERTS = 1024` (flush mid-pass rather than silently dropping glyphs/lines on dense 4K viewports or future boss barrages).
- [ ] **Pointer-swept collectible pickup & exact ellipse beam collision (`src/game-core.ts`)**
  - Sweep collectible pickups along `pointerSweepSteps` so fast drags (`320 cols/s`) cannot tunnel past stars or future boss rockets.
  - Project `segmentEllipseDistSq` in normalized ellipse coordinates (fixes ~2% angled-beam forgiveness) and include `ob.period` in the pointer-swept laser check (`game-core.ts:1700`) — re-verify all 14 seeds when landing.
- [ ] **Harden `scripts/verify-seeds.ts` & refresh `public/seeds.json`**
  - Gate manifest writes so `--seeds` subsets or failed runs cannot overwrite `public/seeds.json`; refresh minor pressure metric drift on `TERRAPIN-15` and `TERRAPIN-35` and add a pointer-path verification test.
- [ ] **Resize & Free-Sky polish (`src/main.ts`, `src/webgl-renderer.ts`, `src/renderer.ts`)**
  - Debounce resize atlas rebakes (`282` `fillText` + `3` readbacks), recalculate `dpr` + `--scan-pitch`/`--scan-alpha` inside the desktop second-shrink path, zero replaced Canvas2D atlas/row-strip canvases on resize for Safari memory cleanup, and cache canvas bounds in `hitTestVictoryButton` to avoid `pointermove` layout reflows in `FREE_SKY`.
- [ ] **Automated cross-viewport perf & visual regression check**
  - Gate on `frameDtMs.p95` (not just `renderMs.p95`), child-bounding-box fit inside viewport (since `html, body` is `overflow: hidden`), zero console errors, and both `webgl2` + `canvas2d` boot paths.

### P3 — Polish & Cleanup

- [ ] **Leaderboard API hardening (`functions/api/scores.ts`)** — Add plausibility bounds (`depth <= 10500`, score/depth sanity check) and stop `sanitizeList()` from stripping `ts` on read/write.
- [ ] **Codebase hygiene** — Remove dead `_px`/`_py`/`_pphase` fields in `src/types.ts`, fix stale `main.ts` control comment, update `README.md` (remove outdated `P4 Ice Terminal` reference, document `webgl-renderer.ts` & `glyph-atlas.ts`), make `Escape` cancel (not submit) the initials modal, and optionally throttle rAF rendering while `PAUSED`/`GAMEOVER`.

---

## 5. Dropped (Evaluated & Rejected)

- **Lazy-load Canvas2D fallback (`renderer.ts` + `glyph-atlas.ts`):** Dropped. Direct bundle measurement proved Brotli cross-compression with `webgl-renderer.ts` reduces savings to only `~4.05–4.13 KiB` (not 6–8 KiB), and extracting a shared draw-list layer shrinks 2D-specific code even further without adding async offline-fallback failure risk.
- **Phosphor persistence ping-pong FBO in CRT shader:** Dropped. Adds another full-resolution render target and extra per-pixel texture reads on mobile GPUs for minimal arcade readability gain.
- **CPU `renderMs.p95 < 2.0 ms` as a standalone performance gate:** Dropped. Proven unable to detect GPU/software-GL frame drops; replaced with delivered rAF `frameDtMs` metrics.
