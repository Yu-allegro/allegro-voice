import { expect, it, vi } from 'vitest'
import type { PreparedEntry } from '../lib/types'
import { straightAlpha } from './glPass'
import { VoiceStageEngine } from './VoiceStageEngine'

const fromURL = vi.hoisted(() => vi.fn())
const assetsUnload = vi.hoisted(() => vi.fn(async () => {}))
const EMPTY_TEX = vi.hoisted(() => ({ __empty: true }))
vi.mock('@pixi/unsafe-eval', () => ({}))
vi.mock('pixi.js', () => ({ Texture: { fromURL, EMPTY: EMPTY_TEX }, Assets: { unload: assetsUnload }, BaseTexture: undefined, MIPMAP_MODES: undefined, utils: undefined }))
const from = vi.hoisted(() => vi.fn())
vi.mock('@sekai-world/pixi-live2d-display-mulmotion/cubism4', () => ({
  Live2DModel: { from }, Live2DFactory: { findRuntime: () => undefined }, MotionPriority: { FORCE: 3 },
  config: { LOG_LEVEL_ERROR: 2, logLevel: 1 },
  CubismFramework: undefined, CubismShader_WebGL: undefined, LogLevel: undefined, MBToByte: undefined,
}))

it('recovers after a bad background and ignores its URL outside custom mode', async () => {
  const renderFrame = vi.fn()
  const engine: VoiceStageEngine = Object.assign(Object.create(VoiceStageEngine.prototype), {
    visualState: { bgPreset: 'archive' }, applyVisualState: vi.fn(), renderFrame,
  })
  fromURL.mockRejectedValueOnce(Error('decode'))
  await expect(engine.setVisualState({ bgPreset: 'custom', customBgDataUrl: 'broken' })).rejects.toThrow('自定义背景')
  await engine.setVisualState({ bgPreset: 'archive', customBgDataUrl: 'broken' })
  expect(renderFrame).toHaveBeenCalledOnce()
  expect(fromURL).toHaveBeenCalledOnce()
  fromURL.mockResolvedValueOnce({})
  await engine.setVisualState({ bgPreset: 'custom', customBgDataUrl: 'valid' })
  expect(renderFrame).toHaveBeenCalledTimes(2)
})

it('seeks within the first frame without advancing the clock below zero', async () => {
  const model = { elapsedTime: 0, internalModel: { update: vi.fn(), breath: {} } }
  const stepAt = vi.fn()
  const engine: VoiceStageEngine = Object.assign(Object.create(VoiceStageEngine.prototype), {
    model, currentPrepared: { lipSync: {} }, restartMotionsAtZero: vi.fn(), stepAt,
  })
  await engine.seekTo(0.01)
  expect(model.elapsedTime).toBe(0)
  expect(stepAt).toHaveBeenCalledWith(0.01, 0.01, {})
})

