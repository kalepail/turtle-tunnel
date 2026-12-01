# 01 — iPhone Duo Platform Dossier & Wide iOS Device Matrix

This dossier synthesizes Apple's official September–November 2026 documentation, verified local `iPhoneOS27.2.sdk` headers, and measured simulator geometry for **iPhone Duo** alongside the full iPhone/iPad device matrix.

---

## 1. iPhone Duo Hardware & Display Geometry

iPhone Duo (introduced Sept 9, 2026; shipped Oct 23, 2026 on iOS 27.1+) is a dual-display book-style foldable iPhone with an **outer 5.4" cover OLED** and an **inner 7.6" folding OLED** ([Apple iPhone Duo Tech Specs](https://www.apple.com/iphone-duo/specs), [Apple Support HT148588](https://support.apple.com/en-us/148588)).

### Verified Display Specs

| Property | Outer (Cover) Display | Inner (Folding) Display | iPhone 18 Pro (Reference) |
| --- | --- | --- | --- |
| **Diagonal** | 5.4 in OLED | 7.6 in folding OLED (nano-texture, wide-angle) | 6.3 in OLED |
| **Physical Panel Pixels** | `1398 × 2034` px (460 ppi) | `1878 × 2670` px (430 ppi) | `1206 × 2622` px (460 ppi) |
| **App Render Surface (`@3x`)** | `1398 × 2034` px (1:1) | `2007 × 2853` px (downsampled to panel) | `1206 × 2622` px |
| **Logical Points (`@3x`)** | `466 × 678` pt (portrait) / `678 × 466` pt (landscape) | `951 × 669` pt (landscape) / `669 × 951` pt (portrait) | `402 × 874` pt |
| **Aspect Ratio (long / short)** | **1.45 : 1** (wide passport cover) | **1.42 : 1** (near-square tablet) | **2.17 : 1** (tall 19.5:9) |
| **Corner Geometry** | **Asymmetric:** square on left (hinge) edge, `59 pt` radius on right edge | Symmetric `59 pt` corners | Symmetric `~55–62 pt` corners |
| **Refresh Rate / Color** | ProMotion 1–120 Hz, HDR (1600/3000 nits), P3 | ProMotion 1–120 Hz, HDR (1600/3000 nits), P3 | ProMotion 1–120 Hz, HDR, P3 |
| **Front Camera / Occlusion** | Corner camera aligned with side rail — **always visible & always an occlusion** | Under-display camera — **hidden & inactive unless camera is open** | Dynamic Island (always occluded) |
| **Fold Region** | None | `ReservedRegion.Kind.division` — **active only when partially folded; zero width when flat** | None |
| **Apple Pencil** | Supported (USB-C) | Supported (USB-C) | Not supported |
| **Physical Dimensions** | Closed: `84.1 × 117.8 × 11.3 mm` (254 g) | Open: `164.6 × 117.8 × 5.2 mm` (254 g) | — |

*(Sources: [Apple Tech Specs](https://support.apple.com/en-us/148588), [iPhone Duo Screen Size Reference](https://iphoneduosupport.com/specs), [Randall Torres Simulator Measurements](https://randyventures.com/blog/iphone-duo-screen-sizes-and-layout-notes-for-developers), [App Store Connect Screenshot Specifications](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications).)*

### Critical iPhone Duo Quirks That Break Naive Ports

1. **The SDK Version Gate (Mandatory iOS 27.1+ SDK):**
   - A binary linked against **iOS 26 SDK** runs letterboxed in a tiny phone box on iPhone Duo.
   - A binary linked against **iOS 27.0 SDK** gets a window beside the status rail without full Duo APIs.
   - Only a binary built with the **iOS 27.1+ SDK** (we have **iOS 27.2 SDK** locally) gets full-screen Duo displays, vertical side bars, and `ReservedRegion` / `ArrangementView` / `UIHingeInteraction` reporting ([Prepare Your App for iPhone Duo: Worked Example](https://blakecrosley.com/blog/prepare-your-app-for-iphone-duo)).
2. **84 pt Trailing Side Rail & Zero Top Status Bar Inset:**
   - Because iPhone Duo's outer screen is wide and short (1.45:1), iOS 27 moves the status bar, navigation bar, and toolbars to a **vertical column on the side** (`84 pt` trailing safe-area inset on outer portrait, `0 pt` top inset, `34 pt` bottom home-indicator inset -> `382 × 644 pt` safe content rect!) ([Randall Torres](https://randyventures.com/blog/iphone-duo-screen-sizes-and-layout-notes-for-developers), [HIG: Designing for iPhone Duo](https://developer.apple.com/design/human-interface-guidelines/designing-for-iphone-duo)).
   - For a full-screen game (`prefersStatusBarHidden = true`, `preferredScreenEdgesDeferringSystemGestures = .all`), the game canvas can reclaim full screen width, **except** the outer display's corner camera occlusion (`ReservedRegion.Kind.occlusion`) remains physically present — never put critical HUD text or buttons under it!
3. **`userInterfaceIdiom` Is `.phone` on BOTH Displays:**
   - The 7.6" inner display reports `horizontalSizeClass == .regular` and `verticalSizeClass == .regular`, **while still reporting `UIDevice.current.userInterfaceIdiom == .phone`**. Never gate tablet/wide layouts on `.pad` idiom — gate strictly on **size classes, window bounds, and reserved regions** ([Apple Tech Talk 111461](https://developer.apple.com/videos/play/tech-talks/111461/?time=269)).
4. **Inner Display Ignores `supportedInterfaceOrientations` & Supports Split View:**
   - The outer display respects `supportedInterfaceOrientations`.
   - The inner display **ignores** orientation locks (if you lock portrait, iOS scales/letterboxes your app awkwardly on the inner display, including in Split View multitasking!). Supporting **all orientations + arbitrary Split View resize** keeps the CRT razor-sharp at native pixel density in every state ([Apple Tech Talk 111461](https://developer.apple.com/videos/play/tech-talks/111461?time=22)).
5. **Single `UIWindowScene` Migrates Between Displays:**
   - Opening or closing iPhone Duo moves the **same** `UIWindowScene` across displays rather than restarting your app. Never bind `CADisplayLink` to `UIScreen.main` or recreate the simulation on trait/bounds changes — attach `CADisplayLink` via `windowScene.screen.displayLink(...)` (or `MTKView` tied to the window) and preserve `TerrapinSim` state across every fold ([Apple Tech Talk 111464](https://developer.apple.com/videos/play/tech-talks/111464/?time=240), [Duology duo-games](https://skillsmp.com/ar/creators/kimeur/duology/plugins-duology-features-skills-duo-games)).
6. **Layout vs. Effects API Separation (Apple's Golden Rule):**
   - Use **`ReservedRegion` / `ArrangementView`** for all **layout** decisions around the fold and camera.
   - Use **`UIHingeInteraction` / `.onHingeChange`** strictly for **continuous angle-driven interactions or effects** (e.g., CRT glass reflection parallax or mid-flight auto-pause detection) — never compute fold layout geometry from hinge angles ([Apple Tech Talk 111464](https://developer.apple.com/videos/play/tech-talks/111464/?time=240)).

---

## 2. Verified iOS 27.2 SDK APIs for iPhone Duo

Verified directly against `/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS27.2.sdk/System/Library/Frameworks/UIKit.framework/Headers/`:

| API | Availability | Header / Framework | Role in Terrapin Tunnel |
| --- | --- | --- | --- |
| `UIViewReservedRegion` / `UIView.reservedRegions(kind:options:)` & SwiftUI `GeometryProxy.reservedRegions(kind:options:layoutDirectionBehavior:)` | `iOS 27.1+` | `UIViewReservedRegion.h` / `SwiftUI` | Queries `.divisionRegionKind` (active fold frame + `margins` when partially folded; pass `.includeInactive` to know crease axis even when flat) and `.occlusionRegionKind` (outer corner camera / Dynamic Island). |
| `UIArrangementViewController` / `UISplitArrangement` / `UIOverlayArrangement` & SwiftUI `ArrangementView` | `iOS 27.1+` | `UIArrangementViewController.h`, `UISplitArrangement.h` / `SwiftUI` | First-class dual-pane container (`primary` = CRT viewport, `secondary` = Arcade Control Deck / Telemetry Console) that automatically splits across horizontal or vertical active folds and falls back cleanly when flat or closed. |
| `UIHingeInteraction` / `UIHinge` (`status`: `.unknown`, `.closed`, `.partiallyOpen`, `.fullyOpen`; `angle`: `CGFloat` radians) & SwiftUI `.onHingeChange` | `iOS 27.1+` | `UIHingeInteraction.h`, `UIHinge.h` / `SwiftUI` | Drives (1) graceful auto-pause when the player starts folding/unfolding mid-flight, and (2) subtle dynamic CRT glass specular reflection shift tied to physical tilt/hinge angle! |
| `UICornerConfiguration` / SwiftUI `ConcentricRectangle` | `iOS 26+` (updated `iOS 27.1` for Duo) | `UICornerConfiguration.h` / `SwiftUI` | Matches the outer display's asymmetric square-hinge / 59 pt outer bezel corners automatically so the dark CRT cabinet housing feels machined for the hardware. |
| `CADisableMinimumFrameDurationOnPhone` + `CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)` | `iOS 15+` | `QuartzCore` / `Info.plist` | Unlocks locked 120 Hz ProMotion rendering on iPhone Duo (both displays) and iPhone 13–18 Pro / iPad Pro. |

> **Important Simulator Caveat:** On the Xcode 27.2 iPhone Duo Simulator, `UIScreen.maximumFramesPerSecond` reports `60` Hz — **120 Hz ProMotion pacing and sustained thermal behavior MUST be validated on physical hardware** (or via TestFlight on a real iPhone Pro / iPhone Duo) ([Duology device-facts](https://raw.githubusercontent.com/Kimeur/duology/main/reference/device-facts.md)). Use Xcode's **Device Hub** to interactively test every iPhone Duo pose (closed, flat open, book, tabletop/laptop, tent, rotated, Split View) during development ([Apple HIG](https://developer.apple.com/design/human-interface-guidelines/designing-for-iphone-duo)).

---

## 3. Terrapin Tunnel's 54×38 CRT Geometry & Signature iPhone Duo Pose Designs

Terrapin Tunnel's simulation grid is **`COLS = 54`, `ROWS = 38`** (`3` top HUD rows + `33` play rows + `2` bottom HUD rows). At authentic CRT cell ratio (`0.605` W/H), the playfield aspect ratio is:

$$\frac{54 \times 0.605}{38} = \frac{32.67}{38} \approx 0.860 \text{ (nearly 6:7 classic vertical-ish arcade CRT)}$$

*(On narrow portrait phones `<= 430 pt`, tightening cell ratio to `0.565` yields `0.803`, maximizing glyph legibility without altering simulation coordinates.)*

This `0.86` aspect ratio makes Terrapin Tunnel a **natural showpiece** on iPhone Duo across all **7 poses**:

| # | iPhone Duo Pose | Window Geometry & Active Regions | Terrapin Tunnel Native Cabinet Layout |
| --- | --- | --- | --- |
| **1** | **Outer Display — Portrait (Closed)** | `466 × 678 pt` (`@3x`), asymmetric square-left / 59pt-right corners; corner camera occlusion on trailing edge; `compact W × regular H`. | Edge-to-edge CRT cabinet (`~390–454 pt` wide depending on status/occlusion clearance) sitting cleanly above a `~140–170 pt` unobstructed **Bottom Thumb Steering Deck**, with compact `||` (Pause) and `SYS` buttons tucked safely away from the corner camera occlusion. `ConcentricRectangle` hugs the asymmetric outer bezel! |
| **2** | **Outer Display — Landscape (Closed)** | `678 × 466 pt`, `compact W × compact H`. | **3-Column Handheld Console:** Centered full-height CRT (`~390 × 452 pt`) flanked by balanced left & right `~130 pt` thumb-steering & quick-control rails (`||` / `SYS` / `SEED` on left, dedicated steering pad on right). |
| **3** | **Inner Display — Flat Landscape (Open)** | `951 × 669 pt`, `regular W × regular H`, division inactive (`zero width`), under-display camera hidden. | **Deluxe Tabletop Arcade Cabinet:** Hero full-height CRT glass (`~560 × 650 pt` — huge, razor-sharp 120 Hz phosphor glyphs!) centered or slightly left-weighted, paired with a rich right-hand (or dual-flanking) **Cabinet Control & Telemetry Console**: tactile hardware switches (`SEED`, `CRT`, `SFX`, `SCAN`, `AI`, `PAUSE`, `STEER`), live Biome Progress Strip (Zones 1–9 → 10,500m Summit), Top-5 Global/Game Center Leaderboard preview, and full-height unobstructed thumb-steering zone! |
| **4** | **Inner Display — Flat Portrait (Open)** | `669 × 951 pt`, `regular W × regular H`, division inactive. | **Giant Vertical Arcade Bezel:** Massive `~645 × 745 pt` CRT display above a `~170 pt` full-width dual-thumb steering deck + tactile hardware bezel row. |
| **5** | **Tabletop / Laptop Pose (Horizontal Fold)** | Active horizontal `ReservedRegion.Kind.division` bisecting the inner display (`~951 × ~315 pt` top half + fold gutter + `~951 × ~315 pt` bottom half). | **Signature "Clamshell Arcade Mini" Mode (the Duo killer feature!):** Upper angled screen holds the **pure, unobstructed CRT glass + bezel** (zero finger occlusion, zero pixels crossing the hinge!). Lower flat deck becomes a **dedicated tactile Arcade Control Deck**: wide precision relative trackpad steering surface with subtle glowing phosphor anchor/puck feedback + chunky mechanical CRT switches (`SEED`, `CRT`, `SFX`, `SCAN`, `AI`, `||`) + live altitude/combo gauge! |
| **6** | **Book Pose (Vertical Fold)** | Active vertical `ReservedRegion.Kind.division` bisecting the inner display (`~455 × 669 pt` left + fold gutter + `~455 × 669 pt` right). | **Zero-Crease Split Cabinet:** CRT glass sits 100% on ONE pane (`~445 × 515 pt` — zero text or laser beams ever split across the crease!), with a quick **Swap Sides (`L⇄R`)** toggle for left/right-handed players. The opposite pane houses the unobstructed Thumb Steering Pad, tactile cabinet controls, and live Biome/Score telemetry. |
| **7** | **Split View Multitasking / Tent Pose** | Arbitrary resized inner pane (e.g., 50/50 Split View `~465 × 669 pt`, or outer tent landscape). | Seamless continuous resize (`resizeCanvas` equivalent in Metal `MTKView.drawableSizeWillChange`), zero simulation reset, automatic clean pause when transitioning poses mid-flight (`layoutMode` or `reservedRegion` topology changes), and `GCController` gamepad play in Tent/Tabletop mode! |

---

## 4. Wide iOS Device Coverage Matrix (iOS 17.0 – iOS 27.2)

Targeting **iOS 17.0+** while building with the **iOS 27.2 SDK** supports virtually every active iPhone and iPad in circulation ([Apple Xcode 27 System Requirements](https://developer.apple.com/xcode/system-requirements), [iPhone Models Compatible with iOS 27](https://support.apple.com/guide/iphone/iphone-models-compatible-with-ios-27-iphe3fa5df43/ios)):

| Device Tier | Representative Devices | Logical Points | Refresh / GPU | Layout Archetype | Special Considerations |
| --- | --- | --- | --- | --- | --- |
| **Compact Legacy / SE** | iPhone SE (2nd/3rd gen), iPhone 12/13 mini | `375 × 667` (`@2x`) / `375 × 812` (`@3x`) | 60 Hz, A13–A15 | Compact Portrait + Bottom Thumb Deck / 3-Col Landscape | Tightest vertical budget (`667 pt` on SE); use `0.565` cell ratio so CRT (`~365 × 452 pt`) still leaves `~145 pt` for Thumb Deck; keep GPU CRT shader light on A13/A14. |
| **Standard Modern iPhones** | iPhone 14/15/16/17, 16e/17e, 14–18 Pro | `390 × 844`, `393 × 852`, `402 × 874` (`@3x`) | 60 Hz (base) / **120 Hz ProMotion** (Pro) | Tall Portrait + Generous Thumb Deck / 3-Col Landscape | Respect top Dynamic Island / Notch and bottom Home Indicator (`preferredScreenEdgesDeferringSystemGestures = .bottom` prevents accidental swipe-home during low dives!). |
| **Large & Thin Flagships** | iPhone 14–16 Plus, 14–18 Pro Max, **iPhone Air** | `420 × 912`, `430 × 932`, `440 × 956` (`@3x`) | 60–120 Hz | Tall Portrait + Extra-Large Thumb Deck / 3-Col Landscape | Huge vertical space; cap Thumb Deck height cleanly (`<= 240 pt`) and anchor CRT at comfortable eye level. |
| **iPhone Duo (Hero Target)** | **iPhone Duo** (`iOS 27.1+`) | Outer `466 × 678` / Inner `951 × 669` (`@3x`) | **120 Hz ProMotion** both panels | All 7 Adaptive Poses (`ArrangementView` + `ReservedRegion` + `UIHingeInteraction`) | Primary showcase target; test every pose in Xcode 27.2 Device Hub & on real hardware. |
| **iPad Family (Universal App)** | iPad mini (A17/A20 Pro), iPad (A16), iPad Air 11"/13" (M2–M4), iPad Pro 11"/13" (M4/M5) | `744 × 1133` up to `1032 × 1376` (`@2x`) | 60 Hz / **120 Hz ProMotion** (Pro) | Full Arcade Cabinet + Hardware Keyboard (`WASD`/Arrows) + Stage Manager / Split View | Same adaptive engine as iPhone Duo's `regular × regular` inner display! Free win with zero extra architecture. |
