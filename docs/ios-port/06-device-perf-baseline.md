# Terrapin Tunnel — Native iOS/iPadOS Device Performance Baseline & 5-Agent Audit

- **Recorded:** December 1, 2026
- **Branch / Commit Audited:** `feat/ios-native-app` @ `f3da08d` (post-`MTKView.draw()` `IOFence` fix, new 1024×1024 ASCII CRT AppIcon, 60/120 Hz cadence lattice pin)
- **Physical Reference Devices:**
  - **iPad (A16)** (`iPad15,7`), iPadOS 27.2.1 (`24B156`), `1640×2360` @2x native (`60 Hz`), `Release` (`arm64-apple-ios17.0`, `-O -wmo`, 0 warnings)
  - **iPhone 17e** (`iPhone18,5`, A19, Taptic Engine / CoreHaptics active), `1170×2532` @3x native (`60 Hz`), `Release` (`arm64-apple-ios17.0`, `-O -wmo`, 0 warnings)
- **Review Panel:** Fable (frame pacing & 120 Hz), Astra (Metal GPU & shaders), Neon (`SceneDraw` & frame prep), Opus (`TerrapinSim` & `Solver`), Sonnet (audio DSP, haptics, input & idle power)

---

## 1. Measured Physical Device Baselines (`Release`, `-autoplay -perfHud`)

Captured via live Release soaks + 8-second `xcrun xctrace record --template 'Time Profiler'` traces (cold launch through sustained `HumanAutopilot` flight):

| Metric | iPad (A16, `1640×2360`) | iPhone 17e (`1170×2532`, CoreHaptics ON) |
| --- | --- | --- |
| **Frame pacing** | Locked **60.0 FPS**, `16.7/16.7 ms`, **`S20: 0`** (`0m → 169m`, `52×` combo) | Locked **60.0 FPS**, `16.7/16.7 ms`, **`S20: 0`** (`0m → 123m`, `28×` combo) |
| **Metal GPU `IOFence` / reset events** | **0** (`delta = 0`) | **0** (`delta = 0`) |
| **Hang Risks (`xctrace` `hang-risks`)** | **0** | **0** |
| **Cold startup CPU (`0.0–1.5s`, incl. dyld + 94-glyph bake)** | **137 ms** | **38 ms** |
| **Steady flight Main-Thread CPU (`1.5–8.0s`, ~390 frames)** | **234 ms** = **3.60%** of 1 core (**0.60 ms/frame**) | **336 ms** = **5.17%** of 1 core (**0.86 ms/frame**, incl. live CoreHaptics) |
| **Main-Thread Core Scheduling (steady flight)** | **100% Efficiency Cores** (0 P-core wakeups) | **84.5% E-Cores** (`284 ms` E / `52 ms` P) |
| **All-threads CPU (8.0s total incl. startup)** | **8.10%** of 1 core (`649 ms`) | **8.82%** of 1 core (`706 ms`) |
| **GPU Draw Calls / Instances per frame** | **3–5 draw calls**, `1,230–1,350` instances | **3–5 draw calls**, `1,250–1,279` instances |

### Why Perf HUD `RN` Reads `~5.3 ms`
`GameCoordinator` measures `RN` around the entire `renderer.render(frame:in:)` call (`frameSemaphore.wait()` + `view.currentDrawable` / `CAMetalLayer.nextDrawable` blocking vsync wait + `SceneDraw` + Metal encoding) and reports the **p95 tail** (`index 57/60`), while the main thread stays parked on an E-core. The `xctrace` trace proves active main-thread CPU is only **`0.60 ms/frame`** (~7.2% of an 8.33 ms 120 Hz ProMotion budget; lower still without `HumanAutopilot`).

### Critical Hardware Invariant (Never Regress)
`CADisplayLink` **must** trigger frames via `mtkView.draw()` → `MTKViewDelegate.draw(in:)` (with `autoreleasepool` inside `MetalRenderer.render(frame:in:)`). Calling `view.currentDrawable` outside `MTKView.draw()` while `isPaused = true` never clears `MTKView._currentDrawable`, causing every frame to re-present the same `IOSurface` until Apple Silicon's GPU watchdog resets the device (`gpuEvent`, `"restart_reason_desc": "blocked by IOFence"`, `iofence_num_iosurfaces: 1`). Protected by `RenderTests.testManualMTKViewDrawAcquiresFreshDrawablePerFrameAndRoutesThroughDelegate`.

