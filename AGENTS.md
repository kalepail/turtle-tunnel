# Terrapin Tunnel

## CRT Screen UI
- Render every control, modal, label, and prompt inside `#crtScreen` directly on the ASCII character grid (`src/scene-draw.ts`) using the active phosphor palette (`p.*`) and bracket/chevron ASCII conventions (`[ ] SFX: OFF`, `[X] SFX: ON`, `[ NEW RUN ]`, `> NEW RUN <`).
- When an in-screen control needs a native DOM event (for example iOS Safari click activation or keyboard accessibility), place a transparent, borderless `<button>` hit-target over those exact grid cells so all visible rendering stays on the ASCII canvas.
- Reserve styled HTML hardware buttons strictly for the outer cabinet bezel (`crt-top-bar`, `crt-controls`, `settings-overlay`).

## Mobile Audio (iOS Safari)
- Keep audio OFF by default (`enabled = false`); unlock `AudioContext` and silently prime the `<audio>` element inside a native `click` on the initial modal `[ ] SFX` toggle or bezel `SFX` control so subsequent touch-and-drag starts play immediately on `pointerdown`.
- Resume both `'suspended'` and iOS `'interrupted'` `AudioContext` states synchronously in the same gesture turn as `<audio>.play()`.
