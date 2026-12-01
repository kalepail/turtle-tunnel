# 05 — Sources & Raw Research Evidence

All claims in this research collection are grounded in primary Apple Developer documentation, local `iPhoneOS27.2.sdk` headers, WebKit engineering posts, and verified developer measurements collected on **November 30, 2026**.

---

## 1. Apple Official Documentation & Tech Talks (iPhone Duo & iOS 27)

- [Designing for iPhone Duo — Apple Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines/designing-for-iphone-duo) (Sept 9, 2026) — Outer/inner anatomy, vertical side bars, poses, reserved regions, game best practices, Device Hub.
- [Preparing your app for iPhone Duo — Apple Developer Documentation](https://developer.apple.com/documentation/technologyoverviews/preparing-your-app-for-iphone-duo) (Sept 2026) — Dynamic resizing, `ArrangementView` / `UIArrangementViewController`, `ReservedRegion`, vertical toolbars, camera occlusions.
- [Prepare — iPhone Duo — Apple Developer](https://developer.apple.com/iphone-duo/prepare) (2026) — "Optimized for iPhone Duo" App Store badge, App Store featuring nomination, 3-step readiness guide.
- [iPhone Duo — Technical Specifications — Apple](https://www.apple.com/iphone-duo/specs) & [Apple Support HT148588](https://support.apple.com/en-us/148588) (2026) — Physical dimensions, 7.6" (`1878×2670` @ 430 ppi) & 5.4" (`1398×2034` @ 460 ppi) displays, ProMotion 120 Hz, HDR, Apple Pencil (USB-C), IP68.
- [ReservedRegion — SwiftUI Documentation](https://developer.apple.com/documentation/swiftui/reservedregion) & [UIView.ReservedRegion — UIKit Documentation](https://developer.apple.com/documentation/uikit/uiview/reservedregion) (iOS 27.1+) — `.division` vs `.occlusion` regions, active vs `.includeInactive` behavior.
- [Apple Tech Talk 111461: Prepare your app for iPhone Duo](https://developer.apple.com/videos/play/tech-talks/111461/?time=269) (Sept 9, 2026) — Size classes, inner display ignoring `supportedInterfaceOrientations`, Split View multitasking, `ConcentricRectangle` / `UICornerConfiguration`.
- [Apple Tech Talk 111464: Leverage multiple displays and scenes on iPhone Duo](https://developer.apple.com/videos/play/tech-talks/111464/?time=240) (Sept 9, 2026) — `.onHingeChange` / `UIHingeInteraction`, multi-scene rules (outer vs inner), layout vs effects API rule.
- [iPhone models compatible with iOS 27 — Apple Support](https://support.apple.com/guide/iphone/iphone-models-compatible-with-ios-27-iphe3fa5df43/ios) (2026) — Supported iPhone hardware matrix (iPhone 11 through iPhone 18 Pro Max & iPhone Duo).

## 2. Local `iPhoneOS27.2.sdk` Primary Header Verification (Xcode 27.2 `27B52`)

Directly inspected on this machine at `/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS27.2.sdk/System/Library/Frameworks/UIKit.framework/Headers/`:
- `UIViewReservedRegion.h` — Confirmed `UIViewReservedRegion`, `UIViewReservedRegionKind` (`.occlusionRegionKind`, `.divisionRegionKind`), `frame`, `margins`, `active`, `UIViewReservedRegionQueryOptionsIncludeInactive` (`API_AVAILABLE(ios(27.1))`).
- `UIHingeInteraction.h` & `UIHinge.h` — Confirmed `UIHingeInteraction`, `UIHingeInteractionUpdate`, `UIHinge` (`status`: `.unknown`/`.closed`/`.partiallyOpen`/`.fullyOpen`; `angle` in radians, `API_AVAILABLE(ios(27.1))`).
- `UIArrangementViewController.h` & `UISplitArrangement.h` — Confirmed `UIArrangementViewController`, `UIArrangementViewControllerViewPlacement` (`.none`, `.primary`, `.secondary`), `UISplitArrangement`, `UISplitArrangementDimension`, `UISplitArrangementViewProperties` (`API_AVAILABLE(ios(27.1))`).
- `UICornerConfiguration.h` — Confirmed concentric corner configuration APIs.

## 3. WebKit, WKWebView, Metal & App Store Compliance Sources

- [WebKit Features for Safari 27.1 — WebKit Blog](https://webkit.org/blog/18486/webkit-features-for-safari-27-1) (Oct 23, 2026, Jen Simmons) — Confirms `Device Posture API` and `Viewport Segments API` (`horizontal-viewport-segments`, `vertical-viewport-segments`, `env(viewport-segment-*)`) are **developer preview behind feature flags only** in Safari 27.1 on iPhone Duo.
- [Improving your game's graphics performance and settings — Apple Metal Documentation](https://developer.apple.com/documentation/metal/improving-your-games-graphics-performance-and-settings?language=objc) — Frame pacing, CPU/GPU timeline overlap, ProMotion frame rates, Metal HUD profiling.
- [@ajuarezso/capacitor-high-refresh-rate README & WebKit Bug #294338 analysis](https://github.com/ajuarezso/capacitor-high-refresh-rate) (2026) — Documents Apple's intentional 60 Hz `requestAnimationFrame()` / Canvas / WebGL cap inside `WKWebView` on iOS 26/27 ProMotion devices and why private-API workarounds still cannot unlock JS/WebGL `rAF` above 60 Hz.
- [App Store Review Guidelines 2026: Webview Wrappers (MobiLoud)](https://www.mobiloud.com/blog/app-store-review-guidelines-webview-wrapper) (Dec 2025) & [How to Pass App Store Review in 2026 (Capgo)](https://capgo.app/blog/how-to-pass-app-store-review-2026/) (Oct 14, 2026) — Guideline 4.2 minimum functionality analysis.

## 4. TestFlight, Xcode 27 & App Store Connect Submission Sources

- [SDK and system requirements — Xcode — Apple Developer](https://developer.apple.com/xcode/system-requirements) (2026) — Xcode 27.2 requires macOS 26.6+, ships iOS 27.2 SDK / Swift 6.4, supports iOS 15–27 deployment targets and iOS 17+ device/simulator debugging.
- [App Store Connect Release Notes — Apple Developer](https://developer.apple.com/help/app-store-connect/release-notes) (Sept–Nov 2026) — Xcode 27.2 / iOS 27.2 accepted Oct 30, 2026; TestFlight 4.4.1 iPhone Duo support Oct 22, 2026; App Store Connect 3.3.1 Duo support Nov 4, 2026.
- [Submitting — App Store — Apple Developer](https://developer.apple.com/app-store/submitting/) & [Apple Developer News `k1mtkt1k`](https://developer.apple.com/news?id=k1mtkt1k) (Sept 9, 2026) — **April 2027** mandatory iOS 27 SDK deadline.
- [Screenshot specifications — App Store Connect Help](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications) (2026) — Exact iPhone Duo (`1398×2034`, `2007×2853`), Dynamic Island, and iPad screenshot dimensions; April 2027 mandatory iPhone Duo screenshot rule.
- [TestFlight overview — App Store Connect Help](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview) & [Upload builds — App Store Connect Help](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds) — Internal (100) vs External (10,000) testing, Beta App Review, 90-day lifetime, App Store Connect API / Transporter upload.
- [Complying with Encryption Export Regulations — Apple Developer](https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations) — `ITSAppUsesNonExemptEncryption` key.
- [Adding a privacy manifest to your app or third-party SDK — Apple Developer](https://developer.apple.com/documentation/bundleresources/adding-a-privacy-manifest-to-your-app-or-third-party-sdk) — `PrivacyInfo.xcprivacy` validation rules.

## 5. Community iPhone Duo Measurements & Reference Implementations

- [iPhone Duo Screen Sizes: Points, Pixels, Safe Area, Corners — Randall Torres](https://randyventures.com/blog/iphone-duo-screen-sizes-and-layout-notes-for-developers) (Oct 22, 2026) — Measured `466×678 pt` outer, `951×669 pt` inner, `@3x`, `59 pt` corners, `84 pt` right safe-area column.
- [iPhone Duo screen size reference — iphoneduosupport.com](https://iphoneduosupport.com/specs) (2026) — Panel (`1878×2670`) vs rendered (`2007×2853`) downsampling derivation.
- [Prepare Your App for iPhone Duo: A Worked Example — Blake Crosley](https://blakecrosley.com/blog/prepare-your-app-for-iphone-duo) (Oct 2–26, 2026) — Empirical comparison of iOS 26.0 vs 27.0 vs 27.1 SDK linkage behavior on iPhone Duo and TestFlight submission walk.
- [Kimeur/duology (`duo-games` & `device-facts.md`)](https://raw.githubusercontent.com/Kimeur/duology/main/reference/device-facts.md) (Oct 2026) — Simulator-verified gaming patterns for iPhone Duo tabletop/book poses, `MTKView` continuity, and simulator 60 Hz FPS caveat.
- [artemnovichkov/iPhone-Duo-by-Examples (GitHub)](https://github.com/artemnovichkov/iPhone-Duo-by-Examples) (Sept 19, 2026) — SwiftUI reference examples for `onHingeChange`, `ReservedRegion`, and `ArrangementView`.

## 6. Saved Parallel CLI Raw JSON Payloads (Local Machine)

Saved during this session for follow-up inspection:
- `/tmp/iphone-duo-specs.json`
- `/tmp/apple-iphone-duo-docs.json`
- `/tmp/iphone-duo-hardware-scenes.json`
- `/tmp/iphone-duo-gaming-apis.json`
- `/tmp/iphone-duo-hinge-and-talks.json`
- `/tmp/ios-native-vs-wkwebview.json`
- `/tmp/testflight-appstore-2026.json`
- `/tmp/app-review-and-webkit-duo.json`
- `/tmp/xcode27-devices-submission.json`
- `/tmp/ios-ecosystem-2026.json`