---

## 2. Five-Agent Audit Summary (Unanimous: 0 Obvious Sustained-Flight Wins)

| Reviewer | Audited Surface | Empirical / Static Evidence | Verdict |
| --- | --- | --- | --- |
| **Opus** | `TerrapinSim`, `Solver`, `PRNG`, `Geometry` | Standalone `-O -wmo` benchmark across 3 × 14,400-tick summit runs (M4 Max): `TerrapinSim.step` **0.4 µs mean / 1.2 µs p99** (<2 µs on A16); `HumanAutopilot.decide` **19–22 µs mean / 356 µs p99** (<0.8 ms on A16, AI:ON only). | **0 obvious wins — skip** |
| **Astra** | `Shaders.metal`, `MetalRenderer`, `GlyphAtlasMetal` | TBDR load/store actions optimal (`.clear/.store` on scene RT required for 5-tap CRT halation; `.dontCare/.store` on opaque drawable); single linear RGB atlas sample; tight quads for zero-glow walls; 0 buffer growth flushes. | **0 obvious flight wins — skip** |
| **Neon** | `SceneDraw`, `RenderContracts`, coordinator frame prep | ~**0.1–0.2 ms/frame** CPU, 3–5 draw calls, 0 steady-state heap allocations, in-place swap-remove FX arrays, 20-byte stack integer formatting, O(1) row lookups. | **0 obvious wins — skip** |
| **Sonnet** | `SynthDSP`, `AudioEngine`, `HapticsEngine`, touch/gamepad/SwiftUI | Compiled `-O` `SynthDSP` benchmark (240 frames @ 48 kHz): **2.95 µs idle (0.06% core)**, **5.4 µs @ 4 voices (0.11%)**, **15 µs @ 14 voices + limiter (0.30%)**. Touch coalescing, gamepad, and discrete `chrome` publishing are clean. | **0 hot-path wins — skip** |
| **Fable** | Frame pacing, main-thread blocking, 120 Hz readiness | `CADisplayLink` + `mtkView.draw()` + 15 Hz idle step-down + fixed 60 Hz sim with interpolation are structurally sound; correctly predicted `RN: 5.3 ms` was `nextDrawable` wait + E-core scheduling. | **0 obvious A16 wins — skip** |

---

## 3. Verify-First Watch List (Defer Until Measured on Target Hardware)

Do **not** implement these speculatively; each needs its specific hardware trace first:

1. **iPhone-only CoreHaptics idle restart (`HapticsEngine.swift:118`)** *(Fable + Sonnet)* — `isAutoShutdownEnabled = true` means the first cue after an idle stretch calls synchronous `try existing.start()` on the main thread inside `handleDisplayLink` (no-op on iPad where `supportsHaptics == false`). **Test on physical iPhone** with Time Profiler / Hitches after a 2+ minute quiet stretch; switch to async `start(completionHandler:)` only if blocks exceed ~2 ms.
2. **120 Hz ProMotion GPU & rounded-clip check (`Shaders.metal:174`, `CabinetViewController.swift:313-314`)** *(Astra + Fable + Sonnet)* — At 120 Hz, `crt_fragment`'s 5-tap halation pass plus `crtScreenView.clipsToBounds` (`cornerRadius = 8`) over `MTKView` are unmeasured on 120 Hz hardware. **Test on ProMotion iPhone/iPad Pro** with Metal System Trace (`presentedTime` deltas) and Core Animation "Color Offscreen-Rendered" before changing shaders or corner clipping.
3. **SFX-ON idle audio IO & first mid-flight SFX enable (`AudioEngine.swift:675, 946`)** *(Sonnet)* — With SFX ON while parked on PAUSE/GAMEOVER, `AVAudioEngine` keeps 5 ms IO callbacks awake (~1–2% core + audio wakeups) while the display link idles at 15 Hz; and cold `buildAudioGraphLocked()` runs synchronously on first SFX toggle (invisible from Attract/SYS, one-time hitch only if toggled mid-flight). **Test on device** with Xcode Energy Gauge (5 min idle PAUSE w/ SFX ON) and mid-flight SFX toggle `dtMax` before changing.
4. **Synchronous 94-glyph atlas rebuild on resize/rotation (`GlyphAtlasMetal.swift:281`)** *(Astra)* — Zero cost in sustained flight; only worth moving off the draw call if Animation Hitches flags dropped frames during interactive iPad Split View resizing.
