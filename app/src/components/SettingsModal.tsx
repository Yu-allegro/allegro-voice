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

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onClose,
  config,
  appInfo,
  status,
  onSaveConfig,
  onBackendRestarted,
}) => {
  const [draft, setDraft] = useState<AppConfig>(config);
  const [notice, setNotice] = useState<string>('');
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setDraft(config);
      setNotice('');
      setUpdateInfo(null);
    }
    wasOpenRef.current = open;
  }, [open, config]);

  if (!open) return null;

  const bridge = getDesktopBridge();

  const handlePickLocalServerDir = async () => {
    const res = await bridge?.pickDir('选择本地数据快照目录');
    if (res?.ok && res.path) {
      setDraft((prev) => ({ ...prev, localServerDir: res.path! }));
    }
  };

  const handlePickFfmpeg = async () => {
    const res = await bridge?.pickExecutable('选择 FFmpeg 可执行程序');
    if (res?.ok && res.path) {
      setDraft((prev) => ({ ...prev, ffmpegPath: res.path! }));
    }
  };

  const handleImportSyncFile = async () => {
    const res = await bridge?.importServerJson();
    if (!res || res.canceled) return;
    if (!res.ok) {
      setNotice(res.error || '导入配置文件失败');
      return;
    }
    setDraft((prev) => ({
      ...prev,
      serverUrl: res.serverUrl || prev.serverUrl,
      username: res.username || prev.username,
      password: res.password || prev.password,
    }));
    setNotice('已填入服务器地址、账号与密码，请点击保存设置');
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const ffmpegChanged = draft.ffmpegPath !== config.ffmpegPath;
      const localDirChanged = draft.localServerDir !== config.localServerDir;
      await onSaveConfig(draft);
      if ((ffmpegChanged || localDirChanged) && bridge?.restartBackend) {
        const res = await bridge.restartBackend();
        if (!res.ok) {
          setNotice(res.error || '设置已保存，但重启本地服务失败');
          return;
        }
        await onBackendRestarted();
        setNotice('设置已保存，本地服务已按新配置重启');
      } else {
        setNotice('设置已保存');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCheckUpdate = async () => {
    setChecking(true);
    setNotice('');
    try {
      await onSaveConfig(draft);
      const res = await bridge?.checkUpdate(draft);
      if (!res?.ok) {
        setNotice(res?.error || '检查更新失败，请检查网络连接或服务器配置');
        setUpdateInfo(null);
        return;
      }
      setUpdateInfo(res);
      if (!res.hasWebUpdate && !res.hasShellUpdate) {
        setNotice(`当前已经是最新版本（${res.latestVersion || appInfo?.shellVersion || ''}）`);
      }
    } finally {
      setChecking(false);
    }
  };

  const handleApplyWeb = async () => {
    if (!updateInfo?.manifest) return;
    setApplying(true);
    setNotice('正在下载并校验界面更新包...');
    try {
      const res = await bridge?.applyWebUpdate(draft, updateInfo.manifest);
      if (!res?.ok) {
        setNotice(res?.error || '在线更新失败');
        return;
      }
      setNotice(`已更新至 ${res.version}，即将刷新界面...`);
      setTimeout(() => {
        void bridge?.reloadApp();
      }, 600);
    } finally {
      setApplying(false);
    }
  };

  const handleDownloadShell = async () => {
    if (!updateInfo?.manifest) return;
    setApplying(true);
    setNotice('正在下载新版安装程序...');
    try {
      const res = await bridge?.downloadShellUpdate(draft, updateInfo.manifest);
      if (!res?.ok) {
        setNotice(res?.error || '下载新版安装程序失败');
        return;
      }
      setNotice('已下载新版安装程序并打开，请按提示完成安装');
    } finally {
      setApplying(false);
    }
  };

  const handleOpenReleasePage = async () => {
    const url = updateInfo?.releaseUrl || 'https://github.com/Yu-allegro/allegro-voice/releases';
    const res = await bridge?.openExternal(url);
    if (res && !res.ok) {
      setNotice(res.error || '无法打开浏览器页面');
    }
  };

  const handleResetBuiltin = async () => {
    await bridge?.resetOta();
    setNotice('已切回程序内置界面版本，即将刷新...');
    setTimeout(() => {
      void bridge?.reloadApp();
    }, 500);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
      <div
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border shadow-2xl"
        style={{ backgroundColor: 'var(--sv-card)', borderColor: 'var(--sv-border)' }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--sv-border)' }}
        >
          <div>
            <h2 className="text-base font-semibold">设置与版本更新</h2>
            {appInfo && (
              <p className="text-xs" style={{ color: 'var(--sv-subtext)' }}>
                程序版本 {appInfo.shellVersion} · 当前界面 {appInfo.webVersion}
                {appInfo.otaActive ? '（已启用在线热更新）' : '（内置界面）'}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 hover:bg-slate-500/15"
            aria-label="关闭设置窗口"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="thin-scroll flex-1 space-y-5 overflow-y-auto p-5 text-sm">
          {/* 视频编码程序 FFmpeg */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold tracking-wide uppercase" style={{ color: 'var(--sv-subtext)' }}>
                视频编码程序（FFmpeg）
              </h3>
              <span
                className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                style={{
                  backgroundColor: status?.ffmpegAvailable ? 'rgba(16, 185, 129, 0.14)' : 'rgba(245, 158, 11, 0.16)',
                  color: status?.ffmpegAvailable ? '#10b981' : '#d97706',
                }}
              >
                {status?.ffmpegAvailable ? '已就绪' : '未检测到'}
              </span>
            </div>
            <p className="text-xs" style={{ color: 'var(--sv-subtext)' }}>
              {status?.ffmpegAvailable && status.ffmpegPath
                ? `当前使用：${status.ffmpegPath}`
                : '导出视频需要系统中的 FFmpeg 程序。如尚未安装，可先安装 FFmpeg 或在下方手动指定程序路径。'}
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                value={draft.ffmpegPath}
                onChange={(e) => setDraft({ ...draft, ffmpegPath: e.target.value })}
                placeholder="留空则自动从系统环境查找 FFmpeg"
                className="flex-1 rounded-lg border px-3 py-1.5 text-xs outline-none"
                style={{ backgroundColor: 'var(--sv-card-muted)', borderColor: 'var(--sv-border)' }}
              />
              <button
                type="button"
                onClick={() => void handlePickFfmpeg()}
                className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-slate-500/10"
                style={{ borderColor: 'var(--sv-border)' }}
              >
                <FileCode2 className="h-3.5 w-3.5" />
                选择程序
              </button>
            </div>
          </section>

          {/* 本地数据快照目录 */}
          <section className="space-y-2">
            <h3 className="text-xs font-semibold tracking-wide uppercase" style={{ color: 'var(--sv-subtext)' }}>
              本地数据快照目录（可选）
            </h3>
            <p className="text-xs" style={{ color: 'var(--sv-subtext)' }}>
              切换到「本地数据快照」时，将读取该目录下已准备好的游戏数据与语音资源。普通用户保持留空即可使用公开数据源。
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                value={draft.localServerDir}
                onChange={(e) => setDraft({ ...draft, localServerDir: e.target.value })}
                placeholder="可选：填写本地快照根目录路径"
                className="flex-1 rounded-lg border px-3 py-1.5 text-xs outline-none"
                style={{ backgroundColor: 'var(--sv-card-muted)', borderColor: 'var(--sv-border)' }}
              />
              <button
                type="button"
                onClick={() => void handlePickLocalServerDir()}
                className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-slate-500/10"
                style={{ borderColor: 'var(--sv-border)' }}
              >
                <FolderOpen className="h-3.5 w-3.5" />
                浏览目录
              </button>
            </div>
          </section>

          {/* 版本检查与更新 */}
          <section
            className="space-y-3 rounded-xl border p-4"
            style={{ backgroundColor: 'var(--sv-card-muted)', borderColor: 'var(--sv-border)' }}
          >
            <div>
              <h3 className="text-sm font-semibold">版本检查与更新</h3>
              <p className="text-xs" style={{ color: 'var(--sv-subtext)' }}>
                默认从项目公开页面检查新版本；如需连接自建热更新服务器，可展开下方高级配置。
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCheckUpdate()}
                disabled={checking || applying}
                className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: 'var(--sv-accent)' }}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
                {checking ? '正在检查...' : '检查新版本'}
              </button>
              {appInfo?.otaActive && (
                <button
                  type="button"
                  onClick={() => void handleResetBuiltin()}
                  className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs hover:bg-slate-500/10"
                  style={{ borderColor: 'var(--sv-border)' }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  还原内置界面版本
                </button>
              )}
            </div>

            {updateInfo?.source === 'github' && updateInfo.hasShellUpdate && (
              <div
                className="space-y-2 rounded-lg border p-3 text-xs"
                style={{ backgroundColor: 'var(--sv-card)', borderColor: 'var(--sv-accent)' }}
              >
                <div className="font-semibold">发现新版本：{updateInfo.latestVersion}</div>
                {updateInfo.releaseNotes && (
                  <p className="whitespace-pre-line text-[11px] leading-relaxed" style={{ color: 'var(--sv-subtext)' }}>
                    {updateInfo.releaseNotes}
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => void handleOpenReleasePage()}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-white"
                  style={{ backgroundColor: 'var(--sv-accent)' }}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  前往发布页下载
                </button>
              </div>
            )}

            {updateInfo?.source === 'custom' && updateInfo.manifest && (updateInfo.hasWebUpdate || updateInfo.hasShellUpdate) && (
              <div
                className="space-y-2 rounded-lg border p-3 text-xs"
                style={{ backgroundColor: 'var(--sv-card)', borderColor: 'var(--sv-accent)' }}
              >
                <div className="font-semibold">
                  发现新版本：界面 {updateInfo.manifest.webVersion}
                  {updateInfo.manifest.shells?.win ? ` · 主程序 ${updateInfo.manifest.shells.win.version}` : ''}
                </div>
                {Array.isArray(updateInfo.manifest.changelog) && updateInfo.manifest.changelog.length > 0 && (
                  <ul className="list-disc space-y-0.5 pl-4" style={{ color: 'var(--sv-subtext)' }}>
                    {updateInfo.manifest.changelog.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-wrap gap-2 pt-1">
                  {updateInfo.hasWebUpdate && (
                    <button
                      type="button"
                      disabled={applying}
                      onClick={() => void handleApplyWeb()}
                      className="rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-50"
                      style={{ backgroundColor: 'var(--sv-accent)' }}
                    >
                      立即更新界面并重启
                    </button>
                  )}
                  {updateInfo.hasShellUpdate && (
                    <button
                      type="button"
                      disabled={applying}
                      onClick={() => void handleDownloadShell()}
                      className="rounded-lg border px-3 py-1.5 font-medium hover:bg-slate-500/10"
                      style={{ borderColor: 'var(--sv-border)' }}
                    >
                      下载新版桌面程序
                    </button>
                  )}
                </div>
              </div>
            )}

            <details className="pt-1">
              <summary className="cursor-pointer text-xs font-medium" style={{ color: 'var(--sv-subtext)' }}>
                高级选项：自定义更新服务器
              </summary>
              <div className="mt-3 space-y-2.5">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void handleImportSyncFile()}
                    className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium hover:bg-slate-500/10"
                    style={{ borderColor: 'var(--sv-border)' }}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    导入连接配置
                  </button>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label className="space-y-1 sm:col-span-2">
                    <span className="text-xs" style={{ color: 'var(--sv-subtext)' }}>服务器地址</span>
                    <input
                      type="text"
                      value={draft.serverUrl}
                      onChange={(e) => setDraft({ ...draft, serverUrl: e.target.value })}
                      placeholder="留空则通过官方发布页检查版本"
                      className="w-full rounded-lg border px-3 py-1.5 text-xs outline-none"
                      style={{ backgroundColor: 'var(--sv-card)', borderColor: 'var(--sv-border)' }}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs" style={{ color: 'var(--sv-subtext)' }}>访问账号（可选）</span>
                    <input
                      type="text"
                      value={draft.username}
                      onChange={(e) => setDraft({ ...draft, username: e.target.value })}
                      placeholder="填写登录用户名"
                      className="w-full rounded-lg border px-3 py-1.5 text-xs outline-none"
                      style={{ backgroundColor: 'var(--sv-card)', borderColor: 'var(--sv-border)' }}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs" style={{ color: 'var(--sv-subtext)' }}>访问密码（可选）</span>
                    <input
                      type="password"
                      value={draft.password}
                      onChange={(e) => setDraft({ ...draft, password: e.target.value })}
                      placeholder="填写登录密码"
                      className="w-full rounded-lg border px-3 py-1.5 text-xs outline-none"
                      style={{ backgroundColor: 'var(--sv-card)', borderColor: 'var(--sv-border)' }}
                    />
                  </label>
                  <label className="space-y-1 sm:col-span-2">
                    <span className="text-xs" style={{ color: 'var(--sv-subtext)' }}>自定义清单地址（可选）</span>
                    <input
                      type="text"
                      value={draft.updateManifestUrl}
                      onChange={(e) => setDraft({ ...draft, updateManifestUrl: e.target.value })}
                      placeholder="留空则使用默认地址"
                      className="w-full rounded-lg border px-3 py-1.5 text-xs outline-none"
                      style={{ backgroundColor: 'var(--sv-card)', borderColor: 'var(--sv-border)' }}
                    />
                  </label>
                </div>
              </div>
            </details>
          </section>

          {notice && (
            <div
              className="rounded-lg border px-3 py-2 text-xs"
              style={{ borderColor: 'var(--sv-accent)', backgroundColor: 'var(--sv-card-muted)' }}
            >
              {notice}
            </div>
          )}
        </div>

        <div
          className="flex items-center justify-end gap-2 border-t px-5 py-3"
          style={{ borderColor: 'var(--sv-border)' }}
        >
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border px-4 py-1.5 text-xs hover:bg-slate-500/10"
            style={{ borderColor: 'var(--sv-border)' }}
          >
            关闭
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="rounded-lg px-4 py-1.5 text-xs font-medium text-white disabled:opacity-50"
            style={{ backgroundColor: 'var(--sv-accent)' }}
          >
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    </div>
  );
};
