# 04 — Execution Plan of Attack to TestFlight

This plan takes `turtle-tunnel` from its current TypeScript/WebGL2 web codebase (`ea67753`) to a **polished, native 120 Hz Metal iOS + iPhone Duo build live on TestFlight (Internal + External Beta)**.

---

## High-Level Architecture & Repo Layout

Keep the native iOS app cleanly co-located inside this repository under `ios/` so shared assets (`public/seeds.json`), parity vectors, and web/iOS versions evolve together:

```text
turtle-tunnel/
├── src/                         # Existing TypeScript/WebGL2 web app (unchanged)
├── public/seeds.json            # Single source of truth for verified seed bank
├── scripts/
│   ├── verify-seeds.ts          # Existing Node verifier
│   └── export-parity-vectors.ts # NEW: Generates JSON golden traces for Swift XCTest
├── docs/ios-port/               # This research collection & execution plan
└── ios/
    ├── project.yml              # XcodeGen spec (clean, git-friendly project generation)
    ├── TerrapinCore/            # Swift Package: pure sim, PRNG, palettes, types, solver
    ├── TerrapinRender/          # Metal renderer, Shaders.metal, CoreText+vImage glyph atlas, SceneDraw
    ├── TerrapinAudio/           # AVAudioEngine DSP synth + CoreHaptics engine
    ├── TerrapinApp/             # SwiftUI/UIKit app, DuoCabinetContainer, TouchController, GameKit, Leaderboard
    ├── TerrapinTests/           # Determinism parity tests, touch kinematics tests, layout math tests
    └── TerrapinUITests/         # Automated pose-walk & screenshot capture across Simulator matrix
```

---

## Phase 0 — Prerequisites, Locked Decisions & Project Scaffold (Day 1–2)

### Locked Product Decisions (Confirmed Nov 30, 2026)
1. **Signing Account & Bundle ID:** Publish under **Tiny Anvil, LLC (`T4GBHCYB7P`)** — recommended Bundle ID `com.tinyanvil.terrapintunnel` (verify/provision Tiny Anvil Apple Distribution cert + App Store Connect API key).
2. **Universal iPhone + iPad Scope:** **Yes — Universal (`TARGETED_DEVICE_FAMILY = 1,2`)** from Day 1, sharing the iPhone Duo `regular × regular` inner-display cabinet engine across iPad mini, Air, and Pro (including Stage Manager, Split View, and hardware keyboard).
3. **Leaderboard Policy:** **Dual-write** — keep the shared cross-platform Cloudflare global top-10 (`https://terrapin.tyler.link/api/scores`) **AND** add native Apple **Game Center (`GameKit`)** leaderboards & achievements (human runs only; offline queue when disconnected).

### Concrete Deliverables
- [ ] Create `ios/` structure via XcodeGen (`project.yml`) or SwiftPM + Xcode Universal app target (`TARGETED_DEVICE_FAMILY = 1,2`, `DEVELOPMENT_TEAM = T4GBHCYB7P`, `PRODUCT_BUNDLE_IDENTIFIER = com.tinyanvil.terrapintunnel`) targeting **iOS 17.0+** compiled with **Xcode 27.2 / iOS 27.2 SDK / Swift 6.4**.
- [ ] Enable **Game Center** capability on the App ID & entitlements.
- [ ] Configure `Info.plist`: `CADisableMinimumFrameDurationOnPhone = true`, `CADisableMinimumFrameDuration = true`, `ITSAppUsesNonExemptEncryption = false`, all orientations enabled, status bar hidden in gameplay.
- [ ] Add valid `PrivacyInfo.xcprivacy` (`CA92.1` UserDefaults, `35F9.1` system uptime if used).
- [ ] Bundle `public/seeds.json` into the app target (so all 14 verified seeds work 100% offline).
- [ ] Write `scripts/export-parity-vectors.ts` to emit deterministic JSON checkpoints (initial state, tick 300, tick 1200, tick 3600, Summit Clear) for 5 verified seeds (`TERRAPIN-07`, `04`, `08`, `15`, `35`).
- [ ] Create the Tiny Anvil, LLC App Store Connect app record, Game Center leaderboards/achievements, App Store Connect API key, and Internal TestFlight group.

**Gate 0:** `xcodebuild test` runs cleanly on `iPhone Duo (iOS 27.2)` simulator.

---

## Phase 1 — Core Simulation, Determinism Parity & Metal CRT Engine (Days 3–8)

