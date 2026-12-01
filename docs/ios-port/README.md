# Terrapin Tunnel — Native iOS & iPhone Duo Port Research Collection

**Objective:** Convert Terrapin Tunnel (`turtle-tunnel`) from a zero-dependency TypeScript/WebGL2 web arcade game into a first-class native iOS application supporting a wide range of iPhones and iPads, with signature, purpose-built craftsmanship for **iPhone Duo** across every display and folded pose, culminating in an **Internal + External TestFlight release**.

- **Prepared:** November 30, 2026
- **Target SDK / Toolchain:** Xcode 27.2 (`27B52`), iOS 27.2 SDK, Swift 6.4 (already installed locally)
- **Deployment Target:** iOS 17.0+ Universal (**iPhone + iPad**, `TARGETED_DEVICE_FAMILY = 1,2`), with `#available(iOS 27.1, *)` progressive enhancement for iPhone Duo fold/hinge/arrangement APIs
- **Publishing Team:** Tiny Anvil, LLC (`T4GBHCYB7P`)
- **Leaderboards:** Dual-write — shared cross-platform `https://terrapin.tyler.link/api/scores` + native Apple Game Center (`GameKit`)

---

## Executive Answer: What Would It Take?

Terrapin Tunnel is unusually well-positioned for a **true native Swift + Metal port** rather than a WebView wrapper:

1. **Compact, zero-dependency codebase (`10,111 LOC` TypeScript across 11 files):**
   - `src/game-core.ts` (`2,144 LOC`) is pure deterministic math + Mulberry32 PRNG with zero DOM dependencies.
   - `src/scene-draw.ts` (`1,205 LOC`) already extracts the entire scene into an 8-method `SceneDrawSink` draw-list contract.
   - `src/webgl-renderer.ts` (`1,030 LOC`) already uses a 16×6 3-channel glyph atlas, instanced quads, and ~197 lines of GLSL that map 1:1 to Metal Shading Language (`.metal`).
   - `src/audio.ts` (`226 LOC`) is a 2-oscillator + filtered white-noise procedural synth trivial to rewrite on `AVAudioEngine` + `AVAudioSourceNode`.
