import XCTest

final class TerrapinUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    private func probeText(_ app: XCUIApplication) -> String {
        let probe = app.staticTexts["stateProbe"]
        _ = probe.waitForExistence(timeout: 5)
        return probe.label
    }

    private func parseField(_ text: String, key: String) -> String? {
        for part in text.split(separator: " ") {
            let kv = part.split(separator: "=", maxSplits: 1)
            if kv.count == 2 && kv[0] == key {
                return String(kv[1])
            }
            let colonKv = part.split(separator: ":", maxSplits: 1)
            if colonKv.count == 2 && colonKv[0] == key {
                return String(colonKv[1])
            }
        }
        return nil
    }

    @MainActor
    func testAttractSfxToggleAndTapToStartDrag() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-perfHud"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))

        let stage = app.otherElements["cabinetStage"]
        XCTAssertTrue(stage.waitForExistence(timeout: 5))
        sleep(1)

        let initial = probeText(app)
        XCTAssertTrue(initial.contains("state=ATTRACT"), "Expected ATTRACT, got: \(initial)")
        XCTAssertTrue(initial.contains("sfx=OFF"), "Audio must start OFF by default, got: \(initial)")

        // 1. On tablet/wide layouts, toggle SFX ON via outer bezel button first
        var sfxIsNowOn = false
        let sfxBtn = app.buttons["btnSfx"]
        if sfxBtn.waitForExistence(timeout: 2) && sfxBtn.isHittable {
            sfxBtn.tap()
            sleep(1)
            let afterOn = probeText(app)
            XCTAssertTrue(afterOn.contains("sfx=ON"), "Expected sfx=ON after bezel tap, got: \(afterOn)")
            sfxIsNowOn = true
        }

        // 2. Toggle SFX by tapping the pure-ASCII `[ ] SFX` / `[X] SFX` row directly on the CRT canvas
        let crt = app.otherElements["crtCanvas"]
        XCTAssertTrue(crt.waitForExistence(timeout: 2), "Expected crtCanvas to exist")
        let asciiSfxCoord = crt.coordinate(withNormalizedOffset: CGVector(dx: 0.50, dy: 22.5 / 42.0))
        asciiSfxCoord.tap()
        sleep(1)
        let afterAscii = probeText(app)
        let expectedSfx = sfxIsNowOn ? "sfx=OFF" : "sfx=ON"
        XCTAssertTrue(afterAscii.contains("state=ATTRACT"), "Tapping ASCII SFX row must keep ATTRACT, got: \(afterAscii)")
        XCTAssertTrue(afterAscii.contains(expectedSfx), "Expected \(expectedSfx) after ASCII CRT SFX tap, got: \(afterAscii)")

        // 3. Tap-to-start + unbroken drag right on the Touch Deck / lower stage (verifies Fable P0-2 fix!)
        let dragSurface = app.otherElements["touchDeck"].exists ? app.otherElements["touchDeck"] : stage
        let startCoord = dragSurface.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.50))
        let rightCoord = dragSurface.coordinate(withNormalizedOffset: CGVector(dx: 0.78, dy: 0.50))
        startCoord.press(forDuration: 0.12, thenDragTo: rightCoord)
        sleep(1)

        let afterDrag = probeText(app)
        let stateVal = parseField(afterDrag, key: "state") ?? ""
        XCTAssertTrue(
            stateVal == "PLAYING" || stateVal == "CRASHING" || stateVal == "GAMEOVER",
            "Expected game to enter flight on tap-drag, got: \(afterDrag)"
        )
        if stateVal == "PLAYING", let xVal = Double(parseField(afterDrag, key: "x") ?? "0") {
            // Spawn center is 29.0; dragging right across the Touch Deck should steer turtle right of center
            XCTAssertGreaterThan(xVal, 31.0, "First unbroken drag should steer turtle right of spawn center (29.0), got: \(afterDrag)")
        }
        print("[UITest] After tap-drag probe: \(afterDrag)")
    }

    @MainActor
    func testSystemMenuSeedCycleAndPhosphor() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-perfHud"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))

        let sysBtn = app.buttons["btnSettings"]
        XCTAssertTrue(sysBtn.waitForExistence(timeout: 5), "SYS button must exist on both phone and tablet")
        sysBtn.tap()

        let overlay = app.otherElements["settingsOverlay"]
        XCTAssertTrue(overlay.waitForExistence(timeout: 5))

        let seedBtn = app.buttons["sysBtnSeed"]
        XCTAssertTrue(seedBtn.waitForExistence(timeout: 3))
        seedBtn.tap()
        // Menu must remain open after cycling seeds (737db85 parity)
        XCTAssertTrue(overlay.exists, "Settings menu must stay open when cycling seeds")

        let crtBtn = app.buttons["sysBtnPhosphor"]
        XCTAssertTrue(crtBtn.waitForExistence(timeout: 3))
        crtBtn.tap()

        let closeBtn = app.buttons["sysBtnClose"]
        XCTAssertTrue(closeBtn.waitForExistence(timeout: 3))
        closeBtn.tap()
        sleep(1)

        let probe = probeText(app)
        XCTAssertTrue(probe.contains("seed=TERRAPIN-02"), "Expected seed cycle to TERRAPIN-02, got: \(probe)")
        XCTAssertTrue(probe.contains("crt=P31"), "Expected phosphor cycle to P31, got: \(probe)")
        print("[UITest] After SYS menu probe: \(probe)")
    }

    @MainActor
    func testSystemMenuAiToggleLaunchesAutopilot() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-perfHud", "-seed", "TERRAPIN-01"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
        sleep(1)

        let before = probeText(app)
        XCTAssertTrue(before.contains("state=ATTRACT"), "Expected ATTRACT before SYS AI toggle, got: \(before)")
        XCTAssertTrue(before.contains("ai=OFF"), "Expected ai=OFF initially, got: \(before)")

        let sysBtn = app.buttons["btnSettings"]
        XCTAssertTrue(sysBtn.waitForExistence(timeout: 5))
        sysBtn.tap()

        let overlay = app.otherElements["settingsOverlay"]
        XCTAssertTrue(overlay.waitForExistence(timeout: 5))

        let aiBtn = app.buttons["sysBtnAuto"]
        XCTAssertTrue(aiBtn.waitForExistence(timeout: 3))
        aiBtn.tap()

        // Settings menu must close automatically and autopilot must launch immediately
        let closedPred = NSPredicate(format: "exists == false")
        expectation(for: closedPred, evaluatedWith: overlay)
        waitForExpectations(timeout: 3)

        sleep(3)
        let after = probeText(app)
        print("[UITest] After SYS AI: ON probe: \(after)")
        XCTAssertTrue(after.contains("state=PLAYING"), "Expected autopilot to be PLAYING, got: \(after)")
        XCTAssertTrue(after.contains("ai=ON"), "Expected ai=ON after tapping AI in SYS, got: \(after)")
        let dist = Int(parseField(after, key: "dist") ?? "0") ?? 0
        XCTAssertGreaterThan(dist, 10, "Autopilot should advance >10m after toggling AI: ON in SYS, got: \(after)")
    }

    @MainActor
    func testAutopilotSustainedPerformanceAndRotation() throws {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-perfHud", "-autoplay", "-seed", "TERRAPIN-01"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))

        // Let Metal + HumanAutopilot fly live for 7 seconds in Portrait
        sleep(7)
        let portraitProbe = probeText(app)
        print("[UITest] Portrait 7s telemetry: \(portraitProbe)")

        let distStr = parseField(portraitProbe, key: "dist") ?? "0"
        let dist = Int(distStr) ?? 0
        XCTAssertGreaterThan(dist, 30, "Autopilot should advance >30m in 7s, got: \(portraitProbe)")

        if let fpsStr = parseField(portraitProbe, key: "FPS"), let fps = Double(fpsStr) {
            XCTAssertGreaterThan(fps, 25.0, "Expected smooth frame rate, got: \(portraitProbe)")
        }

        // Rotate to landscape and verify seamless resize & continued Metal flight
        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(4)
        let landscapeProbe = probeText(app)
        print("[UITest] Landscape 4s telemetry: \(landscapeProbe)")
        let distLand = Int(parseField(landscapeProbe, key: "dist") ?? "0") ?? 0
        XCTAssertGreaterThan(distLand, dist, "Autopilot should keep advancing smoothly after rotation")

        XCUIDevice.shared.orientation = .portrait
        sleep(1)

        // Regression guard (Fable P1): after portrait -> landscape -> portrait on iOS 27.2+,
        // full-width top occlusion bands must NEVER push SYS or quick-pause off-screen!
        let appFrame = app.frame
        let sysBtn = app.buttons["btnSettings"]
        XCTAssertTrue(sysBtn.waitForExistence(timeout: 3), "SYS button must exist after rotate-and-back")
        XCTAssertGreaterThanOrEqual(sysBtn.frame.minX, 0, "SYS button must stay on-screen after rotate-and-back, got \(sysBtn.frame)")
        XCTAssertLessThanOrEqual(sysBtn.frame.maxX, appFrame.maxX, "SYS button must stay within screen width, got \(sysBtn.frame)")
        XCTAssertTrue(sysBtn.isHittable, "SYS button must remain hittable after rotate-and-back")

        let quickPause = app.buttons["btnQuickPause"]
        XCTAssertTrue(quickPause.waitForExistence(timeout: 2), "Pause button must exist after rotate-and-back")
        XCTAssertGreaterThanOrEqual(quickPause.frame.minX, 0, "Pause button must stay on-screen after rotate-and-back, got \(quickPause.frame)")
        XCTAssertLessThanOrEqual(quickPause.frame.maxX, appFrame.maxX, "Pause button must stay within screen width, got \(quickPause.frame)")
        XCTAssertTrue(quickPause.isHittable, "Pause button must remain hittable after rotate-and-back")
    }
}
