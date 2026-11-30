# Terrapin Tunnel

An ASCII CRT arcade flyer built with zero runtime dependencies. Pilot a flying turtle upward through procedurally generated caverns, branching forks, relic alcoves, patrol drones, and pulsing laser gates, with a global Cloudflare KV leaderboard.

## Branches

- **`main`** — Original single-file v1 release (`turtle-tunnel.pages.dev`).
- **`v2`** — Deterministic seeded core, automated solvability & difficulty verifier, and relative off-center touch steering (`v2.turtle-tunnel.pages.dev`).

## Controls

- `WASD` / Arrow keys or pointer drag to steer
- `Space` / `Enter` start or restart, `P` pause, `C` phosphor palette, `M` audio, `V` CRT scanlines

## Local Dev & Deploy

Open `public/index.html` in a browser (offline fallback uses `localStorage`).

To deploy to Cloudflare Pages with the KV leaderboard:

```bash
cp wrangler.example.toml wrangler.toml
wrangler kv namespace create LEADERBOARD
# Paste the KV namespace ID into wrangler.toml (gitignored)
wrangler pages deploy public --project-name turtle-tunnel --branch main
```
