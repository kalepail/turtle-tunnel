# 03 — TestFlight, App Store Connect & Compliance Reference (Late 2026 / 2027)

Every submission rule below was verified against Apple Developer documentation and App Store Connect release notes as of **November 30, 2026**.

---

## 1. Current SDK, Xcode & Deadline Requirements

| Requirement | Current Rule (Nov 2026) | Upcoming Hard Deadline (April 2027) |
| --- | --- | --- |
| **Build Toolchain** | `Xcode 27.2` (`iOS 27.2 SDK`) — officially accepted for both TestFlight and App Store since **Oct 30, 2026** ([ASC Release Notes](https://developer.apple.com/help/app-store-connect/release-notes)). | **Starting April 2027**, ALL iOS & iPadOS uploads MUST be built with the **iOS 27 & iPadOS 27 SDK or later** ([Apple Submitting](https://developer.apple.com/app-store/submitting/)). |
| **iPhone Duo SDK Gate** | Must build with **iOS 27.1 SDK or later** (`27.2` satisfies this) for full-screen Duo displays, vertical bars, and `ReservedRegion` / `ArrangementView` / `UIHingeInteraction` APIs. | **Starting April 2027**, iPhone Duo screenshots become **mandatory** for apps built with iOS 27.1+ SDK ([Screenshot Specs](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications)). |
| **Deployment Target** | `iOS 15–27` supported by Xcode 27.2 for App Store Connect uploads. **Recommended target: `iOS 17.0`** (matches Xcode 27.2's on-device debugging & Simulator floor while covering iPhone XS/XR through iPhone 18 Pro Max & iPhone Duo) ([Xcode System Requirements](https://developer.apple.com/xcode/system-requirements)). | Same (`iOS 15+` floor). |
| **TestFlight Client** | TestFlight `4.4.1+` (Oct 22, 2026) supports **iPhone Duo** natively (including both displays and landscape). | — |

---

## 2. TestFlight Distribution Paths & Review Gates

| Track | Capacity | App Review Gate | Build Lifetime | Best Use |
| --- | --- | --- | --- | --- |
| **Internal Testing** | Up to **100** App Store Connect team members | **None (instant after ASC processing, ~5–15 min)** | 90 days | Immediate dogfooding on personal iPhones, iPads, and iPhone Duo hardware from Phase 1 onward. |
| **External Testing** | Up to **10,000** testers (invite by email or public TestFlight link) | **Beta App Review required on first build of a new version** (typically 24–48 hrs; subsequent minor builds in the same version train usually pass automatically) ([TestFlight Overview](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview)). | 90 days | Playtester cohort, iPhone Duo community testing, crash & screenshot feedback collection via TestFlight 4.4.1. |

### Pre-Flight Checklist Required Before First TestFlight Upload

1. **Bundle Identifier & App Record (Locked: Tiny Anvil, LLC — `T4GBHCYB7P`):**
   - Register App ID under **Tiny Anvil, LLC (`T4GBHCYB7P`)** in Apple Developer Portal (recommended Bundle ID: `com.tinyanvil.terrapintunnel`, Universal iPhone + iPad).
   - Confirm an **Apple Distribution** certificate and **App Store Connect API Key (`.p8`)** are provisioned under the Tiny Anvil, LLC team for automated CLI TestFlight uploads.
   - Enable **Game Center** capability on the App ID (for native `GKLeaderboard` + `GKAchievement` alongside `https://terrapin.tyler.link/api/scores`), plus optional **iCloud Key-Value Store** for syncing preferences/local bests across iPhone, iPhone Duo, and iPad.
   - Create the Universal App record in App Store Connect.
2. **Export Compliance (`Info.plist`):**
   - Terrapin Tunnel uses only standard HTTPS (`URLSession` to `terrapin.tyler.link/api/scores`) and Apple OS frameworks — **exempt** under U.S. export rules.
   - Add `<key>ITSAppUsesNonExemptEncryption</key><false/>` to `Info.plist` so TestFlight uploads never stall waiting for manual export-compliance clicks ([Complying with Encryption Export Regulations](https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations)).
3. **Privacy Manifest (`PrivacyInfo.xcprivacy`):**
   - Include a valid `PrivacyInfo.xcprivacy` in the app bundle declaring:
     - `NSPrivacyTracking`: `false`
     - `NSPrivacyTrackingDomains`: `[]`
     - `NSPrivacyCollectedDataTypes`: disclose only what is actually sent (e.g., 3-letter arcade initials + score sent to `/api/scores` as unlinked Gameplay Content, or none if strictly anonymous/optional — ensure App Privacy answers in App Store Connect match).
     - `NSPrivacyAccessedAPITypes`: declare `NSPrivacyAccessedAPICategoryUserDefaults` with reason **`CA92.1`** (app-only preferences/high-score cache) and `NSPrivacyAccessedAPICategorySystemBootTime` (`35F9.1`) if using `CACurrentMediaTime()` / `ProcessInfo.systemUptime` for frame timing!
   - *Warning:* App Store Connect immediately rejects builds with malformed `PrivacyInfo.xcprivacy` keys ([Apple Privacy Manifest Docs](https://developer.apple.com/documentation/bundleresources/adding-a-privacy-manifest-to-your-app-or-third-party-sdk)).
4. **ProMotion & Orientation `Info.plist` Keys:**
   - `<key>CADisableMinimumFrameDurationOnPhone</key><true/>` (unlocks 120 Hz on iPhone Pro & iPhone Duo).
   - `<key>CADisableMinimumFrameDuration</key><true/>` (unlocks 120 Hz on iPad Pro).
   - `UISupportedInterfaceOrientations`: support `Portrait`, `LandscapeLeft`, `LandscapeRight` (and `PortraitUpsideDown` on iPad) — do **not** lock orientation or set `UIRequiresFullScreen = YES` so iPhone Duo inner display, Split View, and iPad Stage Manager resize natively without letterboxing!
   - `UIStatusBarHidden = YES`, `UIViewControllerBasedStatusBarAppearance = YES`.
5. **App Icon & Launch Screen:**
   - `1024 × 1024 px` opaque PNG App Icon (zero alpha channel!) + iOS 26/27 **Liquid Glass / Icon Composer** dark & tinted variants styled as a glowing phosphor CRT bezel with the ASCII flying turtle.
   - Minimal black/phosphor `#08090b` `LaunchScreen` (SwiftUI/Storyboard) matching the CRT tube warmup so launch → attract screen is instant and seamless.
6. **Beta App Review Notes (External TestFlight):**
   - Provide concise Beta App Description, "What to Test" notes (calling out iPhone Duo outer/inner/tabletop/book poses, `STEER: REL` vs `OFFSET`, ProMotion 120 Hz, Core Haptics, and optional Game Controller), contact email, and Privacy Policy URL (can host at `https://terrapin.tyler.link/privacy`).

---

## 3. App Review Guidelines Readiness (Beta & Future App Store)

- **Guideline 4.2 (Minimum Functionality):** Fully satisfied by the native Swift + Metal engine, 120 Hz ProMotion rendering, Core Haptics, AVAudioEngine synth, Game Center integration, MFi controller support, offline-first playability (all 14 verified seeds bundled locally in the app!), and bespoke iPhone Duo multi-pose cabinet layouts.
- **Guideline 2.1 (App Completeness) & 2.5 (Software Requirements):**
  - Zero private APIs (unlike WKWebView 120 Hz workarounds!).
  - Graceful offline handling when `terrapin.tyler.link/api/scores` is unreachable (falls back seamlessly to local + Game Center scores, never shows a web error page).
  - Clean handling of audio interruptions, silent switch, backgrounding, and mid-flight fold transitions.
- **Guideline 1.2 (User-Generated Content / Arcade Initials):**
  - The 3-character initials (`[A-Z0-9]{3}`) submitted to the public Cloudflare leaderboard should include a tiny client/server profanity filter or rely on Game Center aliases for global display — worth adding a lightweight 3-letter blocklist on `functions/api/scores.ts` before public App Store launch to avoid any UGC moderation questions.

---

## 4. App Store Connect Screenshots & "Made for iPhone Duo" Badge

Submitting iPhone Duo screenshots unlocks the **"Optimized for iPhone Duo"** badge on your App Store product page and makes the app eligible for an **App Store Featuring Nomination** specifically highlighting iPhone Duo pose support ([Apple: Prepare for iPhone Duo](https://developer.apple.com/iphone-duo/prepare)).

| Device Slot | Required Pixel Dimensions (Opaque PNG/JPEG, **Zero Alpha!**) | Notes |
| --- | --- | --- |
| **iPhone Duo — Outer Display** | `1398 × 2034` (portrait) or `2034 × 1398` (landscape) | `466 × 678 pt @3x`. Showcase closed-cover portrait play + bottom thumb deck. |
| **iPhone Duo — Inner Display** | `2007 × 2853` (portrait) or `2853 × 2007` (landscape) | `669 × 951 pt @3x`. Showcase flat deluxe arcade cabinet AND tabletop/book pose screenshots! |
| **iPhone Dynamic Island (Medium — Required)** | `1206 × 2622` or `1179 × 2556` (portrait) / landscape | Required baseline slot (`iPhone 18 Pro / 17 Pro / 16 Pro`). |
| **iPhone Dynamic Island (Large — Optional)** | `1320 × 2868` or `1290 × 2796` | `iPhone 18 Pro Max / 17 Pro Max / iPhone Air`. |
| **iPad 13-inch (Required if Universal)** | `2064 × 2752` (portrait) or `2752 × 2064` (landscape) | Required if shipping Universal iPhone + iPad build. |

*(Source: [Apple App Store Connect Screenshot Specifications](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications).)*

---

## 5. Automated CLI Archive & TestFlight Upload Pipeline

Once the Xcode project and App Store Connect API Key (`.p8`, Issuer ID, Key ID) are configured, uploads can be 100% reproducible from CLI (or Xcode Cloud):

```bash
# 1. Run full Swift unit + determinism parity test suite
xcodebuild test \
  -project ios/TerrapinTunnel.xcodeproj \
  -scheme TerrapinTunnel \
  -destination 'platform=iOS Simulator,name=iPhone Duo,OS=27.2'

# 2. Archive Release build against iOS 27.2 SDK
xcodebuild archive \
  -project ios/TerrapinTunnel.xcodeproj \
  -scheme TerrapinTunnel \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath build/TerrapinTunnel.xcarchive \
  -allowProvisioningUpdates

# 3. Export & upload directly to App Store Connect / TestFlight
xcodebuild -exportArchive \
  -archivePath build/TerrapinTunnel.xcarchive \
  -exportOptionsPlist ios/ExportOptions-AppStore.plist \
  -exportPath build/export \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$ASC_KEY_ID" \
  -authenticationKeyIssuerID "$ASC_ISSUER_ID"
```

*(Alternatively, `xcrun altool --upload-app` or Transporter CLI `iTMSTransporter` with the same App Store Connect JWT credentials uploads an exported `.ipa`; `xcodebuild -exportArchive` with `destination = upload` in `ExportOptions.plist` is Apple's cleanest single-command native path.)*
