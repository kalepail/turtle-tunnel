# Terrapin Tunnel — Full-System Performance, Input & Architecture Audit

**Date:** December 1, 2026  
**Baseline & Shipped Commit:** `2ade9c2ebc8ec6b00b9854e3b5d352051665f8c6` (`main`, live at [https://terrapin.tyler.link](https://terrapin.tyler.link))  
**Method:** Five independent, read-only system audits run in parallel across distinct models — **Astra** (`gpt-6.2-astra`), **Fable** (`claude-fable-5-2`), **Opus** (`claude-opus-5-5`), **Sonnet** (`claude-sonnet-5-5`), and **Neon** (`gemini-4-neon`) — combined with primary-source prior-art research via Parallel web search and live headless/Node reproduction harnesses. Every candidate change was evaluated both individually and holistically across frame pacing, gestures, WebGL2/WebGPU/Canvas2D rendering, CSS/layout, Web Audio, and app lifecycle, accepting only obvious high-leverage wins with minimal code complexity.

---

## 1. Prior-Art Research Synthesis

External browser, GPU, and OS findings that directly informed architectural decisions (full citations in [Section 7](#7-primary-sources--citations)):

1. **Apple ProMotion variable refresh cadence (120 / 80 / 60 / 48 / 40 / 30 / 24 Hz) & 1 ms timestamp quantization:**
   - Apple ProMotion dynamically steps between discrete refresh rates (120 Hz, 80 Hz, 60 Hz, 48 Hz, 40 Hz, 30 Hz, 24 Hz) and throttles to 30 Hz under Low Power Mode; Safari/WebKit also coarsens `performance.now()` / rAF timestamps to 1 ms (`16/17 ms` at 60 Hz, `8/9 ms` at 120 Hz).
   - Any multi-rate `dt` table that snaps arbitrary rates independently accumulates systematic one-sign clock drift under 1 ms quantization; conversely, a perf watchdog that interprets `frameDt > 24 ms` as GPU overload cannot distinguish an OS-imposed 30 Hz cadence from GPU saturation.
2. **WebGL2 `bufferSubData` driver stalls (Firefox CGL & Android Mali):**
   - Repeated `gl.bufferSubData(gl.ARRAY_BUFFER, 0, ...)` updates to the same `DYNAMIC_DRAW` VBO inside a frame or across consecutive frames can force implicit driver synchronization or full-buffer shadow copies on Firefox macOS CGL and Android Mali GLES drivers (Mozilla Bugs 2072681, 2027951, 1826134).
   - Switching transient per-frame VBOs to `gl.STREAM_DRAW` and orphaning (`gl.bufferData(target, byteLength, gl.STREAM_DRAW)` before `bufferSubData`) hints to the driver that the prior backing store is dead without adding ring-buffer complexity.
3. **WebGPU vs. WebGL2 for small-batch 2D instanced scenes:**
   - Benchmarks show WebGPU wins when CPU draw-call submission overhead dominates (thousands of distinct draws or compute-driven pipelines). For a small-batch 2D instanced workload (~1,100–1,700 quads, ~60 KB upload/frame, 2–5 draw calls, `~0.2 ms` CPU in WebGL2), GPU cost is pixel fill rate (identical across APIs) and JS scene traversal (identical across APIs).
4. **Apple GPU TBDR (Tile-Based Deferred Rendering) load/store actions:**
   - Clearing the scene FBO at frame start (`gl.clear(gl.COLOR_BUFFER_BIT)`) already produces a fast `CLEAR` load action on Apple/Mali/Adreno TBDR GPUs. Because the scene FBO has no depth/stencil attachment and its color attachment is sampled by the subsequent CRT post-pass, calling `invalidateFramebuffer` before the CRT pass would make the sampled texture undefined, and calling it afterward yields no proven gain.
5. **Pointer Events Level 3, capture ordering & iOS touch suppression:**
   - Touch pointers receive implicit pointer capture on `pointerdown`, and `lostpointercapture` fires after `pointerup`; calling explicit `setPointerCapture` on touch is redundant.
   - Browsers align `pointermove` to rAF (or coalesce intermediate samples); non-passive `touchstart` `preventDefault()` paired with `touch-action: none` remains load-bearing on iOS Safari to suppress the magnifying loupe, selection callout, and double-tap zoom.
6. **iOS Safari WebAudio / `<audio>` activation & backgrounding:**
   - Audio unlock and `<audio>.play()` must execute synchronously within a trusted user gesture (native `click` on `[ ] SFX` or bezel `SFX`, keeping audio OFF by default per `AGENTS.md`), and both `'suspended'` and iOS `'interrupted'` `AudioContext` states must be resumed synchronously.
   - Mobile browsers freeze `setTimeout` immediately on background/tab-hide, so delayed fade-out timers leave `<audio>` playing and Lock Screen "Now Playing" controls stuck active unless backgrounding pauses synchronously.

---

## 2. Holistic Cross-System Findings & Implemented Fixes (`2ade9c2`)

### 2.1 Frame Pacing, Interpolation & Clock Conservation (`src/main.ts`, `src/scene-draw.ts`)

- **Root causes found:**
  1. `scene-draw.ts` forced `turtleAlpha = 1` whenever a pointer was active (or drove the previous tick) while interpolating the scrolling cavern and hazards with `interpA`. At 120 Hz this froze the player ship on ~49.9% of presented frames while the cavern scrolled on both frames (visible 60 Hz avatar judder); at 60 Hz it drew the ship up to 1 full simulation tick ahead of the walls/hazards it collides with.
  2. `snapFrameDt()` previously snapped across 11 refresh rates independently. Under 1 ms-quantized timestamps (60 seconds simulated in Node), cumulative clock drift reached **+0.39% at 80 Hz** (`60.235 s`), **−0.71% at 144 Hz** (`59.576 s`), **+5.05% at 180 Hz** (`63.030 s`), and **+5.55% at 240 Hz** (`63.333 s`, +200 phantom ticks/minute).
  3. Because the initial accumulator phase was arbitrary, `accumulator >= FIXED_DT` could lock onto a random sub-tick phase per session (e.g., `alpha ≈ 0.05`, rendering nearly a full tick stale on 60 Hz displays).
- **Fixes shipped:**
  - Unified `turtleAlpha = interpA` in `src/scene-draw.ts` so the avatar, tether endpoints, and world share one exact simulation instant.
  - Replaced `snapFrameDt()` with a drift-free snapper restricted strictly to `1/60` and `1/120`, pinned accumulator phase to the fixed-timestep lattice, and stepped while `accumulator > FIXED_DT + 1e-6`.
- **Node verification (exact & 1 ms-quantized clocks, 60 s runs):**

| Refresh Rate | Clock Drift (Before) | Clock Drift (After) | Presented `alpha` / Staleness (After) |
| --- | ---: | ---: | --- |
| 60 Hz (exact & 1 ms) | 0.00% | **0.00%** | `alpha = 1.000`, `0.00 ms` staleness |
| 80 Hz (1 ms) | +0.39% | **0.00%** | smooth continuous `[0, 1]` |
| 90 Hz (exact & 1 ms) | 0.00% | **0.00%** | smooth continuous `[0, 1]` |
| 120 Hz (exact & 1 ms) | 0.00% | **0.00%** | `alpha = 0.500, 1.000`, `4.17 ms` avg |
| 144 Hz (1 ms) | −0.71% | **0.00%** | smooth continuous `[0, 1]` |
| 180 Hz (1 ms) | +5.05% | **0.00%** | smooth continuous `[0, 1]` |
| 240 Hz (1 ms) | +5.55% | **0.00%** | smooth continuous `[0, 1]` |

### 2.2 Touch, Pointer & Gesture Responsiveness (`src/main.ts`)

- **Root causes found (including the iPad lift + tap-down micro-stutter):**
  1. Touchdown called `getBoundingClientRect()` synchronously on the cabinet/stage, forcing a main-thread layout flush right on the touch-start frame, plus an unnecessary `setPointerCapture` on touch pointers (which already have implicit capture) and non-short-circuited WebAudio `init()`/`resume()` work.
  2. Lifting a thumb and re-tapping before the next 60 Hz simulation step (or performing an overlapping two-thumb relay) discarded unstepped `pointerTarget` motion when re-anchoring to `sim.x`/`sim.y`.
  3. Touch/pen pointers remained active across `CRASHING` → `GAMEOVER` (leaving a stuck touch puck, defeating the 15 Hz idle throttle, and carrying a ghost relay pointer into the next run).
  4. Fast desktop double-click on start could immediately un-grab the mouse; keyboard/quick-pause restart and newly opened initials forms lacked accidental-tap guards; desktop `blur` cleared held inputs without pausing the flight; opening `SYS` while already manually paused showed `[ RESUME ]` even though closing left the game paused.
- **Fixes shipped:**
  - Cached stage/deck rects behind a `rectsDirty` flag (verified **0 `getBoundingClientRect` calls** across 20 consecutive lift/tap cycles), skipped explicit `setPointerCapture` on touch, and added fast-path short-circuits in `AudioEngine.init()` and `startMediaElementPlayback()`.
  - Added `preservePendingTarget` across fast touch lift → re-grab and overlapping two-thumb handoffs (verified `+3.07 cols` preserved on rapid lift→regrab and `+6.15 cols` preserved on two-thumb relay).
  - Added touch/pen `CRASHING` guard, `clearAllInputs()` on `CRASH`/`GAMEOVER`, `reanchorActivePointerToTurtle()` on `resetGame()` when fingers stay held, 350 ms double-click mouse-ungrab guard, 450 ms `GAMEOVER` restart guard in `startOrRestart()`, 450 ms `initialsOpenedAt` accidental-submit guard, desktop `blur` auto-pause, and honest `pausedBySettings` menu label (`[ CLOSE MENU ]` vs `[ RESUME ]`).

### 2.3 Compact Translucent In-Game Overlays (`src/scene-draw.ts`, `src/styles.css`)

- Moved biome/approach announcement banner to the top of the playfield (`PLAY_TOP + 0.65`) as a compact 2-row strip without top/bottom border rows, using translucent backdrop opacity (`BG_DARK_BANNER = 0.46`).
- Made other in-game overlays translucent so the playfield remains readable underneath (Free-Sky plaque `0.55`, Pause overlay `0.65`, mobile Settings backdrop `0.54` / sheet `0.75`), while keeping pre/post-game modals (Attract, Game Over, Initials) solid and high-contrast.

### 2.4 WebGL2 Rendering, Failure Paths & GC Hygiene (`src/webgl-renderer.ts`, `src/scene-draw.ts`, `src/renderer.ts`)

- **Retina line-width parity:** `gl.LINES` is clamped to `1 px` on ANGLE/Metal and Vulkan, making the touch reticle, pointer crosshair, radar lock-on, and seeker tethers hairline-thin on 2×/3× displays. Expanded `pushLineSeg()` to 2-triangle screen-space quads (`gl.TRIANGLES`, `MAX_LINE_VERTS = 3072`) honoring CSS `lineWidth` with zero overflow flushes (`312` verts measured with active touch).
- **VBO streaming:** Switched instance and line VBOs to `gl.STREAM_DRAW` and orphaned (`gl.bufferData(..., byteLength, gl.STREAM_DRAW)`) prior to `bufferSubData`.
- **Incomplete FBO storm:** Repro injected `FRAMEBUFFER_INCOMPLETE_ATTACHMENT` and observed **31 consecutive `texImage2D` + `checkFramebufferStatus` allocations in 0.5 s** while `.webgl-crt` still hid CSS scanlines. Cached failed backing dimensions (`fboAttemptW`/`fboAttemptH`) so incomplete FBOs retry only on resize/context rebuild, and synced `.webgl-crt` fallback class on `canvas.parentElement`.
- **WebGL context loss:** Repro with Chrome's `WEBGL_lose_context` showed pressing `Enter` resumed gameplay to tick 15 while the context stayed lost (flying blind). Added `glContextLost` guard blocking sim stepping/start/resume during context outage, plus `renderer.destroy?.()` on restore so `window` listeners never leak.
- **Hot-path hygiene:** Hoisted `wallChar()` and `seekerGlyph()` lookup tables to module-level string constants (~204 fewer Array allocations/frame in WebGL2), hoisted `bakeCtx` font/style setup out of the 282-glyph atlas loop, short-circuited `hitTestVictoryButton` outside `FREE_SKY`, early-returned on empty `sim.events`, replaced per-tick `powerupColors` object creation with a `switch`, inlined bounds in `syncLockedRelativeTarget()`, switched `flushDeckPuckVisual()` to numeric dirty checks, and read rects before mutating `:root` CSS vars in `resizeCanvas()`.

### 2.5 Audio, Watchdog, Boot, Leaderboard & Wake-Lock Lifecycle (`src/audio.ts`, `src/main.ts`, `src/leaderboard.ts`)

- **Audio:** Removed `warmNextTrackCache()` (eliminates a **3.53 MB** MP3 `ArrayBuffer` download + GC burst at `t = 0 s` of gameplay); made `setBackgrounded(true)` and `setMusicMode()` pause synchronously when hidden (prevents frozen mobile `setTimeout` from leaving Lock Screen "Now Playing" alive); added `holdGainAtNow()` using `cancelAndHoldAtTime(now)` where supported for click-free overlapping ducks.
- **Self-proving perf watchdog:** On 30 Hz OS-capped devices (e.g., iOS Low Power Mode), Stage 2 previously dropped DPR to `1.0` permanently even though DPR wasn't the bottleneck. Added a validation window that reverts `watchdogDprCap = Infinity` if stepping down to DPR 1.0 fails to drop slow frames below 45%, and resets the window on resume/visibility restore.
- **Non-blocking boot & seed/leaderboard integrity:** Removed `await` on `loadVerifiedSeeds()` and `fetchGlobalScores(true)` from the first-frame boot path; removed `cache: 'no-store'` on `./seeds.json` so `public/_headers` caching works; guarded late seed-manifest merges so an active run's `sim.seedLabel` is never clobbered; moved `saveLocalHighScores()` out of `leaderboard.ts` into `main.ts` behind a monotonic `leaderboardSeq` + 30 s cooldown + `global === true` check so a stale GET or `global: false` fallback can never roll back a local/just-submitted high score.
- **Race-free Wake Lock & loop resilience:** Added `wakeLockWanted` + `wakeLockRequesting` + sentinel identity checks so a wake lock resolving after pause/hide is immediately released and stale release events cannot clear a newer sentinel; wrapped `frame()` and boot in `try/finally` so a transient exception cannot permanently kill `requestAnimationFrame`.

---

## 3. Cross-Model Consensus Matrix

| Finding / Subsystem | Astra | Fable | Opus | Sonnet | Neon | Disposition |
| --- | :---: | :---: | :---: | :---: | :---: | --- |
| `turtleAlpha = interpA` (120 Hz judder & 60 Hz phase desync) | T2 | **T1** | **T1** | **T1** | **T1** | **Shipped (`2ade9c2`)** |
| Drift-free `snapFrameDt` + lattice-pinned accumulator | **T1** | **T1** | T3 | T3 | — | **Shipped (`2ade9c2`)** |
| Touch lift→regrab / two-thumb pending-motion preservation & zero-reflow touchdown | **T1** | — | — | — | — | **Shipped (`2ade9c2`)** |
| Touch/pen `CRASHING`/`GAMEOVER` leak & input guards (`blur`, double-click, restart/initials) | T2 | T2 | T2 | T2 | **T1** | **Shipped (`2ade9c2`)** |
| Perf watchdog 30 Hz Low Power Mode false-positive DPR 1.0 lock | T2 | **T1** | **T1** | **T1** | T2 | **Shipped (`2ade9c2`)** |
| WebGL2 line-width quad parity (`gl.TRIANGLES`, `3072` verts) | T3 | T2 | **T1** | T2 | T2 | **Shipped (`2ade9c2`)** |
| WebGL2 context-loss blind play, listener leak & incomplete-FBO spam | **T1** | T2 | — | — | **T1** | **Shipped (`2ade9c2`)** |
| WebGL2 `STREAM_DRAW` + buffer orphaning | T2 | — | T2 | — | T2 | **Shipped (`2ade9c2`)** |
| Non-blocking boot, `seeds.json` caching & leaderboard race/rollback fixes | **T1** | T2 | **T1** | T2 | **T1** | **Shipped (`2ade9c2`)** |
| Wake-lock async grant/release race | **T1** | T2 | **T1** | T2 | **T1** | **Shipped (`2ade9c2`)** |
| `frame()` error containment (`try/finally`) | — | — | — | **T1** | — | **Shipped (`2ade9c2`)** |
| Audio sync background pause, remove 3.5 MB `warmNextTrackCache()`, `cancelAndHoldAtTime` | T2 | T2 | T2 | T2 | **T1** | **Shipped (`2ade9c2`)** |
| Hot-path table/event/atlas hoists (`wallChar`, `seekerGlyph`, `bakeCtx`, `events`) | T2 | T2 | T3 | T3 | **T1** | **Shipped (`2ade9c2`)** |
| **Add WebGPU renderer** | Reject | Reject | Reject | Reject | Reject | **Rejected (5/5)** |
| **Remove non-passive touch listeners** | Reject | Reject | Reject | Reject | Reject | **Rejected (5/5)** |
| **Drop `highp`/`discard` or add `invalidateFramebuffer`** | Reject | Reject | Reject | Reject | Reject | **Rejected (5/5)** |

---

## 4. Tier-2 Backlog (Measure on Real Hardware Before Touching)

These items were surfaced by one or more models with plausible upside, but should **only** be changed after capturing real-device GPU/thermal traces on mid-tier Android and 3× iPhone/iPad hardware:

1. **Phone DPR cap `2.5` vs `2.0` & 5-tap CRT fill cost (`src/main.ts`, `src/webgl-renderer.ts`):**
   - At `400×500` CSS px and DPR `2.5`, the full-screen 5-tap `CRT_FS` shader samples `1.25 M` fragments (`6.25 M` texture lookups/frame). Capping phones to integer `2.0` removes ~36% of CRT + glow fill cost and avoids non-integer scaling on 3× iPhones. Measure 10-minute thermal/battery and `?perf=1` `frameDtMs.p95` on real devices first.
2. **Glow-quad overdraw inset for halo-only glyphs (`src/webgl-renderer.ts`):**
   - Currently any `glow > 0` glyph draws the full wide-padded slot (~10–15× cell area), even when `glow <= 6.3` (`wideMix === 0`, sampling only the tighter `G` halo channel: wall rims, currents, sonar). Profile fragment time via Xcode GPU Frame Capture / Android GPU Inspector before insetting.
3. **`syncAtlas()` resize hysteresis (`src/main.ts`, `src/webgl-renderer.ts`):**
   - Toolbar animations or small viewport jitter can re-run the synchronous 3-pass Canvas2D glyph atlas bake (`282` glyphs + `3` `getImageData` readbacks). Measure `syncAtlas()` wall time on mid-tier Android; if `> 16 ms` during Safari toolbar jiggle, add a ~1.5% `cellW`/`cellH` hysteresis band when `layoutMode` is unchanged.
4. **Canvas2D fallback glyph-key strings & glow-sheet bounds (`src/glyph-atlas.ts`, `src/renderer.ts`):**
   - Only relevant when `?renderer=2d` or WebGL2 is unavailable; keep untouched unless Canvas2D profiling shows cache churn.
5. **iOS `navigator.audioSession.type = 'ambient'` (Safari 16.4+):**
   - `<audio>` playback defaults to the iOS `playback` category (ignores hardware silent switch and interrupts background Spotify/podcasts). Switching to `'ambient'` is a **product call**, since muted phones would play no audio even after toggling `[X] SFX: ON`.
6. **Desktop sticky mouse-grab `pointerleave` release (`src/main.ts`):**
   - Leaving and re-entering the browser window while latched without holding the button applies the full exit-to-reentry delta on the next `pointermove`. Evaluate whether releasing grab on `document` `pointerleave` feels better in desktop playtests.
7. **Stable-pause idle CPU/battery trim (`src/main.ts`):**
   - `PAUSED`/`GAMEOVER` already throttle drawing to ~15 Hz, though rAF still ticks at display cadence for dirty checks. Measure 120 Hz iPad idle power before adding wakeup plumbing.

---

## 5. Explicitly Rejected Optimizations (5/5 Unanimous)

- **Adding a WebGPU backend:** Rejected unanimously. Measured workload is ~1,134–1,687 instanced quads (~60 KB/frame) in 2–5 draw calls with `render.p95 = 0.2 ms` CPU in WebGL2. GPU cost is fill rate (identical under WebGPU) and JS scene traversal is identical. WebGPU would add a third backend alongside WebGL2 + Canvas2D, WGSL parity maintenance, async adapter/device boot initialization, and distinct device-loss semantics for ~0 FPS gain. Revisit only if a future feature introduces thousands of draw calls or compute shaders.
- **Making `touchstart` / `touchmove` passive:** Rejected. Non-passive `touchstart` `preventDefault()` paired with `touch-action: none` is load-bearing on iOS Safari to suppress the magnifying loupe, callout, and double-tap zoom.
- **Modifying `FIXED_DT`, `game-core.ts` physics/RNG, or particle pooling:** Rejected. Risks breaking deterministic 14-seed verification (`public/seeds.json`) for negligible GC benefit (`MAX_PARTICLES = 96` is already bounded with rotating eviction).
- **Lowering `GLYPH_FS` precision to `mediump`, removing `discard`, or adding `invalidateFramebuffer`:** Rejected. `highp` is required for 3072 px atlas UVs; `discard` avoids blend bandwidth on empty texels without hurting depth/stencil (none exists); scene FBO color must be stored for the CRT post-pass.
- **Rewriting the Canvas2D 44-row strip cache or decoding MP3s into WebAudio `AudioBuffer`s:** Rejected. The 44-row cache already achieves `0.5 ms` CPU `render.p95`, and decoding full 3+ minute MP3s into PCM `AudioBuffer`s would consume tens of megabytes of mobile RAM.

---

## 6. Verification Results (Commit `2ade9c2`)

- **Typecheck & Production Build:**
  - `npm run typecheck` — PASS
  - `npm run build` — PASS (`assets/index-DkUIvGXY.js` 41.63 KiB br, `assets/index-DINYL9Uo.css` 4.56 KiB br, `assets/solver-DJdT-Wz9.js` 5.97 KiB br)
  - `gitleaks` — no leaks found
- **Deterministic Simulation & Solver Verification (`npm run verify`):**
  - **14/14 seeds PASS** strict Summit Clear (`10,500 m`, zero power-ups), power-up clear, human cadence, determinism, and challenge floor
  - **4/4 core seeds PASS** `HumanAutopilot` continuous pointer-path Summit Clear
- **Targeted Live Browser Regression Probes:**
  - `renderAlpha === 1` at 60 Hz steady state
  - Rapid touch lift → re-grab preserved `+3.07` cols; overlapping two-thumb relay preserved `+6.15` cols
  - `getBoundingClientRect()` call count across 20 consecutive lift/tap cycles: **`0`**
  - WebGL2 line quads with active touch: `312` verts, `0` overflow flushes
  - Manual pause → open `SYS` displayed `[ CLOSE MENU ]` (honest label)
  - `WEBGL_lose_context` froze simulation at tick 15 despite `Enter` resume attempts; zero console errors
- **Live Production Check (`npm run check:browser -- --url https://terrapin.tyler.link`, HTTP/2 200 serving `index-DkUIvGXY.js`):**

| Viewport | Backend | State / Dist | `frameDt.p95` | `slow20` | `render.p95` | `instMax` | `watchdog` |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| `desktop-webgl2-perf` (1440×900) | `webgl2` | `PLAYING` / 900 m | `16.7 ms` | `0` | `0.2 ms` | `1381` | `0` |
| `phone-portrait` (393×852) | `webgl2` | `ATTRACT` / 0 m | `16.8 ms` | `0` | `0.2 ms` | `1681` | `0` |
| `phone-landscape` (852×393) | `webgl2` | `ATTRACT` / 0 m | `16.8 ms` | `0` | `0.2 ms` | `1681` | `0` |
| `tablet-portrait` (820×1180) | `webgl2` | `ATTRACT` / 0 m | `16.7 ms` | `0` | `0.2 ms` | `1687` | `0` |
| `desktop-canvas2d` (1280×800) | `canvas2d` | `PLAYING` / 880 m | `16.8 ms` | `0` | `0.5 ms` | `0` | `0` |

---

## 7. Primary Sources & Citations

- **Display Refresh & Frame Pacing**
  - Apple Developer Documentation — *Optimizing iPhone and iPad Apps to Support ProMotion Displays*: https://developer.apple.com/documentation/quartzcore/optimizing-iphone-and-ipad-apps-to-support-promotion-displays
  - WWDC21 Session 10147 — *Optimize for Variable Refresh Rate Displays*: https://developer.apple.com/videos/play/wwdc2021/10147/?time=151
  - Aleksandr Hovhannisyan — *The JavaScript Game Loop*: https://www.aleksandrhovhannisyan.com/blog/javascript-game-loop
- **WebGL2, WebGPU & Mobile GPU (TBDR)**
  - WebGPU vs. WebGL2 Instancing & CPU/GPU Bottleneck Research: https://csarko.sh/research/webgpu-vs-webgl2
  - WebGL2 Fundamentals — *Instanced Drawing*: https://webgl2fundamentals.org/webgl/lessons/webgl-instanced-drawing.html
  - Apple Developer Documentation — *Setting Load and Store Actions (Metal / TBDR)*: https://developer.apple.com/documentation/metal/setting-load-and-store-actions
  - WWDC18 Session 612 — *Metal for Game Developers*: https://developer.apple.com/videos/play/wwdc2018/612/
  - Mozilla Bugzilla — WebGL `bufferSubData` / VBO pipeline stall & streaming investigations:
    - https://bugzilla.mozilla.org/show_bug.cgi?id=2072681
    - http://bugzilla.mozilla.org/show_bug.cgi?id=2027951
    - https://bugzilla.mozilla.org/show_bug.cgi?id=1826134
  - WebGL Dev List — dynamic buffer update & orphaning semantics: https://groups.google.com/g/webgl-dev-list/c/vMNXSNRAg8M
- **Pointer Events, Input Latency & Mobile Touch**
  - W3C — *Pointer Events Level 3* & Implicit Release of Pointer Capture: https://www.w3.org/TR/pointerevents3/#implicit-release-of-pointer-capture
  - Chrome Developers — *Aligning Input Events*: https://developer.chrome.com/blog/aligning-input-events
  - Nolan Lawson — *Browsers, Input Events, and Frame Throttling*: https://nolanlawson.com/2019/08/14/browsers-input-events-and-frame-throttling
  - Chromium Blink — *Pointer Interaction State Machine*: https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/core/timing/Pointer_interaction_state_machine.md
  - MDN — CSS `touch-action`: https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/touch-action
  - Rasmus Andersson — *Pointer Latency Measurement*: https://rsms.me/projects/pointer-latency
- **Web Audio, User Activation & iOS Web Apps**
  - MDN — *Web Audio API Best Practices*: https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API/Best_practices
  - WHATWG HTML Standard — *Tracking User Activation*: https://html.spec.whatwg.org/multipage/interaction.html#tracking-user-activation
  - WebKit Blog — *WebKit Features in Safari 26.0 (Standalone Web Apps on iOS and iPadOS)*: https://webkit.org/blog/17333/webkit-features-in-safari-26-0/#every-site-can-be-a-web-app-on-ios-and-ipados
  - WebKit Bugzilla #222731 — Safari WebAudio/Media lifecycle: https://www2.webkit.org/show_bug.cgi?id=222731
