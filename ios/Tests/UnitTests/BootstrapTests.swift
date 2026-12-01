import XCTest
@testable import TerrapinTunnel

final class BootstrapTests: XCTestCase {
    func testBundledResourcesExist() throws {
        let appBundle = Bundle(for: TerrapinSim.self)
        XCTAssertNotNil(appBundle.url(forResource: "seeds", withExtension: "json"), "seeds.json must be bundled")
        XCTAssertNotNil(appBundle.url(forResource: "theme-1-endless-bit-runner-v1", withExtension: "mp3"), "Theme 1 MP3 must be bundled")
        XCTAssertNotNil(appBundle.url(forResource: "theme-2-magenta-panic-runner-v1", withExtension: "mp3"), "Theme 2 MP3 must be bundled")

        let seedsUrl = try XCTUnwrap(appBundle.url(forResource: "seeds", withExtension: "json"))
        let data = try Data(contentsOf: seedsUrl)
        let manifest = try JSONDecoder().decode(SeedManifest.self, from: data)
        XCTAssertEqual(manifest.summitAltitudeMeters, 3780)
        XCTAssertGreaterThanOrEqual(manifest.seeds.count, 14)

        let testBundle = Bundle(for: BootstrapTests.self)
        XCTAssertNotNil(testBundle.url(forResource: "parity-vectors", withExtension: "json"), "parity-vectors.json must be bundled in test target")
    }

    func testPalettesHaveNineBiomes() {
        XCTAssertEqual(Palettes.modes.count, 3)
        for p in Palettes.modes {
            XCTAssertEqual(p.zones.count, 9, "Palette \(p.id) must define 9 biomes")
        }
    }
}
