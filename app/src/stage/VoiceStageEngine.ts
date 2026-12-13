import { encodeCanvas } from './canvasEncoder';
import * as PIXI from 'pixi.js';
import { Live2DModel, MotionPriority } from '@sekai-world/pixi-live2d-display-mulmotion/cubism4';
import type { BackgroundPreset, LipSyncData, PreparedEntry } from '../lib/types';
import {
  BUBBLE_BOTTOM,
  BUBBLE_WIDTH,
  type BubbleSprites,
  TAIL_HEIGHT,
  loadBubbleSprites,
  renderBubbleCanvas,
} from './bubbleRenderer';

export const STAGE_LOGICAL_WIDTH = 1920;
export const STAGE_LOGICAL_HEIGHT = 1080;

interface ParticleEntry {
  sprite: PIXI.Sprite;
  baseX: number;
  baseY: number;
  driftX: number;
  driftY: number;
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

function makeCircleCanvas(size: number, colorCss: string, ringOnly: boolean): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  const half = size / 2;
  if (ringOnly) {
    ctx.strokeStyle = colorCss;
    ctx.lineWidth = Math.max(2, size * 0.08);
    ctx.beginPath();
    ctx.arc(half, half, size * 0.36, 0, Math.PI * 2);
    ctx.stroke();
  } else {
    const g = ctx.createRadialGradient(half, half, size * 0.05, half, half, size * 0.45);
    g.addColorStop(0, colorCss);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  return c;
}

function makeTriangleCanvas(size: number, colorCss: string): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  ctx.fillStyle = colorCss;
  ctx.beginPath();
  ctx.moveTo(size * 0.5, size * 0.14);
  ctx.lineTo(size * 0.86, size * 0.82);
  ctx.lineTo(size * 0.14, size * 0.82);
  ctx.closePath();
  ctx.fill();
  return c;
}

