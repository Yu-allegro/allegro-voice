import { alphaPass, straightAlpha } from './glPass'
import { encodeCanvas } from './canvasEncoder'
import { ResourceCache } from './resourceCache'
import { streamFrames } from './rawFrames'
import * as PIXI from 'pixi.js'
// Use Pixi's precompiled uniform sync so CSP can prohibit JavaScript eval.
import '@pixi/unsafe-eval'
import * as cubism4 from '@sekai-world/pixi-live2d-display-mulmotion/cubism4'
import {
  type Cubism4InternalModel,
  Live2DFactory,
  Live2DModel,
  MotionPriority,
  config as live2dConfig,
} from '@sekai-world/pixi-live2d-display-mulmotion/cubism4'
import type { BackgroundPreset, LipSyncData, PreparedEntry } from '../lib/types'
import { BUBBLE_BOTTOM, BUBBLE_WIDTH, type BubbleSprites, TAIL_HEIGHT, loadBubbleSprites, renderBubbleCanvas } from './bubbleRenderer'
import { buildEyeBlinkProfile, sampleEyeBlinkMultiplier, type EyeBlinkProfile, type Motion3JsonLike } from './eyeBlink'

type CubismRuntimeApi = {
  CubismFramework?: {
    isStarted?: () => boolean
    startUp: (options: { logFunction: () => void; loggingLevel: number }) => void
    initialize: (size: number) => void
  }
  CubismShader_WebGL?: {
    getInstance: () => { gl?: WebGLRenderingContext; _shaderSets?: unknown[]; releaseShaderProgram?: () => void }
  }
  LogLevel?: { LogLevel_Off?: number }
  MBToByte?: (mb: number) => number
}
const { CubismFramework, CubismShader_WebGL, LogLevel, MBToByte } = cubism4 as unknown as CubismRuntimeApi

if (live2dConfig) live2dConfig.logLevel = live2dConfig.LOG_LEVEL_ERROR
if (PIXI.BaseTexture?.defaultOptions && PIXI.MIPMAP_MODES) {
  PIXI.BaseTexture.defaultOptions.mipmap = PIXI.MIPMAP_MODES.OFF
}

function ensureCubismReady() {
  if (CubismFramework?.isStarted && !CubismFramework.isStarted()) {
    CubismFramework.startUp({ logFunction: () => {}, loggingLevel: LogLevel?.LogLevel_Off ?? 5 })
    CubismFramework.initialize(MBToByte ? MBToByte(16) : 16 * 1024 * 1024)
  }
}

export const STAGE_LOGICAL_WIDTH = 1920
export const STAGE_LOGICAL_HEIGHT = 1080

export interface StageVisualState {
  bgPreset: BackgroundPreset
  customBgDataUrl: string | null
  showBubble: boolean
  bubbleText: string
  viewport: { width: number; height: number }
  zoom: number
  offsetX: number
  offsetY: number
}

type ParticleKind = 'ring' | 'bokeh' | 'tri'
interface ParticleEntry {
  sprite: PIXI.Sprite; baseX: number; baseY: number; baseRotation: number
  speed: number; phase: number; baseAlpha: number; spinSpeed: number
}

const PARTICLE_SPECS: readonly [ParticleKind, number, number, number, number, number, number, number, number][] = [
  ['ring', -780, -240, 120, 0xf2d9f5, 0.22, 0.22, 0, 0.2],
  ['bokeh', -830, -350, 78, 0xbfebff, 0.25, 0.28, 0, 1.4],
  ['tri', -280, -230, 118, 0xdbb8e0, 0.26, 0.18, 0.08, 0.7],
  ['bokeh', -560, 110, 130, 0xfff5eb, 0.16, 0.15, 0, 2.3],
  ['ring', 610, -150, 96, 0xe0f0ff, 0.2, 0.24, 0, 3.1],
  ['bokeh', 820, -65, 105, 0xade6ff, 0.28, 0.26, 0, 1.9],
  ['tri', 540, -430, 124, 0x52c7bd, 0.3, 0.2, -0.09, 4.0],
  ['bokeh', 390, 180, 88, 0xf5ebff, 0.18, 0.19, 0, 5.1],
  ['ring', -390, -430, 136, 0xf0e0fa, 0.18, 0.16, 0, 2.8],
  ['tri', 720, 260, 86, 0xc2d6fa, 0.2, 0.21, 0.065, 0.9],
]
const BG_FILL_COLORS: Partial<Record<BackgroundPreset, number>> = {
  green: 0x00ff00, blue: 0x0000ff, archive: 0x171c29, home: 0x171c29,
}

