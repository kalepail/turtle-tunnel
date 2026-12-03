# Terrapin Tunnel

[![Terrapin Tunnel — ASCII CRT Arcade Flyer](public/og-card.png)](https://terrapin.tyler.link)

An ASCII CRT arcade game built with TypeScript, Vite (zero web runtime dependencies), and native Swift/Metal for iOS & iPadOS — play live in your browser at [terrapin.tyler.link](https://terrapin.tyler.link) or download on the [Apple App Store](https://apps.apple.com/app/id6841933990). Fly a turtle up nine caves (Moss Grotto through Solar Corona) — dodging wall turrets, sweeping lasers, and cross-currents, baiting heat-seeking missiles into walls or hazards, and smashing obstacles with Turbo Shell — to break out into open sky at `3,780m` and drift into Deep Space.

## Controls

- **Keyboard:** `WASD` or Arrow keys to steer with V3 razor-sharp arcade kinematics (`46 cols/s` lateral, `30 rows/s` vertical, `~67ms` ramp, instant opposite-direction snap-reversal, and crisp stop-on-release), `Space` start/pause/resume/restart (`Enter` start/restart, `P`/`Esc` pause), `N` cycle verified seed, `B` toggle live AI solver, `C` phosphor palette, `M` audio.
- **Mouse / Touch:** Direct 1:1 locked-anchor relative steering everywhere (quick click to grab/ungrab or click-and-drag with desktop mouse; hold-to-drag with multi-touch relay on touchscreens, bottom thumb deck, and landscape rails) with zero acceleration inertia, persistent grab offset with zero regrabs, pixel-1 playfield-edge reversal, true wind/current drift through your grip, and continuous multi-substep swept collision & collectible anti-tunneling.
- **URL params:**
  - `?seed=TERRAPIN-08` — play a specific verified seed
  - `?autoplay=1` — watch the verified legal-input solver (`HumanAutopilot`) fly live (never submits to leaderboard)
  - `?renderer=2d|webgl` — force the Canvas2D glyph-atlas fallback (`2d`) or WebGL2 instanced GPU renderer (`webgl`, default)
  - `?perf=1` — enable the live performance HUD (`backend`, FPS, delivered `frameDtMs`, CPU `renderMs`, particle count)
  - `?start=1680` — jump to a specific altitude/zone to preview biomes (e.g. `1260` Clockwork, `1680` Magma Seekers, `2520` Bio Abyss, `3360` Solar Corona)
  - `?preview=summit` — jump near `3,780m` to preview the cavern breach into Free Sky & Deep Space

## Architecture

| Path | Role |
| --- | --- |
| `index.html` | Minimal Vite HTML entry with CRT cabinet markup, SEO/OG metadata, and module entry (`/src/main.ts`). |
| `src/types.ts` | Shared TypeScript domain contracts (`Obstacle` discriminated union, `Projectile`, `SimInput`, `SimEvent`, palettes, leaderboard, and seed manifest types). |
| `src/game-core.ts` | Pure deterministic simulation (`TerrapinSim`, Mulberry32 PRNG, fixed `1/60s` step, V3 scroll curve up to `30.1 rows/s`, single-pass 9-cavern escalation through Solar Corona up to `3,780m`, `FREE_SKY` transition, paired pincher spikes, burst wall turrets, brisk sweeping lasers, faster matador seekers, environmental currents, V3 snap-reversal keyboard & direct 1:1 swept-collision/pickup pointer physics, and kinematic safety invariants). Shared by browser and Node. |
| `src/solver.ts` | Legal-input receding-horizon beam-search solver (`SkilledSolver`), smooth continuous-curve pointer autopilot (`HumanAutopilot`), and baseline bots (`CenterBot`, `GreedyShortBot`) for difficulty auditing. |
| `src/scene-draw.ts` | Shared scene draw layer emitting backend-agnostic ASCII glyph, backdrop, HUD, overlay, and vector-line draw calls consumed by both the WebGL2 and Canvas2D backends. |
| `src/webgl-renderer.ts` | Primary WebGL2 instanced GPU renderer (instanced glyph batching, vector line pass, and GPU CRT scanline/curvature post-pass). |
| `src/glyph-atlas.ts` | Shared monospace glyph-atlas baker for the WebGL2 and Canvas2D rendering pipelines. |
| `src/renderer.ts` | Canvas2D glyph-atlas fallback renderer with 44-row strip caching, phosphor glow scaling, and automatic fallback when WebGL2 is unavailable or disabled via `?renderer=2d`. |
| `src/palettes.ts` | Phosphor CRT colorways (`RGB` Full Color, `P31` Classic Green, `P39` Amber CRT) and 9 biome palettes. |
| `src/audio.ts` | Zero-dependency procedural Web Audio synthesizer & looping chiptune / space-drift soundtrack. |
| `src/detmath.ts` | Bit-exact IEEE-754 deterministic trig/hypot helpers shared with native Swift (`ios/Sources/Core/DetMath.swift`) for cross-engine replay parity (`SIM_VERSION = 2`). |
| `src/replay.ts` | Canonical tick-input recorder and compact `tt1` / `tt1+deflate-raw` replay encoder/decoder for server-side fair-play verification. |
| `src/verified-seeds.ts` | Canonical 14-seed bank matching `public/seeds.json`. |
| `src/leaderboard.ts` | Durable offline pending-run queue (`localStorage` + `navigator.locks`), backoff sync engine, and `/api/scores` client. |
| `src/main.ts` | Responsive viewport/cabinet layout (desktop, tablet, phone, iPhone Duo), fixed-timestep rAF loop with world interpolation, dual-mode touch/pointer steering, `?perf=1` / `?renderer=` wiring, and UI controls. |
| `src/styles.css` | CRT bezel, phosphor scanlines, responsive layout, and touch-deck styles. |
| `public/` | Static assets copied verbatim to `dist/` (`seeds.json`, `_headers`, icons, OG card, manifest, `robots.txt`, `sitemap.xml`). |
| `scripts/verify-seeds.ts` | Headless Node verifier proving end-to-end Summit Clears, pointer-path clears (`HumanAutopilot`), and difficulty balance (runs natively on Node 22.18+/24+). |
| `functions/api/scores.ts` | Typed Cloudflare Pages Function backed by Cloudflare D1 (`migrations/0001_leaderboard.sql`) that deterministically replays submitted runs before ranking and issues receipt acks for safe offline queue flush. |
| `ios/` | Native iOS & iPadOS Swift/Metal app (120 Hz ProMotion CRT shader, Core Haptics, GameController, bit-exact `DetMath`/`TerrapinSim`, and durable offline sync queue). |

## Development, Build & Verification

Requires Node.js 22.18+ (or 24+ for native `.ts` execution without flags).

```bash
npm install           # Install dev-only tooling (Vite + TypeScript; zero browser runtime deps)
npm run dev           # Local Vite dev server with HMR
npm run typecheck     # Strict TypeScript check across app, scripts, and Pages Functions
npm run build         # Minified production bundle in dist/ + raw / gzip / brotli asset report
npm run preview       # Preview the production dist/ build locally
npm run verify        # Verify all 14 seeds in public/seeds.json in parallel (3,780m Summit Clear)
npm run verify:cached # Content-hash cached verify used by deploy (re-runs only on sim or seed changes)
npm run verify:deep   # Also fuzz-test 25 random seeds end-to-end
```

Every published seed must pass automated Summit Clear and challenge gates:

1. **Strict Summit Clear:** `SkilledSolver` reaches `FREE_SKY` (`3,780m`, all 9 caverns through Solar Corona) using legal keyboard inputs only, with zero power-ups, and encounters all hazard types.
2. **Power-Up Summit Clear:** Reaches `FREE_SKY` (`3,780m`) with power-ups active.
3. **Pointer-Path Summit Clear:** `HumanAutopilot` reaches `FREE_SKY` (`3,780m`) via continuous pointer steering (core subset by default, or all seeds via `--pointer`).
4. **Human cadence:** Survives through `3,780m` (all 9 caverns) at 15 Hz decision rate.
5. **Determinism:** Identical `(tick, score, distance, x, y)` across repeated runs.
6. **Challenge floor:** `CenterBot` and `GreedyShortBot` must crash early, and lethal pressure must stay `>= 15%`.

## Cloudflare Pages Deploy

Production builds output hashed, minified JS/CSS + minified HTML into `dist/`. `public/_headers` configures immutable 1-year caching for `/assets/*`, and Cloudflare Pages serves edge Brotli (`br`) and Gzip (`gzip`) compression automatically.

```bash
cp wrangler.example.toml wrangler.toml
wrangler d1 create terrapin-leaderboard-prod
# Paste the D1 database_id into wrangler.toml (gitignored), then migrate:
wrangler d1 migrations apply terrapin-leaderboard-prod --remote -y
npm run deploy
```

For multiple Wrangler profiles, pass `-- --profile <name>` to `npm run deploy`.
