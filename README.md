# Allegro Voice

By [Y.M.Z](https://github.com/Yu-allegro)

A lightweight desktop Live2D voice player and offline batch video recorder for Project SEKAI birthday, anniversary, and home-screen voice lines. Built without Unity using **Electron 35 + React 19 + PixiJS v7 + Live2D Cubism 5 Web SDK** and a **Python 3 (`unity_rs` / `cridecoder` / FFmpeg)** loopback backend.

---

## Key Features

- **Precision Timeline & Live2D Stage**:
  - Click or drag the timeline to scrub; release to resume playback. Arrow keys step 0.1s; `Home` / `End` jump to the start or end.
  - Scroll to zoom and drag to reframe the character in real time.
- **Faithful Visual Presets & Custom Backgrounds**:
  - **Character Archive** (blurred Shibuya background, soft haze, dot-pattern overlay, 10 deterministic floating particles, speech bubble) and **Home Screen** presets, plus **Transparent**, **Green Screen**, **Blue Screen**, and **Custom Image**.
  - 9-slice speech bubble (`bg_base_r30_wh.png`) with directional tail and auto-shrinking typography; toggle bubble visibility, edit/translate text live, or restore original Japanese dialogue with one click.
  - Includes **16:25 Birthday Template (`1024 × 1600`)**, **Portrait (`970 × 1920`)**, **1080p**, **1440p (2K)**, and **4K** framing.
- **Single-Pass 60fps Offline Video Export**:
  - Decodes CRI ACB voice audio to WAV via `cridecoder` and computes a 60fps RMS mouth-open envelope, stepping WebGL frames directly into FFmpeg (with WebCodecs hardware-accelerated H.264 support for MP4 and automatic FFmpeg fallback).
  - Exports **MP4 (H.264)**, **Transparent WebM (VP9 `yuva420p`)**, and **Transparent MOV (ProRes 4444)** with configurable tail duration (default 5.0s).
  - Supports single-entry export and **one-click batch group export** with `.txt` / `.json` dialogue sidecars.
- **Public Sync, Costumes & Optional Local Snapshot**:
  - Syncs public JP masterdata mirrors and downloads required AssetBundles on demand.
  - Supports switching 2D Live2D costumes per character and optionally reading a user-configured local data snapshot directory.
- **Self-Contained Desktop Distribution**:
  - Windows installers bundle a standalone frozen Python backend (`allegro-voice-backend.exe`) so end users do **not** need Python installed.
  - Existing `SekaiVoice` desktop settings (`config.json`) are migrated automatically on first launch.

---

## Download & Requirements

1. Download `AllegroVoice-<version>-setup.exe` (installer) or `AllegroVoice-<version>-portable.exe` (portable) from [GitHub Releases](https://github.com/Yu-allegro/allegro-voice/releases), and verify against `SHA256SUMS.txt`.
2. **FFmpeg**: Video export requires `ffmpeg` on your system `PATH` (for example on Windows: `winget install Gyan.FFmpeg`) or configured manually in **Settings → FFmpeg**.
3. **Windows SmartScreen Notice**: Release binaries are currently unsigned. If Windows SmartScreen displays a warning on first launch, choose **More info → Run anyway** (or build from source using the instructions below).

---

## Repository Structure

| Path | Role |
| :--- | :--- |
| [`app/`](./app/README.md) | Electron 35 host shell (`electron/`), React 19 + Vite 6 + PixiJS v7 workbench (`src/`), and static UI/Cubism runtime assets (`public/`) |
| [`backend/`](./backend/README.md) | Local Python 3 loopback server (`127.0.0.1`): masterdata sync, Live2D/motion/voice unpacking (`unity_rs`, `cridecoder`), lip-sync extraction, and streaming FFmpeg export |
| [`scripts/`](./scripts/README.md) | End-to-end verification (`verify.mjs`), UI copy guard (`check-ui-copy.mjs`), frozen backend builder (`build-backend.mjs`), and OTA bundler (`build-ota.mjs`) |
| [`.github/`](./.github/workflows/ci.yml) | Automated CI verification, Gitleaks secret scan, Windows release build, and Dependabot configuration |

---

## Development, Verification & Packaging

### Prerequisites

- **Node.js 22+** (CI uses Node 24)
- **Python 3.10+** (verified on Python 3.12 / 3.13)
- **FFmpeg** available on `PATH`

### Setup & Run

```bash
# Install frontend & Electron dependencies
npm --prefix app ci

# Install Python backend dependencies (add -dev for PyInstaller packaging)
pip install -r backend/requirements-dev.txt

# Run the full 5-step verification suite (UI copy guard, Python tests, Vitest, build, Electron smoke test)
npm run verify

# Or run fast checks without launching Electron
npm run verify:fast
```

### Build Windows Installers

```bash
# 1. Freeze Python backend (--onedir) and run --self-test
npm run build:backend

# 2. Build frontend & Windows Setup / Portable installers into app/release/
npm --prefix app run build:win

# 3. Smoke-test the packaged executable
node scripts/verify.mjs --packaged
```

> **Windows Note**: If building inside a directory with restricted temp permissions, point `TEMP` and `TMP` to a writable folder such as `.cache/tmp`, and ensure generated binaries under `app/release/` have `Medium` integrity level before distributing.

---

## Disclaimer & Licensing

- **Original Source Code**: Licensed under the [MIT License](LICENSE).
- **Third-Party SDKs, Fonts & Assets**: `app/public/vendor/live2dcubismcore.min.js` (Live2D Cubism SDK Core) and `app/public/game-ui/*` (Project SEKAI UI sprites and Fontworks `FOT-RodinNTLGPro-DB`) are **not** covered by the MIT License. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full terms and copyright notices.
- **No Affiliation**: Not affiliated with, endorsed by, or connected to SEGA, Colorful Palette, Crypton Future Media, or Live2D Inc. Provided **"AS IS"** for personal study, preview, and non-commercial creative use.
