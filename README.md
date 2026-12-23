# TrailStack

A local, privacy-first web app for stacking multiple long-exposure phone photos (such as 30-second iPhone Night Mode shots) into a single seamless long exposure or star-trail image.

**Live demo:** https://trailstack.abrarfayaz97.workers.dev

## Features

- **100% Client-Side Processing** — Full-resolution photos stay on your device; frames are stacked sequentially so iPhone Safari doesn't run out of memory.
- **HEIC / HEIF Support** — Decodes iPhone HEIC natively in Safari, with automatic `heic2any` fallback on Chrome/Firefox.
- **Stacking Modes** — Lighten (Max), Average (Mean), Screen, and Additive.
- **Comet Trails** — Taper star streaks toward glowing heads (forward or reverse) without dimming the dark sky or foreground.
- **Gap Filling** —
  - *Smart Bridge Fill* for short/medium gaps with collinear continuation & color matching to prevent cross-bridging parallel trails.
  - *Pole-Arc Fill* for large gaps, rotating moving star pixels around the celestial pole (with auto gap-angle and direction detection) while keeping the foreground static.
- **Frame-by-Frame Control** — Toggle individual frames on/off, reorder, sort by EXIF timestamp or filename, and auto-flag bright outliers (headlights, flashes, airplanes).
- **Non-Destructive Adjustments & Export** — Instant Exposure, Sky Darkness (black level), Contrast, Highlights, Saturation, Temperature, touch-friendly Compare slider, and JPEG/PNG export (with iOS Share Sheet support).
- **Built-in Demo** — Load 10 procedural Night Mode star-trail frames (with intentional gaps and an airplane outlier) to try everything right away.

## Run Locally

No build step required:

```bash
python3 -m http.server 4173
```

Then open `http://127.0.0.1:4173`.

## Deploy to Cloudflare Workers

```bash
npx wrangler deploy --config wrangler.jsonc
```