function resolveAbsoluteUrl(baseUrl: string, relOrAbs: string): string {
  if (/^https?:\/\//i.test(relOrAbs)) return relOrAbs;
  const base = new URL(baseUrl);
  const resolved = new URL(relOrAbs, base);
  // Preserve query token from modelUrl on sibling assets
  if (!resolved.search && base.search) {
    resolved.search = base.search;
  }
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
  private model: Live2DModel | null = null;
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
  private currentPrepared: PreparedEntry | null = null;

  private currentMouthOpen = 0;
  private loadSeq = 0;
  private visualState: StageVisualState = {
    bgPreset: 'archive',
    customBgDataUrl: null,
    showBubble: true,
    bubbleText: '',
    viewport: { width: 1920, height: 1080 },
    zoom: 1.2,
    offsetX: 0,
    offsetY: 0,
  };
  private initPromise: Promise<void>;
  private destroyed = false;

  constructor(hostEl: HTMLElement) {
    this.hostEl = hostEl;
    this.app = new PIXI.Application({
      width: STAGE_LOGICAL_WIDTH,
      height: STAGE_LOGICAL_HEIGHT,
      backgroundAlpha: 0,
      antialias: true,
      preserveDrawingBuffer: true,
      autoStart: false,
      resolution: 1,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.hostEl.appendChild(view);

    this.rootStage = new PIXI.Container();
    this.app.stage.addChild(this.rootStage);

    // 1. Background layer
    this.bgLayer = new PIXI.Container();
    this.solidBg = new PIXI.Graphics();
    this.bgSprite = new PIXI.Sprite();
    this.bgSprite.anchor.set(0.5, 0.5);
    this.bgSprite.position.set(STAGE_LOGICAL_WIDTH / 2, STAGE_LOGICAL_HEIGHT / 2);
    this.bgBlurFilter = new PIXI.BlurFilter(4.5, 3);
    this.hazeOverlay = new PIXI.Graphics();
    this.hazeOverlay.beginFill(0xe6e8fa, 0.16);
    this.hazeOverlay.drawRect(0, 0, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT);
    this.hazeOverlay.endFill();
    this.bgLayer.addChild(this.solidBg, this.bgSprite, this.hazeOverlay);

    // 2. Live2D model layer
    this.modelLayer = new PIXI.Container();

    // 3. Archive particles layer
    this.particleLayer = new PIXI.Container();
    this.buildParticles();

    // 4. Speech bubble layer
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
    try {
      await document.fonts.ready;
    } catch {
      // ignore font wait errors
    }
    this.bubbleSprites = await loadBubbleSprites();
    try {
      const dotTex = await PIXI.Assets.load<PIXI.Texture>('./game-ui/bg_common_ptn_dot_s.png');
      if (dotTex && !this.destroyed) {
        this.dotOverlay = new PIXI.TilingSprite(dotTex, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT);
        this.dotOverlay.alpha = 0.14;
        this.bgLayer.addChild(this.dotOverlay);
      }
    } catch {
      // optional overlay
    }
    try {
      const fb = await PIXI.Assets.load<PIXI.Texture>('./game-ui/bg_sekai.png');
      if (fb && !this.destroyed) {
        this.fallbackBgTex = fb;
      }
    } catch {
      // fallback color will still work
    }
    if (this.destroyed) return;
    this.applyVisualState();
    this.renderFrame();
  }

  private buildParticles(): void {
    const specs = [
      { kind: 'ring', x: -780, y: -240, size: 120, color: 'rgba(242,217,245,1)', alpha: 0.22, speed: 0.22, spin: 0, phase: 0.2 },
      { kind: 'bokeh', x: -830, y: -350, size: 78, color: 'rgba(191,235,255,1)', alpha: 0.25, speed: 0.28, spin: 0, phase: 1.4 },
      { kind: 'tri', x: -280, y: -230, size: 118, color: 'rgba(219,184,224,1)', alpha: 0.26, speed: 0.18, spin: 0.08, phase: 0.7 },
      { kind: 'bokeh', x: -560, y: 110, size: 130, color: 'rgba(255,245,235,1)', alpha: 0.16, speed: 0.15, spin: 0, phase: 2.3 },
      { kind: 'ring', x: 610, y: -150, size: 96, color: 'rgba(224,240,255,1)', alpha: 0.20, speed: 0.24, spin: 0, phase: 3.1 },
      { kind: 'bokeh', x: 820, y: -65, size: 105, color: 'rgba(173,230,255,1)', alpha: 0.28, speed: 0.26, spin: 0, phase: 1.9 },
      { kind: 'tri', x: 540, y: -430, size: 124, color: 'rgba(82,199,189,1)', alpha: 0.30, speed: 0.20, spin: -0.09, phase: 4.0 },
      { kind: 'bokeh', x: 390, y: 180, size: 88, color: 'rgba(245,235,255,1)', alpha: 0.18, speed: 0.19, spin: 0, phase: 5.1 },
      { kind: 'ring', x: -390, y: -430, size: 136, color: 'rgba(240,224,250,1)', alpha: 0.18, speed: 0.16, spin: 0, phase: 2.8 },
      { kind: 'tri', x: 720, y: 260, size: 86, color: 'rgba(194,214,250,1)', alpha: 0.20, speed: 0.21, spin: 0.065, phase: 0.9 },
    ];

    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const canvas =
        s.kind === 'ring'
          ? makeCircleCanvas(96, s.color, true)
          : s.kind === 'bokeh'
            ? makeCircleCanvas(96, s.color, false)
            : makeTriangleCanvas(96, s.color);
      const sp = new PIXI.Sprite(PIXI.Texture.from(canvas));
      sp.anchor.set(0.5);
      sp.width = s.size;
      sp.height = s.size;
      sp.rotation = (i * 27 * Math.PI) / 180;
      const baseX = STAGE_LOGICAL_WIDTH / 2 + s.x;
      const baseY = STAGE_LOGICAL_HEIGHT / 2 - s.y;
      sp.position.set(baseX, baseY);
      sp.alpha = s.alpha;
      this.particleLayer.addChild(sp);
      this.particles.push({
        sprite: sp,
        baseX,
        baseY,
        driftX: 18,
        driftY: 38,
        speed: s.speed,
        phase: s.phase,
        baseAlpha: s.alpha,
        spinSpeed: s.spin,
      });
    }
  }

  private updateParticles(timeSec: number): void {
    if (this.visualState.bgPreset !== 'archive') return;
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      const angle = timeSec * p.speed + p.phase;
      p.sprite.position.set(
        p.baseX + Math.sin(angle * 0.8) * p.driftX,
        p.baseY - Math.cos(angle) * p.driftY,
      );
      if (Math.abs(p.spinSpeed) > 0.001) {
        p.sprite.rotation = (i * 27 * Math.PI) / 180 + timeSec * p.spinSpeed;
      }
      p.sprite.alpha = p.baseAlpha * (0.78 + 0.22 * Math.sin(timeSec * 0.9 + p.phase * 1.7));
    }
  }

  async loadEntry(prepared: PreparedEntry): Promise<void> {
    const seq = ++this.loadSeq;
    await this.initPromise;
    if (seq !== this.loadSeq || this.destroyed) return;
    this.currentPrepared = prepared;

    // Load HD background texture if present; clear stale background otherwise
    if (prepared.bgUrl) {
      try {
        const tex = await PIXI.Assets.load<PIXI.Texture>(prepared.bgUrl);
        if (seq !== this.loadSeq || this.destroyed) return;
        this.hdBgTex = tex;
      } catch {
        if (seq !== this.loadSeq || this.destroyed) return;
        this.hdBgTex = null;
      }
    } else {
      this.hdBgTex = null;
    }

    // Dispose old Live2D model cleanly
    if (this.model) {
      this.modelLayer.removeChild(this.model);
      this.model.destroy();
      this.model = null;
    }

    // Fetch model3.json and resolve tokenized URLs + inject Body/Face motion groups
    const res = await fetch(prepared.modelUrl);
    if (seq !== this.loadSeq || this.destroyed) return;
    if (!res.ok) {
      throw new Error(`无法读取模型配置（状态码 ${res.status}）`);
    }
    const modelJson = await res.json();
    if (seq !== this.loadSeq || this.destroyed) return;
    const refs = modelJson.FileReferences || {};
    if (refs.Moc) refs.Moc = resolveAbsoluteUrl(prepared.modelUrl, refs.Moc);
    if (refs.Physics) refs.Physics = resolveAbsoluteUrl(prepared.modelUrl, refs.Physics);
    if (Array.isArray(refs.Textures)) {
      refs.Textures = refs.Textures.map((t: string) => resolveAbsoluteUrl(prepared.modelUrl, t));
    }
    refs.Motions = {
      ...(prepared.motionUrl ? { Body: [{ File: prepared.motionUrl }] } : {}),
      ...(prepared.expressionUrl ? { Face: [{ File: prepared.expressionUrl }] } : {}),
    };
    modelJson.FileReferences = refs;
    modelJson.url = prepared.modelUrl;

    // Keep ParamBreath, but leave head and torso angles to the authored motion.
    const options = {
      breathDepth: 0,
      autoInteract: false,
      autoUpdate: false,
    };
    const model = await Live2DModel.from(modelJson, options);
    if (seq !== this.loadSeq || this.destroyed) {
      model.destroy();
      return;
    }

    this.model = model;
    model.anchor.set(0.5, 0.5);
    const naturalH = Math.max(1, model.internalModel.height || 1000);
    this.modelBaseScale = (STAGE_LOGICAL_HEIGHT * 1.95) / naturalH;

    const internal = model.internalModel as unknown as {
      on: (ev: string, fn: () => void) => void;
      coreModel?: { setParameterValueById: (id: string, val: number, weight?: number) => void };
    };
    internal.on('beforeModelUpdate', () => {
      try {
        if (internal.coreModel) {
          internal.coreModel.setParameterValueById('ParamMouthOpenY', this.currentMouthOpen, 1);
        }
      } catch {
        // ignore if parameter missing
      }
    });

    this.modelLayer.addChild(model);
    this.applyModelTransform();
    await this.restartMotionsAtZero();
    this.applyVisualState();
    this.stepAt(0, 1 / 60, prepared.lipSync);
  }

  async restartMotionsAtZero(): Promise<void> {
    if (!this.model || !this.currentPrepared) return;
    const model = this.model;
    model.stopMotions();
    const internal = this.model.internalModel as unknown as {
      parallelMotionManager?: Array<{
        stopAllMotions: () => void;
        queueManager?: {
          _motions?: Array<{
            _motion?: {
              setIsLoop?: (v: boolean) => void;
              setIsLoopFadeIn?: (v: boolean) => void;
            };
          }>;
        };
      }>;
    };
    if (Array.isArray(internal.parallelMotionManager)) {
      for (const mgr of internal.parallelMotionManager) {
        mgr?.stopAllMotions?.();
      }
    }

    const motionList: { group: string; index: number; priority: MotionPriority }[] = [];
    if (this.currentPrepared.motionUrl) {
      motionList.push({ group: 'Body', index: 0, priority: MotionPriority.FORCE });
    }
    let faceSlotIndex = -1;
    if (this.currentPrepared.expressionUrl) {
      faceSlotIndex = motionList.length;
      motionList.push({ group: 'Face', index: 0, priority: MotionPriority.FORCE });
    }
    if (motionList.length > 0) {
      await model.parallelMotion(motionList);
      if (this.model !== model) return;
      if (faceSlotIndex >= 0 && Array.isArray(internal.parallelMotionManager)) {
        const faceQueue = internal.parallelMotionManager[faceSlotIndex]?.queueManager?._motions;
        if (Array.isArray(faceQueue)) {
          for (const entry of faceQueue) {
            entry?._motion?.setIsLoop?.(true);
            entry?._motion?.setIsLoopFadeIn?.(false);
          }
        }
      }
    }
    // Lock internalModel timebase to performance.now() used by _startMotion
    this.model.elapsedTime = performance.now();
    this.model.deltaTime = 0;
  }

  async seekTo(timeSec: number): Promise<void> {
    const model = this.model;
    const prepared = this.currentPrepared;
    if (!model || !prepared || this.destroyed) return;
    // Completed motions have left the queue. Reuse the cached clips and prime
    // frame zero before jumping the motion clock, without a large physics step.
    await this.restartMotionsAtZero();
    if (model !== this.model || prepared !== this.currentPrepared || this.destroyed) return;
    if (timeSec > 0) {
      this.currentMouthOpen = 0;
      model.internalModel.update(0, model.elapsedTime);
      model.elapsedTime += timeSec * 1000 - 1000 / 60;
    }
    // Cubism accumulates breathing from frame deltas independently of the motion clock.
    const { breath } = model.internalModel as unknown as { breath?: { _currentTime: number } };
    if (breath && typeof breath._currentTime === 'number') breath._currentTime = timeSec;
    this.stepAt(timeSec, 1 / 60, prepared.lipSync);
  }

  async setVisualState(next: Partial<StageVisualState>): Promise<void> {
    if (this.destroyed) return;
    const previous = this.visualState.viewport;
    this.visualState = { ...this.visualState, ...next };
    if (previous !== this.visualState.viewport) this.resizePreview();
    if (next.customBgDataUrl !== undefined && next.customBgDataUrl !== this.loadedCustomBgUrl) {
      this.loadedCustomBgUrl = next.customBgDataUrl;
      if (this.customBgTex) {
        this.customBgTex.destroy(false);
        this.customBgTex = null;
      }
      if (next.customBgDataUrl) {
        const targetUrl = next.customBgDataUrl;
        try {
          const tex = await PIXI.Texture.fromURL(targetUrl);
          if (this.destroyed || this.loadedCustomBgUrl !== targetUrl) {
            tex.destroy(false);
            return;
          }
          this.customBgTex = tex;
        } catch {
          if (!this.destroyed && this.loadedCustomBgUrl === targetUrl) {
            this.customBgTex = null;
          }
        }
      }
    }
    this.applyVisualState();
    this.renderFrame();
  }

  // Keep one 1080-unit coordinate system. Narrow frames crop the sides equally.
  private resizeStage(width: number, height: number): void {
    const scale = height / STAGE_LOGICAL_HEIGHT;
    this.app.renderer.resize(width, height);
    this.rootStage.scale.set(scale);
    this.rootStage.position.set((width - STAGE_LOGICAL_WIDTH * scale) / 2, 0);
  }

  private resizePreview(): void {
    const { width, height } = this.visualState.viewport;
    if (width < height) this.resizeStage(width, height);
    else this.resizeStage(STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT);
  }

  private applyModelTransform(): void {
    if (!this.model) return;
    const s = this.modelBaseScale * this.visualState.zoom;
    this.model.scale.set(s, s);
    this.model.position.set(
      STAGE_LOGICAL_WIDTH / 2 + this.visualState.offsetX,
      300 + 560 * this.visualState.zoom + this.visualState.offsetY,
    );
  }

  private applyVisualState(): void {
    if (this.destroyed) return;
    this.applyModelTransform();
    const preset = this.visualState.bgPreset;

    this.solidBg.clear();
    if (preset === 'green') {
      this.solidBg.beginFill(0x00ff00, 1);
      this.solidBg.drawRect(0, 0, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT);
      this.solidBg.endFill();
    } else if (preset === 'blue') {
      this.solidBg.beginFill(0x0000ff, 1);
      this.solidBg.drawRect(0, 0, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT);
      this.solidBg.endFill();
    } else if (preset === 'archive' || preset === 'home') {
      this.solidBg.beginFill(0x171c29, 1);
      this.solidBg.drawRect(0, 0, STAGE_LOGICAL_WIDTH, STAGE_LOGICAL_HEIGHT);
      this.solidBg.endFill();
    }

    let bgTex: PIXI.Texture | null = null;
    if (preset === 'archive' || preset === 'home') {
      bgTex = this.hdBgTex || this.fallbackBgTex;
    } else if (preset === 'custom') {
      bgTex = this.customBgTex;
    }

    const { width, height } = this.visualState.viewport;
    const visibleWidth = STAGE_LOGICAL_HEIGHT * width / height;
    if (bgTex && bgTex.valid) {
      this.bgSprite.texture = bgTex;
      this.bgSprite.visible = true;
      const scale = Math.max(visibleWidth / bgTex.width, STAGE_LOGICAL_HEIGHT / bgTex.height);
      this.bgSprite.scale.set(scale);
      this.bgSprite.filters = preset === 'archive' ? [this.bgBlurFilter] : null;
    } else {
      this.bgSprite.visible = false;
      this.bgSprite.filters = null;
    }

    const isArchive = preset === 'archive';
    this.hazeOverlay.visible = isArchive;
    if (this.dotOverlay) this.dotOverlay.visible = isArchive;
    this.particleLayer.visible = isArchive;

    // Speech bubble
    this.bubbleLayer.visible = this.visualState.showBubble && Boolean(this.visualState.bubbleText.trim());
    if (this.bubbleLayer.visible) {
      renderBubbleCanvas(this.bubbleCanvas, this.visualState.bubbleText, this.bubbleSprites);
      this.bubbleTexture.update();
      const bubbleScale = Math.min(1, visibleWidth * 0.93 / (BUBBLE_WIDTH + 16));
      this.bubbleSprite.width = (BUBBLE_WIDTH + 16) * bubbleScale;
      this.bubbleSprite.height = (192 + TAIL_HEIGHT + 16) * bubbleScale;
    }
  }

  stepAt(timeSec: number, dtSec: number, lipSync?: LipSyncData | null): void {
    const t = Math.max(0, timeSec);
    if (lipSync && lipSync.rms.length > 0 && timeSec <= lipSync.durationSec) {
      const idx = Math.min(lipSync.rms.length - 1, Math.max(0, Math.floor(timeSec * lipSync.fps)));
      this.currentMouthOpen = lipSync.rms[idx] || 0;
    } else {
      this.currentMouthOpen = 0;
    }

    this.updateParticles(t);
    if (this.model) {
      this.model.update(Math.max(0.001, dtSec) * 1000);
    }
    this.renderFrame();
  }

  renderFrame(): void {
    if (this.destroyed) return;
    this.app.render();
  }

  async exportFrames(opts: {
    width: number;
    height: number;
    fps: number;
    totalFrames: number;
    lipSync: LipSyncData;
    unpremultiplyAlpha: boolean;
    onProgress: (frame: number, total: number) => void;
    isCancelled: () => boolean;
    codec?: VideoEncoderConfig;
    onBatch: (bytes: Uint8Array, frames: number) => Promise<void>;
  }): Promise<void> {
    const { width, height, fps, totalFrames, lipSync, unpremultiplyAlpha, onProgress, isCancelled, onBatch } = opts;
    const renderer = this.app.renderer as PIXI.Renderer;
    const gl = renderer.gl;
    const frameBytes = width * height * 4;
    const batchSize = Math.max(1, Math.floor(32 * 1024 * 1024 / frameBytes));


    this.resizeStage(width, height);

    try {
      await this.restartMotionsAtZero();
      const dtSec = 1 / fps;
      if (opts.codec) {
        await encodeCanvas(this.app.view as HTMLCanvasElement, opts.codec, totalFrames,
          f => this.stepAt(f * dtSec, dtSec, lipSync), isCancelled, onBatch, onProgress);
        return;
      }
      const batchBuf = new Uint8Array(frameBytes * batchSize);
      let batchCount = 0;

      for (let f = 0; f < totalFrames; f++) {
        if (isCancelled()) break;
        const tSec = f * dtSec;
        this.stepAt(tSec, dtSec, lipSync);

        const singleBuf = batchBuf.subarray(batchCount * frameBytes, (batchCount + 1) * frameBytes);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, singleBuf);

        if (unpremultiplyAlpha) {
          for (let i = 0; i < frameBytes; i += 4) {
            const a = singleBuf[i + 3];
            if (a > 0 && a < 255) {
              const inv = 255 / a;
              singleBuf[i] = Math.min(255, Math.round(singleBuf[i] * inv));
              singleBuf[i + 1] = Math.min(255, Math.round(singleBuf[i + 1] * inv));
              singleBuf[i + 2] = Math.min(255, Math.round(singleBuf[i + 2] * inv));
            }
          }
        }

        batchCount++;

        if (batchCount === batchSize || f === totalFrames - 1) {
          await onBatch(batchBuf.subarray(0, batchCount * frameBytes), batchCount);
          batchCount = 0;
          onProgress(f + 1, totalFrames);
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    } finally {
      this.resizePreview();
      this.renderFrame();
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.model) {
      this.model.destroy();
      this.model = null;
    }
    this.bubbleTexture.destroy(true);
    this.app.destroy(true, { children: true });
  }
}
