import { alphaPass, straightAlpha } from '../alphaPass';
import { encodeCanvas } from './canvasEncoder';
import { ResourceCache } from './resourceCache';
import { streamFrames } from './rawFrames';
import * as PIXI from 'pixi.js';
// Use Pixi's precompiled uniform sync so CSP can prohibit JavaScript eval.
import '@pixi/unsafe-eval';
import { type Cubism4InternalModel, Live2DFactory, Live2DModel, MotionPriority } from '@sekai-world/pixi-live2d-display-mulmotion/cubism4';
import type { BackgroundPreset, LipSyncData, PreparedEntry } from '../lib/types';
import { BUBBLE_BOTTOM, BUBBLE_WIDTH, type BubbleSprites, TAIL_HEIGHT, loadBubbleSprites, renderBubbleCanvas } from './bubbleRenderer';
import { buildEyeBlinkProfile, sampleEyeBlinkMultiplier, type EyeBlinkProfile, type Motion3JsonLike } from './eyeBlink';

export const STAGE_LOGICAL_WIDTH = 1920;
export const STAGE_LOGICAL_HEIGHT = 1080;

interface ParticleEntry {
  sprite: PIXI.Sprite;
  baseX: number;
  baseY: number;
  baseRotation: number;
  speed: number;
  phase: number;
  baseAlpha: number;
  spinSpeed: number;
}

export interface StageVisualState {
  bgPreset: BackgroundPreset;
  customBgDataUrl: string | null;
  showBubble: boolean;
  bubbleText: string;
  viewport: { width: number; height: number };
  zoom: number;
  offsetX: number;
  offsetY: number;
}

const PARTICLE_SPECS: readonly [kind: 'ring' | 'bokeh' | 'tri', x: number, y: number, size: number, color: string, alpha: number, speed: number, spin: number, phase: number][] = [
  ['ring', -780, -240, 120, 'rgba(242,217,245,1)', 0.22, 0.22, 0, 0.2],
  ['bokeh', -830, -350, 78, 'rgba(191,235,255,1)', 0.25, 0.28, 0, 1.4],
  ['tri', -280, -230, 118, 'rgba(219,184,224,1)', 0.26, 0.18, 0.08, 0.7],
  ['bokeh', -560, 110, 130, 'rgba(255,245,235,1)', 0.16, 0.15, 0, 2.3],
  ['ring', 610, -150, 96, 'rgba(224,240,255,1)', 0.20, 0.24, 0, 3.1],
  ['bokeh', 820, -65, 105, 'rgba(173,230,255,1)', 0.28, 0.26, 0, 1.9],
  ['tri', 540, -430, 124, 'rgba(82,199,189,1)', 0.30, 0.20, -0.09, 4.0],
  ['bokeh', 390, 180, 88, 'rgba(245,235,255,1)', 0.18, 0.19, 0, 5.1],
  ['ring', -390, -430, 136, 'rgba(240,224,250,1)', 0.18, 0.16, 0, 2.8],
  ['tri', 720, 260, 86, 'rgba(194,214,250,1)', 0.20, 0.21, 0.065, 0.9],
];
const BG_FILL_COLORS: Partial<Record<BackgroundPreset, number>> = { green: 0x00ff00, blue: 0x0000ff, archive: 0x171c29, home: 0x171c29 };

function makeParticleCanvas(kind: 'ring' | 'bokeh' | 'tri', size: number, colorCss: string): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  const half = size / 2;
  if (kind === 'ring') {
    ctx.strokeStyle = colorCss;
    ctx.lineWidth = Math.max(2, size * 0.08);
    ctx.beginPath();
    ctx.arc(half, half, size * 0.36, 0, Math.PI * 2);
    ctx.stroke();
  } else if (kind === 'bokeh') {
    const g = ctx.createRadialGradient(half, half, size * 0.05, half, half, size * 0.45);
    g.addColorStop(0, colorCss);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  } else {
    ctx.fillStyle = colorCss;
    ctx.beginPath();
    ctx.moveTo(size * 0.5, size * 0.14);
    ctx.lineTo(size * 0.86, size * 0.82);
    ctx.lineTo(size * 0.14, size * 0.82);
    ctx.closePath();
    ctx.fill();
  }
  return c;
}

