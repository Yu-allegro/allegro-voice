# Electron Desktop Shell (`app/electron`)

## Overview

Desktop host shell and sandboxed IPC bridge for Allegro Voice (Electron 35, `appId: com.allegro.voice`, `productName: Allegro Voice`). `main.cjs` registers the privileged `app://` protocol (serving verified OTA web bundles newer than `shellVersion` with fallback to bundled `app/dist`), spawns and supervises the local Python loopback backend (packaged `allegro-voice-backend` binary or source `backend/sekai_voice_backend.py`), performs one-time legacy `SekaiVoice` config migration, handles OS file/folder dialogs, executes GitHub Release or custom SHA-256-verified OTA update checks, and implements the `ALLEGRO_VOICE_SMOKE_TEST=1` startup gate. `preload.cjs` exposes the strictly whitelisted `window.allegroVoice` (and compatibility alias `window.sekaiVoice`) IPC API to the renderer.

## Interface

### Preload Bridge (`preload.cjs` -> `window.allegroVoice` / `window.sekaiVoice`)

| Method | IPC Channel (`main.cjs`) | Return / Contract |
| :--- | :--- | :--- |
| `getBackendConnection()` | `backend:getConnection` | `{ baseUrl, token, pid } \| null` |
| `restartBackend()` | `backend:restart` | `{ ok, conn?, error? }` |
| `getAppInfo()` | `app:getInfo` | `{ platform: 'electron', shellVersion, webVersion, otaActive, defaultOutputDir, cacheDir }` |
| `loadConfig()` | `config:load` | `AppConfig` (`serverUrl`, `username`, `password`, `updateManifestUrl`, `localServerDir`, `ffmpegPath`, `outputDir`) |
| `saveConfig(cfg)` | `config:save` | `{ ok: true }` |
| `importServerJson()` | `config:importServerJson` | `{ ok, canceled?, serverUrl?, username?, password?, error? }` |
| `pickImage()` | `dialog:pickImage` | `{ ok, canceled?, path?, dataUrl? }` (`png`, `jpg`, `jpeg`, `webp`) |
| `pickDir(title?)` | `dialog:pickDir` | `{ ok, canceled?, path? }` |
| `pickExecutable(title?)` | `dialog:pickExecutable` | `{ ok, canceled?, path? }` |
| `openPath(targetPath)` | `shell:openPath` | `{ ok, error? }` (validates directory target, creates if missing, then opens in OS shell) |
| `openExternal(targetUrl)` | `shell:openExternal` | `{ ok, error? }` (opens `https:` URLs in system browser) |
| `checkUpdate(cfg)` | `update:check` | `{ ok, source?, manifest?, hasWebUpdate?, hasShellUpdate?, latestVersion?, releaseUrl?, releaseNotes?, error? }` |
| `applyWebUpdate(cfg, manifest)` | `update:applyWeb` | `{ ok, version?, error? }` |
| `downloadShellUpdate(cfg, manifest)` | `update:downloadShell` | `{ ok, filePath?, error? }` |
| `resetOta()` | `update:resetOta` | `{ ok: true }` |
| `reloadApp()` | `app:reload` | `void` |

### Protocol, Child Process & Environment Contracts (`main.cjs`)

- **Custom protocol**: `app://local/<relPath>` registered as privileged (`standard`, `secure`, `supportFetchAPI`, `corsEnabled`, `stream`). Resolves files from `ota.activeDir` first, then falls back to `app/dist`.
- **Backend spawn handshake**: Executes frozen `allegro-voice-backend(.exe)` when packaged (or `python` / `py -3` / `python3` on `backend/sekai_voice_backend.py` in dev) with `--port 0 --cache-dir <userData>/data-cache --local-server-dir <cfg.localServerDir>` and `ALLEGRO_VOICE_TOKEN` in environment variables. Scans all newline-delimited stdout lines for `READY { "port": <int>, "pid": <int> }` (20s timeout).
- **Smoke-test mode**: `ALLEGRO_VOICE_SMOKE_TEST=1` (or `SEKAI_VOICE_SMOKE_TEST=1`) redirects `userData` to `<repo>/.cache/smoke-userdata`, suppresses modal error dialogs, verifies `GET /api/health` and `Boolean(window.Live2DCubismCore && document.getElementById("root"))` on `did-finish-load` (25s timeout), kills the backend, and exits with code `0` or `1`.

## Invariants

- **Strict renderer sandboxing**: `BrowserWindow` MUST be configured with `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`. All host capabilities cross `preload.cjs` via `ipcRenderer.invoke`.
- **Path containment (`safeJoin`)**: Both `app://` asset serving and OTA ZIP extraction MUST resolve paths inside their target root (`activeDir`, `bundledDistDir`, or `stagingDir`). Any traversal entry in an OTA archive immediately aborts extraction and deletes `stagingDir`.
- **Chromium cache collision avoidance**: Backend cache MUST reside in `<userData>/data-cache` rather than `<userData>/cache` to avoid case-insensitive collision with Chromium's `Cache` directory on Windows.
- **OTA integrity and rollback safety**: `readOtaMeta()` requires `compareSemver(meta.version, pkgJson.version) > 0` and containment inside `userPaths().otaDir`. `update:applyWeb` and `update:downloadShell` fail closed unless a valid 64-char hex `sha256` and safe version token are present, and verify `index.html` exists in `stagingDir` before atomically switching `ota/meta.json`.
- **Scoped Basic Auth**: HTTP `Authorization: Basic ...` is attached only when `new URL(targetUrl).origin === new URL(cfg.serverUrl).origin`, preventing credential leakage to unrelated hosts.
- **Backend process cleanup**: `stopBackend()` pings `POST /api/shutdown` and terminates the backend process tree (`taskkill /PID ... /T /F` on Windows) on `before-quit`, `window-all-closed`, `backend:restart`, and smoke-test termination.
- **Window geometry**: Main window starts at `1440x920` with minimum bounds `1040x700` and `autoHideMenuBar: true`.

## Side Effects

- Spawns and terminates a hidden Python 3 / frozen backend process (`allegro-voice-backend` / `sekai_voice_backend.py`) listening on `127.0.0.1` with a per-session 24-byte random hex token passed via `ALLEGRO_VOICE_TOKEN`.
- Reads and writes under Electron `userData` (or `.cache/smoke-userdata` in smoke mode): `config.json` (encrypting `password` with OS `safeStorage` into `passwordEnc` when available), `data-cache/`, `ota/meta.json`, `ota/v-<version>-<timestamp>/`, and `updates/AllegroVoice-<version>.exe`.
- Issues outbound HTTP/HTTPS `fetch` requests to GitHub Releases API (default) or custom update manifest (15s timeout), web OTA zip (60s timeout), and Windows installer (180s timeout).
- Opens native OS file/folder pickers, error dialogs (`dialog.showErrorBox`), OS file explorer windows, external HTTPS browser links, and downloaded Windows installers (`shell.openPath`).

## Verification

- Run full verification including Electron smoke test from repository root: `npm run verify`
- Run targeted smoke check (requires built `app/dist`) from repository root (PowerShell): `$env:ALLEGRO_VOICE_SMOKE_TEST='1'; .\app\node_modules\electron\dist\electron.exe app`
