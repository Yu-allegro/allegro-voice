# Frontend Renderer Workbench Blueprint (`app/src`)

## System Overview

React 19 + TypeScript + Tailwind CSS v4 renderer application for Allegro Voice. Coordinates catalog browsing and filtering, Live2D character preview and manual framing (drag/wheel zoom), audio-synchronized playback with drag/keyboard timeline scrubbing, PJSK speech-bubble text editing, 2D costume switching, settings/OTA updates, and single-entry or batch whole-group video & dialogue text export.

## Local Interface & Invariants

### Root Files

- `main.tsx`: Mounts `<StrictMode><App /></StrictMode>` onto `#root` and loads `./index.css`.
- `App.tsx`: Exports `App()`, defining:
  - Resolution presets (`RESOLUTION_MAP`): `birthday` (`1024x1600`, 16:25 inner video), `portrait` (`970x1920`), `1080p` (`1920x1080`), `1440p` (`2560x1440`), `4k` (`3840x2160`).
  - Export formats (`FORMAT_INFO`): `mp4`, `webm_alpha` (`forceTransparent: true`), `mov_alpha` (`forceTransparent: true`).
  - Background presets (`BG_OPTIONS`): `archive`, `home`, `transparent`, `green`, `blue`, `custom`.
- `index.css`: Registers `@font-face` `FOT-RodinNTLGPro-DB` (`/game-ui/fot-rodinntlgpro-db.otf`), defines light/`:root` and `.dark` CSS custom properties (`--sv-accent`, `--sv-bg`, `--sv-card`, `--sv-card-muted`, `--sv-border`, `--sv-text`, `--sv-subtext`), `.stage-checkerboard`, `.thin-scroll`, and `.voice-timeline` range input styling.

### Local Invariants

- **Birthday vs. standard framing & bubble toggle**: Toggling between `birthday` (`16:25`) and any non-birthday viewport resets framing (`zoom: 1.09, offsetY: 12` and `showBubble: false` for birthday; `zoom: 1.2, offsetY: 0` and `showBubble: true` otherwise) and persists `videoFrame` in `localStorage`.
- **Blob-backed random audio access**: `loadSelectedEntry()` downloads the full WAV into a `Blob` and assigns an object URL to `<audio>` (revoking previous URLs on reload and unmount) so Chromium supports exact seeking/scrubbing.
- **Export lock & guaranteed preview recovery**: While `exportBusy` is `true`, sidebar switching (`inert={exportBusy}`), stage drag/zoom, timeline scrubbing, and export triggers are disabled. `restorePreview(reload)` always runs in `finally` to re-seek (or reload the active entry after group export) and unlock UI state.
- **Transparent format override**: Exporting `webm_alpha` or `mov_alpha` forces `bgPreset: 'transparent'` during frame capture and restores the prior background preset in `finally`.
- **WebCodecs hardware-first with automatic FFmpeg fallback**: For `mp4` with `hardware: true` and `status.acceptsEncodedVideo`, probes `canvasCodec(...)` and streams H.264 directly; if WebCodecs fails with `DOMException` or `'显卡未返回全部画面'` (and export was not cancelled), resets progress and retries automatically via raw RGBA + FFmpeg.
- **Non-destructive voice checks**: 1.8s after startup (or when clicking the top-bar check button while already synced with `newVoices === 0`), calls `backend.checkVoices()` without mutating the loaded catalog until the user triggers sync.

## Subdirectories & System Boundaries

- [`./components/README.md`](./components/README.md) — Settings and online OTA / shell update modal (`SettingsModal.tsx`).
- [`./lib/README.md`](./lib/README.md) — Domain TypeScript contracts (`types.ts`), authenticated loopback API client (`api.ts`), and voice timeline clock (`timeline.ts`).
- [`./stage/README.md`](./stage/README.md) — PixiJS v7 + Cubism 5 Live2D renderer (`VoiceStageEngine.ts`), 9-slice speech bubble canvas (`bubbleRenderer.ts`), and WebCodecs H.264 encoder (`canvasEncoder.ts`).

## Global Invariants

- **Renderer sandbox compliance**: No Node.js APIs are imported anywhere under `app/src/`. Host interactions go exclusively through `getDesktopBridge()` (`window.allegroVoice ?? window.sekaiVoice`), and asset/export APIs go exclusively through `backend` (`app/src/lib/api.ts`).
- **UI copy gate**: Every non-test `.ts`/`.tsx` file under `app/src/` MUST pass `scripts/check-ui-copy.mjs`.

## Global Side Effects

- Reads/writes browser `localStorage` keys (`sv_theme`, `videoFrame`, `fps`, `hardware`).
- Mutates `document.documentElement` class (`dark`) and CSS custom property `--sv-accent` to track active character accent color.
- Creates/revokes `blob:` audio URLs, drives `requestAnimationFrame` loops for playback and scrubbing, and controls HTML `<audio>` playback.
- Communicates with the Electron main process via `getDesktopBridge()` and the local Python backend via `fetch`.

## System Verification

- Run from repository root: `node scripts/check-ui-copy.mjs && npm --prefix app run test && npm --prefix app run build`
