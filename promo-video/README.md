# Orion Studio Promo Video (`v1.6`)

Bilingual (**Simplified Chinese** & **English**) Remotion 4.x promotional film source for **Orion Studio v1.6** (1920×1080 @ 60fps, 33 seconds, zero voiceover — frame-synced procedural music & tactile UI foley).

## Compositions

- `PromoZH` — 33s Simplified Chinese launch film (`1920×1080`, `60fps`)
- `PromoEN` — 33s English launch film (`1920×1080`, `60fps`)
- `PosterZH` / `PosterEN` — 1280×720 clickable README poster frames

## Local Setup & Rendering

1. Install dependencies:
   ```bash
   npm ci
   ```
2. Generate the deterministic 33.000s stereo soundtrack (`public/audio/orion-promo-33s.wav`, gitignored to keep the repository lightweight):
   ```bash
   python scripts/generate_audio.py
   ```
   *(Requires `numpy` and `scipy`.)*
3. Preview interactively in Remotion Studio:
   ```bash
   npm run studio
   ```
4. Render MP4s and posters:
   ```bash
   npm run render:zh   # -> out/orion-studio-promo-zh.mp4
   npm run render:en   # -> out/orion-studio-promo-en.mp4
   npm run poster:zh   # -> ../docs/media/promo-poster-zh.png
   npm run poster:en   # -> ../docs/media/promo-poster-en.png
   ```
