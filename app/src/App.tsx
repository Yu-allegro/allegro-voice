import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, CheckCircle2, Download, Film, FolderOpen, Image as ImageIcon,
  Layers, Moon, Pause, Play, RefreshCw, RotateCcw, Search, Settings, Square, Sun,
} from 'lucide-react';
import { SettingsModal } from './components/SettingsModal';
import { backend, getDesktopBridge } from './lib/api';
import type {
  AppConfig, AppInfo, BackgroundPreset, CatalogData, DataSourceMode,
  ExportFormat, ExportResolution, GroupPrepareJobStatus, PreparedEntry,
  SourceStatus, VoiceEntry, VoiceGroup,
} from './lib/types';
import { previewTime } from './lib/timeline';
import { canvasCodec } from './stage/canvasEncoder';
import { VoiceStageEngine } from './stage/VoiceStageEngine';

const RESOLUTION_MAP: Record<ExportResolution, { width: number; height: number; label: string }> = {
  birthday: { width: 1024, height: 1600, label: '生日模板 16∶25' },
  portrait: { width: 970, height: 1920, label: '竖屏 970 × 1920' },
  '1080p': { width: 1920, height: 1080, label: '1080p 高清' },
  '1440p': { width: 2560, height: 1440, label: '1440p 2K' },
  '4k': { width: 3840, height: 2160, label: '4K 超清' },
};

const FORMAT_INFO: Record<ExportFormat, { ext: string; label: string; forceTransparent?: boolean }> = {
  mp4: { ext: 'mp4', label: '标准视频 (MP4)' },
  webm_alpha: { ext: 'webm', label: '透明背景视频 (WebM)', forceTransparent: true },
  mov_alpha: { ext: 'mov', label: '透明剪辑视频 (MOV)', forceTransparent: true },
};

const BG_OPTIONS: { id: BackgroundPreset; label: string }[] = [
  { id: 'archive', label: '角色档案' }, { id: 'home', label: '主界面' },
  { id: 'transparent', label: '透明背景' }, { id: 'green', label: '绿幕' },
  { id: 'blue', label: '蓝幕' }, { id: 'custom', label: '自定义图' },
];

const EMPTY_CONFIG: AppConfig = { serverUrl: '', username: '', password: '', updateManifestUrl: '', localServerDir: '', ffmpegPath: '', outputDir: '' };
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sanitizeName = (s: string) => (s || 'voice').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'voice';

function joinPath(base: string, ...parts: string[]): string {
  const cleanBase = base.replace(/[\\/]+$/, '');
  const sep = cleanBase.includes('\\') && !cleanBase.includes('/') ? '\\' : '/';
  return [cleanBase, ...parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, ''))].filter(Boolean).join(sep);
}