2. **Why Native Swift + Metal beats WKWebView/Capacitor decisively here:**
   - **120 Hz ProMotion unlocked:** Apple caps `requestAnimationFrame()` inside `WKWebView` at **60 Hz by design** (WebKit Bug #294338, still enforced on iOS 26/27). Only native Metal (`MTKView` / `CADisplayLink` + `CADisableMinimumFrameDurationOnPhone`) unlocks locked **120 Hz** gameplay on iPhone Duo's inner & outer ProMotion OLED panels and iPhone 13–18 Pro / iPad Pro.
   - **Real iPhone Duo fold/pose APIs:** Safari 27.1 / WebKit only ships `Device Posture API` and `Viewport Segments API` behind developer feature flags (off for users). Only native UIKit/SwiftUI built with the **iOS 27.1+ SDK** receives `ReservedRegion.Kind.division`, `ArrangementView` / `UIArrangementViewController`, `UIHingeInteraction` / `.onHingeChange`, and `ConcentricRectangle` / `UICornerConfiguration`.
   - **Native arcade feel & App Review safety:** Native gives us `CoreHaptics` (`navigator.vibrate()` does not exist on iOS), `AVAudioSession` mute-switch/interruption hygiene, `GCController` (MFi / Backbone / DualSense / Xbox), `GameKit` (Game Center leaderboards + achievements alongside `terrapin.tyler.link/api/scores`), and **zero App Store Review Guideline 4.2 web-wrapper rejection risk**.
3. **Estimated Effort to TestFlight:**
   - **Focused solo/agent-assisted sprint:** ~**2.5–4 weeks** (or ~75–115 focused engineering hours) to reach a polished **External TestFlight Beta** with bit-for-bit deterministic simulation parity verified against `public/seeds.json`, locked 120 Hz Metal rendering, full iPhone Duo multi-pose cabinet layouts (Outer, Inner Flat, Tabletop/Laptop Fold, Book Fold, Split View), Core Haptics, AVAudioEngine synth, GameKit + Cloudflare leaderboard sync, and external controller support.
   - *(Note: A quick `WKWebView` shell could reach Internal TestFlight in ~3–5 days, but would sacrifice 120 Hz, fail native Duo fold layouts without a custom Swift bridge anyway, lack true native feel, and carry Guideline 4.2 rejection risk for external beta/App Store. See [02-architecture-options-and-port-audit.md](./02-architecture-options-and-port-audit.md).)*

---

## Local Environment Readiness (Verified Nov 30, 2026)

| Component | Local Machine Status | Notes |
| --- | --- | --- |
| **macOS** | `27.2.1` (`26B131`) | Exceeds Xcode 27.2 minimum (`macOS 26.6+`) |
| **Xcode** | `Xcode 27.2` (`27B52`) | Official App Store Connect & TestFlight supported since Oct 30, 2026 |
| **iOS SDK** | `iPhoneOS27.2.sdk` | Includes full `UIViewReservedRegion`, `UIHingeInteraction`, `UIArrangementViewController`, `UICornerConfiguration` headers |
| **Simulators** | `iPhone Duo` (`iOS 27.2 - 24B91016s`), `iOS 27.2`, `iOS 27.0`, `iOS 26.5` | Both `iPhone Duo` and full iPhone SE → 18 Pro Max + iPad runtimes installed |
| **Signing Identities** | `Developer ID Application: Tiny Anvil, LLC (T4GBHCYB7P)` + `Apple Development: Tyler van der Hoeven (SP3LQYW64L)` | Publishing under **Tiny Anvil, LLC (`T4GBHCYB7P`)**; confirm/provision an Apple Distribution cert & App Store Connect API key under Tiny Anvil, LLC for TestFlight upload |

---

## Research Collection Index

| Document | Focus |
| --- | --- |
| **[01-iphone-duo-platform-dossier.md](./01-iphone-duo-platform-dossier.md)** | Hardware & display specs (points, panel pixels, rendered pixels, safe areas, 84pt side rail, asymmetric 59pt corners), verified iOS 27.2 SDK APIs, wide iOS device matrix, and Terrapin Tunnel's exact layout spec for all 7 iPhone Duo poses. |
| **[02-architecture-options-and-port-audit.md](./02-architecture-options-and-port-audit.md)** | Native Swift+Metal vs WKWebView/Capacitor vs Hybrid JSCore+Metal tradeoff matrix; file-by-file porting audit of all `src/` modules; GLSL→Metal, WebAudio→AVAudioEngine, and cross-language determinism verification design. |
| **[03-testflight-compliance-and-release.md](./03-testflight-compliance-and-release.md)** | 2026/2027 Xcode 27 SDK & April 2027 deadlines, mandatory iPhone Duo screenshot sizes & "Made for iPhone Duo" badge, Guideline 4.2/4.3/4.7 compliance, `PrivacyInfo.xcprivacy`, export compliance, and automated TestFlight upload pipeline. |
| **[04-execution-plan.md](./04-execution-plan.md)** | 6-phase execution plan of attack (Phases 0–5) from repository/Xcode project bootstrap to TestFlight Internal & External Beta, with concrete deliverables, acceptance gates, risk mitigations, and verification matrices. |
| **[05-sources-and-raw-evidence.md](./05-sources-and-raw-evidence.md)** | Full bibliography of Apple Developer Docs, Tech Talks, verified SDK header paths, WebKit engineering posts, developer measurements, and local Parallel search JSON artifacts. |
| **[06-device-perf-baseline.md](./06-device-perf-baseline.md)** | Real physical iPad (A16) `xctrace` Release baseline (`0.60 ms/frame`, 3.6% E-core, 0 hang risks, 0 GPU `IOFence` events), 5-agent performance review consensus (Fable, Astra, Neon, Opus, Sonnet), and verify-first watch list for iPhone/ProMotion hardware. |
