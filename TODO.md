# Terrapin Tunnel — TODO Board & Open Decisions

Persistent backlog of unresolved design decisions, playtester feedback, and experiments/metrics to measure before committing to gameplay or engine changes.

---

## Status Legend

- `[ ]` Open / not started
- `[?]` Open design decision (needs playtest data or product call before implementing)
- `[~]` Shipped — awaiting real-world playtester validation

---

## 1. Field Validation (Shipped Perf Work)

Origin: Playtester Note 1 — Zone 3+ dropped to 30–40 FPS and `[T]` Turbo blast-offs chugged heavily, making high-speed dodging difficult.

- [~] **Re-test Zone 3+ & `[T]` Turbo on the playtester's actual device/browser**
  - Shipped in `f3b73d9` + `4541739` + `4ec8026`: WebGL2 instanced ASCII renderer (`2` instanced draw calls + `1` GPU CRT shader pass, `0` CSS DOM overlays, `0` per-frame `fillText`/`shadowBlur`), Canvas2D glyph-atlas + row-strip cache fallback, `MAX_PARTICLES = 96`, zero-GC hot loop.
  - Lab results (`1920×1080`, `dpr=2`): `renderMs.avg = 0.22 ms`, `p95 = 0.4 ms`, `max = 0.4–0.5 ms`, locked `60 FPS`.
  - **What to confirm in the field:**
    - Does the playtester's device hit the `webgl2` path or fall back to `canvas2d`? (Check `window.__TERRAPIN__.getState().renderer`.)
    - Does Zone 3–9 + `[T]` Turbo blast-off now stay locked at 60 FPS (or 120 FPS on ProMotion) with zero hitches?
- [ ] **Measure sustained 5-minute mobile thermal behavior (iOS Safari & Android Chrome)**
  - Verify the GPU CRT fragment shader + 60/120Hz loop does not trigger mobile GPU thermal throttling after 3–5 minutes of continuous play.
  - Consider adaptive DPR step-down (`dpr` 2.0 → 1.5) only if sustained frame times exceed `16.6ms` for N consecutive frames.
- [ ] **Verify Firefox (Gecko) & Android WebView WebGL2 rendering in interactive sessions**
  - Confirm `webgl2` initializes cleanly (not falling back unexpectedly via `failIfMajorPerformanceCaveat`) and that `highp` scanlines look sharp on Windows/Linux/Android hardware.

---

## 2. Open Design Decisions (Unresolved)

### Decision A — Backward Movement / Airbrake Feel (Playtester Note 2)

> **Feedback:** Left/right and forward controls feel snappy and great in V3, which now makes moving backward feel slightly too easy—especially in Zone 1 where the slow scroll lets players loop around obstacles and sweep back to grab almost every dot. Playtester explicitly noted leaving it as-is is fine, or optionally trying a *Star Fox*-style ship airbrake where reversing/braking has resistance and doesn't track the finger 1:1.

- [?] **Decide whether to keep V3 symmetric 1:1 movement or add asymmetric backward braking**
  - **Option 1 — Keep V3 1:1 as-is (current behavior):** Zero mental math on any axis; Zone 1 generosity naturally disappears once Zone 2–3 speeds, cross-currents, sweeping lasers, and seekers kick in.
  - **Option 2 — Asymmetric downward/braking cap (Star Fox airbrake):** Keep left/right and forward instant, but cap downward (`+Y`) follow speed or add brief braking lag.
    - *Risk to watch:* Could re-introduce pointer-to-ship desync frustration (the exact V2 complaint!) and hurt rapid vertical retreats from sweeping lasers or seeker missiles in Zone 4+.
  - **Option 3 — Level/pacing solution instead of control throttling:** Keep controls 100% pure 1:1 on all axes, and if Zone 1 feels too "cheeseable," gently tighten Zone 1 scroll speed or star placement rather than degrading ship responsiveness.
- [ ] **Measure before deciding:**
  - Track Zone 1 star collection rate (`%` of spawned stars collected) across human runs vs. Zone 2–4.
  - Measure how often players rely on fast downward (`+Y`) snaps in Zones 3–9 (lasers, turrets, seekers) to see if backward resistance would cause unfair late-game deaths.
  - If prototyping Option 2, A/B test behind a query flag (e.g. `?airbrake=1`) and run `npm run verify` across all 14 seeds to check solver + Human-15Hz clear impact.

---

### Decision B — Boss Battles Every 3 Zones (Playtester Note 3)

> **Feedback:** Toy with a boss encounter every 3 zones (after Zones 3, 6, and 9): hit a clear straight corridor, play a cool boss entrance animation, dodge incoming boss fire while hitting special power-ups that launch rockets back at the boss, clear the boss in 3–4 hits, and advance into the next 3-zone act with an escalating boss. Playtester noted this shifts the core game from pure endless survival/high-score toward structured arcade acts.

