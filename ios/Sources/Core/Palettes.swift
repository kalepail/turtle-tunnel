import Foundation

// =============================================================================
// PHOSPHOR CRT PALETTES (RGB / P31 GREEN / P39 AMBER) × 9 BIOMES
// Pre-parsed compile-time RGBA tuples (zero runtime hex parsing in hot loops).
// Exact mirror of src/palettes.ts.
// =============================================================================

public enum Palettes {
    public static let modes: [PhosphorPalette] = [rgb, p31, p39]

    public static let rgb = PhosphorPalette(
        id: "RGB",
        label: "CRT: RGB",
        isMono: false,
        bg: RgbaColor(hex: 0x040706),
        accent: RgbaColor(hex: 0x4dff88),
        glowRgba: RgbaColor(77.0 / 255.0, 255.0 / 255.0, 136.0 / 255.0, 0.11),
        hud: RgbaColor(hex: 0x4dff88),
        hudDim: RgbaColor(hex: 0x1e663a),
        hudBright: RgbaColor(hex: 0xc9ffe0),
        turtleHead: RgbaColor(hex: 0xa8ffd0),
        turtleShell: RgbaColor(hex: 0x4dff88),
        turtleFlipper: RgbaColor(hex: 0x25d46b),
        exhaust: RgbaColor(hex: 0xffae38),
        exhaustHot: RgbaColor(hex: 0xfff1a8),
        star: RgbaColor(hex: 0xffd447),
        gem: RgbaColor(hex: 0x46f0ff),
        relic: RgbaColor(hex: 0xff77e9),
        hazard: RgbaColor(hex: 0xff4757),
        hazardHot: RgbaColor(hex: 0xff9aa4),
        warning: RgbaColor(hex: 0xffb833),
        shield: RgbaColor(hex: 0x46f0ff),
        magnet: RgbaColor(hex: 0xff66e0),
        turbo: RgbaColor(hex: 0xff9233),
        chrono: RgbaColor(hex: 0x66a8ff),
        double: RgbaColor(hex: 0xffe74c),
        bgGlyph: RgbaColor(hex: 0x12281c),
        white: RgbaColor(hex: 0xeffff6),
        zones: [
            ZonePalette(name: "MOSS GROTTO",      hint: "DEEP CAVERN ASCENT",                 wall: RgbaColor(hex: 0x2eb865), wallEdge: RgbaColor(hex: 0x5eff9e), wallDeep: RgbaColor(hex: 0x134728), accent: RgbaColor(hex: 0x36d977)),
            ZonePalette(name: "CRYSTAL AQUIFER",  hint: "PATROL DRONES // CROSS-CURRENTS",    wall: RgbaColor(hex: 0x28a8d8), wallEdge: RgbaColor(hex: 0x66f0ff), wallDeep: RgbaColor(hex: 0x103e59), accent: RgbaColor(hex: 0x4de4ff)),
            ZonePalette(name: "ANCIENT RUINS",    hint: "LASER GATES // TURRETS & PODS",      wall: RgbaColor(hex: 0xc79a42), wallEdge: RgbaColor(hex: 0xffda78), wallDeep: RgbaColor(hex: 0x4d3815), accent: RgbaColor(hex: 0xf0be59)),
            ZonePalette(name: "SUNKEN CLOCKWORK", hint: "SWEEPING LASERS // TURRETS",         wall: RgbaColor(hex: 0xc97638), wallEdge: RgbaColor(hex: 0xffae66), wallDeep: RgbaColor(hex: 0x4a2710), accent: RgbaColor(hex: 0xff9447)),
            ZonePalette(name: "MAGMA CHIMNEY",    hint: "SEEKER MISSILES // BAIT INTO WALLS", wall: RgbaColor(hex: 0xd94826), wallEdge: RgbaColor(hex: 0xff8247), wallDeep: RgbaColor(hex: 0x591a0d), accent: RgbaColor(hex: 0xff5d38)),
            ZonePalette(name: "GLACIAL RIFT",     hint: "FROZEN NARROWS // CROSSWINDS",       wall: RgbaColor(hex: 0x6cb8e8), wallEdge: RgbaColor(hex: 0xccf2ff), wallDeep: RgbaColor(hex: 0x1c4260), accent: RgbaColor(hex: 0x99e3ff)),
            ZonePalette(name: "BIO ABYSS",        hint: "DEEP SONAR // SEEKER PODS",          wall: RgbaColor(hex: 0x1fa39c), wallEdge: RgbaColor(hex: 0x5effe8), wallDeep: RgbaColor(hex: 0x093438), accent: RgbaColor(hex: 0x38e8d6)),
            ZonePalette(name: "ASTRAL VOID",      hint: "GRAVITY RIFTS // FULL GAUNTLET",     wall: RgbaColor(hex: 0x9452e8), wallEdge: RgbaColor(hex: 0xcf9eff), wallDeep: RgbaColor(hex: 0x331759), accent: RgbaColor(hex: 0xb77bff)),
            ZonePalette(name: "SOLAR CORONA",     hint: "FINAL BREACH // 420m TO BIG SKY",    wall: RgbaColor(hex: 0xe8b84b), wallEdge: RgbaColor(hex: 0xfff2a6), wallDeep: RgbaColor(hex: 0x5c3c0e), accent: RgbaColor(hex: 0xffe169)),
        ]
    )