it('reuses the model, replaces decoded body and face slots and releases changed models', async () => {
  const fetchFile = vi.fn(async (url: string) => ({ ok: true, json: async () => ({ url }) }))
  vi.stubGlobal('fetch', fetchFile)
  const makeModel = () => {
    const core = { parameters: { values: new Float32Array(1) }, parts: { opacities: new Float32Array(1) } }
    return {
      destroy: vi.fn(), anchor: { set: vi.fn() }, stopMotions: vi.fn(),
      parallelMotion: vi.fn(async (list: unknown[]) => list.map(() => true)),
      internalModel: {
        coreModel: { getModel: () => core, saveParameters: vi.fn() }, breath: {}, on: vi.fn(),
        parallelMotionManager: [], motionManager: {
          definitions: {}, motionGroups: {}, createMotion: (data: unknown) => data,
        },
      },
    }
  }
  const first = makeModel(), second = makeModel()
  from.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const engine: VoiceStageEngine = Object.assign(Object.create(VoiceStageEngine.prototype), {
    loadSeq: 0, motionSeq: 0, loading: Promise.resolve(), stepAt: vi.fn(), applyVisualState: vi.fn(),
    modelLayer: { addChild: vi.fn(), removeChild: vi.fn() }, collectGpu: vi.fn(),
  })
  const entry = (id: number, modelUrl: string, expressionUrl?: string) =>
    ({ entry: { id }, modelUrl, motionUrl: 'body' + id, expressionUrl, lipSync: {} }) as PreparedEntry
  try {
    await engine.loadEntry(entry(1, 'a', 'happy'))
    await engine.loadEntry(entry(2, 'a', 'sad'))
    expect(from).toHaveBeenCalledOnce()
    expect(first.destroy).not.toHaveBeenCalled()
    const manager = first.internalModel.motionManager
    expect(manager.motionGroups).toEqual({ Body: [{ url: 'body2' }], Face: [{ url: 'sad' }] })
    expect(manager.definitions).toEqual({ Body: [{ File: 'body2' }], Face: [{ File: 'sad' }] })
    expect(fetchFile).toHaveBeenCalledTimes(5)
    await engine.loadEntry(entry(3, 'a'))
    expect(manager.motionGroups).toEqual({ Body: [{ url: 'body3' }] })
    await engine.loadEntry(entry(4, 'b'))
    expect(first.destroy).toHaveBeenCalledWith({ texture: true, baseTexture: true })
    expect(from).toHaveBeenCalledTimes(2)
    expect(second.parallelMotion).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})

it('flips rows and preserves straight transparent, translucent and opaque pixels', () => {
  const bytes = Uint8Array.of(20, 40, 60, 255, 64, 32, 128, 128, 1, 2, 3, 0)
  straightAlpha(bytes, 1)
  expect([...bytes]).toEqual([0, 0, 0, 0, 128, 64, 255, 128, 20, 40, 60, 255])
})

const mockAlpha = vi.hoisted(() => vi.fn())
vi.mock('./glPass', async (orig) => ({ ...await orig<typeof import('./glPass')>(), alphaPass: mockAlpha }))

it.each(['lost', 'cancel', 'error'])('releases the alpha context on %s', async mode => {
  const close = vi.fn()
  const read = vi.fn((_src: unknown, out: Uint8Array) => {
    if (mode === 'lost') return false
    out.set([128, 0, 0, 128]); return true
  })
  mockAlpha.mockReturnValueOnce({ read, close })
  const gl = { isContextLost: () => false, getError: () => 0, NO_ERROR: 0, drawingBufferWidth: 1, drawingBufferHeight: 1,
    readPixels: vi.fn((...args: unknown[]) => (args[6] as Uint8Array).set([64, 0, 0, 128])) }
  const engine: VoiceStageEngine = Object.assign(Object.create(VoiceStageEngine.prototype), {
    app: { renderer: { gl }, view: {} }, resizeStage: vi.fn(), resizePreview: vi.fn(),
    stepAt: vi.fn(), restartMotionsAtZero: vi.fn(), renderFrame: vi.fn(),
  })
  const result = engine.exportFrames({
    width: 1, height: 1, fps: 30, totalFrames: 1, lipSync: { rms: [], durationSec: 1, fps: 60 },
    unpremultiplyAlpha: true, onProgress: vi.fn(), isCancelled: () => mode === 'cancel',
    onBatch: async bytes => {
      if (mode === 'error') throw Error('pipe')
      expect([...bytes]).toEqual([128, 0, 0, 128])
    },
  })
  if (mode === 'error') await expect(result).rejects.toThrow('pipe')
  else await result
  expect(gl.readPixels).toHaveBeenCalledTimes(mode === 'lost' ? 1 : 0)
  expect(close).toHaveBeenCalledOnce()
})

it('keeps just one alpha pass during a batch and restores preview on completion', async () => {
  const gl = { drawingBufferWidth: 2, drawingBufferHeight: 1, isContextLost: () => false,
    NO_ERROR: 0, getError: () => 0, readPixels: vi.fn() }
  const engine: VoiceStageEngine = Object.assign(Object.create(VoiceStageEngine.prototype), {
    app: { renderer: { gl }, view: {} }, resizeStage: vi.fn(), resizePreview: vi.fn(),
    stepAt: vi.fn(), restartMotionsAtZero: vi.fn(), renderFrame: vi.fn(),
  })
  const close1 = vi.fn(), close2 = vi.fn(), read = vi.fn(() => true)
  mockAlpha.mockClear()
  mockAlpha.mockReturnValueOnce({ read, close: close1 }).mockReturnValueOnce({ read, close: close2 })
  const clip = () => engine.exportFrames({
    width: gl.drawingBufferWidth, height: 1, fps: 30, totalFrames: 2,
    lipSync: { rms: [], durationSec: 1, fps: 60 }, unpremultiplyAlpha: true,
    onProgress: vi.fn(), isCancelled: () => false, onBatch: async () => {},
  })
  engine.beginBatch()
  await clip()
  await clip()
  expect(mockAlpha).toHaveBeenCalledOnce()
  expect(read).toHaveBeenCalledTimes(4)
  expect(close1).not.toHaveBeenCalled()
  expect(engine.renderFrame).not.toHaveBeenCalled()
  gl.drawingBufferWidth = 4
  await clip()
  expect(close1).toHaveBeenCalledOnce()
  expect(close2).not.toHaveBeenCalled()
  engine.endBatch()
  expect(close2).toHaveBeenCalledOnce()
  expect(engine.renderFrame).toHaveBeenCalledOnce()
})

it('detaches bgSprite texture before destroying blurredBg and unloads dot overlay in destroy()', () => {
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  assetsUnload.mockClear()
  const destroyBlurred = vi.fn()
  const blurredTex = { destroy: destroyBlurred }
  const bgSprite = { texture: blurredTex as unknown, visible: true }
  const engine: VoiceStageEngine = Object.assign(Object.create(VoiceStageEngine.prototype), {
    bgSprite,
    blurredBg: { source: {}, blurred: blurredTex },
    dotTexLoaded: true,
    app: { destroy: vi.fn() },
    backgrounds: { clear: vi.fn() },
    loading: Promise.resolve(),
    particleTex: {},
    bubbleTexture: { destroy: vi.fn() },
    endBatch: vi.fn(),
    disposeModel: vi.fn(),
  })
  let textureDuringDestroy: unknown
  destroyBlurred.mockImplementation(() => { textureDuringDestroy = bgSprite.texture })
  try {
    engine.destroy()
    expect(destroyBlurred).toHaveBeenCalledOnce()
    expect(textureDuringDestroy).toBe(EMPTY_TEX)
    expect(bgSprite.visible).toBe(false)
    expect(assetsUnload).toHaveBeenCalledWith('./game-ui/bg_common_ptn_dot_s.png')
    expect(typeof engine.resetCache).toBe('function')
  } finally {
    vi.unstubAllGlobals()
  }
})
