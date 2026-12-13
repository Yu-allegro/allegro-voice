# Live2D Stage, Speech Bubble & Canvas Encoder (`app/src/stage`)

## Overview

WebGL rendering and deterministic offline frame-capture subsystem built on PixiJS v7 (`PIXI.Application`), `@sekai-world/pixi-live2d-display-mulmotion/cubism4`, and official Live2D Cubism 5 Core (`window.Live2DCubismCore`).

- `VoiceStageEngine.ts`: Manages the layered stage (background + optional blur/haze/dot-pattern overlays, Live2D model, 10 deterministic archive particles, speech bubble sprite), deterministic seeking/stepping, lip-sync parameter injection, and frame export.
- `bubbleRenderer.ts` / `bubbleRenderer.test.ts`: Pixel-accurate 2D canvas renderer for PJSK's `UIPartsLive2DTalkWindow.prefab` 9-slice speech bubble, directional tail, and auto-shrinking dialogue typography.
- `canvasEncoder.ts`: Optional WebCodecs hardware-preferred H.264 Annex-B video encoder that encodes frames directly from the WebGL canvas before crossing the HTTP boundary.

## Interface

### `VoiceStageEngine.ts`

- Constants: `STAGE_LOGICAL_WIDTH = 1920`, `STAGE_LOGICAL_HEIGHT = 1080`.
- `export interface StageVisualState`: `{ bgPreset, customBgDataUrl, showBubble, bubbleText, viewport: { width, height }, zoom, offsetX, offsetY }`.
- `export class VoiceStageEngine`:
  - `constructor(hostEl: HTMLElement)`
  - `loadEntry(prepared: PreparedEntry): Promise<void>`
  - `restartMotionsAtZero(): Promise<void>`
  - `seekTo(timeSec: number): Promise<void>`
  - `setVisualState(next: Partial<StageVisualState>): Promise<void>`
  - `stepAt(timeSec: number, dtSec: number, lipSync?: LipSyncData | null): void`
  - `renderFrame(): void`
  - `exportFrames(opts): Promise<void>` — supports raw RGBA WebGL readback (`gl.readPixels`, optional `unpremultiplyAlpha`) and WebCodecs encoded streaming (`opts.codec`).
  - `destroy(): void`

### `bubbleRenderer.ts`

- Constants: `BUBBLE_WIDTH = 592`, `BUBBLE_HEIGHT = 192`, `BUBBLE_BOTTOM = 61`, `BUBBLE_SLICE_BORDER = 34`, `TAIL_WIDTH = 60`, `TAIL_HEIGHT = 28`, `TAIL_OFFSET_X = -160`, `BUBBLE_TINT = 'rgba(68, 68, 102, 0.80)'`, `TEXT_PAD_{LEFT,RIGHT,TOP,BOTTOM}`, `FONT_MAX_PX = 32`, `FONT_MIN_PX = 18`, `LINE_HEIGHT_RATIO = 1.24`, `FONT_FAMILY`.
- Types: `WrappedTextResult`, `BubbleSprites`.
- Functions: `wrapTextLines(text, maxWidth, measureWidth)`, `fitBubbleText(text, boxWidth, boxHeight, measureWithFont)`, `loadBubbleSprites()`, `renderBubbleCanvas(canvas, text, sprites)`.

### `canvasEncoder.ts`

- `export async function canvasCodec(width: number, height: number, fps: number): Promise<VideoEncoderConfig | undefined>` — selects AVC High Profile (`avc1.640034` above 1080p, `avc1.64002a` otherwise), `annexb`, `prefer-hardware`, `realtime`, and verifies browser support via `VideoEncoder.isConfigSupported`.
- `export async function encodeCanvas(canvas, config, totalFrames, render, cancelled, send, progress): Promise<void>`

## Invariants

- **Deterministic manual ticking**: `PIXI.Application` runs with `autoStart: false`, `preserveDrawingBuffer: true`, `backgroundAlpha: 0`, `resolution: 1`, and `Live2DModel` loads with `autoUpdate: false`, `autoInteract: false`, and `breathDepth: 0` (preserving `ParamBreath` while eliminating synthetic head/torso sway).
- **Unified 1080-unit vertical coordinate system**: `resizeStage(width, height)` scales `rootStage` by `height / 1080` and horizontally centers it (`(width - 1920 * scale) / 2`), cropping left and right symmetrically for portrait/birthday viewports (`970x1920`, `1024x1600`) while scaling background cover and speech bubble width against `visibleWidth = 1080 * width / height`.
- **Authenticated sub-asset URLs**: `loadEntry()` resolves relative `Moc`, `Physics`, and `Textures` entries in `model.model3.json` against `prepared.modelUrl` while inheriting its `?token=` query string.
- **Parallel motion hygiene & face looping**: `restartMotionsAtZero()` clears both main and all `parallelMotionManager` queues before starting `Body` and `Face` slots with `MotionPriority.FORCE`, and sets `Face` motions to loop (`setIsLoop(true)`, `setIsLoopFadeIn(false)`) so short expressions remain active for the full clip duration.
- **Mouth parameter injection**: `ParamMouthOpenY` is set inside `internalModel.on('beforeModelUpdate', ...)` using `lipSync.rms[floor(timeSec * fps)]` while `timeSec <= lipSync.durationSec` and `0` thereafter.
- **Accurate seek without physics jump**: `seekTo(timeSec)` restarts motions at `0`, primes frame zero with `update(0, elapsedTime)`, offsets `model.elapsedTime` to `timeSec - 1/60s`, synchronizes `internalModel.breath._currentTime = timeSec`, and advances one `1/60s` step.
- **Export safety & strict frame accounting**:
  - `exportFrames()` ALWAYS restores preview dimensions (`resizePreview()`) and re-renders in `finally`.
  - Raw WebGL readback batches up to ~32 MiB per chunk and unpremultiplies RGB when `unpremultiplyAlpha` is `true` (transparent WebM/MOV).
  - `encodeCanvas()` flushes every 12 frames (and on the final frame), asserts exact chunk count and microsecond timestamps (`Math.round(frame * 1e6 / fps)`), throws `Error('显卡未返回全部画面')` if a realtime encoder drops frames so callers can fall back to FFmpeg, and always closes `VideoFrame` and `VideoEncoder`.
- **Non-double-blended speech bubble**: `renderBubbleCanvas()` draws the 9-slice body and overlapping tail (`1px`) into a temporary mask canvas before applying `source-in` tinting (`BUBBLE_TINT`); `fitBubbleText()` clamps font size within `[18, 32]` px.

## Side Effects

- Appends a WebGL `<canvas>` to `hostEl` and manages GPU textures, Pixi containers/filters, and `Live2DModel` allocations (released in `destroy()`).
- Loads static UI assets (`./game-ui/bg_base_r30_wh.png`, `./game-ui/balloon_talk_direction_wh.png`, `./game-ui/bg_common_ptn_dot_s.png`, `./game-ui/bg_sekai.png`), awaits `document.fonts.ready`, fetches `prepared.modelUrl` and `prepared.bgUrl`, and decodes custom background data URLs.
- Creates offscreen 2D canvases (particles, speech bubble, tint mask), allocates ~32 MiB frame transfer buffers during raw export, and instantiates WebCodecs `VideoEncoder`/`VideoFrame` objects during encoded export.

## Verification

- Run from repository root: `npm --prefix app run test` (executes `bubbleRenderer.test.ts` via Vitest)
- Run type check & UI copy guard from repository root: `node scripts/check-ui-copy.mjs && npm --prefix app run build`