    public static let p31 = PhosphorPalette(
        id: "P31",
        label: "CRT: P31",
        isMono: true,
        bg: RgbaColor(hex: 0x020804),
        accent: RgbaColor(hex: 0x39ff7a),
        glowRgba: RgbaColor(57.0 / 255.0, 255.0 / 255.0, 122.0 / 255.0, 0.14),
        hud: RgbaColor(hex: 0x39ff7a),
        hudDim: RgbaColor(hex: 0x14592a),
        hudBright: RgbaColor(hex: 0xc7ffd9),
        turtleHead: RgbaColor(hex: 0xd8ffe5),
        turtleShell: RgbaColor(hex: 0x4dff88),
        turtleFlipper: RgbaColor(hex: 0x26cc5e),
        exhaust: RgbaColor(hex: 0x8affb0),
        exhaustHot: RgbaColor(hex: 0xe3ffec),
        star: RgbaColor(hex: 0xb4ffcb),
        gem: RgbaColor(hex: 0xd8ffe5),
        relic: RgbaColor(hex: 0xffffff),
        hazard: RgbaColor(hex: 0x8cffb3),
        hazardHot: RgbaColor(hex: 0xffffff),
        warning: RgbaColor(hex: 0xb4ffcb),
        shield: RgbaColor(hex: 0xd8ffe5),
        magnet: RgbaColor(hex: 0xb4ffcb),
        turbo: RgbaColor(hex: 0xffffff),
        chrono: RgbaColor(hex: 0x99ffbb),
        double: RgbaColor(hex: 0xe0ffea),
        bgGlyph: RgbaColor(hex: 0x0d3018),
        white: RgbaColor(hex: 0xe8fff0),
        zones: [
            ZonePalette(name: "MOSS GROTTO",      hint: "DEEP CAVERN ASCENT",                 wall: RgbaColor(hex: 0x1f9948), wallEdge: RgbaColor(hex: 0x3eff7e), wallDeep: RgbaColor(hex: 0x0c3b1c), accent: RgbaColor(hex: 0x39ff7a)),
            ZonePalette(name: "CRYSTAL AQUIFER",  hint: "PATROL DRONES // CROSS-CURRENTS",    wall: RgbaColor(hex: 0x24ad52), wallEdge: RgbaColor(hex: 0x5eff96), wallDeep: RgbaColor(hex: 0x0d421f), accent: RgbaColor(hex: 0x4dff88)),
            ZonePalette(name: "ANCIENT RUINS",    hint: "LASER GATES // TURRETS & PODS",      wall: RgbaColor(hex: 0x1c8c42), wallEdge: RgbaColor(hex: 0x4aff88), wallDeep: RgbaColor(hex: 0x0a3318), accent: RgbaColor(hex: 0x39ff7a)),
            ZonePalette(name: "SUNKEN CLOCKWORK", hint: "SWEEPING LASERS // TURRETS",         wall: RgbaColor(hex: 0x219e4b), wallEdge: RgbaColor(hex: 0x66ff9e), wallDeep: RgbaColor(hex: 0x0c3d1d), accent: RgbaColor(hex: 0x4dff88)),
            ZonePalette(name: "MAGMA CHIMNEY",    hint: "SEEKER MISSILES // BAIT INTO WALLS", wall: RgbaColor(hex: 0x28bf5c), wallEdge: RgbaColor(hex: 0x78ffa6), wallDeep: RgbaColor(hex: 0x0e4722), accent: RgbaColor(hex: 0x5eff96)),
            ZonePalette(name: "GLACIAL RIFT",     hint: "FROZEN NARROWS // CROSSWINDS",       wall: RgbaColor(hex: 0x32c766), wallEdge: RgbaColor(hex: 0xa8ffc7), wallDeep: RgbaColor(hex: 0x104f26), accent: RgbaColor(hex: 0x78ffa6)),
            ZonePalette(name: "BIO ABYSS",        hint: "DEEP SONAR // SEEKER PODS",          wall: RgbaColor(hex: 0x19873f), wallEdge: RgbaColor(hex: 0x6effa0), wallDeep: RgbaColor(hex: 0x072913), accent: RgbaColor(hex: 0x4dff88)),
            ZonePalette(name: "ASTRAL VOID",      hint: "GRAVITY RIFTS // FULL GAUNTLET",     wall: RgbaColor(hex: 0x23a64f), wallEdge: RgbaColor(hex: 0x8cffb3), wallDeep: RgbaColor(hex: 0x0b381b), accent: RgbaColor(hex: 0x6eff9e)),
            ZonePalette(name: "SOLAR CORONA",     hint: "FINAL BREACH // 420m TO BIG SKY",    wall: RgbaColor(hex: 0x42db76), wallEdge: RgbaColor(hex: 0xe0ffeb), wallDeep: RgbaColor(hex: 0x14592a), accent: RgbaColor(hex: 0xb4ffcb)),
        ]
    )

