# Desktop Application Package Blueprint (`app`)

## System Overview

The `allegro-voice-app` package combines the Electron 35 desktop host (`electron/`), the React 19 / Vite 6 / Tailwind CSS v4 / PixiJS v7 frontend workbench (`src/`), and static UI / Live2D Cubism 5 runtime assets (`public/`). It supports both lightweight web OTA updates (replacing `app/dist/` assets dynamically) and full Windows x64 `portable`/`nsis` builds (`electron-builder.yml`).

## Local Interface & Invariants

### Package Configuration & Build Entrypoints

- `package.json` (`allegro-voice-app`):
  - `npm run dev` — Vite dev server on strict port `5178`.
  - `npm run build` — `tsc -b && vite build` outputting bundled renderer assets to `app/dist/`.
  - `npm run test` — `vitest run` executing frontend unit tests (`timeline.test.ts`, `bubbleRenderer.test.ts`).
  - `npm run electron:dev` — launches Electron against `electron/main.cjs`.
  - `npm run build:win` — `npm run build && electron-builder --win --config electron-builder.yml` emitting Windows x64 portable/setup artifacts to `app/release/`.
  - `npm run check:ui-copy` — runs `node ../scripts/check-ui-copy.mjs`.
- `index.html`: Loads `./vendor/live2dcubismcore.min.js` synchronously before `/src/main.tsx` mounts into `#root`.
- `vite.config.ts`: Configures `base: './'`, React + Tailwind Vite plugins, dev server port `5178` (`strictPort: true`), output `dist/`, `emptyOutDir: true`, and `chunkSizeWarningLimit: 1800`.
- `tsconfig.json`: Strict TypeScript (`ES2022`, `noEmit: true`, `strict: true`, `noUnusedLocals: true`, `noUnusedParameters: true`, `noFallthroughCasesInSwitch: true`) covering `src/`.
- `electron-builder.yml`: Bundles `dist/**/*`, `electron/**/*`, and `package.json` into `app.asar`, copies `../backend/dist/allegro-voice-backend` (frozen `--onedir` Python runtime) to `resources/backend`, uses `build/icon.ico`, and targets Windows x64 `portable` and `nsis` (`AllegroVoice-${version}-{portable,setup}.exe`).
- Static runtime assets (`public/` & `build/`):
  - `public/vendor/live2dcubismcore.min.js` — official Live2D Cubism 5 Web SDK core (provides `window.Live2DCubismCore`).
  - `public/game-ui/` — `bg_base_r30_wh.png`, `balloon_talk_direction_wh.png`, `bg_common_ptn_dot_s.png`, `bg_sekai.png`, `fot-rodinntlgpro-db.otf`.
  - `build/icon.ico`, `build/icon.png` — application packaging icons.

### Local Invariants

- **Relative asset resolution (`base: './'`)**: Vite MUST emit relative asset paths so bundled `app/dist/` and extracted OTA directories under `userData/ota/` resolve `./vendor/` and `./game-ui/` identically via `app://local/`.
- **Cubism Core load order**: `./vendor/live2dcubismcore.min.js` MUST execute before `/src/main.tsx` so `window.Live2DCubismCore` exists prior to Pixi Live2D initialization.
- **Version alignment**: `app/package.json` `version` is reported as `appInfo.shellVersion` and is matched strictly by `scripts/build-ota.mjs` when indexing Windows shell installers.
- **Windows build integrity hygiene**: On Windows workspaces carrying `Low Mandatory Level`, run `build:win` with `TEMP`/`TMP` pointed at a writable workspace temp directory (`.cache/tmp`) and restore `Medium Mandatory Level` on generated executables/DLLs (`icacls ... /setintegritylevel Medium`) before launching or publishing.

## Subdirectories & System Boundaries

- [`./electron/README.md`](./electron/README.md) — Electron main process, `app://` protocol, Python backend lifecycle, encrypted config, and OTA updater.
- [`./src/README.md`](./src/README.md) — React 19 UI workbench, PixiJS/Live2D stage engine, API client, and settings modal.

## Global Invariants

- Strict privilege separation: renderer runs sandboxed (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`), communicating with OS resources exclusively via `electron/preload.cjs` and with asset/export tooling exclusively via authenticated loopback HTTP.
- Incremental web OTA updates are preferred for all `app/src/` changes; full Windows EXE rebuilds are required only when `app/electron/`, native dependencies, icons, or packaged `backend/` resources change.

## Global Side Effects

- Build commands overwrite `app/dist/` and `app/release/` (both gitignored).
- Runtime side effects are governed by [`./electron/README.md`](./electron/README.md) and [`./src/README.md`](./src/README.md).

## System Verification

- Run from repository root: `npm --prefix app run check:ui-copy && npm --prefix app run test && npm --prefix app run build`
- Full verification including Electron startup smoke test from repository root: `npm run verify`
