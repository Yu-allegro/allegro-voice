# UI Components (`app/src/components`)

## Overview

Reusable React modal and overlay components for the Allegro Voice renderer. Currently contains `SettingsModal.tsx`, which provides the configuration editor (FFmpeg path, optional local snapshot directory, and optional custom update server credentials) and the end-to-end UI for checking GitHub Releases or custom OTA updates, applying verified web OTA bundles, and reverting to the built-in UI version.

## Interface

### `SettingsModal.tsx`

- `export const SettingsModal: React.FC<SettingsModalProps>`
  - `open: boolean` — returns `null` when `false`; initializes `draft` from `config` and clears `notice` only when transitioning from closed to open.
  - `onClose: () => void` — closes the modal.
  - `config: AppConfig` — current persisted application configuration.
  - `appInfo: AppInfo | null` — shell version, active web version, and `otaActive` status displayed in the modal header.
  - `status: SourceStatus | null` — live backend status including FFmpeg readiness (`ffmpegAvailable`, `ffmpegPath`).
  - `onSaveConfig: (cfg: AppConfig) => Promise<void>` — persists edited configuration via the parent component.
  - `onBackendRestarted: () => Promise<void>` — refreshes frontend connection and catalog when FFmpeg or snapshot directory changes trigger a backend restart.

## Invariants

- **Draft-before-save isolation**: User edits mutate local `draft` state only. Configuration is written through `onSaveConfig` strictly on explicit Save (`handleSave`) or immediately before checking updates (`handleCheckUpdate`).
- **Mutual exclusion on update actions**: Checking updates, applying a web bundle, and downloading a shell installer disable concurrent update triggers via `checking || applying`.
- **Conditional rollback control**: The button to revert to the built-in UI version is rendered only when `appInfo?.otaActive` is `true`.
- **Self-explanatory UI copy**: All visible JSX strings, labels, placeholders, aria attributes, and `setNotice(...)` messages MUST pass `scripts/check-ui-copy.mjs` (no backticks, forbidden internal jargon, raw config filenames, or backend enum identifiers).

## Side Effects

- Calls Electron preload IPC methods via `getDesktopBridge()`: `pickDir`, `pickExecutable`, `importServerJson`, `checkUpdate`, `applyWebUpdate`, `downloadShellUpdate`, `openExternal`, `restartBackend`, `resetOta`, and `reloadApp`.
- Persists configuration through `onSaveConfig(draft)`.
- Schedules `reloadApp()` via `setTimeout` after applying a web OTA update (600ms) or resetting to the built-in UI (500ms).

## Verification

- Run from repository root: `node scripts/check-ui-copy.mjs && npm --prefix app run build`
