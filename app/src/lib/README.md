# Frontend Library & API Client (`app/src/lib`)

## Overview

Core frontend data contracts, authenticated local-backend HTTP client, and deterministic preview clock math shared across the Allegro Voice renderer.

- `types.ts`: Canonical TypeScript interfaces and union types for catalog entries, visual presets, export parameters, update manifests, and the `AllegroVoiceBridge` (`window.allegroVoice` / `window.sekaiVoice`) preload bridge.
- `api.ts`: `BackendClient` class and `backend` singleton mediating all JSON and binary frame requests to the Python loopback server.
- `timeline.ts` / `timeline.test.ts`: Voice-synchronized preview time progression helper and its Vitest suite.

## Interface

### `types.ts`

- Unions: `DataSourceMode` (`'public' | 'local'`), `BackgroundPreset` (`'archive' | 'home' | 'transparent' | 'green' | 'blue' | 'custom'`), `ExportFormat` (`'mp4' | 'webm_alpha' | 'mov_alpha'`), `ExportResolution` (`'1080p' | '1440p' | '4k' | 'portrait' | 'birthday'`).
- Domain types: `BackendConnection`, `AppInfo`, `AppConfig`, `SourceStatus`, `VoiceEntry`, `VoiceGroup`, `CostumeItem`, `CatalogData`, `LipSyncData`, `PreparedEntry`, `GroupCacheStatus`, `GroupPrepareJobStatus`, `UpdateManifest`, `UpdateCheckResult`, `AllegroVoiceBridge`.
- Global augmentation: `Window.allegroVoice?: AllegroVoiceBridge` and `Window.sekaiVoice?: AllegroVoiceBridge`.

### `api.ts`

- `export function getDesktopBridge(): AllegroVoiceBridge | undefined`
- `export class BackendClient` and `export const backend = new BackendClient()`:
  - `resetConnection(): void`
  - `ensureConnection(): Promise<BackendConnection>`
  - `resolveAssetUrl(relOrFullUrl: string | null): string | null`
  - `getCatalog(): Promise<CatalogData>`
  - `checkVoices(force = false): Promise<{ count: number }>`
  - `sync(mode: DataSourceMode, localServerDir?: string, useCache = false): Promise<CatalogData>`
  - `prepareEntry(entryId: number, costumeBundle?: string): Promise<PreparedEntry>`
  - `startExport(params): Promise<{ jobId: string; encoder: string; outputPath: string }>`
  - `sendExportFrames(jobId: string, bytes: Uint8Array, frames?: number): Promise<void>`
  - `finishExport(jobId: string): Promise<{ ok: true; outputPath: string; bytes: number; frames: number; elapsedSec: number }>`
  - `cancelExport(jobId: string): Promise<{ ok: true }>`
  - `exportGroupText(groupKey: string, outputDir: string): Promise<{ txtPath: string; jsonPath: string }>`
  - `getGroupCacheStatus(groupKey: string): Promise<GroupCacheStatus>`
  - `startPrepareGroup(groupKey: string): Promise<GroupPrepareJobStatus>`
  - `getPrepareGroupStatus(jobId: string): Promise<GroupPrepareJobStatus>`
  - `cancelPrepareGroup(jobId?: string): Promise<{ ok: true }>`

### `timeline.ts`

- `export function previewTime(time: number, elapsed: number, end: number, voiceEnd: number, audio: Pick<HTMLAudioElement, 'currentTime' | 'ended' | 'paused' | 'seeking'> | null): number`

## Invariants

- **Authenticated loopback transport**: Every request from `BackendClient` MUST acquire `{ baseUrl, token }` via `getDesktopBridge().getBackendConnection()` and send `X-AllegroVoice-Token: <token>`. Missing preload bridge or backend connection throws immediately.
- **Uniform error surfacing**: Any non-2xx HTTP response or JSON payload containing `ok: false` throws an `Error` carrying `data.error` (or an HTTP status fallback).
- **Resolved asset URLs**: `prepareEntry()` converts relative backend paths (`modelUrl`, `motionUrl`, `expressionUrl`, `voiceUrl`, `bgUrl`) into absolute `http://127.0.0.1:<port>/...` URLs while preserving `null` values and already-absolute `http(s)://` URLs.
- **Frame batch header contract**: `sendExportFrames()` streams `application/octet-stream` and sets `X-Frame-Count` only when a positive `frames` count is provided (WebCodecs encoded H.264 mode).
- **Monotonic voice-clock reconciliation (`previewTime`)**: While `audio` is present, `time < voiceEnd`, and `!audio.ended`, freezes time while `audio.seeking` is `true` and otherwise returns `Math.min(end, Math.max(time, audio.currentTime))` when playing (never stepping backward). Once audio finishes, pauses, or enters the silent tail (`time >= voiceEnd`), advances by `elapsed` clamped at `end`.
- **UI copy compliance**: User-facing error strings thrown from `api.ts` MUST satisfy `scripts/check-ui-copy.mjs`.

## Side Effects

- `BackendClient.ensureConnection()` invokes IPC `getBackendConnection()` once and caches the connection in memory until `resetConnection()`.
- `BackendClient` methods execute `fetch` requests (`GET`/`POST`) against the local loopback HTTP server (`http://127.0.0.1:<port>/api/*`).
- `types.ts` and `timeline.ts` have zero runtime side effects.

## Verification

- Run from repository root: `npm --prefix app run test`
- Run strict type check and UI copy guard from repository root: `node scripts/check-ui-copy.mjs && npm --prefix app run build`
