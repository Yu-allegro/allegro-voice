import { expect, it, vi } from 'vitest'
import { VoiceStageEngine } from './VoiceStageEngine'

const fromURL = vi.hoisted(() => vi.fn())
vi.mock('@pixi/unsafe-eval', () => ({}))
vi.mock('pixi.js', () => ({ Texture: { fromURL } }))
vi.mock('@sekai-world/pixi-live2d-display-mulmotion/cubism4', () => ({}))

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