### 1A. `TerrapinCore` (Pure Deterministic Simulation)
- [ ] Port `src/types.ts` → `Types.swift` and `src/palettes.ts` → `Palettes.swift`.
- [ ] Port `hashSeed` (FNV-1a), `createRng` (Mulberry32), geometry helpers (`getSweepLaserSegment`, `segmentEllipseDistSq`, `isLaserActive`), and `TerrapinSim` (`src/game-core.ts`) → `TerrapinSim.swift`.
- [ ] Port `src/solver.ts` (`SkilledSolver` + `HumanAutopilot`) → `Solver.swift`.
- [ ] Run `TerrapinParityTests`: verify **exact bit-for-bit PRNG output** and **< 1e-9 state parity** against Node's `export-parity-vectors.ts` across all 5 golden seeds + full Summit Clear (10,500m) on all 14 seeds in `public/seeds.json`.

### 1B. `TerrapinRender` (120 Hz Metal Instanced ASCII + GPU CRT)
- [ ] Build `GlyphAtlasMetal.swift`: rasterize the 16×6 printable ASCII table (`32..127`) using `CoreText` (`SF Mono Bold`) into a 3-channel `MTLTexture` (`R` = crisp core, `G` = 7px Gaussian halo, `B` = 14px wide bloom via `MPSImageGaussianBlur` or `vImageConvolve`), cached per `(cellW, cellH, scale)` with DPR-scaled blur radii and debounced rebuild on resize.
- [ ] Port GLSL shaders (`GLYPH_VS/FS`, `LINE_VS/FS`, `CRT_VS/FS`) → `Shaders.metal`:
  - Tight glow-0 quads (eliminating 9× overdraw on walls/dust/HUD).
  - Dynamic instance/line buffer growth (no silent drops at high density).
  - Single-pass fullscreen-triangle CRT shader (4-tap halation, coprime scanlines, 3px RGB aperture grille disabled on P31/P39, rolling refresh beam disabled under Reduce Motion, hinge-reactive glass specular reflection, radial vignette).
  - Optional XDR OLED EDR headroom boost (`1.2×` on bright laser/turbo/phosphor cores).
- [ ] Port `src/scene-draw.ts` → `SceneDraw.swift` driving `MetalDrawSink`.
- [ ] Host inside a persistent `MTKView` (`preferredFramesPerSecond = 120`, `CADisplayLink` bound to the active `UIWindowScene`, triple-buffered instance rings for zero CPU/GPU stalls).

**Gate 1:** Live attract mode + `AI: ON` autopilot renders all 9 biomes + Solar Corona + Free Sky / Deep Space smoothly in Metal on Simulator and real iPhone at locked 60/120 Hz with **zero simulation divergence** from web.

---

## Phase 2 — Native Touch Kinematics, Procedural Audio & Core Haptics (Days 9–12)

### 2A. Native Unified Multi-Touch Engine (`TouchController.swift`)
- [ ] Build a custom `UIView` / `UIGestureRecognizer` touch surface covering the CRT, Thumb Deck, and Landscape/Duo control rails, consuming **`event.coalescedTouches(for:)`** for sub-frame precision.
- [ ] Port both web steering modes faithfully:
  - **`STEER: REL` (default):** Locked-anchor 1:1 relative drag (`0.85x–1.5x` sensitivity presets, zero acceleration inertia, persistent grab offset, pixel-1 playfield-edge reversal, environmental wind/current drift carried into anchor, seamless multi-touch two-thumb relay on lift, anti-accidental-restart 450ms cooldown after crash).
  - **`STEER: OFFSET`:** Offset-follow tracking above fingertip on canvas with automatic locked-relative fallback when dragging inside the Thumb Deck or Duo Tabletop/Book control pane.
- [ ] Set `preferredScreenEdgesDeferringSystemGestures = .all` during `PLAYING` / `FREE_SKY`.
- [ ] Support **Apple Pencil (USB-C)** on iPhone Duo & iPad automatically via `UITouch`.

### 2B. Procedural Synth (`AVAudioEngine`) & Tactile Feedback (`CoreHaptics`)
- [ ] Port `src/audio.ts` → `SynthEngine.swift` using `AVAudioEngine` + a single lock-free `AVAudioSourceNode` render callback (polyphonic voice pool: square, triangle, sawtooth, sine oscillators with pitch/gain envelopes + 1-pole lowpass filtered white-noise bursts + 16-step chiptune bassline & Free Sky ambient chord sequencer).
- [ ] Configure `AVAudioSession` (`.ambient` by default so silent switch works and background music keeps playing; handle `.interruptionNotification` and `.routeChangeNotification` cleanly).
- [ ] Build `HapticsEngine.swift` on `CHHapticEngine` + `UIImpactFeedbackGenerator`:
  - Distinct AHAP/transient haptic patterns for `star`, `gem`, `relic`, `nearMiss`, `powerup`, `missileLock`, `missileBait`, `missileKill`, `shieldBreak`, `zoneUp`, `summitClear`, `crash`, and tactile mechanical clicks for cabinet switches.
  - Respect user toggle (`HAPTICS: ON/OFF` in `SYS` menu) and graceful fallback on iPads without Taptic Engine.