function resolveAbsoluteUrl(baseUrl: string, relOrAbs: string): string {
  if (/^https?:\/\//i.test(relOrAbs)) return relOrAbs;
  const base = new URL(baseUrl);
  const resolved = new URL(relOrAbs, base);
  if (!resolved.search && base.search) resolved.search = base.search;
  return resolved.toString();
}

export class VoiceStageEngine {
  private hostEl: HTMLElement;
  private app: PIXI.Application;
  private rootStage: PIXI.Container;
  private bgLayer: PIXI.Container;
  private solidBg: PIXI.Graphics;
  private bgSprite: PIXI.Sprite;
  private bgBlurFilter: PIXI.BlurFilter;
  private hazeOverlay: PIXI.Graphics;
  private dotOverlay: PIXI.TilingSprite | null = null;
  private modelLayer: PIXI.Container;
  private model: Live2DModel<Cubism4InternalModel> | null = null;
  private loading = Promise.resolve();
  private resetSimulation?: () => void;
  private modelBaseScale = 1;
  private particleLayer: PIXI.Container;
  private particles: ParticleEntry[] = [];
  private bubbleLayer: PIXI.Container;
  private bubbleCanvas: HTMLCanvasElement;
  private bubbleTexture: PIXI.Texture;
  private bubbleSprite: PIXI.Sprite;
  private bubbleSprites: BubbleSprites = { bubbleImg: null, tailImg: null };

  private fallbackBgTex: PIXI.Texture | null = null;
  private hdBgTex: PIXI.Texture | null = null;
  private customBgTex: PIXI.Texture | null = null;
  private loadedCustomBgUrl: string | null = null;
  private customLoad?: { url: string; promise: Promise<void> };
  private currentPrepared: PreparedEntry | null = null;
  private appliedBgPreset: BackgroundPreset | null = null;
  private renderedBubbleText: string | null = null;
  private renderedWithSprites = false;
  private currentMouthOpen = 0;
  private currentTimeSec = 0;
  private eyeBlinkProfile: EyeBlinkProfile | null = null;
  private loadSeq = 0;
  private motionSeq = 0;
  private visualState: StageVisualState = {
    bgPreset: 'archive', customBgDataUrl: null, showBubble: true, bubbleText: '',
    viewport: { width: 1920, height: 1080 }, zoom: 1.2, offsetX: 0, offsetY: 0,
  };
  private readonly backgrounds = new ResourceCache<PIXI.Texture>(4, 64 * 1024 * 1024,
    async key => { await PIXI.Assets.unload(key).catch(console.error); });
  private motions?: ResourceCache<string>;
  private binary?: Uint8Array;
  private batchAlpha?: { width: number; height: number; pass: NonNullable<ReturnType<typeof alphaPass>> };

  beginBatch() {
    this.motions = new ResourceCache<string>(64, 8 * 1024 * 1024);
  }

  batchStats() {
    return {
      hits: this.motions?.hits ?? 0, misses: this.motions?.misses ?? 0,
      backgroundBytes: this.backgrounds.bytes, motionBytes: this.motions?.bytes ?? 0,
      frameBytes: this.binary?.length ?? 0,
    };
  }

  endBatch() {
    this.batchAlpha?.pass.close();
    this.batchAlpha = undefined;
    this.motions = undefined;
    this.binary = undefined;
    if (!this.destroyed) {
      this.resizePreview();
      this.renderFrame();
    }
  }

  private initPromise: Promise<void>;
  private destroyed = false;

  constructor(hostEl: HTMLElement) {
    this.hostEl = hostEl;
    this.app = new PIXI.Application({
      width: STAGE_LOGICAL_WIDTH, height: STAGE_LOGICAL_HEIGHT, backgroundAlpha: 0,
      antialias: true, preserveDrawingBuffer: true, autoStart: false, resolution: 1,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.style.cssText = 'width:100%;height:100%;display:block';
    this.hostEl.appendChild(view);

    this.rootStage = new PIXI.Container();
    this.app.stage.addChild(this.rootStage);

    this.bgLayer = new PIXI.Container();
    this.solidBg = new PIXI.Graphics();
    this.bgSprite = new PIXI.Sprite();
    this.bgSprite.anchor.set(0.5);
    this.bgSprite.position.set(STAGE_LOGICAL_WIDTH / 2, STAGE_LOGICAL_HEIGHT / 2);
    this.bgBlurFilter = new PIXI.BlurFilter(4.5, 3);
    this.hazeOverlay = new PIXI.Graphics();
    this.hazeOverlay.beginFill(0xe6e8fa, 0.16).drawRect(0, 0, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT).endFill();
    this.bgLayer.addChild(this.solidBg, this.bgSprite, this.hazeOverlay);

    this.modelLayer = new PIXI.Container();
    this.particleLayer = new PIXI.Container();
    this.buildParticles();

    this.bubbleLayer = new PIXI.Container();
    this.bubbleCanvas = document.createElement('canvas');
    this.bubbleTexture = PIXI.Texture.from(this.bubbleCanvas);
    this.bubbleSprite = new PIXI.Sprite(this.bubbleTexture);
    this.bubbleSprite.anchor.set(0.5, 1);
    this.bubbleSprite.position.set(STAGE_LOGICAL_WIDTH / 2, STAGE_LOGICAL_HEIGHT - BUBBLE_BOTTOM + 8);
    this.bubbleLayer.addChild(this.bubbleSprite);

    this.rootStage.addChild(this.bgLayer, this.modelLayer, this.particleLayer, this.bubbleLayer);
    this.initPromise = this.loadStaticResources();
  }

  private async loadStaticResources(): Promise<void> {
    const [sprites, dotTex, fb] = await Promise.all([
      loadBubbleSprites(),
      PIXI.Assets.load<PIXI.Texture>('./game-ui/bg_common_ptn_dot_s.png').catch(() => null),
      PIXI.Assets.load<PIXI.Texture>('./game-ui/bg_sekai.png').catch(() => null),
      document.fonts.load('32px "FOT-RodinNTLGPro-DB"').catch(() => undefined),
    ]);
    this.bubbleSprites = sprites;
    this.renderedBubbleText = null;
    if (dotTex && !this.destroyed) {
      this.dotOverlay = new PIXI.TilingSprite(dotTex, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT);
      this.dotOverlay.alpha = 0.14;
      this.bgLayer.addChild(this.dotOverlay);
    }
    if (fb && !this.destroyed) this.fallbackBgTex = fb;
    if (this.destroyed) return;
    this.applyVisualState();
    this.renderFrame();
  }

  private buildParticles(): void {
    for (let i = 0; i < PARTICLE_SPECS.length; i++) {
      const [kind, x, y, size, color, alpha, speed, spinSpeed, phase] = PARTICLE_SPECS[i];
      const sp = new PIXI.Sprite(PIXI.Texture.from(makeParticleCanvas(kind, 96, color)));
      const baseRotation = (i * 27 * Math.PI) / 180;
      const baseX = STAGE_LOGICAL_WIDTH / 2 + x;
      const baseY = STAGE_LOGICAL_HEIGHT / 2 - y;
      sp.anchor.set(0.5);
      sp.width = sp.height = size;
      sp.rotation = baseRotation;
      sp.position.set(baseX, baseY);
      sp.alpha = alpha;
      this.particleLayer.addChild(sp);
      this.particles.push({ sprite: sp, baseX, baseY, baseRotation, speed, phase, baseAlpha: alpha, spinSpeed });
    }
  }

  private updateParticles(timeSec: number): void {
    if (this.visualState.bgPreset !== 'archive') return;
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      const angle = timeSec * p.speed + p.phase;
      p.sprite.position.set(p.baseX + Math.sin(angle * 0.8) * 18, p.baseY - Math.cos(angle) * 38);
      if (Math.abs(p.spinSpeed) > 0.001) p.sprite.rotation = p.baseRotation + timeSec * p.spinSpeed;
      p.sprite.alpha = p.baseAlpha * (0.78 + 0.22 * Math.sin(timeSec * 0.9 + p.phase * 1.7));
    }
  }

  loadEntry(prepared: PreparedEntry): Promise<void> {
    // Texture.fromURL shares a global cache. Serialize ownership transfers so
    // an obsolete load can never destroy a newer model's textures.
    const seq = ++this.loadSeq;
    const task = this.loading.then(() => this.loadModel(prepared, seq));
    this.loading = task.catch(() => {});
    return task;
  }

  private async loadModel(prepared: PreparedEntry, seq: number): Promise<void> {
    await this.initPromise;
    if (seq !== this.loadSeq || this.destroyed) return;
    const reuse = this.model && !this.model.destroyed && this.currentPrepared?.modelUrl === prepared.modelUrl;
    const fetchJson = async (url?: string | null): Promise<Motion3JsonLike | null> => {
      if (!url) return null;
      if (this.motions) {
        // Reparse cached text so Cubism never shares mutable motion data.
        const text = await this.motions.get(url, async () => {
          const res = await fetch(url);
          if (!res.ok) throw Error('无法读取动作或表情，请重新缓存这条语音');
          const text = await res.text();
          JSON.parse(text);
          return text;
        }, text => text.length * 2);
        return JSON.parse(text);
      }
      const response = await fetch(url);
      if (!response.ok) throw new Error('无法读取动作或表情，请重新缓存这条语音');
      return response.json();
    };
    const loads = [
      reuse ? Promise.resolve(null) : fetch(prepared.modelUrl),
      prepared.bgUrl && prepared.bgUrl === this.currentPrepared?.bgUrl && this.hdBgTex
        ? Promise.resolve(this.hdBgTex) : prepared.bgUrl ? this.backgrounds.get(prepared.bgUrl,
          () => PIXI.Assets.load<PIXI.Texture>(prepared.bgUrl!), tex => tex.width * tex.height * 4,
          this.currentPrepared?.bgUrl ?? undefined).catch(() => null) : Promise.resolve(null),
      fetchJson(prepared.motionUrl),
      fetchJson(prepared.expressionUrl),
    ] as const;
    const [res, background, bodyJson, faceJson] = await Promise.all(loads).catch(async e => {
      // Drain resource ownership changes before the next queued selection.
      await Promise.allSettled(loads);
      throw e;
    });
    if (seq !== this.loadSeq || this.destroyed) return;
    if (res) await this.buildModel(prepared, seq, res);
    if (seq !== this.loadSeq || this.destroyed || !this.model) return;

    // Parallel slots delegate loadMotion to the main manager.
    const internal = this.model.internalModel;
    const manager = internal.motionManager;
    this.motionSeq++;
    for (const [group, url, data] of [
      ['Body', prepared.motionUrl, bodyJson], ['Face', prepared.expressionUrl, faceJson],
    ] as const) {
      delete manager.definitions[group];
      delete manager.motionGroups[group];
      if (url && !data) throw Error('动作或表情数据无效');
      if (url && data) {
        const definition = { File: url };
        manager.definitions[group] = [definition];
        manager.motionGroups[group] = [manager.createMotion(data, group, definition)];
      }
    }
    this.currentPrepared = prepared;
    this.hdBgTex = background;
    this.eyeBlinkProfile = buildEyeBlinkProfile(prepared.entry.id, bodyJson, faceJson);
    await this.restartMotionsAtZero();
    if (seq !== this.loadSeq || this.destroyed) return;
    this.applyVisualState();
    if (this.backgrounds) await this.backgrounds.trim(prepared.bgUrl ?? undefined);
    if (this.destroyed || seq !== this.loadSeq) return;
    this.stepAt(0, 1 / 60, prepared.lipSync);
  }

  private async buildModel(prepared: PreparedEntry, seq: number, res: Response): Promise<void> {
    if (this.model) {
      this.modelLayer.removeChild(this.model);
      this.model.destroy({ texture: true, baseTexture: true });
      this.model = null;
      this.currentPrepared = null;
      this.resetSimulation = undefined;
      this.eyeBlinkProfile = null;
    }

    if (!res.ok) throw new Error(`无法读取模型配置（状态码 ${res.status}）`);
    const modelJson = await res.json();
    if (seq !== this.loadSeq || this.destroyed) return;

    const refs = modelJson.FileReferences || {};
    if (refs.Moc) refs.Moc = resolveAbsoluteUrl(prepared.modelUrl, refs.Moc);
    // Keep the source, not the integrated particle positions, across rewinds.
    const physics = refs.Physics
      ? fetch(resolveAbsoluteUrl(prepared.modelUrl, refs.Physics)).then(r => r.json()).catch(() => null)
      : null;
    delete refs.Physics;
    if (Array.isArray(refs.Textures)) refs.Textures = refs.Textures.map((t: string) => resolveAbsoluteUrl(prepared.modelUrl, t));
    refs.Motions = {};
    modelJson.FileReferences = refs;
    modelJson.url = prepared.modelUrl;

    // Keep ParamBreath, but leave head and torso angles to the authored motion.
    const model = await Live2DModel.from(modelJson, { breathDepth: 0, autoInteract: false, autoUpdate: false }) as Live2DModel<Cubism4InternalModel>;
    const rig = await physics;
    if (seq !== this.loadSeq || this.destroyed) { model.destroy({ texture: true, baseTexture: true }); return; }

    this.model = model;
    model.anchor.set(0.5);
    this.modelBaseScale = (STAGE_LOGICAL_HEIGHT * 1.95) / Math.max(1, model.internalModel.height || 1000);
    const internal = model.internalModel;
    const runtime = Live2DFactory.findRuntime(internal.settings);
    const core = internal.coreModel;
    const initialParams = core.getModel().parameters.values.slice();
    const initialParts = core.getModel().parts.opacities.slice();
    this.resetSimulation = () => {
      core.getModel().parameters.values.set(initialParams);
      core.getModel().parts.opacities.set(initialParts);
      core.saveParameters();
      internal.breath._currentTime = 0;
      if (rig && runtime) internal.physics = runtime.createPhysics(core, rig);
      const blink = internal.eyeBlink;
      if (blink) {
        blink._userTimeSeconds = blink._blinkingState = blink._nextBlinkingTime = blink._stateStartTimeSeconds = 0;
        // Only affects the fallback blink when no authored motion is active.
        let seed = this.currentPrepared!.entry.id;
        blink.determinNextBlinkingTiming = () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return blink._userTimeSeconds + (seed / 2 ** 32) * (2 * blink._blinkingIntervalSeconds - 1);
        };
      }
    };
    // The Cubism declaration omits Pixi's inherited EventEmitter methods.
    (internal as unknown as PIXI.utils.EventEmitter).on('beforeModelUpdate', () => {
      core.setParameterValueById('ParamMouthOpenY', Math.min(1, Math.max(0, this.currentMouthOpen)), 1);
      if (this.eyeBlinkProfile) {
        const [mulL, mulR] = sampleEyeBlinkMultiplier(this.eyeBlinkProfile, this.currentTimeSec);
        if (mulL < 1) {
          core.setParameterValueById('ParamEyeLOpen', Math.min(1, Math.max(0, core.getParameterValueById('ParamEyeLOpen') * mulL)), 1);
        }
        if (mulR < 1) {
          core.setParameterValueById('ParamEyeROpen', Math.min(1, Math.max(0, core.getParameterValueById('ParamEyeROpen') * mulR)), 1);
        }
      }
    });

    this.modelLayer.addChild(model);
  }

  async restartMotionsAtZero(): Promise<void> {
    if (!this.model || !this.currentPrepared) return;
    const model = this.model;
    const revision = ++this.motionSeq;
    model.stopMotions();
    const internal = model.internalModel;
    for (const manager of internal.parallelMotionManager) manager.stopAllMotions();

    const motionList: { group: string; index: number; priority: MotionPriority }[] = [];
    if (this.currentPrepared.motionUrl) motionList.push({ group: 'Body', index: 0, priority: MotionPriority.FORCE });
    let faceSlotIndex = -1;
    if (this.currentPrepared.expressionUrl) {
      faceSlotIndex = motionList.length;
      motionList.push({ group: 'Face', index: 0, priority: MotionPriority.FORCE });
    }
    if (motionList.length > 0) {
      const started = await model.parallelMotion(motionList);
      if (this.model !== model || revision !== this.motionSeq) return;
      if (motionList.some((_, i) => !started[i])) {
        throw new Error('Live2D 动作或表情未能启动，请重新加载这条语音');
      }
      const faceQueue = faceSlotIndex >= 0 ? internal.parallelMotionManager?.[faceSlotIndex]?.queueManager?._motions : undefined;
      if (Array.isArray(faceQueue)) {
        for (const entry of faceQueue) {
          const motion = entry._motion as { setIsLoop?: (loop: boolean) => void; setIsLoopFadeIn?: (loop: boolean) => void };
          motion.setIsLoop?.(true);
          motion.setIsLoopFadeIn?.(false);
        }
      }
    }
    this.resetSimulation?.();
    this.currentTimeSec = 0;
    this.model.elapsedTime = 0;
    this.model.deltaTime = 0;
  }

  async seekTo(timeSec: number): Promise<void> {
    const { model, currentPrepared: prepared } = this;
    if (!model || !prepared || this.destroyed) return;
    const restart = this.restartMotionsAtZero();
    const revision = this.motionSeq;
    await restart;
    if (revision !== this.motionSeq || model !== this.model || prepared !== this.currentPrepared || this.destroyed) return;
    const dt = timeSec > 0 ? Math.min(timeSec, 1 / 60) : 1 / 60;
    if (timeSec > 0) {
      this.currentMouthOpen = 0;
      this.currentTimeSec = 0;
      model.internalModel.update(0, model.elapsedTime);
      model.elapsedTime += Math.max(0, timeSec - dt) * 1000;
    }
    model.internalModel.breath._currentTime = timeSec;
    this.stepAt(timeSec, dt, prepared.lipSync);
  }

  async setVisualState(next: Partial<StageVisualState>): Promise<void> {
    if (this.destroyed) return;
    const prevViewport = this.visualState.viewport;
    this.visualState = { ...this.visualState, ...next };
    if (prevViewport !== this.visualState.viewport) this.resizePreview();
    const url = this.visualState.customBgDataUrl;
    if (this.visualState.bgPreset === 'custom' && url && url !== this.loadedCustomBgUrl) {
      if (this.customLoad?.url !== url) {
        const promise = PIXI.Texture.fromURL(url).then((tex) => {
          if (this.destroyed || this.customLoad?.promise !== promise) {
            if (tex !== this.customBgTex) tex.destroy(true);
            return;
          }
          this.customBgTex?.destroy(true);
          this.customBgTex = tex;
          this.loadedCustomBgUrl = url;
        }).catch(() => {
          if (this.customLoad?.promise === promise && this.visualState.bgPreset === 'custom'
              && this.visualState.customBgDataUrl === url)
            throw Error('无法读取自定义背景，请重新选择有效的图片');
        }).finally(() => {
          if (this.customLoad?.promise === promise) this.customLoad = undefined;
        });
        this.customLoad = { url, promise };
      }
      await this.customLoad.promise;
      if (this.visualState.bgPreset !== 'custom' || this.visualState.customBgDataUrl !== url) return;
    }
    if (this.destroyed) return;
    this.applyVisualState();
    this.renderFrame();
  }

  private resizeStage(width: number, height: number): void {
    const scale = height / STAGE_LOGICAL_HEIGHT;
    if (this.app.renderer.width !== width || this.app.renderer.height !== height)
      this.app.renderer.resize(width, height);
    this.rootStage.scale.set(scale);
    this.rootStage.position.set((width - STAGE_LOGICAL_WIDTH * scale) / 2, 0);
  }

  private resizePreview(): void {
    const { width, height } = this.visualState.viewport;
    // During batch export the canvas already has the requested dimensions.
    // Do not allocate a 1080p preview between consecutive clips.
    if (this.motions || width < height) this.resizeStage(width, height);
    else this.resizeStage(STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT);
  }

  private applyModelTransform(): void {
    if (!this.model) return;
    const s = this.modelBaseScale * this.visualState.zoom;
    this.model.scale.set(s);
    this.model.position.set(STAGE_LOGICAL_WIDTH / 2 + this.visualState.offsetX, 300 + 560 * this.visualState.zoom + this.visualState.offsetY);
  }

  private applyVisualState(): void {
    if (this.destroyed) return;
    this.applyModelTransform();
    const preset = this.visualState.bgPreset;
    if (this.appliedBgPreset !== preset) {
      this.appliedBgPreset = preset;
      this.solidBg.clear();
      const fill = BG_FILL_COLORS[preset];
      if (fill !== undefined) this.solidBg.beginFill(fill, 1).drawRect(0, 0, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT).endFill();
    }

    const bgTex = preset === 'archive' || preset === 'home' ? this.hdBgTex || this.fallbackBgTex : preset === 'custom' ? this.customBgTex : null;
    const { width, height } = this.visualState.viewport;
    const visibleWidth = (STAGE_LOGICAL_HEIGHT * width) / height;
    if (bgTex && bgTex.valid) {
      this.bgSprite.texture = bgTex;
      this.bgSprite.visible = true;
      this.bgSprite.scale.set(Math.max(visibleWidth / bgTex.width, STAGE_LOGICAL_HEIGHT / bgTex.height));
      this.bgSprite.filters = preset === 'archive' ? [this.bgBlurFilter] : null;
    } else {
      this.bgSprite.visible = false;
      this.bgSprite.filters = null;
    }

    const isArchive = preset === 'archive';
    this.hazeOverlay.visible = isArchive;
    if (this.dotOverlay) this.dotOverlay.visible = isArchive;
    this.particleLayer.visible = isArchive;

    this.bubbleLayer.visible = this.visualState.showBubble && Boolean(this.visualState.bubbleText.trim());
    if (this.bubbleLayer.visible) {
      const hasSprites = Boolean(this.bubbleSprites.bubbleImg);
      if (this.renderedBubbleText !== this.visualState.bubbleText || this.renderedWithSprites !== hasSprites) {
        renderBubbleCanvas(this.bubbleCanvas, this.visualState.bubbleText, this.bubbleSprites);
        this.bubbleTexture.update();
        this.renderedBubbleText = this.visualState.bubbleText;
        this.renderedWithSprites = hasSprites;
      }
      const bubbleScale = Math.min(1, (visibleWidth * 0.93) / (BUBBLE_WIDTH + 16));
      this.bubbleSprite.width = (BUBBLE_WIDTH + 16) * bubbleScale;
      this.bubbleSprite.height = (192 + TAIL_HEIGHT + 16) * bubbleScale;
    }
  }

  stepAt(timeSec: number, dtSec: number, lipSync?: LipSyncData | null, sample?: number): void {
    const t = Math.max(0, timeSec);
    this.currentTimeSec = t;
    if (lipSync && lipSync.rms.length > 0 && timeSec <= lipSync.durationSec) {
      this.currentMouthOpen = lipSync.rms[Math.min(lipSync.rms.length - 1, sample ?? Math.floor(t * lipSync.fps))] || 0;
    } else {
      this.currentMouthOpen = 0;
    }
    this.updateParticles(t);
    this.model?.update(Math.max(0, dtSec) * 1000);
    this.renderFrame();
  }

  renderFrame(): void {
    if (!this.destroyed) this.app.render();
  }

  capturePng(): string {
    const { width, height } = this.visualState.viewport;
    try {
      this.resizeStage(width, height);
      this.renderFrame();
      const gl = (this.app.renderer as PIXI.Renderer).gl;
      if (gl.isContextLost() || gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height)
        throw Error('无法读取完整画面，请降低分辨率后重试');
      // Canvas serialization converts premultiplied pixels to straight PNG alpha.
      return (this.app.view as HTMLCanvasElement).toDataURL('image/png').split(',')[1];
    } finally {
      this.resizePreview();
      this.renderFrame();
    }
  }

  async exportFrames(opts: {
    width: number; height: number; fps: number; totalFrames: number; lipSync: LipSyncData;
    unpremultiplyAlpha: boolean; onProgress: (frame: number, total: number) => void;
    isCancelled: () => boolean; codec?: VideoEncoderConfig;
    timing?: { draw: number; read: number };
    slots?: [Uint8Array, Uint8Array];
    transform?: (source: HTMLCanvasElement) => HTMLCanvasElement;
    onBatch: (bytes: Uint8Array, frames: number) => Promise<void>;
  }): Promise<void> {
    const { width, height, fps, totalFrames, lipSync, unpremultiplyAlpha, onProgress, isCancelled, onBatch } = opts;
    const gl = (this.app.renderer as PIXI.Renderer).gl;
    const frameBytes = width * height * 4;
    const batchSize = Math.max(1, Math.min(totalFrames, Math.floor((32 * 1024 * 1024) / frameBytes)));
    this.resizeStage(width, height);
    let pass: ReturnType<typeof alphaPass>;
    try {
      await this.restartMotionsAtZero();
      const dtSec = 1 / fps;
      const draw = (f: number) => {
        if (gl.isContextLost() || gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height)
          throw Error('显卡无法提供完整画面，请关闭占用显存的程序或降低分辨率后重试');
        const started = performance.now();
        this.stepAt(f / fps, f === 0 ? 1 / 60 : dtSec, lipSync, Math.floor(f * lipSync.fps / fps));
        if (opts.timing) opts.timing.draw += performance.now() - started;
      };
      if (opts.codec) {
        await encodeCanvas(this.app.view as HTMLCanvasElement, opts.codec, totalFrames, draw, isCancelled, onBatch, onProgress, opts.transform);
        return;
      }
      if (unpremultiplyAlpha) {
        // The conversion program and texture are independent of the model.
        // Reuse exactly one context, and only within this export batch.
        const cached = this.batchAlpha;
        this.batchAlpha = undefined;
        if (cached && cached.width === width && cached.height === height) pass = cached.pass;
        else {
          cached?.pass.close();
          pass = alphaPass(width, height);
        }
      }
      const pixels = (singleBuf: Uint8Array) => {
        if (pass) {
          if (pass.read(this.app.view as HTMLCanvasElement, singleBuf)) return;
          pass.close();
          pass = undefined;
        }
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, singleBuf);
        if (gl.getError() !== gl.NO_ERROR) throw Error('显卡读取画面失败，请降低分辨率后重试');
        if (unpremultiplyAlpha) straightAlpha(singleBuf, width);
      };
      const read = (f: number, target: Uint8Array) => {
        draw(f);
        const started = performance.now();
        pixels(target);
        if (opts.timing) opts.timing.read += performance.now() - started;
      };
      if (opts.slots) {
        await streamFrames(opts.slots, totalFrames, read, onBatch, isCancelled, onProgress, frameBytes);
        return;
      }
      const length = frameBytes * batchSize;
      const batchBuf = this.binary && this.binary.length >= length ? this.binary : new Uint8Array(length);
      if (this.motions) this.binary = batchBuf;
      let batchCount = 0;
      for (let f = 0; f < totalFrames; f++) {
        if (isCancelled()) break;
        read(f, batchBuf.subarray(batchCount * frameBytes, (batchCount + 1) * frameBytes));
        batchCount++;
        if (batchCount === batchSize || f === totalFrames - 1) {
          await onBatch(batchBuf.subarray(0, batchCount * frameBytes), batchCount);
          batchCount = 0;
          onProgress(f + 1, totalFrames);
        }
      }
    } finally {
      if (pass && this.motions && !isCancelled() && !this.destroyed)
        this.batchAlpha = { width, height, pass };
      else pass?.close();
      if (!this.motions && !this.destroyed) {
        this.resizePreview();
        this.renderFrame();
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.endBatch();
    void this.loading.then(() => this.backgrounds.clear()).catch(console.error);
    this.model?.destroy({ texture: true, baseTexture: true });
    this.resetSimulation = undefined;
    this.customBgTex?.destroy(true);
    for (const p of this.particles) p.sprite.texture.destroy(true);
    this.model = null;
    this.eyeBlinkProfile = null;
    this.bubbleTexture.destroy(true);
    this.app.destroy(true, { children: true });
  }
}
