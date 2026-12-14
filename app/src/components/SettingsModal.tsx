import React, { useEffect, useRef, useState } from 'react';
import { ExternalLink, FileCode2, FolderOpen, RefreshCw, RotateCcw, Upload, X } from 'lucide-react';
import { getDesktopBridge } from '../lib/api';
import type { AppConfig, AppInfo, SourceStatus, UpdateCheckResult } from '../lib/types';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  config: AppConfig;
  appInfo: AppInfo | null;
  status: SourceStatus | null;
  onSaveConfig: (cfg: AppConfig) => Promise<void>;
  onBackendRestarted: () => Promise<void>;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ open, onClose, config, appInfo, status, onSaveConfig, onBackendRestarted }) => {
  const [draft, setDraft] = useState<AppConfig>(config);
  const [notice, setNotice] = useState('');
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) { setDraft(config); setNotice(''); setUpdateInfo(null); }
    wasOpenRef.current = open;
  }, [open, config]);

  if (!open) return null;

  const bridge = getDesktopBridge();
  const patch = (key: keyof AppConfig, val: string) => setDraft((prev) => ({ ...prev, [key]: val }));
  const runBusy = async (setBusy: (v: boolean) => void, fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } finally { setBusy(false); }
  };

  const handleImportSyncFile = async () => {
    const res = await bridge?.importServerJson();
    if (!res || res.canceled) return;
    if (!res.ok) return setNotice(res.error || '导入配置文件失败');
    setDraft((p) => ({ ...p, serverUrl: res.serverUrl || p.serverUrl, username: res.username || p.username, password: res.password || p.password }));
    setNotice('已填入服务器地址、账号与密码，请点击保存设置');
  };

  const handleSave = () => runBusy(setSaving, async () => {
    const restart = draft.ffmpegPath !== config.ffmpegPath || draft.localServerDir !== config.localServerDir;
    await onSaveConfig(draft);
    if (restart && bridge?.restartBackend) {
      const res = await bridge.restartBackend();
      if (!res.ok) return setNotice(res.error || '设置已保存，但重启本地服务失败');
      await onBackendRestarted();
      setNotice('设置已保存，本地服务已按新配置重启');
    } else setNotice('设置已保存');
  });

  const handleCheckUpdate = () => runBusy(setChecking, async () => {
    setNotice('');
    await onSaveConfig(draft);
    const res = await bridge?.checkUpdate(draft);
    if (!res?.ok) { setUpdateInfo(null); return setNotice(res?.error || '检查更新失败，请检查网络连接或服务器配置'); }
    setUpdateInfo(res);
    if (!res.hasWebUpdate && !res.hasShellUpdate) setNotice(`当前已经是最新版本（${res.latestVersion || appInfo?.shellVersion || ''}）`);
  });

  const handleApplyWeb = () => runBusy(setApplying, async () => {
    if (!updateInfo?.manifest) return;
    setNotice('正在下载并校验界面更新包...');
    const res = await bridge?.applyWebUpdate(draft, updateInfo.manifest);
    if (!res?.ok) return setNotice(res?.error || '在线更新失败');
    setNotice(`已更新至 ${res.version}，即将刷新界面...`);
    setTimeout(() => void bridge?.reloadApp(), 600);
  });

  const handleDownloadShell = () => runBusy(setApplying, async () => {
    if (!updateInfo?.manifest) return;
    setNotice('正在下载新版安装程序...');
    const res = await bridge?.downloadShellUpdate(draft, updateInfo.manifest);
    setNotice(res?.ok ? '已下载新版安装程序并打开，请按提示完成安装' : res?.error || '下载新版安装程序失败');
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
      <div className="sv-card flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border shadow-2xl">
        <div className="sv-border flex items-center justify-between border-b px-5 py-3.5">
          <div>
            <h2 className="text-base font-semibold">设置与版本更新</h2>
            {appInfo && (
              <p className="sv-sub text-xs">
                程序版本 {appInfo.shellVersion} · 当前界面 {appInfo.webVersion}{appInfo.otaActive ? '（已启用在线热更新）' : '（内置界面）'}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1.5 hover:bg-slate-500/15" aria-label="关闭设置窗口">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="thin-scroll flex-1 space-y-5 overflow-y-auto p-5 text-sm">
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="sv-sub text-xs font-semibold tracking-wide uppercase">视频编码程序（FFmpeg）</h3>
              <span
                className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                style={{ backgroundColor: status?.ffmpegAvailable ? 'rgba(16, 185, 129, 0.14)' : 'rgba(245, 158, 11, 0.16)', color: status?.ffmpegAvailable ? '#10b981' : '#d97706' }}
              >
                {status?.ffmpegAvailable ? '已就绪' : '未检测到'}
              </span>
            </div>
            <p className="sv-sub text-xs">
              {status?.ffmpegAvailable && status.ffmpegPath ? `当前使用：${status.ffmpegPath}` : '导出视频需要系统中的 FFmpeg 程序。如尚未安装，可先安装 FFmpeg 或在下方手动指定程序路径。'}
            </p>
            <div className="flex gap-2">
              <input type="text" value={draft.ffmpegPath} onChange={(e) => patch('ffmpegPath', e.target.value)} placeholder="留空则自动从系统环境查找 FFmpeg" className="sv-input flex-1 rounded-lg border px-3 py-1.5 text-xs outline-none" />
              <button
                type="button"
                onClick={async () => { const r = await bridge?.pickExecutable('选择 FFmpeg 可执行程序'); if (r?.ok && r.path) patch('ffmpegPath', r.path); }}
                className="sv-btn inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium"
              >
                <FileCode2 className="h-3.5 w-3.5" />选择程序
              </button>
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="sv-sub text-xs font-semibold tracking-wide uppercase">本地数据快照目录（可选）</h3>
            <p className="sv-sub text-xs">切换到「本地数据快照」时，将读取该目录下已准备好的游戏数据与语音资源。普通用户保持留空即可使用公开数据源。</p>
            <div className="flex gap-2">
              <input type="text" value={draft.localServerDir} onChange={(e) => patch('localServerDir', e.target.value)} placeholder="可选：填写本地快照根目录路径" className="sv-input flex-1 rounded-lg border px-3 py-1.5 text-xs outline-none" />
              <button
                type="button"
                onClick={async () => { const r = await bridge?.pickDir('选择本地数据快照目录'); if (r?.ok && r.path) patch('localServerDir', r.path); }}
                className="sv-btn inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium"
              >
                <FolderOpen className="h-3.5 w-3.5" />浏览目录
              </button>
            </div>
          </section>

          <section className="sv-muted space-y-3 rounded-xl border p-4">
            <div>
              <h3 className="text-sm font-semibold">版本检查与更新</h3>
              <p className="sv-sub text-xs">默认从项目公开页面检查新版本；如需连接自建热更新服务器，可展开下方高级配置。</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => void handleCheckUpdate()} disabled={checking || applying} className="sv-accent inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium disabled:opacity-50">
                <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
                {checking ? '正在检查...' : '检查新版本'}
              </button>
              {appInfo?.otaActive && (
                <button
                  type="button"
                  onClick={async () => { await bridge?.resetOta(); setNotice('已切回程序内置界面版本，即将刷新...'); setTimeout(() => void bridge?.reloadApp(), 500); }}
                  className="sv-btn inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs"
                >
                  <RotateCcw className="h-3.5 w-3.5" />还原内置界面版本
                </button>
              )}
            </div>

            {updateInfo?.source === 'github' && updateInfo.hasShellUpdate && (
              <div className="sv-card space-y-2 rounded-lg border p-3 text-xs" style={{ borderColor: 'var(--sv-accent)' }}>
                <div className="font-semibold">发现新版本：{updateInfo.latestVersion}</div>
                {updateInfo.releaseNotes && <p className="sv-sub whitespace-pre-line text-[11px] leading-relaxed">{updateInfo.releaseNotes}</p>}
                <button
                  type="button"
                  onClick={async () => { const r = await bridge?.openExternal(updateInfo.releaseUrl || 'https://github.com/Yu-allegro/allegro-voice/releases'); if (r && !r.ok) setNotice(r.error || '无法打开浏览器页面'); }}
                  className="sv-accent inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium"
                >
                  <ExternalLink className="h-3.5 w-3.5" />前往发布页下载
                </button>
              </div>
            )}

            {updateInfo?.source === 'custom' && updateInfo.manifest && (updateInfo.hasWebUpdate || updateInfo.hasShellUpdate) && (
              <div className="sv-card space-y-2 rounded-lg border p-3 text-xs" style={{ borderColor: 'var(--sv-accent)' }}>
                <div className="font-semibold">
                  发现新版本：界面 {updateInfo.manifest.webVersion}{updateInfo.manifest.shells?.win ? ` · 主程序 ${updateInfo.manifest.shells.win.version}` : ''}
                </div>
                {Array.isArray(updateInfo.manifest.changelog) && updateInfo.manifest.changelog.length > 0 && (
                  <ul className="sv-sub list-disc space-y-0.5 pl-4">{updateInfo.manifest.changelog.map((line, i) => <li key={i}>{line}</li>)}</ul>
                )}
                <div className="flex flex-wrap gap-2 pt-1">
                  {updateInfo.hasWebUpdate && (
                    <button type="button" disabled={applying} onClick={() => void handleApplyWeb()} className="sv-accent rounded-lg px-3 py-1.5 font-medium disabled:opacity-50">
                      立即更新界面并重启
                    </button>
                  )}
                  {updateInfo.hasShellUpdate && (
                    <button type="button" disabled={applying} onClick={() => void handleDownloadShell()} className="sv-btn rounded-lg border px-3 py-1.5 font-medium">
                      下载新版桌面程序
                    </button>
                  )}
                </div>
              </div>
            )}

            <details className="pt-1">
              <summary className="sv-sub cursor-pointer text-xs font-medium">高级选项：自定义更新服务器</summary>
              <div className="mt-3 space-y-2.5">
                <div className="flex justify-end">
                  <button type="button" onClick={() => void handleImportSyncFile()} className="sv-btn inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium">
                    <Upload className="h-3.5 w-3.5" />导入连接配置
                  </button>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {([
                    ['serverUrl', '服务器地址', 'text', '留空则通过官方发布页检查版本', true],
                    ['username', '访问账号（可选）', 'text', '填写登录用户名', false],
                    ['password', '访问密码（可选）', 'password', '填写登录密码', false],
                    ['updateManifestUrl', '自定义清单地址（可选）', 'text', '留空则使用默认地址', true],
                  ] as const).map(([key, label, type, placeholder, span2]) => (
                    <label key={key} className={`space-y-1 ${span2 ? 'sm:col-span-2' : ''}`}>
                      <span className="sv-sub text-xs">{label}</span>
                      <input type={type} value={draft[key]} onChange={(e) => patch(key, e.target.value)} placeholder={placeholder} className="sv-card sv-border w-full rounded-lg border px-3 py-1.5 text-xs outline-none" />
                    </label>
                  ))}
                </div>
              </div>
            </details>
          </section>

          {notice && <div className="sv-muted rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--sv-accent)' }}>{notice}</div>}
        </div>

        <div className="sv-border flex items-center justify-end gap-2 border-t px-5 py-3">
          <button type="button" onClick={onClose} className="sv-btn rounded-lg border px-4 py-1.5 text-xs">关闭</button>
          <button type="button" disabled={saving} onClick={() => void handleSave()} className="sv-accent rounded-lg px-4 py-1.5 text-xs font-medium disabled:opacity-50">
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    </div>
  );
};
