#include <metal_stdlib>
using namespace metal;

// =============================================================================
// TERRAPIN TUNNEL — METAL SHADING LANGUAGE PIPELINES
// Exact 1:1 port of src/webgl-renderer.ts (GLYPH_VS/FS, LINE_VS/FS, CRT_VS/FS)
// =============================================================================

struct GlyphInstance {
    float4 rect;   // x, y, w, h in logical points (top-left origin)
    float4 color;  // r, g, b, a (straight alpha; shader outputs premultiplied)
    float2 meta;   // x = atlas slot (0 = solid rect, 1..94 = ASCII 33..126), y = glowNorm [0, 1]
    float2 _pad;
};

struct GlyphUniforms {
    float2 cssSize;
    float2 shake;
    float2 slotSize;
    float2 atlasSize;
    float2 tightInset;
    float2 _pad;
};

struct GlyphVarying {
    float4 position [[position]];
    float2 uv;
    float4 color;
    float glow;
    float isRect;
};

vertex GlyphVarying glyphVertex(
    uint vid [[vertex_id]],
    uint iid [[instance_id]],
    const device GlyphInstance* instances [[buffer(0)]],
    constant GlyphUniforms& u [[buffer(1)]]
) {
    GlyphVarying out;
    const GlyphInstance inst = instances[iid];

    // Triangle strip unit quad: (0,0), (1,0), (0,1), (1,1)
    float2 quad = float2(float(vid & 1u), float((vid >> 1u) & 1u));
    float2 pos = inst.rect.xy + quad * inst.rect.zw + u.shake;
    float2 ndc = float2(
        (pos.x / u.cssSize.x) * 2.0 - 1.0,
        1.0 - (pos.y / u.cssSize.y) * 2.0
    );
    out.position = float4(ndc, 0.0, 1.0);

    float slot = inst.meta.x;
    out.isRect = slot < 0.5 ? 1.0 : 0.0;
    float col = slot - 16.0 * floor(slot / 16.0);
    float row = floor(slot / 16.0);
    float2 inset = (slot >= 0.5 && inst.meta.y <= 0.001) ? u.tightInset : float2(0.5);
    float2 uv0 = (float2(col, row) * u.slotSize + inset) / u.atlasSize;
    float2 uv1 = ((float2(col, row) + 1.0) * u.slotSize - inset) / u.atlasSize;
    out.uv = mix(uv0, uv1, quad);
    out.color = inst.color;
    out.glow = inst.meta.y;
    return out;
}

fragment float4 glyphFragment(
    GlyphVarying in [[stage_in]],
    texture2d<float> atlas [[texture(0)]],
    sampler atlasSampler [[sampler(0)]]
) {
    if (in.isRect > 0.5) {
        float a = in.color.a;
        return float4(in.color.rgb * a, a);
    }

    float3 s = atlas.sample(atlasSampler, in.uv).rgb;
    float core = s.r;
    float g = in.glow;
    if (g <= 0.001) {
        float a = core * in.color.a;
        if (a < 0.003) {
            discard_fragment();
        }
        return float4(in.color.rgb * a, a);
    }

    float wideMix = clamp((g - 0.42) * 1.72, 0.0, 1.0);
    float halo = mix(s.g, s.b, wideMix) * min(1.0, g * 1.12);
    float a = (core + halo * (1.0 - core) * 0.92) * in.color.a;
    if (a < 0.003) {
        discard_fragment();
    }
    float3 rgb = min(float3(1.0), in.color.rgb * (1.0 + core * g * 0.14));
    return float4(rgb * a, a);
}

// =============================================================================
// EXPANDED SCREEN-SPACE QUAD LINES
// =============================================================================

struct LineVertex {
    float2 pos;
    float2 _pad;
    float4 color;
};

struct LineUniforms {
    float2 cssSize;
    float2 shake;
};

struct LineVarying {
    float4 position [[position]];
    float4 color;
};

vertex LineVarying lineVertex(
    uint vid [[vertex_id]],
    const device LineVertex* verts [[buffer(0)]],
    constant LineUniforms& u [[buffer(1)]]
) {
    LineVarying out;
    const LineVertex v = verts[vid];
    float2 pos = v.pos + u.shake;
    float2 ndc = float2(
        (pos.x / u.cssSize.x) * 2.0 - 1.0,
        1.0 - (pos.y / u.cssSize.y) * 2.0
    );
    out.position = float4(ndc, 0.0, 1.0);
    out.color = v.color;
    return out;
}