export function App() {
  const [dark, setDark] = useState(() => localStorage.getItem('sv_theme') === 'dark');
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [config, setConfig] = useState<AppConfig>(EMPTY_CONFIG);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [backendFailed, setBackendFailed] = useState(false);
  const [status, setStatus] = useState<SourceStatus | null>(null);
  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [sourceMode, setSourceMode] = useState<DataSourceMode>('public');
  const [newVoices, setNewVoices] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [statusTip, setStatusTip] = useState('正在连接本地资源服务...');

  const [tab, setTab] = useState<'birthday' | 'other'>('birthday');
  const [search, setSearch] = useState('');
  const [selectedGroupKey, setSelectedGroupKey] = useState('');
  const [selectedEntryId, setSelectedEntryId] = useState<number | null>(null);
  const [prepared, setPrepared] = useState<PreparedEntry | null>(null);
  const [loadingEntry, setLoadingEntry] = useState(false);
  const [selectedCostume, setSelectedCostume] = useState('');
  const [cachedEntryIds, setCachedEntryIds] = useState<Set<number>>(() => new Set());
  const [prefetchJob, setPrefetchJob] = useState<GroupPrepareJobStatus | null>(null);

  const [bgPreset, setBgPreset] = useState<BackgroundPreset>('archive');
  const [customBgDataUrl, setCustomBgDataUrl] = useState<string | null>(null);
  const [exportRes, setExportRes] = useState<ExportResolution>(() => {
    const saved = localStorage.getItem('videoFrame') as ExportResolution;
    return Object.hasOwn(RESOLUTION_MAP, saved) ? saved : '1080p';
  });
  const viewport = RESOLUTION_MAP[exportRes];
  const birthday = exportRes === 'birthday';
  const [showBubble, setShowBubble] = useState(!birthday);
  const [bubbleText, setBubbleText] = useState('');
  // The birthday inset has ~16% headroom; game view has ~14%.
  const [framing, setFraming] = useState(() => ({ zoom: birthday ? 1.09 : 1.2, offsetX: 0, offsetY: birthday ? 12 : 0 }));

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [tailSeconds, setTailSeconds] = useState(5.0);
  const [seekRevision, setSeekRevision] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('mp4');
  const [fps, setFps] = useState(() => (localStorage.getItem('fps') === '30' ? 30 : 60));
  const [hardware, setHardware] = useState(() => localStorage.getItem('hardware') !== 'false');
  const [textBusy, setTextBusy] = useState(false);
  const [exp, setExp] = useState({ busy: false, msg: '', progress: 0, encoder: '' });

  const stageHostRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<VoiceStageEngine | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioUrlRef = useRef('');
  const checkRevision = useRef(0);
  const scrubRef = useRef<{ pointer: number; resume: boolean; time: number } | null>(null);
  const seekFrame = useRef<number | null>(null);
  const dragRef = useRef<{ active: boolean; pointerId: number | null; x: number; y: number }>({ active: false, pointerId: null, x: 0, y: 0 });
  const loadEntrySeqRef = useRef(0);
  const lastAutoEntryIdRef = useRef<number | null>(null);
  const exportCancelRef = useRef(false);
  const activeJobIdRef = useRef<string | null>(null);

  const resetFraming = (tpl: boolean) => setFraming({ zoom: tpl ? 1.09 : 1.2, offsetX: 0, offsetY: tpl ? 12 : 0 });
  const switchFrame = (next: ExportResolution) => {
    if (birthday !== (next === 'birthday')) { resetFraming(next === 'birthday'); setShowBubble(next !== 'birthday'); }
    setExportRes(next);
    localStorage.setItem('videoFrame', next);
  };

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('sv_theme', dark ? 'dark' : 'light');
  }, [dark]);

  useEffect(() => {
    if (!stageHostRef.current) return;
    const engine = new VoiceStageEngine(stageHostRef.current);
    engineRef.current = engine;
    return () => {
      if (seekFrame.current !== null) cancelAnimationFrame(seekFrame.current);
      URL.revokeObjectURL(audioUrlRef.current);
      engine.destroy();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    void engineRef.current?.setVisualState({ bgPreset, customBgDataUrl, showBubble, bubbleText, viewport, ...framing });
  }, [bgPreset, customBgDataUrl, showBubble, bubbleText, viewport, framing]);

  const selectFirst = useCallback((cat: CatalogData, preferredTab: 'birthday' | 'other', resetAuto = false) => {
    const list = (preferredTab === 'birthday' ? cat.birthdayGroups : cat.otherGroups) ?? [];
    const first = list[0] || cat.birthdayGroups?.[0] || cat.otherGroups?.[0];
    if (!first) return;
    setSelectedGroupKey(first.key);
    if (first.entries[0]) {
      if (resetAuto) lastAutoEntryIdRef.current = null;
      setSelectedEntryId(first.entries[0].id);
    }
  }, []);

  const loadCatalogFromBackend = useCallback(async () => {
    const bridge = getDesktopBridge();
    const [info, cfg] = await Promise.all([bridge?.getAppInfo(), bridge?.loadConfig()]);
    if (info) setAppInfo(info);
    if (cfg) setConfig({ ...cfg, outputDir: cfg.outputDir || info?.defaultOutputDir || '' });
    await backend.ensureConnection();
    const cat = await backend.getCatalog();
    setBackendFailed(false);
    setCatalog(cat);
    setStatus(cat.status);
    setSourceMode(cat.status.mode);
    setStatusTip(cat.status.ready ? `就绪 · 数据版本 ${cat.status.dataVersion}` : '请点击顶部「同步数据」获取语音列表');
    if (cat.status.ready) selectFirst(cat, 'birthday');
  }, [selectFirst]);

  useEffect(() => {
    let alive = true;
    loadCatalogFromBackend().catch((err) => { if (alive) { setBackendFailed(true); setStatusTip(errMsg(err)); } });
    return () => { alive = false; };
  }, [loadCatalogFromBackend]);

  useEffect(() => {
    if (!status?.ready || status.needsResourceSync === undefined) return;
    const rev = ++checkRevision.current;
    const timer = setTimeout(() => {
      void backend.checkVoices().then(({ count }) => { if (rev === checkRevision.current) setNewVoices(count); }).catch(() => undefined);
    }, 1800);
    return () => { clearTimeout(timer); checkRevision.current++; };
  }, [status]);

  const groups = useMemo(() => {
    if (!catalog) return [];
    const list = (tab === 'birthday' ? catalog.birthdayGroups : catalog.otherGroups) ?? [];
    const q = search.trim().toLowerCase();
    return q ? list.filter((g) => g.title.toLowerCase().includes(q) || g.entries.some((e) => e.speakerLabel.toLowerCase().includes(q) || e.serif.toLowerCase().includes(q))) : list;
  }, [catalog, tab, search]);

  const activeGroup: VoiceGroup | null = useMemo(() => groups.find((g) => g.key === selectedGroupKey) || groups[0] || null, [groups, selectedGroupKey]);
  const activeEntry: VoiceEntry | null = useMemo(() => activeGroup?.entries.find((e) => e.id === selectedEntryId) || activeGroup?.entries[0] || null, [activeGroup, selectedEntryId]);

  useEffect(() => {
    document.documentElement.style.setProperty('--sv-accent', activeEntry?.accentColor || activeGroup?.accentColor || '#33AAEE');
  }, [activeEntry, activeGroup]);

  const characterCostumes = useMemo(() => (catalog && activeEntry ? catalog.costumesByChar?.[String(activeEntry.characterId)] || [] : []), [catalog, activeEntry]);
  const totalSpanSec = useMemo(() => Math.max(0.5, (prepared?.lipSync.durationSec ?? 5.0) + tailSeconds), [prepared, tailSeconds]);

  const stopPreviewLoop = useCallback(() => {
    scrubRef.current = null;
    setScrubbing(false);
    if (seekFrame.current !== null) cancelAnimationFrame(seekFrame.current);
    seekFrame.current = null;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    audioRef.current?.pause();
    setPlaying(false);
  }, []);

  const loadSelectedEntry = useCallback(async (entry: VoiceEntry, costumeOverride?: string, autoPlay = true) => {
    const seq = ++loadEntrySeqRef.current;
    stopPreviewLoop();
    setLoadingEntry(true);
    setSelectedCostume(costumeOverride || entry.modelBundleName);
    setStatusTip(`正在准备 ${entry.speakerLabel}...`);
    try {
      const res = await backend.prepareEntry(entry.id, costumeOverride || undefined);
      if (seq !== loadEntrySeqRef.current) return;
      const response = await fetch(res.voiceUrl);
      if (!response.ok) throw new Error('无法读取语音');
      const wave = await response.blob();
      if (seq !== loadEntrySeqRef.current) return;
      setPrepared(res);
      setSelectedCostume(res.modelBundle);
      setBubbleText(res.entry.serif);
      setCurrentTime(0);
      if (!costumeOverride) setCachedEntryIds((prev) => (prev.has(entry.id) ? prev : new Set(prev).add(entry.id)));
      await engineRef.current?.loadEntry(res);
      if (seq !== loadEntrySeqRef.current) return;
      if (audioRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = URL.createObjectURL(wave);
        audioRef.current.src = audioUrlRef.current;
        audioRef.current.currentTime = 0;
      }
      setStatusTip(`已加载：${entry.speakerLabel}`);
      if (autoPlay) { setPlaying(true); void audioRef.current?.play().catch(() => undefined); }
    } catch (err) {
      if (seq === loadEntrySeqRef.current) setStatusTip(errMsg(err));
    } finally {
      if (seq === loadEntrySeqRef.current) setLoadingEntry(false);
    }
  }, [stopPreviewLoop]);

  useEffect(() => {
    if (!activeEntry || lastAutoEntryIdRef.current === activeEntry.id) return;
    lastAutoEntryIdRef.current = activeEntry.id;
    void loadSelectedEntry(activeEntry, undefined, true);
  }, [activeEntry, loadSelectedEntry]);

  useEffect(() => {
    if (!activeGroup?.key || !status?.ready) { setCachedEntryIds(new Set()); return; }
    let alive = true;
    void backend.getGroupCacheStatus(activeGroup.key).then((r) => { if (alive) setCachedEntryIds(new Set(r.cachedEntryIds)); }).catch(() => undefined);
    return () => { alive = false; };
  }, [activeGroup?.key, status?.ready, status?.dataVersion]);

  useEffect(() => {
    if (!prefetchJob || prefetchJob.status !== 'running') return;
    let alive = true;
    const timer = setInterval(() => {
      void backend.getPrepareGroupStatus(prefetchJob.jobId).then((next) => {
        if (!alive) return;
        setPrefetchJob(next);
        if (next.groupKey === activeGroup?.key) setCachedEntryIds(new Set(next.cachedEntryIds));
        if (next.status === 'done') {
          const err1 = next.errors?.[0];
          setStatusTip(next.failed > 0 ? `本组资源下载完成（${next.completed}/${next.total} 条可用，${next.failed} 条失败${err1 ? `：${err1}` : ''}）` : `本组全部 ${next.total} 条资源已就绪，切换角色无需等待`);
        } else if (next.status === 'cancelled') setStatusTip(`已取消本组资源下载（已缓存 ${next.completed}/${next.total} 条）`);
        else if (next.status === 'error') setStatusTip(next.errors[0] || '本组资源下载失败');
      }).catch(() => { if (alive) setPrefetchJob(null); });
    }, 350);
    return () => { alive = false; clearInterval(timer); };
  }, [prefetchJob?.jobId, prefetchJob?.status, activeGroup?.key]);

  useEffect(() => {
    if (!playing || !prepared || exp.busy || scrubbing) return;
    let last = performance.now();
    let t = currentTime;
    const tick = (now: number) => {
      const elapsed = Math.max(0, (now - last) / 1000);
      last = now;
      const next = previewTime(t, elapsed, totalSpanSec, prepared.lipSync.durationSec, audioRef.current);
      if (next > t) { engineRef.current?.stepAt(next, next - t, prepared.lipSync); setCurrentTime(next); t = next; }
      if (t >= totalSpanSec) return stopPreviewLoop();
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => { if (rafRef.current !== null) cancelAnimationFrame(rafRef.current); };
  }, [playing, prepared, exp.busy, scrubbing, seekRevision, totalSpanSec, stopPreviewLoop]);

  const positionAudio = (time: number, resume: boolean) => {
    if (!prepared) return;
    const audio = audioRef.current;
    const play = resume && time < totalSpanSec;
    if (audio) {
      audio.pause();
      audio.currentTime = Math.min(time, prepared.lipSync.durationSec);
      if (play && time < prepared.lipSync.durationSec) {
        void audio.play().catch((err) => { if (err.name !== 'AbortError') setStatusTip('语音播放失败，请重新选择语音'); });
      }
    }
    setPlaying(play);
  };

  const seek = (time: number, resume = playing) => {
    if (!prepared || loadingEntry || exp.busy) return;
    const target = Math.max(0, Math.min(time, totalSpanSec));
    setCurrentTime(target);
    if (seekFrame.current !== null) cancelAnimationFrame(seekFrame.current);
    const drag = scrubRef.current;
    if (drag) {
      drag.time = target;
      seekFrame.current = requestAnimationFrame(() => { seekFrame.current = null; void engineRef.current?.seekTo(target); });
    } else {
      seekFrame.current = null;
      void engineRef.current?.seekTo(target);
      setSeekRevision((v) => v + 1);
      positionAudio(target, resume);
    }
  };

  const pointerTime = (input: HTMLInputElement, x: number) => {
    const rect = input.getBoundingClientRect();
    return (totalSpanSec * (x - rect.left - 6)) / Math.max(1, rect.width - 12);
  };

  const finishScrub = (pointer: number, time?: number) => {
    const drag = scrubRef.current;
    if (!drag || drag.pointer !== pointer) return;
    scrubRef.current = null;
    setScrubbing(false);
    seek(time ?? drag.time, drag.resume);
  };

  const handleSync = async (modeToUse: DataSourceMode, refresh = false, useCache = false) => {
    setSyncing(true);
    checkRevision.current++;
    const checkOnly = status?.needsResourceSync !== undefined && !refresh && status?.ready && modeToUse === sourceMode && !newVoices &&
      (modeToUse !== 'local' || config.localServerDir === status.localServerDir);
    if (checkOnly) {
      setStatusTip('正在检查新语音…');
      try {
        const { count } = await backend.checkVoices(true);
        setNewVoices(count);
        setStatusTip(count ? `有 ${count} 条新语音可同步` : '暂无新语音');
      } catch { setStatusTip('检查失败，仍可使用已有语音'); }
      finally { setSyncing(false); }
      return;
    }
    setPrefetchJob(null);
    setStatusTip(modeToUse === 'local' ? '正在读取本地数据快照...' : useCache ? '正在切换至日服公开数据...' : '正在同步日服公开数据（首次需下载资源索引，请稍候）...');
    try {
      const res = await backend.sync(modeToUse, config.localServerDir, useCache);
      setSourceMode(res.status.mode);
      setNewVoices(0);
      setCatalog(res);
      setStatus(res.status);
      setStatusTip(`同步完成 · 数据版本 ${res.status.dataVersion}`);
      selectFirst(res, tab, true);
    } catch (err) { setStatusTip(errMsg(err)); }
    finally { setSyncing(false); }
  };

  const handleSaveConfig = async (nextCfg: AppConfig) => {
    setConfig(nextCfg);
    await getDesktopBridge()?.saveConfig(nextCfg);
  };

  const resolveOutputDir = async (): Promise<string | null> => {
    const cur = (config.outputDir || appInfo?.defaultOutputDir || '').trim();
    if (cur) return cur;
    const picked = await getDesktopBridge()?.pickDir('请先选择导出视频保存目录');
    if (!picked?.ok || !picked.path) return null;
    await handleSaveConfig({ ...config, outputDir: picked.path });
    return picked.path;
  };

  const runSingleExport = async (itemPrepared: PreparedEntry, outputPath: string, textOverride?: string) => {
    const engine = engineRef.current;
    if (!engine) throw new Error('渲染舞台尚未初始化');
    const dims = RESOLUTION_MAP[exportRes];
    const fmtMeta = FORMAT_INFO[exportFormat];
    const prevBg = bgPreset;
    const effectiveBg: BackgroundPreset = fmtMeta.forceTransparent && prevBg !== 'transparent' ? 'transparent' : prevBg;

    await engine.setVisualState({ bgPreset: effectiveBg, bubbleText: textOverride ?? itemPrepared.entry.serif });
    const codec = status?.acceptsEncodedVideo && hardware && exportFormat === 'mp4' ? await canvasCodec(dims.width, dims.height, fps) : undefined;
    const totalFrames = Math.max(1, Math.round(Math.max(0.5, itemPrepared.lipSync.durationSec + tailSeconds) * fps));

    const run = async (direct?: VideoEncoderConfig) => {
      const { jobId, encoder } = await backend.startExport({
        width: dims.width, height: dims.height, fps, format: exportFormat,
        audioPath: itemPrepared.voicePath, outputPath, durationSec: totalFrames / fps,
        vflip: true, hardware, encoded: Boolean(direct),
      });
      activeJobIdRef.current = jobId;
      setExp((s) => ({ ...s, encoder: encoder && encoder !== 'libx264' ? '显卡编码' : '软件编码' }));
      try {
        await engine.exportFrames({
          width: dims.width, height: dims.height, fps, totalFrames, codec: direct,
          lipSync: itemPrepared.lipSync, unpremultiplyAlpha: Boolean(fmtMeta.forceTransparent),
          onProgress: (frame, total) => setExp((s) => ({ ...s, progress: frame / total })),
          isCancelled: () => exportCancelRef.current,
          onBatch: (bytes, frames) => backend.sendExportFrames(jobId, bytes, direct ? frames : undefined),
        });
        await (exportCancelRef.current ? backend.cancelExport(jobId) : backend.finishExport(jobId));
      } catch (err) {
        await backend.cancelExport(jobId).catch(() => undefined);
        throw err;
      } finally { activeJobIdRef.current = null; }
    };

    try {
      await run(codec);
    } catch (err) {
      if (exportCancelRef.current) return;
      if (!codec || !(err instanceof DOMException || (err instanceof Error && err.message === '显卡未返回全部画面'))) throw err;
      setExp((s) => ({ ...s, progress: 0 }));
      await run();
    } finally {
      setExp((s) => ({ ...s, encoder: '' }));
      if (effectiveBg !== prevBg) await engine.setVisualState({ bgPreset: prevBg });
    }
  };

  const withExport = async (reload: boolean, initialMsg: string, fn: (baseOut: string) => Promise<string>) => {
    const baseOut = await resolveOutputDir();
    if (!baseOut) return;
    stopPreviewLoop();
    exportCancelRef.current = false;
    setExp({ busy: true, progress: 0, msg: initialMsg, encoder: '' });
    try {
      const doneMsg = await fn(baseOut);
      setExp((s) => ({ ...s, msg: doneMsg }));
    } catch (err) {
      setExp((s) => ({ ...s, msg: errMsg(err) }));
    } finally {
      try {
        if (prepared && engineRef.current) {
          if (reload) { await engineRef.current.loadEntry(prepared); await engineRef.current.setVisualState({ bubbleText }); }
          await engineRef.current.seekTo(currentTime);
        }
      } catch { setStatusTip('无法恢复预览，请重新选择语音'); }
      setExp((s) => ({ ...s, busy: false }));
    }
  };

  const totalCount = activeGroup?.entries.length ?? 0;
  const cachedCount = activeGroup ? activeGroup.entries.reduce((acc, e) => acc + (cachedEntryIds.has(e.id) ? 1 : 0), 0) : 0;
  const allCached = totalCount > 0 && cachedCount >= totalCount;
  const isGroupDownloading = Boolean(activeGroup && prefetchJob?.status === 'running' && prefetchJob.groupKey === activeGroup.key);
  const progressPct = isGroupDownloading && prefetchJob
    ? (prefetchJob.stage === 'downloading' && prefetchJob.bundlesTotal > 0 ? Math.round((prefetchJob.bundlesDone / prefetchJob.bundlesTotal) * 100)
      : prefetchJob.total > 0 ? Math.round((prefetchJob.completed / prefetchJob.total) * 100) : 0) : 0;

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      <audio ref={audioRef} className="hidden" />

      <header className="sv-card flex h-13 shrink-0 items-center justify-between border-b px-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex shrink-0 items-center gap-2">
            <span className="inline-block h-3 w-3 rounded-full" style={{ backgroundColor: 'var(--sv-accent)' }} />
            <span className="text-base font-bold tracking-tight">Allegro Voice</span>
            {appInfo && <span className="sv-muted sv-sub rounded-full px-2 py-0.5 text-[11px] font-medium">{appInfo.webVersion}</span>}
          </div>
          <span className="sv-sub hidden max-w-56 truncate text-xs md:inline xl:max-w-96" style={backendFailed ? { color: '#ef4444' } : undefined} title={statusTip}>{statusTip}</span>
          {backendFailed && (
            <button
              type="button"
              onClick={async () => {
                setStatusTip('正在重新启动本地资源服务...');
                backend.resetConnection();
                try {
                  const res = await getDesktopBridge()?.restartBackend();
                  if (res && !res.ok) { setBackendFailed(true); return setStatusTip(res.error || '重新启动本地资源服务失败'); }
                  await loadCatalogFromBackend();
                } catch (err) { setBackendFailed(true); setStatusTip(errMsg(err)); }
              }}
              className="sv-btn shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-medium"
            >重试连接</button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="sv-muted flex rounded-lg border p-0.5 text-xs">
            <button
              type="button" disabled={syncing || exp.busy}
              onClick={() => void handleSync('public', Boolean(status?.needsResourceSync), !status?.needsResourceSync && sourceMode !== 'public')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors ${sourceMode === 'public' ? 'sv-accent' : 'sv-sub'}`}
              title={status?.needsResourceSync ? '补全公开数据的资源列表，便于下载缺少的语音' : '从公开镜像与官方资源获取最新日服语音'}
            >日服公开数据</button>
            <button
              type="button" disabled={syncing || exp.busy || !status || (!status.hasLocalServer && config.localServerDir === status.localServerDir)}
              onClick={() => void handleSync('local')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors disabled:opacity-40 ${sourceMode === 'local' ? 'sv-accent' : 'sv-sub'}`}
              title={status?.hasLocalServer ? '读取本地自定义数据快照中的语音' : '未检测到本地数据快照，可在设置中指定目录'}
            >本地数据快照</button>
          </div>
          <button type="button" disabled={syncing || exp.busy} onClick={() => void handleSync(sourceMode)} className="sv-btn inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? '请稍候…' : !status?.ready || status.needsResourceSync === undefined ? '同步数据' : newVoices ? `同步 ${newVoices} 条新语音` : '检查新语音'}
          </button>
          <button type="button" onClick={() => setSettingsOpen(true)} className="sv-btn inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium">
            <Settings className="h-3.5 w-3.5" />设置与更新
          </button>
          <button type="button" onClick={() => setDark((d) => !d)} className="sv-btn rounded-lg border p-1.5" aria-label="切换明暗主题">
            {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside inert={exp.busy} className="sv-card flex w-88 shrink-0 flex-col border-r">
          <div className="sv-border space-y-2.5 border-b p-3">
            <div className="sv-muted grid grid-cols-2 rounded-lg border p-0.5 text-xs">
              {([['birthday', `生日 / 纪念日 (${catalog?.birthdayGroups?.length ?? 0})`], ['other', `日常 / 季节 (${catalog?.otherGroups?.length ?? 0})`]] as const).map(([key, label]) => (
                <button key={key} type="button" onClick={() => setTab(key)} className={`rounded-md py-1.5 font-medium ${tab === key ? 'sv-accent' : 'sv-sub'}`}>{label}</button>
              ))}
            </div>
            <div className="relative">
              <Search className="sv-sub pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5" />
              <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索角色名、生日年份或台词..." className="sv-input w-full rounded-lg border py-1.5 pr-3 pl-8 text-xs outline-none" />
            </div>
          </div>

          <div className="sv-border grid min-h-0 flex-1 grid-rows-[42%_58%] divide-y">
            <div className="thin-scroll space-y-1 overflow-y-auto p-2">
              {groups.map((g) => (
                <button
                  key={g.key} type="button" onClick={() => { setSelectedGroupKey(g.key); if (g.entries[0]) setSelectedEntryId(g.entries[0].id); }}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${activeGroup?.key === g.key ? 'sv-accent' : ''}`}
                >
                  <span className="truncate font-medium">{g.title}</span>
                  <span className="ml-2 shrink-0 text-[11px] opacity-80">{g.entries.length} 条</span>
                </button>
              ))}
              {groups.length === 0 && <div className="sv-sub p-4 text-center text-xs">暂无匹配的语音分组</div>}
            </div>

            <div className="flex min-h-0 flex-col">
              {activeGroup && (
                <div className="sv-card shrink-0 space-y-1.5 border-b px-2.5 py-2">
                  <div className="flex items-center justify-between gap-2">
                    {allCached ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />本组已全部缓存 ({totalCount} 条)
                      </span>
                    ) : <span className="sv-sub text-[11px]">已缓存 {cachedCount}/{totalCount} 条</span>}
                    {isGroupDownloading ? (
                      <button
                        type="button"
                        onClick={async () => {
                          await backend.cancelPrepareGroup(prefetchJob?.jobId).catch(() => undefined);
                          setPrefetchJob((p) => (p ? { ...p, status: 'cancelled', stage: 'cancelled' } : null));
                          setStatusTip('已取消本组资源下载');
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-red-500 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-600"
                      ><Square className="h-2.5 w-2.5" />取消下载</button>
                    ) : !allCached && totalCount > 0 ? (
                      <button
                        type="button" disabled={syncing || exp.busy}
                        onClick={async () => {
                          try {
                            const job = await backend.startPrepareGroup(activeGroup.key);
                            setPrefetchJob(job);
                            if (job.groupKey === activeGroup.key) setCachedEntryIds(new Set(job.cachedEntryIds));
                            setStatusTip(job.status === 'done' ? `本组全部 ${job.total} 条资源已就绪，切换角色无需等待` : `正在下载「${activeGroup.title}」全部资源...`);
                          } catch (err) { setStatusTip(errMsg(err)); }
                        }}
                        title="一次性下载并解包当前分组下全部条目的模型、动作与语音，切换角色无需等待"
                        className="sv-accent inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium disabled:opacity-40"
                      ><Download className="h-3 w-3" />下载本组全部资源</button>
                    ) : null}
                  </div>
                  {isGroupDownloading && prefetchJob && (
                    <div className="space-y-1">
                      <div className="sv-sub truncate text-[11px]">
                        {prefetchJob.stage === 'downloading' && prefetchJob.bundlesTotal > 0
                          ? `正在下载资源包 ${prefetchJob.bundlesDone}/${prefetchJob.bundlesTotal}…`
                          : `正在解包 ${prefetchJob.completed}/${prefetchJob.total}${prefetchJob.currentLabel ? ` · ${prefetchJob.currentLabel}` : ''}…`}
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-500/20">
                        <div className="h-full transition-[width] duration-150" style={{ width: `${progressPct}%`, backgroundColor: 'var(--sv-accent)' }} />
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="thin-scroll min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
                {activeGroup?.entries.map((e, idx) => {
                  const active = activeEntry?.id === e.id;
                  return (
                    <button
                      key={e.id} type="button" onClick={() => setSelectedEntryId(e.id)}
                      className="w-full rounded-lg border px-2.5 py-2 text-left transition-colors"
                      style={{ borderColor: active ? 'var(--sv-accent)' : 'var(--sv-border)', backgroundColor: active ? 'var(--sv-card-muted)' : 'transparent' }}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="flex items-center gap-1.5 truncate font-semibold">
                          <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: e.accentColor }} />
                          {idx + 1}. {e.speakerLabel}
                        </span>
                        {cachedEntryIds.has(e.id) && (
                          <span className="shrink-0 text-emerald-600 dark:text-emerald-400" title="模型与语音已缓存，点击可立即切换">
                            <Check className="h-3.5 w-3.5" />
                          </span>
                        )}
                      </div>
                      <p className="sv-sub mt-1 line-clamp-2 text-[11px] leading-relaxed">{e.serif}</p>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </aside>

        <main className="flex min-w-0 flex-1 flex-col gap-3 overflow-hidden p-3">
          <div className="sv-card flex min-h-0 flex-1 flex-col items-center justify-center rounded-2xl border p-2.5">
            <div className="flex min-h-0 w-full flex-1 items-center justify-center" style={{ containerType: 'size' }}>
              <div
                className={`relative overflow-hidden rounded-xl ${bgPreset === 'transparent' ? 'stage-checkerboard' : 'bg-slate-950'}`}
                style={{ aspectRatio: viewport.width / viewport.height, width: `min(100cqw, calc(100cqh * ${viewport.width / viewport.height}))` }}
                onPointerDown={(e) => {
                  if (!exp.busy && e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); dragRef.current = { active: true, pointerId: e.pointerId, x: e.clientX, y: e.clientY }; }
                }}
                onPointerMove={(e) => {
                  if (!dragRef.current.active || dragRef.current.pointerId !== e.pointerId) return;
                  const [dx, dy] = [e.clientX - dragRef.current.x, e.clientY - dragRef.current.y];
                  dragRef.current.x = e.clientX;
                  dragRef.current.y = e.clientY;
                  const units = 1080 / Math.max(1, e.currentTarget.clientHeight);
                  setFraming((f) => ({ ...f, offsetX: Math.max(-900, Math.min(900, f.offsetX + dx * units)), offsetY: Math.max(-700, Math.min(700, f.offsetY + dy * units)) }));
                }}
                onPointerUp={(e) => { if (dragRef.current.pointerId === e.pointerId) dragRef.current.active = false; }}
                onPointerCancel={(e) => { if (dragRef.current.pointerId === e.pointerId) dragRef.current.active = false; }}
                onWheel={(e) => { if (!exp.busy) setFraming((f) => ({ ...f, zoom: Number(Math.max(0.5, Math.min(2.5, f.zoom - e.deltaY * 0.001)).toFixed(2)) })); }}
              >
                <div ref={stageHostRef} className="h-full w-full cursor-grab active:cursor-grabbing" />
                {loadingEntry && <div className="absolute inset-0 flex items-center justify-center bg-black/45 text-xs font-medium text-white">正在加载人物模型与语音...</div>}
              </div>
            </div>

            <div className="mt-2 flex w-full shrink-0 items-center gap-2.5 rounded-xl bg-black/60 px-3 py-2 text-xs text-white backdrop-blur-xs">
              <button
                type="button" disabled={!prepared || loadingEntry || exp.busy}
                onClick={() => (playing ? stopPreviewLoop() : currentTime >= totalSpanSec ? seek(0, true) : positionAudio(currentTime, true))}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-white/15 hover:bg-white/25 disabled:opacity-40"
                aria-label={playing ? '暂停播放' : '开始播放'}
              >{playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}</button>
              <button type="button" disabled={!prepared || loadingEntry || exp.busy} onClick={() => seek(0, true)} className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-white/15 hover:bg-white/25 disabled:opacity-40" title="从头重播">
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
              <input
                type="range" className="voice-timeline min-w-0 flex-1" aria-label="播放进度"
                aria-valuetext={`${currentTime.toFixed(1)} 秒，共 ${totalSpanSec.toFixed(1)} 秒`}
                min={0} max={totalSpanSec} step="any" value={Math.min(currentTime, totalSpanSec)}
                disabled={!prepared || loadingEntry || exp.busy}
                style={{ backgroundSize: `${Math.min(100, (currentTime / totalSpanSec) * 100)}% 5px, 100% 5px` }}
                onPointerDown={(e) => {
                  if (!e.isPrimary || e.button !== 0) return;
                  e.preventDefault();
                  e.currentTarget.focus({ preventScroll: true });
                  e.currentTarget.setPointerCapture(e.pointerId);
                  scrubRef.current = { pointer: e.pointerId, resume: playing, time: currentTime };
                  audioRef.current?.pause();
                  setScrubbing(true);
                  seek(pointerTime(e.currentTarget, e.clientX));
                }}
                onPointerMove={(e) => { if (scrubRef.current?.pointer === e.pointerId) seek(pointerTime(e.currentTarget, e.clientX)); }}
                onPointerUp={(e) => finishScrub(e.pointerId, pointerTime(e.currentTarget, e.clientX))}
                onChange={(e) => seek(e.currentTarget.valueAsNumber)}
                onLostPointerCapture={(e) => finishScrub(e.pointerId)}
                onPointerCancel={(e) => finishScrub(e.pointerId)}
                onKeyDown={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); seek(currentTime + (e.key === 'ArrowLeft' ? -0.1 : 0.1)); } }}
              />
              <span className="w-24 text-right font-mono text-[11px]">{currentTime.toFixed(1)}s / {totalSpanSec.toFixed(1)}s</span>
              <button type="button" disabled={exp.busy} onClick={() => resetFraming(birthday)} className="rounded-md bg-white/15 px-2 py-1 text-[11px] hover:bg-white/25" title="恢复默认人物构图位置与缩放">
                {birthday ? '模板构图' : '游戏构图'} ({framing.zoom.toFixed(2)}×)
              </button>
            </div>
          </div>

          <div className="sv-card grid shrink-0 grid-cols-1 gap-3 rounded-2xl border p-3.5 lg:grid-cols-12">
            <div className="space-y-2.5 lg:col-span-4">
              <div className="flex items-center justify-between text-xs font-semibold">
                <span className="inline-flex items-center gap-1.5"><Layers className="h-3.5 w-3.5" />画面背景预设</span>
                <button
                  type="button" disabled={exp.busy}
                  onClick={async () => { const r = await getDesktopBridge()?.pickImage(); if (r?.ok && r.dataUrl) { setCustomBgDataUrl(r.dataUrl); setBgPreset('custom'); } }}
                  className="sv-btn inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-normal"
                ><ImageIcon className="h-3 w-3" />选背景图</button>
              </div>
              <div className="grid grid-cols-3 gap-1.5 text-xs">
                {BG_OPTIONS.map((opt) => (
                  <button
                    key={opt.id} type="button" disabled={exp.busy} onClick={() => setBgPreset(opt.id)}
                    className={`rounded-lg border py-1.5 font-medium transition-colors ${bgPreset === opt.id ? 'sv-accent' : 'sv-muted'}`}
                    style={bgPreset === opt.id ? { borderColor: 'var(--sv-accent)' } : undefined}
                  >{opt.label}</button>
                ))}
              </div>
              <label className="block space-y-1 text-xs">
                <span className="sv-sub">角色服装</span>
                <select
                  value={selectedCostume} disabled={!activeEntry || loadingEntry || exp.busy}
                  onChange={(e) => { setSelectedCostume(e.target.value); if (activeEntry) void loadSelectedEntry(activeEntry, e.target.value, true); }}
                  className="sv-input w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none"
                >
                  {activeEntry && <option value={activeEntry.modelBundleName}>{activeEntry.unitLabel ? `默认官方服装（${activeEntry.unitLabel}）` : '默认官方服装'}</option>}
                  {characterCostumes.filter((c) => c.bundleName !== activeEntry?.modelBundleName).map((c) => <option key={c.bundleName} value={c.bundleName}>{c.label}</option>)}
                </select>
              </label>
            </div>

            <div className="flex flex-col gap-2 lg:col-span-4">
              <div className="flex items-center justify-between text-xs">
                <label className="inline-flex cursor-pointer items-center gap-2 font-semibold">
                  <input type="checkbox" disabled={exp.busy} checked={showBubble} onChange={(e) => setShowBubble(e.target.checked)} className="accent-[var(--sv-accent)]" />
                  显示原版语音框
                </label>
                <button type="button" disabled={!prepared || exp.busy} onClick={() => prepared && setBubbleText(prepared.entry.serif)} className="sv-btn rounded-md border px-2 py-0.5 text-[11px] disabled:opacity-40">
                  恢复原版日文
                </button>
              </div>
              <textarea
                value={bubbleText} onChange={(e) => setBubbleText(e.target.value)} disabled={!showBubble || exp.busy}
                placeholder="可在此临时修改台词或输入中文译文实时预览..." rows={3}
                className="sv-input w-full flex-1 resize-none rounded-lg border p-2 text-xs leading-relaxed outline-none disabled:opacity-40"
              />
              <button
                type="button" disabled={textBusy || exp.busy || !activeGroup?.entries.length || syncing}
                onClick={async () => {
                  if (!activeGroup) return;
                  const base = await resolveOutputDir();
                  if (!base) return;
                  setTextBusy(true);
                  try {
                    await backend.exportGroupText(activeGroup.key, joinPath(base, sanitizeName(activeGroup.key)));
                    setExp((s) => ({ ...s, msg: `已导出 ${activeGroup.entries.length} 条原文（TXT 和 JSON）` }));
                  } catch (err) { setExp((s) => ({ ...s, msg: errMsg(err) })); }
                  finally { setTextBusy(false); }
                }}
                className="sv-btn rounded-lg border py-1.5 text-xs disabled:opacity-40"
              >{textBusy ? '正在保存…' : '导出整组原文（TXT + JSON）'}</button>
            </div>

            <div className="flex min-w-0 flex-col justify-between gap-2 lg:col-span-4">
              <div className="grid grid-cols-[2fr_3fr] gap-1.5 text-xs">
                <label className="space-y-1">
                  <span className="sv-sub">导出格式</span>
                  <select title={FORMAT_INFO[exportFormat].label} value={exportFormat} disabled={exp.busy} onChange={(e) => setExportFormat(e.target.value as ExportFormat)} className="sv-input w-full rounded-lg border px-2 py-1.5 text-xs outline-none">
                    {Object.entries(FORMAT_INFO).map(([k, v]) => <option key={k} value={k}>{k === exportFormat ? v.ext.toUpperCase() : v.label}</option>)}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="sv-sub">{birthday ? '画幅 · 1024 × 1600' : '画幅与清晰度'}</span>
                  <select title={RESOLUTION_MAP[exportRes].label} aria-label="画幅与清晰度" value={exportRes} disabled={exp.busy} onChange={(e) => switchFrame(e.target.value as ExportResolution)} className="sv-input w-full rounded-lg border px-2 py-1.5 text-xs outline-none">
                    {Object.entries(RESOLUTION_MAP).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                  </select>
                </label>
              </div>

              <div className="flex items-center gap-2 text-xs">
                <label className="flex shrink-0 items-center gap-1" title="语音结束后继续播放的秒数">
                  <span className="sv-sub">尾延(秒)</span>
                  <input
                    type="number" min={0} max={30} step={0.5} value={tailSeconds} disabled={exp.busy}
                    onChange={(e) => {
                      const tail = Math.max(0, Math.min(30, Number(e.target.value) || 0));
                      setTailSeconds(tail);
                      const end = Math.max(0.5, (prepared?.lipSync.durationSec ?? 5) + tail);
                      if (currentTime > end) seek(end, false);
                    }}
                    className="sv-input w-11 rounded-lg border px-1 py-1 text-xs outline-none"
                  />
                </label>
                <button
                  type="button" aria-label="选择保存位置"
                  onClick={async () => { const r = await getDesktopBridge()?.pickDir('选择导出视频保存目录'); if (r?.ok && r.path) await handleSaveConfig({ ...config, outputDir: r.path }); }}
                  className="sv-btn inline-flex flex-1 items-center justify-center gap-1 truncate rounded-lg border px-2 py-1"
                  title={config.outputDir || appInfo?.defaultOutputDir || ''}
                ><FolderOpen className="h-3.5 w-3.5 shrink-0" /><span className="hidden xl:inline">保存位置</span></button>
                <button
                  type="button" onClick={() => { const t = config.outputDir || appInfo?.defaultOutputDir || ''; if (t) void getDesktopBridge()?.openPath(t); }}
                  className="sv-btn shrink-0 rounded-lg border px-1.5 py-1"
                >打开目录</button>
              </div>

              <div className="flex items-center justify-between gap-2 text-xs">
                <label className="flex items-center gap-1">
                  帧率
                  <select aria-label="帧率" disabled={exp.busy} value={fps} className="sv-input rounded-lg border px-1 py-1" onChange={(e) => { setFps(Number(e.target.value)); localStorage.setItem('fps', e.target.value); }}>
                    <option value={30}>30 帧/秒</option><option value={60}>60 帧/秒</option>
                  </select>
                </label>
                {exportFormat === 'mp4' ? (
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={hardware} disabled={exp.busy} onChange={(e) => { setHardware(e.target.checked); localStorage.setItem('hardware', String(e.target.checked)); }} />
                    优先使用显卡
                  </label>
                ) : <span>透明视频使用软件编码</span>}
              </div>

              {exp.busy ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="truncate">{exp.encoder && `${exp.encoder} · `}{exp.msg}</span>
                    <button
                      type="button"
                      onClick={() => { exportCancelRef.current = true; if (activeJobIdRef.current) void backend.cancelExport(activeJobIdRef.current); }}
                      className="inline-flex items-center gap-1 rounded bg-red-500 px-2 py-0.5 text-white"
                    ><Square className="h-3 w-3" />取消</button>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-500/20">
                    <div className="h-full transition-[width] duration-100" style={{ width: `${Math.round(exp.progress * 100)}%`, backgroundColor: 'var(--sv-accent)' }} />
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button" disabled={!prepared || loadingEntry}
                      onClick={() => {
                        if (!prepared || exp.busy) return;
                        const fname = `${sanitizeName(prepared.entry.voice || String(prepared.entry.id))}_${sanitizeName(prepared.entry.characterName)}.${FORMAT_INFO[exportFormat].ext}`;
                        void withExport(false, `正在导出：${fname}`, async (baseOut) => {
                          await runSingleExport(prepared, joinPath(baseOut, fname), bubbleText);
                          return exportCancelRef.current ? '已取消导出' : `导出完成：${fname}`;
                        });
                      }}
                      className="sv-btn inline-flex items-center justify-center gap-1.5 rounded-lg border py-1.5 text-xs font-semibold disabled:opacity-40"
                    ><Film className="h-3.5 w-3.5" />导出当前条</button>
                    <button
                      type="button" disabled={!activeGroup || loadingEntry || textBusy}
                      onClick={() => {
                        if (!activeGroup?.entries.length || exp.busy) return;
                        const ext = FORMAT_INFO[exportFormat].ext;
                        void withExport(true, '', async (baseOut) => {
                          const groupDir = joinPath(baseOut, sanitizeName(activeGroup.key));
                          await backend.exportGroupText(activeGroup.key, groupDir);
                          const total = activeGroup.entries.length;
                          let done = 0;
                          for (let i = 0; i < total && !exportCancelRef.current; i++) {
                            const entry = activeGroup.entries[i];
                            setExp((s) => ({ ...s, progress: 0, msg: `批量导出 ${i + 1}/${total}：${entry.speakerLabel}` }));
                            const itemPrepared = await backend.prepareEntry(entry.id);
                            await engineRef.current?.loadEntry(itemPrepared);
                            const fname = `${String(i + 1).padStart(2, '0')}_${sanitizeName(entry.characterName)}_${sanitizeName(entry.voice)}.${ext}`;
                            await runSingleExport(itemPrepared, joinPath(groupDir, fname), entry.serif);
                            if (!exportCancelRef.current) done++;
                          }
                          return exportCancelRef.current ? `已取消，已完成 ${done}/${total} 条` : `整组导出完成（共 ${done} 条 + 日文台词文本）`;
                        });
                      }}
                      className="sv-accent inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold disabled:opacity-40"
                    ><Download className="h-3.5 w-3.5" />导出整组视频</button>
                  </div>
                  {exp.msg ? <p className="sv-sub truncate text-[11px]" title={exp.msg}>{exp.msg}</p> : status && status.ffmpegAvailable === false ? (
                    <p className="truncate text-[11px] text-amber-600 dark:text-amber-400" title="未检测到 FFmpeg，导出视频前请先在设置中安装或指定程序路径">
                      未检测到视频编码组件，请在「设置与更新」中配置 FFmpeg
                    </p>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </main>
      </div>

      <SettingsModal
        open={settingsOpen} onClose={() => setSettingsOpen(false)} config={config} appInfo={appInfo} status={status}
        onSaveConfig={handleSaveConfig}
        onBackendRestarted={async () => { backend.resetConnection(); await loadCatalogFromBackend(); }}
      />
    </div>
  );
}
