# Salish 100 Voyage Playback

Interactive 7-day Global Positioning System (GPS) track replay of our Salish 100 windsurfing voyage from Olympia to Port Townsend across Puget Sound (July 17–23, 2026), built for zero-build deployment on Cloudflare Pages at `https://salish.thomasmanning.dev`.

## Architecture

- **Zero-build Cloudflare Pages static site (`public/`):** Pure HTML5, CSS custom properties (Dusk & Daylight themes), vanilla ES modules (`public/js/*.js`), and self-hosted Leaflet 1.9.4 (`public/vendor/leaflet/`).
- **Compact precompiled track data (`public/data/`):** Raw GPS Exchange Format (GPX) files stay outside `public/` under `by-date/YYYY-MM-DD/`. Running `npm run build:data` strips private extensions (such as Garmin heart-rate tags), clamps GPS dropouts, applies 3-meter time-synchronized Ramer-Douglas-Peucker simplification, and emits content-hashed delta-encoded JSON bundles (~6–16 KB per day uncompressed, ~27 KB Brotli total across all 7 days) plus a ~10 KB `overview.<hash>.json` for instant All-7-Days first paint.
- **Lazy per-day loading & immutable edge caching:** `public/_headers` sets 1-year `immutable` caching on content-hashed track bundles and vendored Leaflet assets, and `stale-while-revalidate` on HTML and `catalog.json`. Switching legs uses `history.pushState` with an in-memory cache so revisiting legs triggers zero additional requests.

## Adding the Remaining Riders' Tracks

1. Drop each new rider's daily GPX file into `by-date/YYYY-MM-DD/<Rider_Name>.gpx` and add their entry to `by-date/YYYY-MM-DD/tracks.json`.
2. Optionally set their display name and high-contrast color in `trip.json` under `"riders"` (or let `build_tracks.py` assign the next color from `riderPalette`).
3. Rebuild and verify:

```bash
npm run build:data
npm run validate
npm test
```

## Local Development & Verification

```bash
# Run local Cloudflare-Pages-compatible server with Brotli/gzip + _headers on http://127.0.0.1:8788
npm run dev

# Run pure ES module unit tests (Node 22 built-in test runner)
npm test

# Run headless Firefox UI/UX & performance verification across 360x800, 390x844, and 1280x800
npm run verify:ui
```

## Deploying to Cloudflare Pages (`salish.thomasmanning.dev`)

1. Connect the GitHub repository in the Cloudflare Pages dashboard:
   - **Framework preset:** `None`
   - **Build command:** *(empty)*
   - **Build output directory:** `public`
2. Add custom domain `salish.thomasmanning.dev` in Cloudflare Pages, then add a `CNAME` record at NearlyFreeSpeech.NET pointing `salish.thomasmanning.dev` → `<project>.pages.dev`.
3. Or deploy directly from the command line after `wrangler login`: `npm run deploy`.