fragment float4 lineFragment(LineVarying in [[stage_in]]) {
    float a = in.color.a;
    return float4(in.color.rgb * a, a);
}

// =============================================================================
// SINGLE-PASS FULLSCREEN-TRIANGLE CRT POST-PROCESS
// =============================================================================

struct CrtUniforms {
    float2 texSize;
    float dpr;
    float scanPitch;
    float scanAlpha;
    float isMono;
    float time;
    float rollAmp;
    float4 accent; // xyz = phosphor accent rgb
};

struct CrtVarying {
    float4 position [[position]];
    float2 uv;
};

vertex CrtVarying crtVertex(uint vid [[vertex_id]]) {
    CrtVarying out;
    // Fullscreen triangle (no VBO needed)
    float x = float((vid & 1u) << 2u) - 1.0;
    float y = float((vid & 2u) << 1u) - 1.0;
    out.position = float4(x, y, 0.0, 1.0);
    // Metal texture UV origin is top-left: NDC (-1, +1) -> UV (0, 0), NDC (+1, -1) -> UV (1, 1)
    out.uv = float2(x * 0.5 + 0.5, 0.5 - y * 0.5);
    return out;
}

fragment float4 crtFragment(
    CrtVarying in [[stage_in]],
    texture2d<float> scene [[texture(0)]],
    sampler sceneSampler [[sampler(0)]],
    constant CrtUniforms& u [[buffer(0)]]
) {
    float3 base = scene.sample(sceneSampler, in.uv).rgb;

    // Subtle 4-tap phosphor glass halation (light scattering inside CRT glass face)
    float2 halOff = float2(1.65 * u.dpr) / u.texSize;
    float3 hal = (
        scene.sample(sceneSampler, in.uv + float2( halOff.x,  halOff.y)).rgb +
        scene.sample(sceneSampler, in.uv + float2(-halOff.x,  halOff.y)).rgb +
        scene.sample(sceneSampler, in.uv + float2( halOff.x, -halOff.y)).rgb +
        scene.sample(sceneSampler, in.uv + float2(-halOff.x, -halOff.y)).rgb
    ) * 0.25;
    float3 col = base + hal * 0.13;

    // Resolution-aware anti-aliased coprime scanlines (zero moire at any DPR)
    // Metal [[position]].y is already top-down in framebuffer pixels
    float cssY = in.position.y / u.dpr;
    float scanPhase = fract(cssY / u.scanPitch);
    float scanDark = smoothstep(0.36, 0.72, scanPhase) * u.scanAlpha;
    col *= (1.0 - scanDark);

    // Authentic 3px RGB aperture-grille triad (disabled on monochrome P31/P39 phosphors)
    if (u.isMono < 0.5) {
        float cssX = in.position.x / u.dpr;
        float fx = floor(cssX);
        float triad = fx - 3.0 * floor(fx / 3.0);
        float3 mask = triad < 0.5
            ? float3(1.032, 0.978, 0.978)
            : (triad < 1.5
                ? float3(0.978, 1.022, 0.978)
                : float3(0.978, 0.978, 1.032));
        col *= mask;
    }

    // Smooth GPU-driven 7.5s vertical refresh scan bar (disabled when u.rollAmp == 0 / Reduce Motion)
    float uvYTop = in.uv.y;
    if (u.rollAmp > 0.0001) {
        float rollCenter = fract(u.time / 7.5) * 1.32 - 0.16;
        float rollDist = abs(uvYTop - rollCenter) / 0.095;
        float rollBand = max(0.0, 1.0 - rollDist);
        col += float3(u.rollAmp * rollBand * rollBand);
    }

    // Subtle top-left diagonal CRT glass reflection
    float diag = clamp(1.0 - ((in.uv.x * 0.72 + uvYTop * 0.72) / 0.42), 0.0, 1.0);
    col += float3(0.044 * diag * diag);

    // Curved-tube radial vignette + soft bezel edge darkening + faint phosphor edge bounce
    float2 d = (in.uv - 0.5) * 2.0;
    float r2 = dot(d, d);
    float vig = 1.0 - smoothstep(0.68, 2.05, r2) * 0.66;
    col *= vig;

    float2 edgeDist = min(in.uv, 1.0 - in.uv) * u.texSize / u.dpr;
    float edgeMin = min(edgeDist.x, edgeDist.y);
    col *= mix(0.58, 1.0, smoothstep(0.0, 18.0, edgeMin));
    col += u.accent.rgb * (1.0 - smoothstep(0.0, 2.5, edgeMin)) * 0.06;

    return float4(col, 1.0);
}
