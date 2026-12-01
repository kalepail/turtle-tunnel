import XCTest

final class TerrapinUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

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

        // Toggle SFX via outer bezel button and confirm state flips
        let sfxBtn = app.buttons["btnSfx"]
        if sfxBtn.waitForExistence(timeout: 2) {
            sfxBtn.tap()
            sleep(1)
            let afterOn = probeText(app)
            XCTAssertTrue(afterOn.contains("sfx=ON"), "Expected sfx=ON after bezel tap, got: \(afterOn)")
        }

        // Tap-to-start + continuous drag right on the stage (verifies Fable P0-2 fix!)
        let startCoord = stage.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.45))
        let rightCoord = stage.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.45))
        startCoord.press(forDuration: 0.15, thenDragTo: rightCoord)
        sleep(1)

        let afterDrag = probeText(app)
        let stateVal = parseField(afterDrag, key: "state") ?? ""
        XCTAssertTrue(
            stateVal == "PLAYING" || stateVal == "CRASHING" || stateVal == "GAMEOVER",
            "Expected game to enter flight on tap-drag, got: \(afterDrag)"
        )
        print("[UITest] After tap-drag probe: \(afterDrag)")
    }

    @MainActor
    func testSystemMenuSeedCycleAndPhosphor() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-perfHud"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))

        let sysBtn = app.buttons["btnSettings"]
        XCTAssertTrue(sysBtn.waitForExistence(timeout: 5))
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
    }
}