- [?] **Decide product direction for Boss Battles**
  - **Option 1 — Core campaign progression:** Integrate bosses into the main run at the end of Zones 3, 6, and 9 (replacing or pacing transitions into Acts 2, 3, and the Big Sky breach).
  - **Option 2 — Separate Game Mode (`ARCADE` vs. `BOSS RUSH` / `CAMPAIGN`):** Keep classic endless-tunnel survival untouched for pure high-score chasing while offering bosses as a selectable mode.
- [?] **Open design & technical questions if pursued:**
  - **Arena & Corridor Generation:** How long is the straight-wall clear stretch (`openCorridor` rows) before and during the boss? Does scrolling slow down or hold steady while fighting the boss?
  - **Attack & Counter-Attack Loop:** Boss ASCII art silhouette + entrance animation, volley patterns (spread bolts, sweep beam, seeker salvos scaling across Boss 1 / Boss 2 / Boss 3), and rocket-pickup spawn cadence so the player always has safe, readable counter-attack windows (3–4 rocket hits to defeat).
  - **Scoring & Global Leaderboard (`top_scores_v2`):** Boss kills would change score curves significantly — decide whether to bump KV key / separate mode leaderboards so existing human high scores remain fair.
  - **Deterministic Seed Verification:** Boss RNG and patterns must remain 100% deterministic from the seed and pass automated clearance checks in `scripts/verify-seeds.ts` (including updating `SkilledSolver` / `HumanAutopilot` to collect boss rockets!).
- [ ] **Prototype scope (if greenlit):** Build a throwaway single-boss prototype at Zone 3 (`?boss=1`) to test whether the pace shift feels exhilarating or breaks the tunnel-flow trance before committing to all 3 bosses.

---

## 3. Measurement & Telemetry Backlog

Concrete measurements to capture before tuning gameplay or investing in further optimization:

- [ ] **Real-device performance profile matrix**
  - Capture `renderMs` (`avg`, `p95`, `max`), `renderer` (`webgl2` vs `canvas2d`), and rAF FPS during Zone 3+, Zone 5 Seekers, and `[T]` Turbo blast-offs across:
    - Mid-range Android phone (Chrome + WebView)
    - Older iPhone / iPad (iOS Safari)
    - Windows laptop (Chrome, Edge, Firefox)
    - 120Hz ProMotion MacBook / iPhone (verify `<= 8.33ms` frame budget holds cleanly)
- [ ] **Optional live perf HUD behind URL flag (`?perf=1`)**
  - Add a non-intrusive opt-in diagnostic readout (`FPS`, `renderMs`, `backend`, `particles`) via `?perf=1` so playtesters can screenshot exact numbers on their own hardware without opening DevTools.
- [ ] **Gameplay telemetry (local-only / playtest capture)**
  - Record death altitude & `crashCause` distribution across human runs (are deaths clustering in a specific zone or hazard?).
  - Record Zone 1 star-sweep percentage and average backward (`+Y`) travel speed to inform Decision A.
  - Record `[T]` Turbo activation count vs. frame-drop spikes.

---

## 4. Engineering & Optimization Backlog (Later)

Lower-priority ideas surfaced during architecture & performance research:

- [ ] **Lazy-load Canvas2D fallback (`renderer.ts` + `glyph-atlas.ts`)**
  - Right now both WebGL2 and Canvas2D renderers ship in the main JS chunk (`36.99 KB` Brotli). Dynamic-importing the Canvas2D fallback only when `webgl2` fails or `?renderer=2d` is set would trim ~6–8 KB Brotli from the critical path for 98%+ of users.
- [ ] **Automated perf & visual regression script**
  - Scripted `agent-browser` check that asserts `0` overflow across phone/tablet/desktop viewports, `0` console errors, `renderer === "webgl2"`, and `renderMs.p95 < 2.0ms` before deploys.
- [ ] **WebGL2 context-loss full recovery**
  - Currently `webglcontextlost` calls `preventDefault()`; add a `webglcontextrestored` handler that re-initializes shaders, VAOs, FBO, and glyph atlas (or seamlessly swaps to Canvas2D) if a mobile OS reclaims GPU memory after long backgrounding.
- [ ] **CRT shader polish ideas (optional, perf-gated)**
  - Subtle optional phosphor persistence trail (tiny exponential decay FBO ping-pong) — only if proven `< 0.5ms` on mobile GPUs and togglable via `SCAN`.
  - Evaluate ultra-subtle optional barrel curvature (keeping pointer coordinate un-warping exact if ever added).
