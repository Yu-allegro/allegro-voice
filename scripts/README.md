# Build & Verification Scripts (`scripts`)

## Overview

Repository automation toolchain covering the 5-step end-to-end verification runner (`verify.mjs`), TypeScript AST-based UI copy guard (`check-ui-copy.mjs`), PyInstaller `--onedir` backend builder (`build-backend.mjs`), and web OTA ZIP & manifest builder (`build-ota.mjs`).

## Interface

### `verify.mjs`

- CLI (Node ESM): `node scripts/verify.mjs [--fast | --skip-smoke] [--tests-only] [--packaged]`
- Ordered verification pipeline (dev mode):
  1. `[1/5]` `node scripts/check-ui-copy.mjs`
  2. `[2/5]` Python `unittest discover -s backend/tests -v`
  3. `[3/5]` `npm --prefix app run test` (Vitest)
  4. `[4/5]` `npm --prefix app run build` (`tsc -b && vite build`, skipped with `--tests-only`)
  5. `[5/5]` `app/node_modules/electron/dist/electron(.exe) app` with `ALLEGRO_VOICE_SMOKE_TEST=1` (skipped with `--fast`, `--skip-smoke`, or `--tests-only`)
- Packaged mode (`--packaged`): verifies `backend/dist/allegro-voice-backend/allegro-voice-backend(.exe) --self-test` and launches `app/release/win-unpacked/Allegro Voice.exe` with `ALLEGRO_VOICE_SMOKE_TEST=1`.

### `build-backend.mjs`

- CLI (Node ESM): `node scripts/build-backend.mjs`
- Freezes `backend/sekai_voice_backend.py` via PyInstaller `--onedir` into `backend/dist/allegro-voice-backend/`, applies `Medium` integrity level on Windows, and executes `--self-test`.

### `check-ui-copy.mjs`

- Module export: `export function scanSource(source: string, filename = '<memory>.tsx'): Array<{ file, line, rule, token, excerpt }>`
- CLI (Node ESM): `node scripts/check-ui-copy.mjs` — recursively scans all `.tsx`, `.jsx`, `.ts`, `.js` files (excluding `*.test.*`) under `app/src/`.

### `build-ota.mjs`

- CLI (Node ESM): `node scripts/build-ota.mjs [--skip-build] [--version <semver>] [--changelog "<item1>;<item2>"]`
- Builds `app/dist/` (unless `--skip-build`), archives `app/dist/` into `releases/web-bundle-<version>.zip`, computes SHA-256 and byte size, attaches matching Windows installer metadata under `shells.win` if present in `app/release/`, and writes `releases/manifest.json`.

## Invariants

- **Workspace-scoped temp directory**: `verify.mjs`, `build-backend.mjs`, and `build-ota.mjs` set child `TEMP` and `TMP` to `<repo>/.cache/tmp` to avoid Windows sandbox/`esbuild` temp-directory access failures.
- **Version alignment**: `verify.mjs` asserts `package.json` and `app/package.json` versions match before executing checks.
- **AST UI copy enforcement**: `check-ui-copy.mjs` inspects JSX text, JSX element expressions, allowed UI attributes (`title`, `placeholder`, `aria-label`, `aria-description`, `alt`, `label`, `description`, `emptyText`), and the first argument of `alert`, `confirm`, or `set*Notice|Message|Tip|Hint` against rules (`backtick`, `zh_jargon`, `en_jargon`, `internal_file`, `backend_enum`, `win_drive_path`). Explicit line opt-outs require `// ui-copy: ok` or `{/* ui-copy: ok */}`. Any violation exits with code `1`.
- **Exact shell version matching (`build-ota.mjs`)**: `shells.win` selects `AllegroVoice-${pkg.version}-setup.exe` (or `portable.exe` / legacy fallback) matching `app/package.json` `version`.

## Side Effects

- `verify.mjs` creates `.cache/tmp`, builds `app/dist/`, creates `.cache/smoke-userdata` during step `[5/5]`, and executes Node/Python/Vitest/Vite/Electron child processes.
- `build-backend.mjs` writes `backend/build/` and `backend/dist/allegro-voice-backend/`.
- `build-ota.mjs` builds `app/dist/` (unless `--skip-build`) and writes `releases/web-bundle-<version>.zip` and `releases/manifest.json`.
- `check-ui-copy.mjs` performs read-only filesystem scans and logs pass/violation output.

## Verification

- Run from repository root: `node scripts/check-ui-copy.mjs && node scripts/verify.mjs --fast`
- Full 5-step suite from repository root: `npm run verify`