    public static let p39 = PhosphorPalette(
        id: "P39",
        label: "CRT: AMBER",
        isMono: true,
        bg: RgbaColor(hex: 0x090501),
        accent: RgbaColor(hex: 0xffb338),
        glowRgba: RgbaColor(255.0 / 255.0, 179.0 / 255.0, 56.0 / 255.0, 0.13),
        hud: RgbaColor(hex: 0xffb338),
        hudDim: RgbaColor(hex: 0x663c0d),
        hudBright: RgbaColor(hex: 0xffe6b3),
        turtleHead: RgbaColor(hex: 0xfff0cc),
        turtleShell: RgbaColor(hex: 0xffb842),
        turtleFlipper: RgbaColor(hex: 0xdb841a),
        exhaust: RgbaColor(hex: 0xffd27a),
        exhaustHot: RgbaColor(hex: 0xfff6de),
        star: RgbaColor(hex: 0xffd980),
        gem: RgbaColor(hex: 0xffe9b0),
        relic: RgbaColor(hex: 0xfff8e6),
        hazard: RgbaColor(hex: 0xff8a2b),
        hazardHot: RgbaColor(hex: 0xffe2b8),
        warning: RgbaColor(hex: 0xffd27a),
        shield: RgbaColor(hex: 0xffe9b0),
        magnet: RgbaColor(hex: 0xffd27a),
        turbo: RgbaColor(hex: 0xfff6de),
        chrono: RgbaColor(hex: 0xffc966),
        double: RgbaColor(hex: 0xffebb8),
        bgGlyph: RgbaColor(hex: 0x2e1a05),
        white: RgbaColor(hex: 0xfff5db),
        zones: [
            ZonePalette(name: "MOSS GROTTO",      hint: "DEEP CAVERN ASCENT",                 wall: RgbaColor(hex: 0xa86214), wallEdge: RgbaColor(hex: 0xffb338), wallDeep: RgbaColor(hex: 0x3d2205), accent: RgbaColor(hex: 0xffb338)),
            ZonePalette(name: "CRYSTAL AQUIFER",  hint: "PATROL DRONES // CROSS-CURRENTS",    wall: RgbaColor(hex: 0xbf7219), wallEdge: RgbaColor(hex: 0xffc457), wallDeep: RgbaColor(hex: 0x472806), accent: RgbaColor(hex: 0xffc24d)),
            ZonePalette(name: "ANCIENT RUINS",    hint: "LASER GATES // TURRETS & PODS",      wall: RgbaColor(hex: 0x995711), wallEdge: RgbaColor(hex: 0xffaa2b), wallDeep: RgbaColor(hex: 0x381e04), accent: RgbaColor(hex: 0xffb338)),
            ZonePalette(name: "SUNKEN CLOCKWORK", hint: "SWEEPING LASERS // TURRETS",         wall: RgbaColor(hex: 0xb36614), wallEdge: RgbaColor(hex: 0xffc761), wallDeep: RgbaColor(hex: 0x422305), accent: RgbaColor(hex: 0xffba42)),
            ZonePalette(name: "MAGMA CHIMNEY",    hint: "SEEKER MISSILES // BAIT INTO WALLS", wall: RgbaColor(hex: 0xcc6e14), wallEdge: RgbaColor(hex: 0xffd275), wallDeep: RgbaColor(hex: 0x4d2605), accent: RgbaColor(hex: 0xffbc42)),
            ZonePalette(name: "GLACIAL RIFT",     hint: "FROZEN NARROWS // CROSSWINDS",       wall: RgbaColor(hex: 0xd68a29), wallEdge: RgbaColor(hex: 0xffe8ad), wallDeep: RgbaColor(hex: 0x523209), accent: RgbaColor(hex: 0xffd980)),
            ZonePalette(name: "BIO ABYSS",        hint: "DEEP SONAR // SEEKER PODS",          wall: RgbaColor(hex: 0x8f4f0e), wallEdge: RgbaColor(hex: 0xffc252), wallDeep: RgbaColor(hex: 0x2e1703), accent: RgbaColor(hex: 0xffb338)),
            ZonePalette(name: "ASTRAL VOID",      hint: "GRAVITY RIFTS // FULL GAUNTLET",     wall: RgbaColor(hex: 0xb56a16), wallEdge: RgbaColor(hex: 0xffdc91), wallDeep: RgbaColor(hex: 0x402204), accent: RgbaColor(hex: 0xffcb63)),
            ZonePalette(name: "SOLAR CORONA",     hint: "FINAL BREACH // 420m TO BIG SKY",    wall: RgbaColor(hex: 0xe6a032), wallEdge: RgbaColor(hex: 0xfff4cc), wallDeep: RgbaColor(hex: 0x5e3808), accent: RgbaColor(hex: 0xffe6a3)),
        ]
    )
}