**Gate 2:** Playable end-to-end manual run on physical iPhone with locked 120 Hz, responsive 1:1 relative drag, authentic chiptune audio, and crisp Core Haptics.

---

## Phase 3 — Bespoke iPhone Duo Multi-Pose Cabinet & Wide Device Polish (Days 13–17)

### 3A. iPhone Duo First-Class Architecture (`#available(iOS 27.1, *)`)
- [ ] Build `DuoCabinetContainer` using **`UIArrangementViewController` / SwiftUI `ArrangementView`** + **`UIView.reservedRegions(kind:options:)`** + **`UIHingeInteraction` / `.onHingeChange`**:
  - **Single persistent `MetalRenderer` + `TerrapinSim` instance** across every fold, unfold, rotation, and Split View resize — never recreated!
  - **Outer Portrait (`466 × 678 pt`):** Asymmetric concentric cabinet housing (`ConcentricRectangle` / `UICornerConfiguration`), occlusion-aware top/side quick bar (`||`, `SYS`) avoiding the corner camera, full-width CRT + bottom Thumb Steering Deck.
  - **Outer Landscape (`678 × 466 pt`):** 3-column handheld console (`Left Rail | Full-Height CRT | Right Rail`).
  - **Inner Flat Landscape (`951 × 669 pt`):** Deluxe arcade cabinet — huge full-height CRT + right-hand (or swappable) Cabinet Console (hardware toggle switches, biome progress meter, top-5 leaderboard preview, unobstructed thumb steering deck).
  - **Inner Flat Portrait (`669 × 951 pt`):** Oversized vertical arcade CRT + full-width bottom dual-thumb steering deck + hardware switch bar.
  - **Tabletop / Laptop Pose (active horizontal `.division`):** Pure unobstructed CRT glass in the **upper angled screen**; dedicated full-width **Tactile Trackpad Steering Deck + Mechanical Hardware Switches + Altitude/Combo HUD** in the **lower flat screen** — zero pixels crossing the fold!
  - **Book Pose (active vertical `.division`):** Full-height unobstructed CRT strictly on one side of the crease + live Cabinet Control/Telemetry & Steering Pad on the other side, with one-tap **`L⇄R` Handedness Swap**!
  - **Hinge Effects & Safety:**
    - Use `UIHinge.status` / layout topology change to **auto-pause cleanly** whenever the player folds/unfolds mid-flight (never dying to a hinge transition!).
    - Subtly shift the CRT shader's diagonal glass specular reflection based on `UIHinge.angle` when partially open!
- [ ] Verify zero hardcoded screen sizes or `.pad` idiom checks anywhere in layout code.

### 3B. Native iOS Craft & Ecosystem Integrations
- [ ] **Dual Leaderboards:**
  - Wire `LeaderboardService` to `https://terrapin.tyler.link/api/scores` (with native ASCII-styled 3-letter initials sheet + offline retry queue).
  - Add **Apple GameKit (`GameCenterService`)**: Classic High Score leaderboard, Summit Clears leaderboard, and 6–8 iconic achievements (*First Breach*, *Matador Ace* — 5 missile kills in one run, *Purist* — Summit Clear without auto-play, *Chrono Master*, *P31 Purist*, etc.).
- [ ] **Controllers & Keyboards:**
  - `GCController` support (MFi, DualSense, Xbox, Backbone) with live connect/disconnect notifications and seamless handoff to touch.
  - Hardware keyboard (`UIKeyCommand` / `pressesBegan` for `WASD`/Arrows/`Space`/`P`/`N`/`B`/`C`/`M`/`V`) for iPad & Mac iPhone Mirroring.
- [ ] **Native UI & Accessibility:**
  - Native CRT-themed `SYS` menu (Seed picker with verified stats from `seeds.json`, Phosphor `RGB`/`P31`/`AMBER`, `SFX`, `HAPTICS`, `SCAN`, `STEER`, `SENS`, `GUIDE`, `AI`, `L⇄R` Duo side swap, Game Center button).
  - Honor `UIAccessibility.isReduceMotionEnabled` (disables CRT rolling scan bar, boot flash, and reduces screen shake).
  - App Icon (`1024×1024` + dark/tinted Liquid Glass variants) + seamless dark CRT Launch Screen.

**Gate 3:** Interactive walk through ALL 7 iPhone Duo poses in Xcode 27.2 **Device Hub** + SE / Mini / 18 Pro / 18 Pro Max / iPad Air / iPad Pro Simulators with zero clipped chrome, zero crease crossings, and zero simulation resets.

---

## Phase 4 — Automated QA, Real-Device Profiling & Performance Sign-Off (Days 18–20)