function makeParticleTex(kind: ParticleKind): PIXI.Texture {
  const size = 96, half = 48
  const c = document.createElement('canvas')
  c.width = c.height = size
  const ctx = c.getContext('2d')
  if (ctx) {
    if (kind === 'ring') {
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = Math.max(2, size * 0.08)
      ctx.beginPath(); ctx.arc(half, half, size * 0.36, 0, Math.PI * 2); ctx.stroke()
    } else if (kind === 'bokeh') {
      const g = ctx.createRadialGradient(half, half, size * 0.05, half, half, size * 0.45)
      g.addColorStop(0, '#ffffff'); g.addColorStop(1, 'rgba(255,255,255,0)')
      ctx.fillStyle = g; ctx.fillRect(0, 0, size, size)
    } else {
      ctx.fillStyle = '#ffffff'
      ctx.beginPath(); ctx.moveTo(size * 0.5, size * 0.14); ctx.lineTo(size * 0.86, size * 0.82)
      ctx.lineTo(size * 0.14, size * 0.82); ctx.closePath(); ctx.fill()
    }
  }
  return PIXI.Texture.from(c)
}

function resolveAbsoluteUrl(baseUrl: string, relOrAbs: string): string {
  if (/^https?:\/\//i.test(relOrAbs)) return relOrAbs
  const base = new URL(baseUrl), resolved = new URL(relOrAbs, base)
  if (!resolved.search && base.search) resolved.search = base.search
  return resolved.toString()
}

export class VoiceStageEngine {
  private hostEl: HTMLElement
  private app: PIXI.Application
  private rootStage: PIXI.Container
  private bgLayer: PIXI.Container
  private solidBg: PIXI.Graphics
  private bgSprite: PIXI.Sprite
  private blurredBg?: { source: PIXI.Texture; blurred: PIXI.Texture }
  private hazeOverlay: PIXI.Graphics
  private dotOverlay: PIXI.TilingSprite | null = null
  private modelLayer: PIXI.Container
  private model: Live2DModel<Cubism4InternalModel> | null = null
  private loading = Promise.resolve()
  private resetSimulation?: () => void
  private modelBaseScale = 1
  private particleLayer: PIXI.Container
  private particleTex: Record<ParticleKind, PIXI.Texture>
  private particles: ParticleEntry[] = []
  private bubbleLayer: PIXI.Container
  private bubbleCanvas: HTMLCanvasElement
  private bubbleTexture: PIXI.Texture
  private bubbleSprite: PIXI.Sprite
  private bubbleSprites: BubbleSprites = { bubbleImg: null, tailImg: null }
  private fallbackBgTex: PIXI.Texture | null = null
  private fallbackLoading?: Promise<void>
  private hdBgTex: PIXI.Texture | null = null
  private customBgTex: PIXI.Texture | null = null
  private loadedCustomBgUrl: string | null = null
  private customLoad?: { url: string; promise: Promise<void> }
  private currentPrepared: PreparedEntry | null = null
  private appliedBgPreset: BackgroundPreset | null = null
  private renderedBubbleText: string | null = null
  private renderedWithSprites = false
  private currentMouthOpen = 0
  private currentTimeSec = 0
  private eyeBlinkProfile: EyeBlinkProfile | null = null
  private loadSeq = 0
  private motionSeq = 0
  private fontLoaded = false
  private resizeObs?: ResizeObserver
  private resizeRaf = 0
  private visualState: StageVisualState = {
    bgPreset: 'archive', customBgDataUrl: null, showBubble: true, bubbleText: '',
    viewport: { width: 1920, height: 1080 }, zoom: 1.2, offsetX: 0, offsetY: 0,
  }
  private readonly backgrounds = new ResourceCache<PIXI.Texture>(1, 16 * 1024 * 1024, async key => {
    await PIXI.Assets.unload(key).catch(console.error)
    this.collectGpu()
  })
  private motions?: ResourceCache<string>
  private binary?: Uint8Array
  private batchAlpha?: { width: number; height: number; pass: NonNullable<ReturnType<typeof alphaPass>> }
  private initPromise: Promise<void>
  private destroyed = false
  private dotTexLoaded = false

  beginBatch() { this.motions = new ResourceCache<string>(64, 8 * 1024 * 1024) }
  batchStats() {
    return {
      hits: this.motions?.hits ?? 0, misses: this.motions?.misses ?? 0,
      backgroundBytes: this.backgrounds.bytes, motionBytes: this.motions?.bytes ?? 0,
      frameBytes: this.binary?.length ?? 0,
    }
  }
  endBatch() {
    this.batchAlpha?.pass.close()
    this.batchAlpha = undefined
    this.motions = undefined
    this.binary = undefined
    if (!this.destroyed) { this.resizePreview(); this.renderFrame() }
  }

  constructor(hostEl: HTMLElement) {
    this.hostEl = hostEl
    this.app = new PIXI.Application({
      width: 640, height: 360, backgroundAlpha: 0,
      antialias: false, powerPreference: 'low-power', preserveDrawingBuffer: true, autoStart: false, resolution: 1,
    })
    const view = this.app.view as HTMLCanvasElement
    view.style.cssText = 'width:100%;height:100%;display:block'
    hostEl.appendChild(view)

    this.rootStage = new PIXI.Container()
    this.app.stage.addChild(this.rootStage)

    this.bgLayer = new PIXI.Container()
    this.solidBg = new PIXI.Graphics()
    this.bgSprite = new PIXI.Sprite()
    this.bgSprite.anchor.set(0.5)
    this.bgSprite.position.set(STAGE_LOGICAL_WIDTH / 2, STAGE_LOGICAL_HEIGHT / 2)
    this.hazeOverlay = new PIXI.Graphics()
    this.hazeOverlay.beginFill(0xe6e8fa, 0.16).drawRect(0, 0, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT).endFill()
    this.bgLayer.addChild(this.solidBg, this.bgSprite, this.hazeOverlay)

    this.modelLayer = new PIXI.Container()
    this.particleLayer = new PIXI.Container()
    this.particleTex = { ring: makeParticleTex('ring'), bokeh: makeParticleTex('bokeh'), tri: makeParticleTex('tri') }
    PARTICLE_SPECS.forEach(([kind, x, y, size, tint, alpha, speed, spinSpeed, phase], i) => {
      const sp = new PIXI.Sprite(this.particleTex[kind])
      const baseRotation = (i * 27 * Math.PI) / 180
      const baseX = STAGE_LOGICAL_WIDTH / 2 + x, baseY = STAGE_LOGICAL_HEIGHT / 2 - y
      sp.anchor.set(0.5); sp.width = sp.height = size; sp.tint = tint
      sp.rotation = baseRotation; sp.position.set(baseX, baseY); sp.alpha = alpha
      this.particleLayer.addChild(sp)
      this.particles.push({ sprite: sp, baseX, baseY, baseRotation, speed, phase, baseAlpha: alpha, spinSpeed })
    })

    this.bubbleLayer = new PIXI.Container()
    this.bubbleCanvas = document.createElement('canvas')
    this.bubbleTexture = PIXI.Texture.from(this.bubbleCanvas)
    this.bubbleSprite = new PIXI.Sprite(this.bubbleTexture)
    this.bubbleSprite.anchor.set(0.5, 1)
    this.bubbleSprite.position.set(STAGE_LOGICAL_WIDTH / 2, STAGE_LOGICAL_HEIGHT - BUBBLE_BOTTOM + 8)
    this.bubbleLayer.addChild(this.bubbleSprite)
    this.rootStage.addChild(this.bgLayer, this.modelLayer, this.particleLayer, this.bubbleLayer)

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObs = new ResizeObserver(() => {
        if (this.motions || this.destroyed || this.resizeRaf) return
        this.resizeRaf = requestAnimationFrame(() => {
          this.resizeRaf = 0
          if (!this.motions && !this.destroyed) { this.resizePreview(); this.renderFrame() }
        })
      })
      this.resizeObs.observe(hostEl)
    }
    this.resizePreview()
    this.initPromise = this.loadStaticResources()
  }

  private collectGpu() {
    const renderer = this.app?.renderer as PIXI.Renderer | undefined
    renderer?.textureGC?.run()
    renderer?.gl?.flush()
  }

  private detachBgSprite() {
    if (!this.bgSprite) return
    this.bgSprite.texture = PIXI.Texture.EMPTY
    this.bgSprite.visible = false
  }

  private clearBlurredBg() {
    if (!this.blurredBg) return
    if (this.bgSprite?.texture === this.blurredBg.blurred) this.detachBgSprite()
    this.blurredBg.blurred.destroy(true)
    this.blurredBg = undefined
  }

  private getBlurredBg(tex: PIXI.Texture): PIXI.Texture {
    if (this.blurredBg?.source === tex) return this.blurredBg.blurred
    this.clearBlurredBg()
    const res = tex.baseTexture?.resource as { source?: CanvasImageSource; width?: number; height?: number } | undefined
    const src = res?.source
    if (!src || typeof document === 'undefined') return tex
    const c = document.createElement('canvas')
    c.width = 960; c.height = 540
    const ctx = c.getContext('2d')
    if (!ctx) return tex
    ctx.filter = 'blur(2.25px)'
    ctx.drawImage(src, -12, -12, c.width + 24, c.height + 24)
    const blurred = PIXI.Texture.from(c)
    if (blurred.baseTexture && PIXI.MIPMAP_MODES) blurred.baseTexture.mipmap = PIXI.MIPMAP_MODES.OFF
    this.blurredBg = { source: tex, blurred }
    return blurred
  }

  private ensureFallbackBg() {
    if (this.fallbackBgTex || this.fallbackLoading || this.destroyed) return
    this.fallbackLoading = PIXI.Assets.load<PIXI.Texture>('./game-ui/bg_sekai.png')
      .then(tex => {
        if (this.destroyed) { void PIXI.Assets.unload('./game-ui/bg_sekai.png'); return }
        this.fallbackBgTex = tex
        this.applyVisualState()
        this.renderFrame()
      })
      .catch(() => {})
      .finally(() => { this.fallbackLoading = undefined })
  }

  private async loadStaticResources(): Promise<void> {
    const [sprites, dotTex] = await Promise.all([
      loadBubbleSprites(),
      PIXI.Assets.load<PIXI.Texture>('./game-ui/bg_common_ptn_dot_s.png').catch(() => null),
    ])
    this.bubbleSprites = sprites
    this.renderedBubbleText = null
    if (dotTex && this.destroyed) {
      void PIXI.Assets.unload('./game-ui/bg_common_ptn_dot_s.png')
      return
    }
    if (dotTex && !this.destroyed) {
      this.dotTexLoaded = true
      this.dotOverlay = new PIXI.TilingSprite(dotTex, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT)
      this.dotOverlay.alpha = 0.14
      this.bgLayer.addChild(this.dotOverlay)
    }
    if (this.destroyed) return
    this.applyVisualState()
    this.renderFrame()
  }

  private updateParticles(timeSec: number) {
    if (this.visualState.bgPreset !== 'archive') return
    for (const p of this.particles) {
      const a = timeSec * p.speed + p.phase
      p.sprite.position.set(p.baseX + Math.sin(a * 0.8) * 18, p.baseY - Math.cos(a) * 38)
      if (Math.abs(p.spinSpeed) > 0.001) p.sprite.rotation = p.baseRotation + timeSec * p.spinSpeed
      p.sprite.alpha = p.baseAlpha * (0.78 + 0.22 * Math.sin(timeSec * 0.9 + p.phase * 1.7))
    }
  }

  private disposeModel(target?: Live2DModel<Cubism4InternalModel> | null) {
    const m = target ?? this.model
    if (!m) return
    const captured = (Array.isArray(m.textures) ? m.textures : []).map(t => ({
      bt: t.baseTexture,
      tIds: [...(t.textureCacheIds || [])],
      btIds: [...(t.baseTexture?.textureCacheIds || [])],
      src: (t.baseTexture?.resource as { source?: HTMLImageElement } | undefined)?.source,
    }))
    if (m === this.model) {
      this.modelLayer?.removeChild(m)
      this.model = null
      this.currentPrepared = null
      this.resetSimulation = undefined
      this.eyeBlinkProfile = null
    }
    const texSys = (this.app?.renderer as PIXI.Renderer | undefined)?.texture
    for (const { bt } of captured) {
      if (bt) texSys?.destroyTexture?.(bt)
    }
    m.destroy({ texture: true, baseTexture: true })
    for (const { tIds, btIds, src } of captured) {
      if (src && 'src' in src) src.src = ''
      if (PIXI.utils?.TextureCache) for (const id of tIds) delete PIXI.utils.TextureCache[id]
      if (PIXI.utils?.BaseTextureCache) for (const id of btIds) delete PIXI.utils.BaseTextureCache[id]
    }
    this.collectGpu()
  }

  loadEntry(prepared: PreparedEntry): Promise<void> {
    const seq = ++this.loadSeq
    const task = this.loading.then(() => this.loadModel(prepared, seq))
    this.loading = task.catch(() => {})
    return task
  }

  private async loadModel(prepared: PreparedEntry, seq: number): Promise<void> {
    await this.initPromise
    if (seq !== this.loadSeq || this.destroyed) return
    const reuse = this.model && !this.model.destroyed && this.currentPrepared?.modelUrl === prepared.modelUrl
    const fetchJson = async (url?: string | null): Promise<Motion3JsonLike | null> => {
      if (!url) return null
      if (this.motions) {
        const text = await this.motions.get(url, async () => {
          const res = await fetch(url)
          if (!res.ok) throw Error('无法读取动作或表情，请重新缓存这条语音')
          const raw = await res.text()
          JSON.parse(raw)
          return raw
        }, t => t.length * 2)
        return JSON.parse(text)
      }
      const res = await fetch(url)
      if (!res.ok) throw Error('无法读取动作或表情，请重新缓存这条语音')
      return res.json()
    }
    const loads = [
      reuse ? Promise.resolve(null) : fetch(prepared.modelUrl),
      prepared.bgUrl && prepared.bgUrl === this.currentPrepared?.bgUrl && this.hdBgTex
        ? Promise.resolve(this.hdBgTex)
        : prepared.bgUrl
          ? this.backgrounds.get(prepared.bgUrl, () => PIXI.Assets.load<PIXI.Texture>(prepared.bgUrl!),
            tex => tex.width * tex.height * 4, this.currentPrepared?.bgUrl ?? undefined).catch(() => null)
          : Promise.resolve(null),
      fetchJson(prepared.motionUrl),
      fetchJson(prepared.expressionUrl),
    ] as const
    const [res, background, bodyJson, faceJson] = await Promise.all(loads).catch(async e => {
      await Promise.allSettled(loads)
      throw e
    })
    if (seq !== this.loadSeq || this.destroyed) return
    if (res) await this.buildModel(prepared, seq, res)
    if (seq !== this.loadSeq || this.destroyed || !this.model) return

    const manager = this.model.internalModel.motionManager
    this.motionSeq++
    for (const [group, url, data] of [['Body', prepared.motionUrl, bodyJson], ['Face', prepared.expressionUrl, faceJson]] as const) {
      delete manager.definitions[group]
      delete manager.motionGroups[group]
      if (url && !data) throw Error('动作或表情数据无效')
      if (url && data) {
        const def = { File: url }
        manager.definitions[group] = [def]
        manager.motionGroups[group] = [manager.createMotion(data, group, def)]
      }
    }
    this.currentPrepared = prepared
    if (this.hdBgTex !== background) {
      this.detachBgSprite()
      this.clearBlurredBg()
      this.hdBgTex = background
      if (this.hdBgTex && this.fallbackBgTex) {
        void PIXI.Assets.unload('./game-ui/bg_sekai.png')
        this.fallbackBgTex = null
      }
    }
    this.eyeBlinkProfile = buildEyeBlinkProfile(prepared.entry.id, bodyJson, faceJson)
    await this.restartMotionsAtZero()
    if (seq !== this.loadSeq || this.destroyed) return
    this.applyVisualState()
    if (this.backgrounds) await this.backgrounds.trim(prepared.bgUrl ?? undefined)
    if (this.destroyed || seq !== this.loadSeq) return
    this.stepAt(0, 1 / 60, prepared.lipSync)
  }

  private async buildModel(prepared: PreparedEntry, seq: number, res: Response): Promise<void> {
    this.disposeModel()
    if (!res.ok) throw Error(`无法读取模型配置（状态码 ${res.status}）`)
    const modelJson = await res.json()
    if (seq !== this.loadSeq || this.destroyed) return

    const refs = modelJson.FileReferences || {}
    if (refs.Moc) refs.Moc = resolveAbsoluteUrl(prepared.modelUrl, refs.Moc)
    const physics = refs.Physics ? fetch(resolveAbsoluteUrl(prepared.modelUrl, refs.Physics)).then(r => r.json()).catch(() => null) : null
    delete refs.Physics
    if (Array.isArray(refs.Textures)) refs.Textures = refs.Textures.map((t: string) => resolveAbsoluteUrl(prepared.modelUrl, t))
    refs.Motions = {}
    modelJson.FileReferences = refs
    modelJson.url = prepared.modelUrl

    ensureCubismReady()
    const model = await Live2DModel.from(modelJson, {
      breathDepth: 0, autoHitTest: false, autoFocus: false, autoUpdate: false,
    }) as Live2DModel<Cubism4InternalModel>
    const rig = await physics
    if (seq !== this.loadSeq || this.destroyed) { this.disposeModel(model); return }

    this.model = model
    model.anchor.set(0.5)
    this.modelBaseScale = (STAGE_LOGICAL_HEIGHT * 1.95) / Math.max(1, model.internalModel.height || 1000)
    const internal = model.internalModel, runtime = Live2DFactory.findRuntime(internal.settings), core = internal.coreModel
    if (typeof internal.updateWebGLContext === 'function' && CubismShader_WebGL?.getInstance) {
      const origUpdate = internal.updateWebGLContext.bind(internal)
      internal.updateWebGLContext = (gl: WebGLRenderingContext, glContextID: number) => {
        const shader = CubismShader_WebGL.getInstance()
        const saved = shader._shaderSets?.length ? shader._shaderSets : null
        if (saved && shader.gl && shader.gl !== gl) shader.releaseShaderProgram?.()
        origUpdate(gl, glContextID)
        if (saved && shader.gl === gl) shader._shaderSets = saved
      }
    }
    const initialParams = core.getModel().parameters.values.slice()
    const initialParts = core.getModel().parts.opacities.slice()
    this.resetSimulation = () => {
      core.getModel().parameters.values.set(initialParams)
      core.getModel().parts.opacities.set(initialParts)
      core.saveParameters()
      internal.breath._currentTime = 0
      if (rig && runtime) internal.physics = runtime.createPhysics(core, rig)
      const blink = internal.eyeBlink
      if (blink) {
        blink._userTimeSeconds = blink._blinkingState = blink._nextBlinkingTime = blink._stateStartTimeSeconds = 0
        let seed = this.currentPrepared!.entry.id
        blink.determinNextBlinkingTiming = () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
          return blink._userTimeSeconds + (seed / 2 ** 32) * (2 * blink._blinkingIntervalSeconds - 1)
        }
      }
    }
    ;(internal as unknown as PIXI.utils.EventEmitter).on('beforeModelUpdate', () => {
      core.setParameterValueById('ParamMouthOpenY', Math.min(1, Math.max(0, this.currentMouthOpen)), 1)
      if (!this.eyeBlinkProfile) return
      const [mulL, mulR] = sampleEyeBlinkMultiplier(this.eyeBlinkProfile, this.currentTimeSec)
      if (mulL < 1) core.setParameterValueById('ParamEyeLOpen', Math.min(1, Math.max(0, core.getParameterValueById('ParamEyeLOpen') * mulL)), 1)
      if (mulR < 1) core.setParameterValueById('ParamEyeROpen', Math.min(1, Math.max(0, core.getParameterValueById('ParamEyeROpen') * mulR)), 1)
    })
    this.modelLayer.addChild(model)
  }

  async restartMotionsAtZero(): Promise<void> {
    if (!this.model || !this.currentPrepared) return
    const model = this.model, revision = ++this.motionSeq, internal = model.internalModel
    model.stopMotions()
    for (const m of internal.parallelMotionManager) m.stopAllMotions()
    const motionList: { group: string; index: number; priority: MotionPriority }[] = []
    if (this.currentPrepared.motionUrl) motionList.push({ group: 'Body', index: 0, priority: MotionPriority.FORCE })
    const faceSlot = this.currentPrepared.expressionUrl ? motionList.length : -1
    if (faceSlot >= 0) motionList.push({ group: 'Face', index: 0, priority: MotionPriority.FORCE })
    if (motionList.length > 0) {
      const started = await model.parallelMotion(motionList)
      if (this.model !== model || revision !== this.motionSeq) return
      if (motionList.some((_, i) => !started[i])) throw Error('Live2D 动作或表情未能启动，请重新加载这条语音')
      const faceQueue = faceSlot >= 0 ? internal.parallelMotionManager?.[faceSlot]?.queueManager?._motions : undefined
      if (Array.isArray(faceQueue)) {
        for (const e of faceQueue) {
          const m = e._motion as { setIsLoop?: (v: boolean) => void; setIsLoopFadeIn?: (v: boolean) => void }
          m.setIsLoop?.(true); m.setIsLoopFadeIn?.(false)
        }
      }
    }
    this.resetSimulation?.()
    this.currentTimeSec = this.model.elapsedTime = this.model.deltaTime = 0
  }

  async seekTo(timeSec: number): Promise<void> {
    const { model, currentPrepared: prepared } = this
    if (!model || !prepared || this.destroyed) return
    const restart = this.restartMotionsAtZero(), revision = this.motionSeq
    await restart
    if (revision !== this.motionSeq || model !== this.model || prepared !== this.currentPrepared || this.destroyed) return
    const dt = timeSec > 0 ? Math.min(timeSec, 1 / 60) : 1 / 60
    if (timeSec > 0) {
      this.currentMouthOpen = this.currentTimeSec = 0
      model.internalModel.update(0, model.elapsedTime)
      model.elapsedTime += Math.max(0, timeSec - dt) * 1000
    }
    model.internalModel.breath._currentTime = timeSec
    this.stepAt(timeSec, dt, prepared.lipSync)
  }

  async setVisualState(next: Partial<StageVisualState>): Promise<void> {
    if (this.destroyed) return
    const prevViewport = this.visualState.viewport
    this.visualState = { ...this.visualState, ...next }
    if (prevViewport !== this.visualState.viewport) this.resizePreview()
    const url = this.visualState.customBgDataUrl
    if (this.visualState.bgPreset === 'custom' && url && url !== this.loadedCustomBgUrl) {
      if (this.customLoad?.url !== url) {
        const promise = PIXI.Texture.fromURL(url).then(tex => {
          if (this.destroyed || this.customLoad?.promise !== promise) {
            if (tex !== this.customBgTex) tex.destroy(true)
            return
          }
          if (this.customBgTex) {
            this.detachBgSprite()
            this.customBgTex.destroy(true)
          }
          this.customBgTex = tex
          this.loadedCustomBgUrl = url
        }).catch(() => {
          if (this.customLoad?.promise === promise && this.visualState.bgPreset === 'custom' && this.visualState.customBgDataUrl === url)
            throw Error('无法读取自定义背景，请重新选择有效的图片')
        }).finally(() => { if (this.customLoad?.promise === promise) this.customLoad = undefined })
        this.customLoad = { url, promise }
      }
      await this.customLoad.promise
      if (this.visualState.bgPreset !== 'custom' || this.visualState.customBgDataUrl !== url) return
    }
    if (this.destroyed) return
    this.applyVisualState()
    this.renderFrame()
  }

  private resizeStage(width: number, height: number) {
    const scale = height / STAGE_LOGICAL_HEIGHT
    if (this.app.renderer.width !== width || this.app.renderer.height !== height) this.app.renderer.resize(width, height)
    this.rootStage.scale.set(scale)
    this.rootStage.position.set((width - STAGE_LOGICAL_WIDTH * scale) / 2, 0)
  }

  private resizePreview() {
    const { width, height } = this.visualState.viewport
    if (this.motions) { this.resizeStage(width, height); return }
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
    const cw = this.hostEl?.clientWidth || 0, ch = this.hostEl?.clientHeight || 0
    const maxEdge = cw > 0 && ch > 0 ? Math.min(1280, Math.round(Math.max(cw, ch) * dpr)) : 640
    const factor = Math.min(1, maxEdge / Math.max(width, height))
    this.resizeStage(Math.max(2, Math.round(width * factor)), Math.max(2, Math.round(height * factor)))
  }

  private applyVisualState() {
    if (this.destroyed) return
    if (this.model) {
      this.model.scale.set(this.modelBaseScale * this.visualState.zoom)
      this.model.position.set(STAGE_LOGICAL_WIDTH / 2 + this.visualState.offsetX, 300 + 560 * this.visualState.zoom + this.visualState.offsetY)
    }
    const preset = this.visualState.bgPreset
    if (this.appliedBgPreset !== preset) {
      this.appliedBgPreset = preset
      this.solidBg.clear()
      const fill = BG_FILL_COLORS[preset]
      if (fill !== undefined) this.solidBg.beginFill(fill, 1).drawRect(0, 0, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT).endFill()
    }
    if ((preset === 'archive' || preset === 'home') && this.currentPrepared && !this.hdBgTex) this.ensureFallbackBg()
    const bgTex = preset === 'archive' || preset === 'home' ? this.hdBgTex || this.fallbackBgTex : preset === 'custom' ? this.customBgTex : null
    const { width, height } = this.visualState.viewport
    const visibleWidth = (STAGE_LOGICAL_HEIGHT * width) / height
    if (bgTex?.valid) {
      const displayTex = preset === 'archive' ? this.getBlurredBg(bgTex) : bgTex
      this.bgSprite.texture = displayTex; this.bgSprite.visible = true
      this.bgSprite.scale.set(Math.max(visibleWidth / displayTex.width, STAGE_LOGICAL_HEIGHT / displayTex.height))
      this.bgSprite.filters = null
    } else { this.bgSprite.visible = false; this.bgSprite.filters = null }

    const isArchive = preset === 'archive'
    this.hazeOverlay.visible = this.particleLayer.visible = isArchive
    if (this.dotOverlay) this.dotOverlay.visible = isArchive

    this.bubbleLayer.visible = this.visualState.showBubble && Boolean(this.visualState.bubbleText.trim())
    if (this.bubbleLayer.visible) {
      if (!this.fontLoaded && typeof document !== 'undefined' && document.fonts?.load) {
        this.fontLoaded = true
        void document.fonts.load('32px "FOT-RodinNTLGPro-DB"').then(() => {
          if (!this.destroyed) { this.renderedBubbleText = null; this.applyVisualState(); this.renderFrame() }
        }).catch(() => {})
      }
      const hasSprites = Boolean(this.bubbleSprites.bubbleImg)
      if (this.renderedBubbleText !== this.visualState.bubbleText || this.renderedWithSprites !== hasSprites) {
        renderBubbleCanvas(this.bubbleCanvas, this.visualState.bubbleText, this.bubbleSprites)
        this.bubbleTexture.update()
        this.renderedBubbleText = this.visualState.bubbleText
        this.renderedWithSprites = hasSprites
      }
      const s = Math.min(1, (visibleWidth * 0.93) / (BUBBLE_WIDTH + 16))
      this.bubbleSprite.width = (BUBBLE_WIDTH + 16) * s
      this.bubbleSprite.height = (192 + TAIL_HEIGHT + 16) * s
    }
  }

  stepAt(timeSec: number, dtSec: number, lipSync?: LipSyncData | null, sample?: number) {
    const t = Math.max(0, timeSec)
    this.currentTimeSec = t
    this.currentMouthOpen = lipSync?.rms.length && timeSec <= lipSync.durationSec
      ? lipSync.rms[Math.min(lipSync.rms.length - 1, sample ?? Math.floor(t * lipSync.fps))] || 0
      : 0
    this.updateParticles(t)
    this.model?.update(Math.max(0, dtSec) * 1000)
    this.renderFrame()
  }

  renderFrame() { if (!this.destroyed) this.app.render() }

  capturePng(): string {
    const { width, height } = this.visualState.viewport
    try {
      this.resizeStage(width, height)
      this.renderFrame()
      const gl = (this.app.renderer as PIXI.Renderer).gl
      if (gl.isContextLost() || gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height)
        throw Error('无法读取完整画面，请降低分辨率后重试')
      return (this.app.view as HTMLCanvasElement).toDataURL('image/png').split(',')[1]
    } finally { this.resizePreview(); this.renderFrame() }
  }

  async exportFrames(opts: {
    width: number; height: number; fps: number; totalFrames: number; lipSync: LipSyncData
    unpremultiplyAlpha: boolean; onProgress: (frame: number, total: number) => void
    isCancelled: () => boolean; codec?: VideoEncoderConfig
    timing?: { draw: number; read: number }; slots?: [Uint8Array, Uint8Array]
    transform?: (source: HTMLCanvasElement) => HTMLCanvasElement
    onBatch: (bytes: Uint8Array, frames: number) => Promise<void>
  }): Promise<void> {
    const { width, height, fps, totalFrames, lipSync, unpremultiplyAlpha, onProgress, isCancelled, onBatch } = opts
    const gl = (this.app.renderer as PIXI.Renderer).gl
    const frameBytes = width * height * 4
    const batchSize = Math.max(1, Math.min(totalFrames, Math.floor((32 * 1024 * 1024) / frameBytes)))
    this.resizeStage(width, height)
    let pass: ReturnType<typeof alphaPass>
    try {
      await this.restartMotionsAtZero()
      const dtSec = 1 / fps
      const draw = (f: number) => {
        if (gl.isContextLost() || gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height)
          throw Error('显卡无法提供完整画面，请关闭占用显存的程序或降低分辨率后重试')
        const started = performance.now()
        this.stepAt(f / fps, f === 0 ? 1 / 60 : dtSec, lipSync, Math.floor((f * lipSync.fps) / fps))
        if (opts.timing) opts.timing.draw += performance.now() - started
      }
      if (opts.codec) {
        await encodeCanvas(this.app.view as HTMLCanvasElement, opts.codec, totalFrames, draw, isCancelled, onBatch, onProgress, opts.transform)
        return
      }
      if (unpremultiplyAlpha) {
        const cached = this.batchAlpha
        this.batchAlpha = undefined
        if (cached && cached.width === width && cached.height === height) pass = cached.pass
        else { cached?.pass.close(); pass = alphaPass(width, height) }
      }
      const read = (f: number, target: Uint8Array) => {
        draw(f)
        const started = performance.now()
        if (pass && pass.read(this.app.view as HTMLCanvasElement, target)) {
          if (opts.timing) opts.timing.read += performance.now() - started
          return
        }
        if (pass) { pass.close(); pass = undefined }
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, target)
        if (gl.getError() !== gl.NO_ERROR) throw Error('显卡读取画面失败，请降低分辨率后重试')
        if (unpremultiplyAlpha) straightAlpha(target, width)
        if (opts.timing) opts.timing.read += performance.now() - started
      }
      if (opts.slots) {
        await streamFrames(opts.slots, totalFrames, read, onBatch, isCancelled, onProgress, frameBytes)
        return
      }
      const length = frameBytes * batchSize
      const batchBuf = this.binary && this.binary.length >= length ? this.binary : new Uint8Array(length)
      if (this.motions) this.binary = batchBuf
      let batchCount = 0
      for (let f = 0; f < totalFrames; f++) {
        if (isCancelled()) break
        read(f, batchBuf.subarray(batchCount * frameBytes, (batchCount + 1) * frameBytes))
        batchCount++
        if (batchCount === batchSize || f === totalFrames - 1) {
          await onBatch(batchBuf.subarray(0, batchCount * frameBytes), batchCount)
          batchCount = 0; onProgress(f + 1, totalFrames)
        }
      }
    } finally {
      if (pass && this.motions && !isCancelled() && !this.destroyed) this.batchAlpha = { width, height, pass }
      else pass?.close()
      if (!this.motions && !this.destroyed) { this.resizePreview(); this.renderFrame() }
    }
  }

  resetCache() {
    if (this.destroyed) return
    this.loadSeq++
    this.disposeModel()
    this.detachBgSprite()
    this.clearBlurredBg()
    this.hdBgTex = null
    if (this.fallbackBgTex) {
      void PIXI.Assets.unload('./game-ui/bg_sekai.png')
      this.fallbackBgTex = null
    }
    void this.loading.then(() => this.backgrounds.clear()).catch(console.error)
    this.collectGpu()
    this.renderFrame()
  }

  destroy() {
    this.destroyed = true
    cancelAnimationFrame(this.resizeRaf)
    this.resizeObs?.disconnect()
    this.endBatch()
    void this.loading.then(() => this.backgrounds.clear()).catch(console.error)
    this.disposeModel()
    this.detachBgSprite()
    this.clearBlurredBg()
    this.customBgTex?.destroy(true)
    if (this.fallbackBgTex) { void PIXI.Assets.unload('./game-ui/bg_sekai.png'); this.fallbackBgTex = null }
    if (this.dotTexLoaded) { void PIXI.Assets.unload('./game-ui/bg_common_ptn_dot_s.png'); this.dotTexLoaded = false }
    for (const tex of Object.values(this.particleTex)) tex.destroy(true)
    this.bubbleTexture.destroy(true)
    this.app.destroy(true, { children: true })
  }
}
