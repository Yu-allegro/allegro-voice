# Allegro Voice

A lightweight desktop player and offline recorder for Project SEKAI Live2D voice lines — no Unity required.

`by Y.M.Z` ([Yu-allegro](https://github.com/Yu-allegro)) · `MIT`

---

## Overview

Built for previewing and capturing birthday, anniversary, and home-screen Live2D voice performances directly on the desktop.

- **Stage Preview**: Recreates archive and home-screen scenes alongside transparent, chroma-key, and custom backgrounds, with free framing, timeline scrubbing, and live dialogue editing.
- **Offline Export**: Single-pass 60fps capture to MP4, transparent WebM, and transparent MOV in landscape or portrait presets, for a single line or a whole group (with dialogue text sidecars).
- **Standalone Distribution**: Windows releases bundle a self-contained backend — no local Python setup needed.

---

## Getting Started

### Download

Grab the Windows installer or portable build from [Releases](https://github.com/Yu-allegro/allegro-voice/releases).

- Video export requires `ffmpeg` on `PATH` (e.g. `winget install Gyan.FFmpeg`) or configured in Settings.
- Release binaries are unsigned; on Windows SmartScreen, choose **More info → Run anyway** on first launch.

### Build from Source

Requires `Node.js 22+`, `Python 3.10+`, and `ffmpeg`.

```bash
npm --prefix app ci
pip install -r backend/requirements-dev.txt

# Verify & run in dev mode
npm run verify
npm run electron:dev

# Build frozen backend & Windows installers
npm run build:backend
npm --prefix app run build:win
```

---

## Notes & License

- Made for personal study, preview, and non-commercial creative use. Not affiliated with SEGA, Colorful Palette, Crypton Future Media, or Live2D Inc.
- Original source code is released under the [MIT License](LICENSE). Third-party SDKs, fonts, and UI assets remain the property of their respective copyright holders — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