- [ ] **Automated Simulator Matrix (`TerrapinUITests`):**
  - Scripted launch + attract + gameplay + pause + `SYS` menu + screenshot verification across:
    1. `iPhone Duo` (Outer Portrait, Outer Landscape, Inner Flat Landscape, Inner Flat Portrait, Tabletop Fold, Book Fold, Split View)
    2. `iPhone SE (3rd gen)` (tightest 667 pt viewport)
    3. `iPhone 18 Pro` (Dynamic Island medium — required App Store slot)
    4. `iPhone 18 Pro Max` (large Dynamic Island)
    5. `iPad Pro 13-inch (M5)` (Universal iPad slot)
- [ ] **Real-Device Performance & Thermal Gate (Metal HUD + Instruments):**
  - Run uninterrupted Zone 1 → Zone 3+ (`[T]` Turbo) + 5-minute sustained session on physical iPhone(s) (including oldest available test phone + 120 Hz ProMotion device).
  - Targets:
    - **120 Hz ProMotion devices:** `p95 frame time <= 8.5 ms`, `0` hitch frames `> 16.7 ms`.
    - **60 Hz devices (SE / base):** `p95 frame time <= 16.7 ms`, `0` slow frames `> 20 ms`.
    - **Memory footprint:** `< 65 MB` steady state, zero leaks across 20 consecutive resize/fold/restart cycles.
    - **Thermal state:** stays `.nominal` / `.fair` over 5 minutes; add automatic CRT post-pass shedding if `ProcessInfo.thermalState == .serious` or rolling frame time misses budget.
- [ ] **Edge-Case Stress Tests:**
  - Incoming call / Control Center swipe / lock screen / background 10 minutes → resume cleanly paused with audio & Metal context intact.
  - Airplane mode → all 14 seeds playable, local scores saved, zero error dialogs.
  - Silent switch toggled mid-flight → audio mutes/resumes cleanly.

**Gate 4:** Zero crashes, zero memory leaks, performance targets met across matrix, all unit + parity + UI tests green.

---

## Phase 5 — TestFlight Internal Beta → External Beta Rollout (Days 21–24)

### 5A. Internal TestFlight (Immediate Dogfooding)
- [ ] Run Release archive + upload via `xcodebuild archive` & `xcodebuild -exportArchive` (using App Store Connect API key).
- [ ] Verify build passes App Store Connect automated validation (iOS 27.2 SDK stamp, `PrivacyInfo.xcprivacy`, `ITSAppUsesNonExemptEncryption`, icons).
- [ ] Distribute to **Internal Testers** group and install via TestFlight `4.4.1+` on personal devices (including real iPhone Duo if on hand!).
- [ ] Validate real-hardware ProMotion 120 Hz, Core Haptics tuning, outer/inner display switching, and tabletop/book ergonomics.

### 5B. External TestFlight Beta (Playtesters & Duo Community)
- [ ] Finalize Beta App Information in App Store Connect:
  - Beta App Description, Feedback Email, Privacy Policy URL (`https://terrapin.tyler.link/privacy`), "What to Test" guide.
  - Upload opaque PNG screenshots for iPhone Dynamic Island (Medium), **iPhone Duo Outer (`1398×2034`) & Inner (`2853×2007`)**, and iPad 13".
- [ ] Add lightweight 3-letter profanity filter to `functions/api/scores.ts` (prevents UGC review friction).
- [ ] Submit first build to **External Beta App Review** (allow 24–48 hours).
- [ ] Once approved, enable **Public TestFlight Link** (or invite playtester group) and triage TestFlight screenshot/crash feedback for Beta v1.0.x iterations → App Store Release + "Optimized for iPhone Duo" Featuring Nomination!

---

## Effort Summary & Critical Path

| Phase | Focus | Estimated Effort | Key Deliverable |
| --- | --- | --- | --- |
| **Phase 0** | Setup, ASC config, parity harness | 1–2 days | Building Xcode 27.2 project + Node golden vectors |
| **Phase 1** | `TerrapinCore` + `TerrapinRender` (Metal 120 Hz) | 5–6 days | Bit-for-bit verified sim + Metal CRT rendering |
| **Phase 2** | Native Touch + `AVAudioEngine` + `CoreHaptics` | 3–4 days | Playable native arcade feel on device |
| **Phase 3** | iPhone Duo 7-Pose Cabinet + GameKit + Controllers | 4–5 days | Signature Duo Tabletop/Book/Outer/Inner modes |
| **Phase 4** | Matrix QA, Device Hub, Metal Profiling | 2–3 days | Zero-crash, 120 Hz verified Release candidate |
| **Phase 5** | Internal + External TestFlight Release | 2–4 days (incl. Beta Review) | Live TestFlight build ready for testers |
| **Total** | **End-to-End to External TestFlight** | **~17–24 days (~75–115 hrs)** | **First-class native iOS & iPhone Duo game** |
